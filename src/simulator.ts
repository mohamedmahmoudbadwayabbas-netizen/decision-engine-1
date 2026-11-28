import { analyzeBottlenecks, type Bottleneck } from './analyzer.js';
import { auditSolution } from './auditor.js';
import { cleanSolveResult, compileAndSolve, type SolveResult } from './compiler.js';
import { applyMutations, type GraphMutation } from './mutator.js';
import {
  OntologyGraphSchema,
  type OntologyGraph,
  type OntologyGraphInput,
} from './schema.js';

export interface ScenarioSnapshot {
  graph: OntologyGraph;
  solution: SolveResult;
  bottlenecks: Bottleneck[];
}

export interface SimulationResult {
  baseline: ScenarioSnapshot;
  scenario: ScenarioSnapshot;
  objectiveDelta: number;
  activityDeltas: Record<string, number[]>;
  resolvedBottlenecks: Bottleneck[];
  newBottlenecks: Bottleneck[];
}

/**
 * Deep-clones `baseGraph`, applies `mutations`, compiles, solves, audits, and analyzes
 * bottlenecks on both baseline and scenario, returning a structured diff.
 */
export async function simulateWhatIf(
  baseGraph: OntologyGraphInput,
  mutations: GraphMutation[],
): Promise<SimulationResult> {
  const baselineGraph = OntologyGraphSchema.parse(structuredClone(baseGraph));
  const scenarioGraph = applyMutations(structuredClone(baselineGraph), mutations);

  const rawBaseline = await compileAndSolve(baselineGraph);
  auditSolution(baselineGraph, rawBaseline);
  const baselineSolution = cleanSolveResult(baselineGraph, rawBaseline);
  const baselineBottlenecks = analyzeBottlenecks(baselineGraph, baselineSolution);

  const rawScenario = await compileAndSolve(scenarioGraph);
  auditSolution(scenarioGraph, rawScenario);
  const scenarioSolution = cleanSolveResult(scenarioGraph, rawScenario);
  const scenarioBottlenecks = analyzeBottlenecks(scenarioGraph, scenarioSolution);

  const round6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
  const objectiveDelta = round6(
    scenarioSolution.objective_value - baselineSolution.objective_value,
  );

  const periods = baselineGraph.horizon.periods;
  const allActivityIds = new Set<string>([
    ...Object.keys(baselineSolution.activities),
    ...Object.keys(scenarioSolution.activities),
  ]);

  const activityDeltas: Record<string, number[]> = {};
  for (const actId of allActivityIds) {
    const baseSeries = baselineSolution.activities[actId] ?? new Array<number>(periods).fill(0);
    const scenSeries = scenarioSolution.activities[actId] ?? new Array<number>(periods).fill(0);
    activityDeltas[actId] = Array.from(
      { length: periods },
      (_, t) => round6((scenSeries[t] ?? 0) - (baseSeries[t] ?? 0)),
    );
  }

  const baselineKeys = new Set(baselineBottlenecks.map((b) => b.key));
  const scenarioKeys = new Set(scenarioBottlenecks.map((b) => b.key));

  const resolvedBottlenecks = baselineBottlenecks.filter((b) => !scenarioKeys.has(b.key));
  const newBottlenecks = scenarioBottlenecks.filter((b) => !baselineKeys.has(b.key));

  return {
    baseline: {
      graph: baselineGraph,
      solution: baselineSolution,
      bottlenecks: baselineBottlenecks,
    },
    scenario: {
      graph: scenarioGraph,
      solution: scenarioSolution,
      bottlenecks: scenarioBottlenecks,
    },
    objectiveDelta,
    activityDeltas,
    resolvedBottlenecks,
    newBottlenecks,
  };
}


import { z } from "zod";

export const VirtualProductSchema = z.object({
  product_id: z.string().min(1),
  name: z.string().optional(),
  initial_stock: z.number().min(0).default(0),
  unit_cost: z.number().positive(),
  unit_price: z.number().positive(),
  daily_demand_cap: z.number().int().min(1),
  max_buy_per_period: z.number().int().min(0).default(100),
  lead_time_periods: z.number().int().min(0).default(0),
  min_safety_stock: z.number().min(0).default(0),
});

export const ScenarioPatchSchema = z.object({
  scenario_title: z.string().min(1).default("سيناريو محاكاة"),
  assumptions_summary: z.string().optional(),
  modifications: z.array(
    z.discriminatedUnion("target", [
      z.object({
        target: z.literal("add_virtual_product"),
        product: VirtualProductSchema,
      }),
      z.object({
        target: z.literal("resource_bound"),
        resource_id: z.string().min(1),
        new_initial_value: z.number().optional(),
        new_max_bound: z.number().optional(),
        new_min_bound: z.number().optional(),
      }),
      z.object({
        target: z.literal("activity_limit"),
        activity_id: z.string().min(1),
        new_upper_bound: z.number().optional(),
        new_lower_bound: z.number().optional(),
      }),
      z.object({
        target: z.literal("objective_multiplier"),
        activity_prefix: z.string().min(1),
        multiplier: z.number().positive(),
      }),
    ]),
  ),
});

export type ScenarioPatch = z.infer<typeof ScenarioPatchSchema>;

export interface ActivityDelta {
  activity_id: string;
  baseline_total_qty: number;
  simulated_total_qty: number;
  delta_qty: number;
  unit_objective_coeff: number;
  profit_impact: number;
}

export interface WhatIfSimulationResult {
  scenario_title: string;
  assumptions_summary?: string;
  status: "optimal" | "infeasible";
  baseline_profit: number;
  simulated_profit: number;
  profit_delta: number;
  profit_delta_percent: number;
  changed_activities: ActivityDelta[];
  conflicts?: unknown[];
  simulated_graph_summary: {
    resources_count: number;
    activities_count: number;
  };
}

export function applyPatchToGraph(
  baselineGraph: OntologyGraph,
  patch: ScenarioPatch,
): OntologyGraph {
  const simGraph: OntologyGraph = structuredClone(baselineGraph);
  const hasResource = (id: string) => simGraph.resources.some((r) => r.id === id);

  for (const mod of patch.modifications) {
    if (mod.target === "add_virtual_product") {
      const p = mod.product;
      const invId = `inv_${p.product_id}`;

      const warehouseRes = simGraph.resources.find((r) => r.id === "warehouse_units");
      if (warehouseRes && p.initial_stock > 0) {
        warehouseRes.initial_value += p.initial_stock;
      }

      simGraph.resources.push({
        id: invId,
        type: "accumulating",
        initial_value: p.initial_stock,
        min_bound: p.min_safety_stock,
      });

      const buyImpacts: Array<{ resource_id: string; per_unit: number; lag: number }> = [
        { resource_id: invId, per_unit: 1, lag: p.lead_time_periods },
      ];
      if (hasResource("cash_egp")) {
        buyImpacts.unshift({ resource_id: "cash_egp", per_unit: -p.unit_cost, lag: 0 });
      }
      if (hasResource("warehouse_units")) {
        buyImpacts.push({ resource_id: "warehouse_units", per_unit: 1, lag: p.lead_time_periods });
      }

      simGraph.activities.push({
        id: `buy_${p.product_id}`,
        var_type: "integer",
        lower_bound: 0,
        upper_bound: p.max_buy_per_period,
        min_batch_if_active: 0,
        objective_coeff: -p.unit_cost,
        resource_impacts: buyImpacts,
      });

      const sellImpacts: Array<{ resource_id: string; per_unit: number; lag: number }> = [
        { resource_id: invId, per_unit: -1, lag: 0 },
      ];
      if (hasResource("warehouse_units")) {
        sellImpacts.push({ resource_id: "warehouse_units", per_unit: -1, lag: 0 });
      }
      if (hasResource("cash_egp")) {
        sellImpacts.push({ resource_id: "cash_egp", per_unit: p.unit_price, lag: 0 });
      }
      if (hasResource("daily_delivery_capacity")) {
        sellImpacts.push({ resource_id: "daily_delivery_capacity", per_unit: 1, lag: 0 });
      }

      simGraph.activities.push({
        id: `sell_${p.product_id}`,
        var_type: "integer",
        lower_bound: 0,
        upper_bound: p.daily_demand_cap,
        min_batch_if_active: 0,
        objective_coeff: p.unit_price,
        resource_impacts: sellImpacts,
      });
    } else if (mod.target === "resource_bound") {
      const res = simGraph.resources.find((r) => r.id === mod.resource_id);
      if (!res) continue;
      if (mod.new_initial_value !== undefined) res.initial_value = mod.new_initial_value;
      if (mod.new_max_bound !== undefined) res.max_bound = mod.new_max_bound;
      if (mod.new_min_bound !== undefined) res.min_bound = mod.new_min_bound;
    } else if (mod.target === "activity_limit") {
      const act = simGraph.activities.find((a) => a.id === mod.activity_id);
      if (!act) continue;
      if (mod.new_upper_bound !== undefined) act.upper_bound = mod.new_upper_bound;
      if (mod.new_lower_bound !== undefined) act.lower_bound = mod.new_lower_bound;
    } else if (mod.target === "objective_multiplier") {
      for (const act of simGraph.activities) {
        if (act.id.startsWith(mod.activity_prefix)) {
          act.objective_coeff = Number((act.objective_coeff * mod.multiplier).toFixed(4));
        }
      }
    }
  }

  return simGraph;
}

export async function runWhatIfSimulation(
  baselineGraph: OntologyGraph,
  baselineSolution: { objective_value: number; activities: Record<string, number[]> },
  patch: ScenarioPatch,
  solveFn: (graph: OntologyGraph) => Promise<any>,
): Promise<WhatIfSimulationResult> {
  const simGraph = applyPatchToGraph(baselineGraph, patch);
  const simResult = await solveFn(simGraph);

  if (simResult.status !== "optimal") {
    return {
      scenario_title: patch.scenario_title,
      assumptions_summary: patch.assumptions_summary,
      status: "infeasible",
      baseline_profit: baselineSolution.objective_value,
      simulated_profit: 0,
      profit_delta: -baselineSolution.objective_value,
      profit_delta_percent: -100,
      changed_activities: [],
      conflicts: simResult.conflicts ?? [],
      simulated_graph_summary: {
        resources_count: simGraph.resources.length,
        activities_count: simGraph.activities.length,
      },
    };
  }

  const allActivityIds = new Set([
    ...Object.keys(baselineSolution.activities ?? {}),
    ...Object.keys(simResult.activities ?? {}),
  ]);

  const changed_activities: ActivityDelta[] = [];
  for (const actId of allActivityIds) {
    const baseSeries = baselineSolution.activities?.[actId] ?? [];
    const simSeries = (simResult.activities?.[actId] as number[]) ?? [];
    const baseTotal = baseSeries.reduce((sum, v) => sum + v, 0);
    const simTotal = simSeries.reduce((sum, v) => sum + v, 0);
    const deltaQty = simTotal - baseTotal;

    if (deltaQty !== 0) {
      const actDef = simGraph.activities.find((a) => a.id === actId);
      const coeff = actDef?.objective_coeff ?? 0;
      changed_activities.push({
        activity_id: actId,
        baseline_total_qty: baseTotal,
        simulated_total_qty: simTotal,
        delta_qty: deltaQty,
        unit_objective_coeff: coeff,
        profit_impact: Number((deltaQty * coeff).toFixed(2)),
      });
    }
  }

  const profitDelta = Number((simResult.objective_value - baselineSolution.objective_value).toFixed(2));
  const profitDeltaPercent =
    baselineSolution.objective_value !== 0
      ? Number(((profitDelta / Math.abs(baselineSolution.objective_value)) * 100).toFixed(2))
      : 0;

  return {
    scenario_title: patch.scenario_title,
    assumptions_summary: patch.assumptions_summary,
    status: "optimal",
    baseline_profit: baselineSolution.objective_value,
    simulated_profit: simResult.objective_value,
    profit_delta: profitDelta,
    profit_delta_percent: profitDeltaPercent,
    changed_activities,
    simulated_graph_summary: {
      resources_count: simGraph.resources.length,
      activities_count: simGraph.activities.length,
    },
  };
}
