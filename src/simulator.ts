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
