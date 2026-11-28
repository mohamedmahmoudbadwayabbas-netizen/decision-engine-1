import { OntologyGraphSchema, } from './schema.js';
/**
 * Detects binding constraints and bottlenecks purely from primal solved values
 * and slack variables (no LP duals or shadow prices).
 */
export function analyzeBottlenecks(graphInput, result, tolerance = 1e-6) {
    const graph = OntologyGraphSchema.parse(graphInput);
    const periods = graph.horizon.periods;
    const bottlenecks = [];
    for (const res of graph.resources) {
        const series = result.resources[res.id] ?? [];
        for (let t = 0; t < periods; t++) {
            const val = series[t] ?? 0;
            if (res.min_bound !== undefined) {
                const slack = res.soft_penalty !== undefined
                    ? (result.slacks.resource_min[res.id]?.[t] ?? 0)
                    : 0;
                const isSoftViolation = slack > tolerance;
                if (isSoftViolation || Math.abs(val - res.min_bound) <= tolerance) {
                    bottlenecks.push({
                        kind: 'resource_min',
                        id: res.id,
                        period: t,
                        value: val,
                        bound: res.min_bound,
                        slack,
                        is_soft_violation: isSoftViolation,
                        key: `resource_min:${res.id}:${t}`,
                    });
                }
            }
            if (res.max_bound !== undefined) {
                const slack = res.soft_penalty !== undefined
                    ? (result.slacks.resource_max[res.id]?.[t] ?? 0)
                    : 0;
                const isSoftViolation = slack > tolerance;
                if (isSoftViolation || Math.abs(val - res.max_bound) <= tolerance) {
                    bottlenecks.push({
                        kind: 'resource_max',
                        id: res.id,
                        period: t,
                        value: val,
                        bound: res.max_bound,
                        slack,
                        is_soft_violation: isSoftViolation,
                        key: `resource_max:${res.id}:${t}`,
                    });
                }
            }
        }
    }
    for (const cc of graph.coupling_constraints) {
        for (let t = 0; t < periods; t++) {
            let lhs = 0;
            for (const term of cc.terms) {
                const sourcePeriod = t - term.lag;
                if (sourcePeriod >= 0) {
                    lhs += term.coeff * (result.activities[term.activity_id]?.[sourcePeriod] ?? 0);
                }
            }
            if (cc.operator === 'leq') {
                const slack = cc.soft_penalty !== undefined
                    ? (result.slacks.coupling[cc.id]?.neg?.[t] ?? 0)
                    : 0;
                const isSoftViolation = slack > tolerance;
                if (isSoftViolation || Math.abs(lhs - cc.rhs) <= tolerance) {
                    bottlenecks.push({
                        kind: 'coupling_leq',
                        id: cc.id,
                        period: t,
                        value: lhs,
                        bound: cc.rhs,
                        slack,
                        is_soft_violation: isSoftViolation,
                        key: `coupling_leq:${cc.id}:${t}`,
                    });
                }
            }
            else if (cc.operator === 'geq') {
                const slack = cc.soft_penalty !== undefined
                    ? (result.slacks.coupling[cc.id]?.pos?.[t] ?? 0)
                    : 0;
                const isSoftViolation = slack > tolerance;
                if (isSoftViolation || Math.abs(lhs - cc.rhs) <= tolerance) {
                    bottlenecks.push({
                        kind: 'coupling_geq',
                        id: cc.id,
                        period: t,
                        value: lhs,
                        bound: cc.rhs,
                        slack,
                        is_soft_violation: isSoftViolation,
                        key: `coupling_geq:${cc.id}:${t}`,
                    });
                }
            }
            else {
                const pos = cc.soft_penalty !== undefined
                    ? (result.slacks.coupling[cc.id]?.pos?.[t] ?? 0)
                    : 0;
                const neg = cc.soft_penalty !== undefined
                    ? (result.slacks.coupling[cc.id]?.neg?.[t] ?? 0)
                    : 0;
                const slack = pos + neg;
                const isSoftViolation = slack > tolerance;
                if (isSoftViolation || Math.abs(lhs - cc.rhs) <= tolerance) {
                    bottlenecks.push({
                        kind: 'coupling_eq',
                        id: cc.id,
                        period: t,
                        value: lhs,
                        bound: cc.rhs,
                        slack,
                        is_soft_violation: isSoftViolation,
                        key: `coupling_eq:${cc.id}:${t}`,
                    });
                }
            }
        }
    }
    return bottlenecks;
}
