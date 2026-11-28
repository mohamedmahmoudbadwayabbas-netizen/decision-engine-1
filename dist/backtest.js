import { applyStateSnapshot } from './adapter.js';
import { analyzeBottlenecks } from './analyzer.js';
import { auditSolution } from './auditor.js';
import { compileAndSolve } from './compiler.js';
import { OntologyGraphSchema } from './schema.js';
/**
 * Runs a chronological rolling-horizon backtest over historical StateSnapshots,
 * auditing every solve and aggregating profit, optional profit lift, and chronic bottlenecks.
 */
export async function runBacktest(baseGraph, snapshots, baselineObjectives) {
    const validatedBase = OntologyGraphSchema.parse(baseGraph);
    if (baselineObjectives !== undefined &&
        baselineObjectives.length !== snapshots.length) {
        throw new Error(`baselineObjectives length (${baselineObjectives.length}) must match snapshots length (${snapshots.length})`);
    }
    const steps = [];
    let totalOptimizedProfit = 0;
    let totalBaselineProfit = 0;
    const bottleneckAgg = new Map();
    for (let i = 0; i < snapshots.length; i++) {
        const snapshot = snapshots[i];
        const scenarioGraph = applyStateSnapshot(validatedBase, snapshot);
        const solution = await compileAndSolve(scenarioGraph);
        auditSolution(scenarioGraph, solution);
        const bottlenecks = analyzeBottlenecks(scenarioGraph, solution);
        totalOptimizedProfit += solution.objective_value;
        for (const b of bottlenecks) {
            const aggKey = `${b.kind}:${b.id}`;
            const existing = bottleneckAgg.get(aggKey);
            if (existing) {
                existing.occurrences += 1;
                if (b.is_soft_violation)
                    existing.soft_violations += 1;
            }
            else {
                bottleneckAgg.set(aggKey, {
                    kind: b.kind,
                    id: b.id,
                    occurrences: 1,
                    soft_violations: b.is_soft_violation ? 1 : 0,
                });
            }
        }
        const step = {
            tenant_id: snapshot.tenant_id,
            timestamp: snapshot.timestamp,
            objective_value: solution.objective_value,
            solution,
            bottlenecks,
        };
        if (baselineObjectives !== undefined) {
            const baselineObj = baselineObjectives[i];
            totalBaselineProfit += baselineObj;
            step.baseline_objective = baselineObj;
            step.profit_lift = solution.objective_value - baselineObj;
        }
        steps.push(step);
    }
    const chronicBottlenecks = Array.from(bottleneckAgg.values()).sort((a, b) => b.occurrences - a.occurrences || a.id.localeCompare(b.id));
    return {
        steps,
        total_optimized_profit: totalOptimizedProfit,
        ...(baselineObjectives !== undefined
            ? {
                total_baseline_profit: totalBaselineProfit,
                total_profit_lift: totalOptimizedProfit - totalBaselineProfit,
            }
            : {}),
        chronic_bottlenecks: chronicBottlenecks,
    };
}
