import { OntologyGraphSchema, normalizeOntologyGraph, periodLowerBound, periodUpperBound, } from './schema.js';
/**
 * Independent pure-arithmetic Post-Solve Auditor.
 * Does NOT import @bubblyworld/highs-ts.
 * Verifies all variable bounds, integrality, batch rules, resource balances,
 * resource bounds (including hard_min_bound, hard_max_bound, max_slack),
 * coupling constraints (including max_slack), excluded_periods, slack non-negativity,
 * and objective value within `tolerance` (default 1e-6), throwing an explicit Error on any violation.
 */
export function auditSolution(graphInput, result, tolerance = 1e-6) {
    const graph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
    const periods = graph.horizon.periods;
    if (result.status !== 'optimal') {
        throw new Error(`Audit failed: solution status is "${result.status}", expected "optimal"`);
    }
    let expectedObjective = 0;
    // 1. Verify activity variables, bounds, integrality, min_batch_if_active, and excluded_periods
    for (const act of graph.activities) {
        const series = result.activities[act.id];
        if (!series || series.length !== periods) {
            throw new Error(`Audit failed: missing or mismatched period series for activity "${act.id}"`);
        }
        for (let t = 0; t < periods; t++) {
            const x = series[t];
            if (!Number.isFinite(x)) {
                throw new Error(`Audit failed: activity "${act.id}" at t=${t} is not finite (${x})`);
            }
            const lb = periodLowerBound(act, t);
            const ub = periodUpperBound(act, t);
            if (x < lb - tolerance || x > ub + tolerance) {
                throw new Error(`Audit failed: activity "${act.id}" at t=${t} value ${x} violates bounds [${lb}, ${ub}]`);
            }
            if (act.excluded_periods?.includes(t) && Math.abs(x) > tolerance) {
                throw new Error(`Audit failed: activity "${act.id}" is excluded at t=${t} but has value ${x}`);
            }
            if (act.var_type === 'integer' || act.var_type === 'binary') {
                if (Math.abs(x - Math.round(x)) > tolerance) {
                    throw new Error(`Audit failed: ${act.var_type} activity "${act.id}" at t=${t} value ${x} is not integer`);
                }
            }
            if (act.min_batch_if_active > 0) {
                const indSeries = result.activity_indicators[act.id];
                if (!indSeries || indSeries.length !== periods) {
                    throw new Error(`Audit failed: missing indicator series for batch activity "${act.id}"`);
                }
                const y = indSeries[t];
                if (!Number.isFinite(y) || y < -tolerance || y > 1 + tolerance) {
                    throw new Error(`Audit failed: indicator for "${act.id}" at t=${t} value ${y} out of [0, 1]`);
                }
                if (Math.abs(y - Math.round(y)) > tolerance) {
                    throw new Error(`Audit failed: indicator for "${act.id}" at t=${t} value ${y} is not binary`);
                }
                if (x > Math.max(ub, 0) * y + tolerance) {
                    throw new Error(`Audit failed: batch upper link violated for "${act.id}" at t=${t}: x=${x} > ${ub} * y=${y}`);
                }
                if (x < act.min_batch_if_active * y - tolerance) {
                    throw new Error(`Audit failed: batch lower link violated for "${act.id}" at t=${t}: x=${x} < ${act.min_batch_if_active} * y=${y}`);
                }
            }
            expectedObjective += act.objective_coeff * x;
        }
    }
    // 2. Verify resource balances, bounds (including hard bounds and max_slack), and resource slacks
    for (const res of graph.resources) {
        const resSeries = result.resources[res.id];
        if (!resSeries || resSeries.length !== periods) {
            throw new Error(`Audit failed: missing or mismatched period series for resource "${res.id}"`);
        }
        let prevRes = res.initial_value;
        for (let t = 0; t < periods; t++) {
            let flow = 0;
            for (const act of graph.activities) {
                for (const impact of act.resource_impacts) {
                    if (impact.resource_id === res.id) {
                        const sourcePeriod = t - impact.lag;
                        if (sourcePeriod >= 0) {
                            flow += impact.per_unit * result.activities[act.id][sourcePeriod];
                        }
                    }
                }
            }
            const expectedRes = res.type === 'accumulating' ? prevRes + flow : flow;
            const reportedRes = resSeries[t];
            if (!Number.isFinite(reportedRes)) {
                throw new Error(`Audit failed: resource "${res.id}" at t=${t} is not finite (${reportedRes})`);
            }
            if (Math.abs(reportedRes - expectedRes) > tolerance) {
                throw new Error(`Audit failed: resource "${res.id}" balance mismatch at t=${t}: reported=${reportedRes}, expected=${expectedRes}`);
            }
            prevRes = expectedRes;
            if (res.holding_cost !== undefined && res.type === 'accumulating') {
                expectedObjective -= res.holding_cost * expectedRes;
            }
            if (res.min_bound !== undefined) {
                if (res.soft_penalty !== undefined) {
                    const sMin = result.slacks.resource_min[res.id]?.[t];
                    if (sMin === undefined || !Number.isFinite(sMin) || sMin < -tolerance) {
                        throw new Error(`Audit failed: invalid min slack for resource "${res.id}" at t=${t}: ${sMin}`);
                    }
                    if (res.max_slack !== undefined && sMin > res.max_slack + tolerance) {
                        throw new Error(`Audit failed: min slack for resource "${res.id}" at t=${t} (${sMin}) exceeds max_slack (${res.max_slack})`);
                    }
                    if (expectedRes + sMin < res.min_bound - tolerance) {
                        throw new Error(`Audit failed: resource "${res.id}" soft min_bound violated at t=${t}: ${expectedRes} + ${sMin} < ${res.min_bound}`);
                    }
                    expectedObjective -= res.soft_penalty * sMin;
                }
                else if (expectedRes < res.min_bound - tolerance) {
                    throw new Error(`Audit failed: resource "${res.id}" hard min_bound violated at t=${t}: ${expectedRes} < ${res.min_bound}`);
                }
            }
            if (res.max_bound !== undefined) {
                if (res.soft_penalty !== undefined) {
                    const sMax = result.slacks.resource_max[res.id]?.[t];
                    if (sMax === undefined || !Number.isFinite(sMax) || sMax < -tolerance) {
                        throw new Error(`Audit failed: invalid max slack for resource "${res.id}" at t=${t}: ${sMax}`);
                    }
                    if (res.max_slack !== undefined && sMax > res.max_slack + tolerance) {
                        throw new Error(`Audit failed: max slack for resource "${res.id}" at t=${t} (${sMax}) exceeds max_slack (${res.max_slack})`);
                    }
                    if (expectedRes - sMax > res.max_bound + tolerance) {
                        throw new Error(`Audit failed: resource "${res.id}" soft max_bound violated at t=${t}: ${expectedRes} - ${sMax} > ${res.max_bound}`);
                    }
                    expectedObjective -= res.soft_penalty * sMax;
                }
                else if (expectedRes > res.max_bound + tolerance) {
                    throw new Error(`Audit failed: resource "${res.id}" hard max_bound violated at t=${t}: ${expectedRes} > ${res.max_bound}`);
                }
            }
            if (res.hard_min_bound !== undefined && expectedRes < res.hard_min_bound - tolerance) {
                throw new Error(`Audit failed: resource "${res.id}" hard_min_bound violated at t=${t}: ${expectedRes} < ${res.hard_min_bound}`);
            }
            if (res.hard_max_bound !== undefined && expectedRes > res.hard_max_bound + tolerance) {
                throw new Error(`Audit failed: resource "${res.id}" hard_max_bound violated at t=${t}: ${expectedRes} > ${res.hard_max_bound}`);
            }
        }
    }
    // 3. Verify coupling constraints and their slacks (including max_slack)
    for (const cc of graph.coupling_constraints) {
        for (let t = 0; t < periods; t++) {
            let lhs = 0;
            for (const term of cc.terms) {
                const sourcePeriod = t - term.lag;
                if (sourcePeriod >= 0) {
                    lhs += term.coeff * result.activities[term.activity_id][sourcePeriod];
                }
            }
            if (cc.soft_penalty !== undefined) {
                const slackInfo = result.slacks.coupling[cc.id];
                if (!slackInfo) {
                    throw new Error(`Audit failed: missing slack record for soft coupling constraint "${cc.id}"`);
                }
                const pos = slackInfo.pos[t];
                const neg = slackInfo.neg[t];
                if (!Number.isFinite(pos) ||
                    !Number.isFinite(neg) ||
                    pos < -tolerance ||
                    neg < -tolerance) {
                    throw new Error(`Audit failed: invalid coupling slack for "${cc.id}" at t=${t}: pos=${pos}, neg=${neg}`);
                }
                if (cc.max_slack !== undefined && pos + neg > cc.max_slack + tolerance) {
                    throw new Error(`Audit failed: coupling slack for "${cc.id}" at t=${t} (${pos + neg}) exceeds max_slack (${cc.max_slack})`);
                }
                if (cc.operator === 'leq') {
                    if (lhs - neg > cc.rhs + tolerance) {
                        throw new Error(`Audit failed: soft coupling "${cc.id}" (leq) violated at t=${t}: ${lhs} - ${neg} > ${cc.rhs}`);
                    }
                    expectedObjective -= cc.soft_penalty * neg;
                }
                else if (cc.operator === 'geq') {
                    if (lhs + pos < cc.rhs - tolerance) {
                        throw new Error(`Audit failed: soft coupling "${cc.id}" (geq) violated at t=${t}: ${lhs} + ${pos} < ${cc.rhs}`);
                    }
                    expectedObjective -= cc.soft_penalty * pos;
                }
                else {
                    if (Math.abs(lhs + pos - neg - cc.rhs) > tolerance) {
                        throw new Error(`Audit failed: soft coupling "${cc.id}" (eq) violated at t=${t}: ${lhs} + ${pos} - ${neg} != ${cc.rhs}`);
                    }
                    expectedObjective -= cc.soft_penalty * (pos + neg);
                }
            }
            else {
                if (cc.operator === 'leq' && lhs > cc.rhs + tolerance) {
                    throw new Error(`Audit failed: hard coupling "${cc.id}" (leq) violated at t=${t}: ${lhs} > ${cc.rhs}`);
                }
                else if (cc.operator === 'geq' && lhs < cc.rhs - tolerance) {
                    throw new Error(`Audit failed: hard coupling "${cc.id}" (geq) violated at t=${t}: ${lhs} < ${cc.rhs}`);
                }
                else if (cc.operator === 'eq' && Math.abs(lhs - cc.rhs) > tolerance) {
                    throw new Error(`Audit failed: hard coupling "${cc.id}" (eq) violated at t=${t}: ${lhs} != ${cc.rhs}`);
                }
            }
        }
    }
    // 4. Verify objective value
    if (Math.abs(result.objective_value - expectedObjective) > tolerance) {
        throw new Error(`Audit failed: objective mismatch: reported=${result.objective_value}, expected=${expectedObjective}`);
    }
}
