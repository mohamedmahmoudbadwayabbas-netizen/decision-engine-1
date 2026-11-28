import { Model, sum } from '@bubblyworld/highs-ts';
import { OntologyGraphSchema, normalizeOntologyGraph, } from './schema.js';
function combineSum(terms) {
    if (terms.length === 0)
        return null;
    if (terms.length === 1)
        return terms[0];
    return sum(...terms);
}
/**
 * Compiles an OntologyGraph into a deterministic MILP using @bubblyworld/highs-ts
 * and solves it to optimality.
 */
export async function compileAndSolve(graphInput) {
    const graph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
    const periods = graph.horizon.periods;
    const model = new Model();
    const activityVars = {};
    const indicatorVars = {};
    const resourceVars = {};
    const resMinSlackVars = {};
    const resMaxSlackVars = {};
    const couplingPosSlackVars = {};
    const couplingNegSlackVars = {};
    const objTerms = [];
    // 1. Create activity decision variables (and optional min_batch_if_active indicators)
    for (const act of graph.activities) {
        activityVars[act.id] = [];
        if (act.min_batch_if_active > 0) {
            indicatorVars[act.id] = [];
        }
        for (let t = 0; t < periods; t++) {
            const varName = `act_${act.id}_${t}`;
            let x;
            if (act.var_type === 'binary') {
                x = model.boolVar(varName);
                if (act.lower_bound > 0) {
                    model.addConstraint(x.geq(act.lower_bound), `act_lb_${act.id}_${t}`);
                }
                if (act.upper_bound < 1) {
                    model.addConstraint(x.leq(act.upper_bound), `act_ub_${act.id}_${t}`);
                }
            }
            else if (act.var_type === 'integer') {
                x = model.intVar(act.lower_bound, act.upper_bound, varName);
            }
            else {
                x = model.numVar(act.lower_bound, act.upper_bound, varName);
            }
            activityVars[act.id].push(x);
            if (act.excluded_periods?.includes(t)) {
                model.addConstraint(x.eq(0), `act_excl_${act.id}_${t}`);
            }
            if (act.objective_coeff !== 0) {
                objTerms.push(x.times(act.objective_coeff));
            }
            if (act.min_batch_if_active > 0) {
                const y = model.boolVar(`ind_${act.id}_${t}`);
                indicatorVars[act.id].push(y);
                model.addConstraint(x.minus(y.times(act.upper_bound)).leq(0), `batch_max_${act.id}_${t}`);
                model.addConstraint(x.minus(y.times(act.min_batch_if_active)).geq(0), `batch_min_${act.id}_${t}`);
            }
        }
    }
    // 2. Create resource state variables, balance constraints, and bound constraints
    for (const res of graph.resources) {
        resourceVars[res.id] = [];
        if (res.soft_penalty !== undefined) {
            if (res.min_bound !== undefined)
                resMinSlackVars[res.id] = [];
            if (res.max_bound !== undefined)
                resMaxSlackVars[res.id] = [];
        }
        for (let t = 0; t < periods; t++) {
            const rVar = model.numVar(-Infinity, Infinity, `res_${res.id}_${t}`);
            resourceVars[res.id].push(rVar);
            const flowTerms = [];
            for (const act of graph.activities) {
                for (const impact of act.resource_impacts) {
                    if (impact.resource_id === res.id && impact.per_unit !== 0) {
                        const sourcePeriod = t - impact.lag;
                        if (sourcePeriod >= 0) {
                            flowTerms.push(activityVars[act.id][sourcePeriod].times(impact.per_unit));
                        }
                    }
                }
            }
            const flowExpr = combineSum(flowTerms);
            if (res.type === 'accumulating') {
                if (t === 0) {
                    const lhs = flowExpr ? rVar.minus(flowExpr) : rVar.times(1);
                    model.addConstraint(lhs.eq(res.initial_value), `bal_${res.id}_${t}`);
                }
                else {
                    const prevR = resourceVars[res.id][t - 1];
                    const base = rVar.minus(prevR);
                    const lhs = flowExpr ? base.minus(flowExpr) : base;
                    model.addConstraint(lhs.eq(0), `bal_${res.id}_${t}`);
                }
            }
            else {
                // instantaneous_capacity: does not carry over from t - 1
                const lhs = flowExpr ? rVar.minus(flowExpr) : rVar.times(1);
                model.addConstraint(lhs.eq(0), `bal_${res.id}_${t}`);
            }
            if (res.min_bound !== undefined) {
                if (res.soft_penalty !== undefined) {
                    const slackMin = model.numVar(0, res.max_slack ?? Infinity, `slack_res_min_${res.id}_${t}`);
                    resMinSlackVars[res.id].push(slackMin);
                    model.addConstraint(rVar.plus(slackMin).geq(res.min_bound), `res_min_${res.id}_${t}`);
                    objTerms.push(slackMin.times(-res.soft_penalty));
                }
                else {
                    model.addConstraint(rVar.geq(res.min_bound), `res_min_${res.id}_${t}`);
                }
            }
            if (res.max_bound !== undefined) {
                if (res.soft_penalty !== undefined) {
                    const slackMax = model.numVar(0, res.max_slack ?? Infinity, `slack_res_max_${res.id}_${t}`);
                    resMaxSlackVars[res.id].push(slackMax);
                    model.addConstraint(rVar.minus(slackMax).leq(res.max_bound), `res_max_${res.id}_${t}`);
                    objTerms.push(slackMax.times(-res.soft_penalty));
                }
                else {
                    model.addConstraint(rVar.leq(res.max_bound), `res_max_${res.id}_${t}`);
                }
            }
            if (res.hard_min_bound !== undefined) {
                model.addConstraint(rVar.geq(res.hard_min_bound), `res_hard_min_${res.id}_${t}`);
            }
            if (res.hard_max_bound !== undefined) {
                model.addConstraint(rVar.leq(res.hard_max_bound), `res_hard_max_${res.id}_${t}`);
            }
        }
    }
    // 3. Create coupling constraints across all periods 0 ... periods - 1
    for (const cc of graph.coupling_constraints) {
        if (cc.soft_penalty !== undefined) {
            if (cc.operator === 'geq' || cc.operator === 'eq') {
                couplingPosSlackVars[cc.id] = [];
            }
            if (cc.operator === 'leq' || cc.operator === 'eq') {
                couplingNegSlackVars[cc.id] = [];
            }
        }
        for (let t = 0; t < periods; t++) {
            const lhsTerms = [];
            for (const term of cc.terms) {
                if (term.coeff !== 0) {
                    const sourcePeriod = t - term.lag;
                    if (sourcePeriod >= 0) {
                        lhsTerms.push(activityVars[term.activity_id][sourcePeriod].times(term.coeff));
                    }
                }
            }
            // If no terms are active in period t (e.g., all lagged past t=0), represent 0 via dummy or skip?
            // To enforce 0 op rhs consistently even when all terms are lagged, use a 0-weighted expression if needed.
            let lhsExpr = combineSum(lhsTerms);
            if (!lhsExpr) {
                lhsExpr = activityVars[graph.activities[0].id][0].times(0);
            }
            if (cc.soft_penalty !== undefined) {
                const slackUb = cc.max_slack ?? Infinity;
                if (cc.operator === 'leq') {
                    const slack = model.numVar(0, slackUb, `slack_cc_neg_${cc.id}_${t}`);
                    couplingNegSlackVars[cc.id].push(slack);
                    model.addConstraint(lhsExpr.minus(slack).leq(cc.rhs), `cc_${cc.id}_${t}`);
                    objTerms.push(slack.times(-cc.soft_penalty));
                }
                else if (cc.operator === 'geq') {
                    const slack = model.numVar(0, slackUb, `slack_cc_pos_${cc.id}_${t}`);
                    couplingPosSlackVars[cc.id].push(slack);
                    model.addConstraint(lhsExpr.plus(slack).geq(cc.rhs), `cc_${cc.id}_${t}`);
                    objTerms.push(slack.times(-cc.soft_penalty));
                }
                else {
                    const slackPos = model.numVar(0, slackUb, `slack_cc_pos_${cc.id}_${t}`);
                    const slackNeg = model.numVar(0, slackUb, `slack_cc_neg_${cc.id}_${t}`);
                    couplingPosSlackVars[cc.id].push(slackPos);
                    couplingNegSlackVars[cc.id].push(slackNeg);
                    model.addConstraint(lhsExpr.plus(slackPos).minus(slackNeg).eq(cc.rhs), `cc_${cc.id}_${t}`);
                    objTerms.push(slackPos.times(-cc.soft_penalty));
                    objTerms.push(slackNeg.times(-cc.soft_penalty));
                }
            }
            else {
                if (cc.operator === 'leq') {
                    model.addConstraint(lhsExpr.leq(cc.rhs), `cc_${cc.id}_${t}`);
                }
                else if (cc.operator === 'geq') {
                    model.addConstraint(lhsExpr.geq(cc.rhs), `cc_${cc.id}_${t}`);
                }
                else {
                    model.addConstraint(lhsExpr.eq(cc.rhs), `cc_${cc.id}_${t}`);
                }
            }
        }
    }
    // 4. Set maximization objective and solve
    const objectiveExpr = combineSum(objTerms) ?? activityVars[graph.activities[0].id][0].times(0);
    model.maximize(objectiveExpr);
    const solution = await model.solve();
    if (solution.status !== 'optimal') {
        throw new Error(`MILP solver did not reach optimality: status=${solution.status}`);
    }
    // 5. Extract solution values
    const activities = {};
    const activity_indicators = {};
    for (const act of graph.activities) {
        activities[act.id] = activityVars[act.id].map((v) => (solution.getValue(v) ?? 0));
        if (indicatorVars[act.id]) {
            activity_indicators[act.id] = indicatorVars[act.id].map((v) => (solution.getValue(v) ?? 0));
        }
    }
    const resources = {};
    const resource_min = {};
    const resource_max = {};
    for (const res of graph.resources) {
        resources[res.id] = resourceVars[res.id].map((v) => (solution.getValue(v) ?? 0));
        if (resMinSlackVars[res.id]) {
            resource_min[res.id] = resMinSlackVars[res.id].map((v) => (solution.getValue(v) ?? 0));
        }
        if (resMaxSlackVars[res.id]) {
            resource_max[res.id] = resMaxSlackVars[res.id].map((v) => (solution.getValue(v) ?? 0));
        }
    }
    const coupling = {};
    for (const cc of graph.coupling_constraints) {
        if (cc.soft_penalty !== undefined) {
            coupling[cc.id] = {
                pos: couplingPosSlackVars[cc.id]
                    ? couplingPosSlackVars[cc.id].map((v) => (solution.getValue(v) ?? 0))
                    : new Array(periods).fill(0),
                neg: couplingNegSlackVars[cc.id]
                    ? couplingNegSlackVars[cc.id].map((v) => (solution.getValue(v) ?? 0))
                    : new Array(periods).fill(0),
            };
        }
    }
    const resource_trajectory = graph.resources.map((res) => {
        const balances = resources[res.id] ?? [];
        const maxBound = res.max_bound;
        const utilizationPct = maxBound !== undefined && maxBound > 0
            ? balances.map((val) => Math.round((val / maxBound) * 10000) / 100)
            : undefined;
        return {
            resource_id: res.id,
            type: res.type,
            balances,
            ...(maxBound !== undefined ? { max_bound: maxBound } : {}),
            ...(utilizationPct !== undefined ? { utilization_pct: utilizationPct } : {}),
            ...(resource_min[res.id] ? { soft_min_slacks: resource_min[res.id] } : {}),
            ...(resource_max[res.id] ? { soft_max_slacks: resource_max[res.id] } : {}),
        };
    });
    return {
        status: solution.status,
        objective_value: (solution.objective ?? 0),
        activities,
        activity_indicators,
        resources,
        resource_trajectory,
        slacks: {
            resource_min,
            resource_max,
            coupling,
        },
    };
}
