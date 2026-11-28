import { describe, expect, it } from 'vitest';
import { normalizeLlmMutations } from '../src/ai-bridge.js';
import { analyzeBottlenecks } from '../src/analyzer.js';
import { auditSolution } from '../src/auditor.js';
import { cleanSolveResult, compileAndSolve, SolverStatusError } from '../src/compiler.js';
import { applyMutations } from '../src/mutator.js';
import { OntologyGraphSchema, normalizeOntologyGraph } from '../src/schema.js';
import { semanticIssues } from '../src/semantics.js';
import { diagnoseInfeasibility, refineBottlenecksWithShadowPrices } from '../src/sensitivity.js';
import { simulateWhatIf } from '../src/simulator.js';

// Regression tests for the TestSprite "DIOS gap" findings (2026-11-28).

const OLIVE_GRAPH = {
  horizon: { periods: 3 },
  resources: [
    { id: 'cash_egp', type: 'accumulating' as const, initial_value: 3000, min_bound: 0 },
    { id: 'olive_oil_inventory', type: 'accumulating' as const, initial_value: 15, min_bound: 0 },
    { id: 'daily_delivery_capacity', type: 'instantaneous_capacity' as const, max_bound: 25 },
  ],
  activities: [
    {
      id: 'sell_olive_oil',
      upper_bound: 30,
      objective_coeff: 200,
      resource_impacts: [
        { resource_id: 'olive_oil_inventory', per_unit: -1 },
        { resource_id: 'cash_egp', per_unit: 200 },
        { resource_id: 'daily_delivery_capacity', per_unit: 1 },
      ],
    },
    {
      id: 'buy_olive_oil',
      upper_bound: 100,
      min_batch_if_active: 10,
      objective_coeff: -120,
      resource_impacts: [
        { resource_id: 'cash_egp', per_unit: -120 },
        { resource_id: 'olive_oil_inventory', per_unit: 1, lag: 1 },
      ],
    },
  ],
};

describe('DIOS gap fixes', () => {
  it('per-period upper bounds given as an array are honoured', async () => {
    const graph = OntologyGraphSchema.parse(
      normalizeOntologyGraph({
        horizon: { periods: 3 },
        activities: [{ id: 'sell', upper_bound: [10, 0, 5], objective_coeff: 1 }],
      }),
    );
    expect(graph.activities[0].period_upper_bounds).toEqual([10, 0, 5]);
    const res = await compileAndSolve(graph);
    auditSolution(graph, res);
    expect(res.activities.sell.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([10, 0, 5]);
    expect(res.objective_value).toBeCloseTo(15, 6);
  });

  it('holding_cost is kept and charged on end-of-period stock', async () => {
    const graph = OntologyGraphSchema.parse({
      horizon: { periods: 2 },
      resources: [{ id: 'inv', type: 'accumulating', initial_value: 10, min_bound: 0, holding_cost: 1 }],
      activities: [
        { id: 'sell', upper_bound: 5, objective_coeff: 3, resource_impacts: [{ resource_id: 'inv', per_unit: -1 }] },
      ],
    });
    expect(graph.resources[0].holding_cost).toBe(1);
    const res = await compileAndSolve(graph);
    auditSolution(graph, res);
    expect(res.objective_value).toBeCloseTo(25, 6);
  });

  it('set_activity_period pins one period only', async () => {
    const base = {
      horizon: { periods: 2 },
      resources: [{ id: 'inv', type: 'accumulating' as const, initial_value: 20, min_bound: 0 }],
      activities: [
        { id: 'sell', upper_bound: 10, objective_coeff: 5, resource_impacts: [{ resource_id: 'inv', per_unit: -1 }] },
      ],
    };
    const sim = await simulateWhatIf(base, [{ type: 'set_activity_period', id: 'sell', period: 0, value: 9 }]);
    expect(sim.baseline.solution.objective_value).toBe(100);
    expect(sim.scenario.solution.activities.sell).toEqual([9, 10]);
    expect(sim.objectiveDelta).toBe(-5);
  });

  it('cleanSolveResult removes float noise after the raw audit', async () => {
    const raw = await compileAndSolve(OLIVE_GRAPH);
    auditSolution(OLIVE_GRAPH, raw);
    const clean = cleanSolveResult(OLIVE_GRAPH, raw);
    expect(clean.objective_value).toBe(7000);
    for (const series of Object.values(clean.activities)) {
      for (const v of series) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBe(Math.round(v * 1e6) / 1e6);
      }
    }
  });

  it('shadow price of a binding cash floor is the profit of one more unit of cash', async () => {
    const graph = {
      horizon: { periods: 1 },
      resources: [{ id: 'cash', type: 'accumulating' as const, initial_value: 100, min_bound: 0 }],
      activities: [
        { id: 'buy', upper_bound: 20, objective_coeff: 3, resource_impacts: [{ resource_id: 'cash', per_unit: -10 }] },
      ],
    };
    const res = await compileAndSolve(graph);
    const refined = await refineBottlenecksWithShadowPrices(graph, res, analyzeBottlenecks(graph, res));
    const cash = refined.shadowPrices.find((s) => s.id === 'cash');
    expect(cash?.shadow_price).toBeCloseTo(0.3, 6);
  });

  it('an idle capacity at 0 is not reported as a bottleneck', async () => {
    const graph = {
      horizon: { periods: 2 },
      resources: [{ id: 'oven', type: 'instantaneous_capacity' as const, min_bound: 0, max_bound: 100 }],
      activities: [
        { id: 'bake', upper_bound: 50, objective_coeff: -1, resource_impacts: [{ resource_id: 'oven', per_unit: 1 }] },
      ],
    };
    const res = await compileAndSolve(graph);
    const primal = analyzeBottlenecks(graph, res);
    expect(primal.length).toBeGreaterThan(0);
    const refined = await refineBottlenecksWithShadowPrices(graph, res, primal);
    expect(refined.bottlenecks.filter((b) => b.id === 'oven')).toEqual([]);
  });

  it('infeasible models raise SolverStatusError and get a conflict diagnosis', async () => {
    const graph = {
      horizon: { periods: 1 },
      resources: [{ id: 'inv', type: 'accumulating' as const, initial_value: 10, min_bound: 0 }],
      activities: [
        { id: 'sell', lower_bound: 50, upper_bound: 100, objective_coeff: 1, resource_impacts: [{ resource_id: 'inv', per_unit: -1 }] },
      ],
    };
    await expect(compileAndSolve(graph)).rejects.toBeInstanceOf(SolverStatusError);
    const conflicts = await diagnoseInfeasibility(graph);
    expect(conflicts.length).toBeGreaterThan(0);
    const text = JSON.stringify(conflicts);
    expect(text).toContain('sell');
    expect(text).toContain('inv');
  });

  it('semanticIssues flags a sign-flipped sell/buy model', () => {
    const flipped = OntologyGraphSchema.parse({
      ...OLIVE_GRAPH,
      activities: [
        {
          id: 'sell_oil',
          upper_bound: 30,
          objective_coeff: 200,
          resource_impacts: [
            { resource_id: 'cash_egp', per_unit: -200 },
            { resource_id: 'olive_oil_inventory', per_unit: 1 },
          ],
        },
      ],
    });
    const issues = semanticIssues(flipped);
    expect(issues.some((i) => i.includes('sell_oil'))).toBe(true);
    expect(semanticIssues(OntologyGraphSchema.parse(OLIVE_GRAPH))).toEqual([]);
  });

  it('ids with markup or quotes are rejected', () => {
    expect(() =>
      OntologyGraphSchema.parse({
        horizon: { periods: 1 },
        activities: [{ id: "sell'<img/src=x/onerror=alert(1)>", upper_bound: 1 }],
      }),
    ).toThrow();
  });

  it('LLM mutations without "patch" or with invented types are repaired', () => {
    const graph = OntologyGraphSchema.parse(OLIVE_GRAPH);
    const fixed = normalizeLlmMutations(
      [
        { type: 'update_resource', id: 'daily_delivery_capacity', max_bound: 50 },
        { type: 'update_resource_bound', id: 'cash_egp', patch: { initial_value: 6000 } },
      ],
      graph,
    ) as Array<Record<string, unknown>>;
    expect(fixed[0]).toEqual({ type: 'update_resource', id: 'daily_delivery_capacity', patch: { max_bound: 50 } });
    expect(fixed[1].type).toBe('update_resource');
    const next = applyMutations(graph, fixed as never);
    expect(next.resources.find((r) => r.id === 'daily_delivery_capacity')?.max_bound).toBe(50);
  });
});
