import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  explainRunResults,
  translateIntentToMutations,
  type LLMProvider,
} from '../src/ai-bridge.js';
import { analyzeBottlenecks } from '../src/analyzer.js';
import { auditSolution } from '../src/auditor.js';
import { compileAndSolve } from '../src/compiler.js';
import { generateProposalsFromRun } from '../src/queue.js';
import { InMemoryDecisionRepository } from '../src/repository.js';
import { OntologyGraphSchema, type OntologyGraphInput } from '../src/schema.js';
import { createDecisionEngineServer } from '../src/server.js';

const NIBRAS_GRAPH_INPUT: OntologyGraphInput = {
  horizon: { periods: 2, unit: 'day' },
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
      initial_value: 20,
      min_bound: 0,
      max_bound: 60,
    },
    {
      id: 'daily_delivery_slots',
      type: 'instantaneous_capacity',
      initial_value: 0,
      max_bound: 25,
    },
  ],
  activities: [
    {
      id: 'restock_sku_a',
      var_type: 'integer',
      lower_bound: 0,
      upper_bound: 50,
      min_batch_if_active: 5,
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
      upper_bound: 30,
      min_batch_if_active: 0,
      objective_coeff: 120,
      resource_impacts: [
        { resource_id: 'warehouse_sqm', per_unit: -1, lag: 0 },
        { resource_id: 'cash_egp', per_unit: 120, lag: 0 },
        { resource_id: 'daily_delivery_slots', per_unit: 1, lag: 0 },
      ],
    },
  ],
  coupling_constraints: [],
};

describe('Decision Engine Phase 3B — AI Guardrails & Multi-Tenant HTTP API', () => {
  const serversToClose: Array<ReturnType<typeof createDecisionEngineServer>> = [];

  afterAll(async () => {
    await Promise.all(
      serversToClose.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('(a) AI Guardrails reject invalid LLM mutations and lock explanations to exact solver facts', async () => {
    const graph = OntologyGraphSchema.parse(NIBRAS_GRAPH_INPUT);

    // 1. Malformed JSON shape from LLM
    const malformedLlm: LLMProvider = {
      completeJson: async () => [{ type: 'unknown_op', foo: 'bar' }],
      completeText: async () => '',
    };
    await expect(
      translateIntentToMutations(graph, 'Do something invalid', malformedLlm),
    ).rejects.toThrow();

    // 2. Valid schema shape, but references non-existent resource ID (dry-run applyMutations catches it)
    const brokenRefLlm: LLMProvider = {
      completeJson: async () => [
        { type: 'update_resource', id: 'non_existent_res', patch: { initial_value: 500 } },
      ],
      completeText: async () => '',
    };
    await expect(
      translateIntentToMutations(graph, 'Update missing resource', brokenRefLlm),
    ).rejects.toThrow(/not found/);

    // 3. Deterministic fact-locked explanation
    const solveResult = await compileAndSolve(graph);
    auditSolution(graph, solveResult);
    const bottlenecks = analyzeBottlenecks(graph, solveResult);
    const proposals = generateProposalsFromRun('nibras', graph, solveResult, bottlenecks, {
      runId: 'run_guardrail_test',
      createdAt: '2026-11-28T00:00:00Z',
    });

    const explanation = await explainRunResults(graph, solveResult, bottlenecks, proposals);
    expect(explanation).toContain(`Objective Value: ${solveResult.objective_value}`);
    expect(explanation).toContain('sell_sku_a');
    expect(explanation).toContain(`Proposals (${proposals.length})`);
  });

  it('(b) Full multi-tenant HTTP lifecycle: register, mutate v2, solve, what-if, list, and approve', async () => {
    const repo = new InMemoryDecisionRepository();
    const server = createDecisionEngineServer(repo);
    serversToClose.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Register Tenant #1 ("Nibras") with v1 graph
    const createRes = await fetch(`${baseUrl}/api/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'nibras',
        name: 'Nibras Supermarket',
        currency: 'EGP',
        graph: NIBRAS_GRAPH_INPUT,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      tenant: { id: string };
      graph: { version: number };
    };
    expect(createdJson.tenant.id).toBe('nibras');
    expect(createdJson.graph.version).toBe(1);

    // 2. GET active graph (v1)
    const getGraphRes = await fetch(`${baseUrl}/api/tenants/nibras/graph`);
    expect(getGraphRes.status).toBe(200);
    const getGraphJson = (await getGraphRes.json()) as { version: number };
    expect(getGraphJson.version).toBe(1);

    // 3. Mutate graph to v2 (increase daily_delivery_slots max_bound to 30)
    const mutateRes = await fetch(`${baseUrl}/api/tenants/nibras/mutations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [
          {
            type: 'update_resource',
            id: 'daily_delivery_slots',
            patch: { max_bound: 30 },
          },
        ],
      }),
    });
    expect(mutateRes.status).toBe(200);
    const mutateJson = (await mutateRes.json()) as { version: number };
    expect(mutateJson.version).toBe(2);

    // 4. Solve with live snapshot
    // sell_sku_a[0]=20 (initial warehouse=20), restock[0]=30, sell_sku_a[1]=30 -> obj = 50*120 - 30*50 = 4500
    const solveRes = await fetch(`${baseUrl}/api/tenants/nibras/solve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timestamp: '2026-11-28T09:00:00Z',
        resource_states: {
          cash_egp: { initial_value: 3000 },
        },
      }),
    });
    expect(solveRes.status).toBe(200);
    const solveJson = (await solveRes.json()) as {
      run: { graph_version: number; objective_value: number };
      proposals: Array<{ id: string; status: string }>;
      explanation: string;
    };
    expect(solveJson.run.graph_version).toBe(2);
    expect(solveJson.run.objective_value).toBeCloseTo(4500, 6);
    expect(solveJson.proposals.length).toBeGreaterThan(0);
    expect(solveJson.explanation).toContain('4500');

    // 5. What-If simulation (must NOT alter persisted v2 graph)
    const whatIfRes = await fetch(`${baseUrl}/api/tenants/nibras/what-if`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mutations: [
          {
            type: 'update_resource',
            id: 'warehouse_sqm',
            patch: { initial_value: 30 },
          },
        ],
      }),
    });
    expect(whatIfRes.status).toBe(200);
    const whatIfJson = (await whatIfRes.json()) as { objectiveDelta: number };
    // Adding 10 units of initial warehouse_sqm allows selling 10 more on day 0 (+1200)
    // and avoids restocking 10 units (+500) -> Wait: day 0 slots=30, day 1 slots=30, so +10 sold on day 0 (+1200) -> +500 saved?
    // Actually: baseline (warehouse=20): sell=[20,30], restock=[30,0] -> obj=4500.
    // Scenario (warehouse=30): sell=[30,30], restock=[30,0] -> obj=60*120 - 30*50 = 7200 - 1500 = 5700 -> delta = +1200!
    expect(whatIfJson.objectiveDelta).toBeCloseTo(1200, 6);

    const verifyV2Res = await fetch(`${baseUrl}/api/tenants/nibras/graph`);
    const verifyV2Json = (await verifyV2Res.json()) as {
      version: number;
      graph: { resources: Array<{ id: string; initial_value: number }> };
    };
    expect(verifyV2Json.version).toBe(2);
    expect(
      verifyV2Json.graph.resources.find((r) => r.id === 'warehouse_sqm')?.initial_value,
    ).toBe(20);

    // 6. List decisions & approve one
    const listRes = await fetch(`${baseUrl}/api/tenants/nibras/decisions?status=pending`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { decisions: Array<{ id: string }> };
    expect(listJson.decisions.length).toBe(solveJson.proposals.length);

    const targetId = listJson.decisions[0].id;
    const decideRes = await fetch(
      `${baseUrl}/api/tenants/nibras/decisions/${encodeURIComponent(targetId)}/decide`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve' }),
      },
    );
    expect(decideRes.status).toBe(200);
    const decideJson = (await decideRes.json()) as {
      decision: { status: string };
      webhook_payload: { event: string; decision_id: string };
    };
    expect(decideJson.decision.status).toBe('approved');
    expect(decideJson.webhook_payload.event).toBe('decision.approved');
    expect(decideJson.webhook_payload.decision_id).toBe(targetId);
  });
});
