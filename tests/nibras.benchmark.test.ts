import { describe, expect, it } from 'vitest';
import { applyStateSnapshot, type StateSnapshotInput } from '../src/adapter.js';
import { analyzeBottlenecks } from '../src/analyzer.js';
import { auditSolution } from '../src/auditor.js';
import { runBacktest } from '../src/backtest.js';
import { compileAndSolve } from '../src/compiler.js';
import {
  DecisionQueueStore,
  approveDecision,
  generateProposalsFromRun,
  rejectDecision,
} from '../src/queue.js';
import type { OntologyGraphInput } from '../src/schema.js';

const NIBRAS_BASE_GRAPH: OntologyGraphInput = {
  horizon: { periods: 3, unit: 'day' },
  resources: [
    {
      id: 'cash_egp',
      type: 'accumulating',
      initial_value: 2000,
      min_bound: 0,
    },
    {
      id: 'warehouse_sqm',
      type: 'accumulating',
      initial_value: 30,
      min_bound: 0,
      max_bound: 80,
    },
    {
      id: 'daily_delivery_slots',
      type: 'instantaneous_capacity',
      initial_value: 0,
      max_bound: 35,
    },
  ],
  activities: [
    {
      id: 'restock_sku_a',
      var_type: 'integer',
      lower_bound: 0,
      upper_bound: 80,
      min_batch_if_active: 10,
      objective_coeff: -50,
      resource_impacts: [
        { resource_id: 'cash_egp', per_unit: -50, lag: 0 },
        { resource_id: 'warehouse_sqm', per_unit: 1, lag: 1 },
      ],
    },
    {
      id: 'sell_sku_a',
      var_type: 'integer',
      lower_bound: 0,
      upper_bound: 40,
      min_batch_if_active: 0,
      objective_coeff: 120,
      resource_impacts: [
        { resource_id: 'warehouse_sqm', per_unit: -1, lag: 0 },
        { resource_id: 'cash_egp', per_unit: 120, lag: 0 },
        { resource_id: 'daily_delivery_slots', per_unit: 1, lag: 0 },
      ],
    },
  ],
  coupling_constraints: [
    {
      id: 'daily_sla_min_sales',
      terms: [{ activity_id: 'sell_sku_a', coeff: 1, lag: 0 }],
      operator: 'geq',
      rhs: 25,
      soft_penalty: 30,
    },
  ],
};

describe('Tenant #1 — Nibras Live Benchmark (Phase 3A)', () => {
  it('(a) Ingests live StateSnapshot, solves, audits, and processes DecisionQueueStore approvals', async () => {
    const liveSnapshot: StateSnapshotInput = {
      tenant_id: 'nibras',
      timestamp: '2026-11-28T08:00:00Z',
      resource_states: {
        cash_egp: { initial_value: 2500 },
      },
      activity_states: {
        sell_sku_a: { upper_bound: 35 },
      },
    };

    const liveGraph = applyStateSnapshot(NIBRAS_BASE_GRAPH, liveSnapshot);
    const solveResult = await compileAndSolve(liveGraph);
    auditSolution(liveGraph, solveResult);

    expect(solveResult.objective_value).toBeCloseTo(8500, 6);
    expect(solveResult.activities.sell_sku_a).toEqual([30, 35, 35]);

    const bottlenecks = analyzeBottlenecks(liveGraph, solveResult);
    expect(bottlenecks.map((b) => b.key)).toContain('resource_max:daily_delivery_slots:1');
    expect(bottlenecks.map((b) => b.key)).toContain('resource_max:daily_delivery_slots:2');

    const proposals = generateProposalsFromRun(
      'nibras',
      liveGraph,
      solveResult,
      bottlenecks,
      {
        runId: 'run_nibras_001',
        createdAt: '2026-11-28T08:01:00Z',
      },
    );

    expect(proposals.length).toBeGreaterThanOrEqual(4);
    expect(proposals.every((p) => p.status === 'pending')).toBe(true);
    expect(proposals.every((p) => p.recommended_quantity > 1e-6)).toBe(true);

    const store = new DecisionQueueStore();
    store.enqueue(proposals);

    const sellDay1 = proposals.find((p) => p.activity_id === 'sell_sku_a' && p.period === 1);
    const sellDay2 = proposals.find((p) => p.activity_id === 'sell_sku_a' && p.period === 2);
    expect(sellDay1).toBeDefined();
    expect(sellDay2).toBeDefined();
    expect(sellDay1!.bottleneck_notes.length).toBeGreaterThan(0);

    const approved = approveDecision(store, sellDay1!.id, '2026-11-28T08:05:00Z');
    expect(approved.status).toBe('approved');
    expect(approved.webhook_payload.event).toBe('decision.approved');
    expect(approved.decided_at).toBe('2026-11-28T08:05:00Z');

    const rejected = rejectDecision(
      store,
      sellDay2!.id,
      'Manual courier reallocation',
      '2026-11-28T08:06:00Z',
    );
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejection_reason).toBe('Manual courier reallocation');
    expect(rejected.webhook_payload.event).toBe('decision.rejected');
    expect(store.list({ tenant_id: 'nibras', status: 'approved' })).toHaveLength(1);
    expect(store.list({ tenant_id: 'nibras', status: 'rejected' })).toHaveLength(1);
  });

  it('(b) Runs rolling-horizon backtest across 3 historical snapshots with profit lift & chronic bottlenecks', async () => {
    const snapshots: StateSnapshotInput[] = [
      {
        tenant_id: 'nibras',
        timestamp: '2026-11-25T08:00:00Z',
        resource_states: { cash_egp: { initial_value: 2000 } },
        activity_states: { sell_sku_a: { upper_bound: 35 } },
      },
      {
        tenant_id: 'nibras',
        timestamp: '2026-11-26T08:00:00Z',
        resource_states: {
          cash_egp: { initial_value: 500 },
          daily_delivery_slots: { max_bound: 20 },
        },
      },
      {
        tenant_id: 'nibras',
        timestamp: '2026-11-27T08:00:00Z',
        resource_states: { cash_egp: { initial_value: 3000 } },
        activity_states: { sell_sku_a: { upper_bound: 35 } },
      },
    ];

    const baselineObjectives = [7000, 4500, 7000];
    const backtest = await runBacktest(NIBRAS_BASE_GRAPH, snapshots, baselineObjectives);

    expect(backtest.steps).toHaveLength(3);
    expect(backtest.steps[0].objective_value).toBeCloseTo(8500, 6);
    expect(backtest.steps[1].objective_value).toBeCloseTo(5250, 6);
    expect(backtest.steps[2].objective_value).toBeCloseTo(8500, 6);

    expect(backtest.total_optimized_profit).toBeCloseTo(22250, 6);
    expect(backtest.total_baseline_profit).toBeCloseTo(18500, 6);
    expect(backtest.total_profit_lift).toBeCloseTo(3750, 6);

    const deliveryChronic = backtest.chronic_bottlenecks.find(
      (b) => b.kind === 'resource_max' && b.id === 'daily_delivery_slots',
    );
    expect(deliveryChronic).toBeDefined();
    expect(deliveryChronic!.occurrences).toBeGreaterThanOrEqual(5);

    const slaChronic = backtest.chronic_bottlenecks.find(
      (b) => b.kind === 'coupling_geq' && b.id === 'daily_sla_min_sales',
    );
    expect(slaChronic).toBeDefined();
    expect(slaChronic!.soft_violations).toBe(3);
  });
});
