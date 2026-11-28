import { compileAndSolve, } from './compiler.js';
import { OntologyGraphSchema, normalizeOntologyGraph, } from './schema.js';
/**
 * Computes the shadow price of each binding constraint by re-solving the model with that single
 * constraint loosened by one unit (exact "value of one more unit", also valid for MILPs where LP
 * duals are not meaningful), then drops "bottlenecks" that limit nothing:
 *  - LP models: a binding constraint with a zero shadow price is not a bottleneck;
 *  - MILP models: zero shadow prices are kept (integrality can hide the marginal value of 1 unit),
 *    except an idle capacity sitting at a floor of 0 (e.g. an unused oven), which is never a limit.
 * Soft violations are always kept.
 */
export async function refineBottlenecksWithShadowPrices(graphInput, result, bottlenecks, options = {}) {
    const graph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
    const maxSolves = options.maxSolves ?? 40;
    const tol = options.tolerance ?? 1e-7;
    const isMip = graph.activities.some((a) => a.var_type !== 'continuous' || a.min_batch_if_active > 0);
    const resourceType = new Map(graph.resources.map((r) => [r.id, r.type]));
    const kept = [];
    const shadowPrices = [];
    let solves = 0;
    for (const b of bottlenecks) {
        let shadow = null;
        if (solves < maxSolves) {
            solves++;
            try {
                const relaxed = await compileAndSolve(graph, {
                    relax: { kind: b.kind, id: b.id, period: b.period, amount: 1 },
                });
                shadow = relaxed.objective_value - result.objective_value;
                if (Math.abs(shadow) < tol)
                    shadow = 0;
            }
            catch {
                shadow = null;
            }
        }
        const idleCapacityFloor = b.kind === 'resource_min' &&
            resourceType.get(b.id) === 'instantaneous_capacity' &&
            Math.abs(b.value) <= 1e-6 &&
            Math.abs(b.bound) <= 1e-6;
        const keep = b.is_soft_violation ||
            shadow === null ||
            Math.abs(shadow) > tol ||
            (isMip && !idleCapacityFloor);
        if (!keep)
            continue;
        kept.push({ ...b, shadow_price: shadow });
        shadowPrices.push({
            kind: b.kind,
            id: b.id,
            period: b.period,
            value: b.value,
            bound: b.bound,
            shadow_price: shadow,
        });
    }
    return { bottlenecks: kept, shadowPrices };
}
const LB_PREFIX = 'lb__';
const DIAG_PENALTY = 1000;
const fmt = (v) => String(Math.round(v * 1e6) / 1e6);
/**
 * IIS-style diagnosis of an infeasible model: every hard constraint (resource floors/ceilings,
 * hard couplings, activity lower bounds) is turned into a soft one with an equal penalty and the
 * objective is replaced by "minimize total violation". The constraints that still need slack are
 * the conflicting ones; each is returned with the activities/resources on the other side.
 * Integrality, min batches and upper bounds stay hard. Returns [] if no diagnosis is possible.
 */
export async function diagnoseInfeasibility(graphInput) {
    try {
        const graph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
        const hardCouplings = new Set(graph.coupling_constraints.filter((c) => c.soft_penalty === undefined).map((c) => c.id));
        const hardResMin = new Map();
        const hardResMax = new Map();
        const resources = graph.resources.map((r) => {
            const mins = [r.soft_penalty === undefined ? r.min_bound : undefined, r.hard_min_bound].filter((v) => v !== undefined);
            const maxs = [r.soft_penalty === undefined ? r.max_bound : undefined, r.hard_max_bound].filter((v) => v !== undefined);
            const minB = mins.length ? Math.max(...mins) : undefined;
            const maxB = maxs.length ? Math.min(...maxs) : undefined;
            if (minB !== undefined)
                hardResMin.set(r.id, minB);
            if (maxB !== undefined)
                hardResMax.set(r.id, maxB);
            return {
                id: r.id,
                type: r.type,
                initial_value: r.initial_value,
                ...(minB !== undefined ? { min_bound: minB } : {}),
                ...(maxB !== undefined && (minB === undefined || maxB >= minB) ? { max_bound: maxB } : {}),
                ...(minB !== undefined || maxB !== undefined ? { soft_penalty: DIAG_PENALTY } : {}),
            };
        });
        const lbCouplings = graph.activities
            .filter((a) => a.lower_bound > 0)
            .map((a) => ({
            id: `${LB_PREFIX}${a.id}`,
            terms: [{ activity_id: a.id, coeff: 1, lag: 0 }],
            operator: 'geq',
            rhs: a.lower_bound,
            soft_penalty: DIAG_PENALTY,
        }));
        const diagGraph = {
            horizon: graph.horizon,
            resources,
            activities: graph.activities.map((a) => {
                const { period_lower_bounds: _pl, ...rest } = a;
                return { ...rest, lower_bound: 0, objective_coeff: 0 };
            }),
            coupling_constraints: [
                ...graph.coupling_constraints.map((c) => ({
                    id: c.id,
                    terms: c.terms,
                    operator: c.operator,
                    rhs: c.rhs,
                    soft_penalty: c.soft_penalty ?? DIAG_PENALTY,
                })),
                ...lbCouplings,
            ],
        };
        const sol = await compileAndSolve(diagGraph);
        const conflicts = [];
        const periods = graph.horizon.periods;
        const eps = 1e-6;
        const activitiesTouching = (resId) => graph.activities
            .filter((a) => a.resource_impacts.some((i) => i.resource_id === resId))
            .map((a) => a.id);
        for (const [resId, bound] of hardResMin) {
            const slack = sol.slacks.resource_min[resId] ?? [];
            for (let t = 0; t < periods; t++) {
                if ((slack[t] ?? 0) > eps) {
                    const related = activitiesTouching(resId);
                    conflicts.push({
                        type: 'resource_min',
                        id: resId,
                        period: t,
                        shortfall: slack[t],
                        bound,
                        related,
                        message_ar: `المورد "${resId}" ينقصه ${fmt(slack[t])} في الفترة ${t} ليبقى فوق حده الأدنى (${fmt(bound)}). الأنشطة المرتبطة: ${related.join('، ') || '—'}.`,
                    });
                }
            }
        }
        for (const [resId, bound] of hardResMax) {
            const slack = sol.slacks.resource_max[resId] ?? [];
            for (let t = 0; t < periods; t++) {
                if ((slack[t] ?? 0) > eps) {
                    const related = activitiesTouching(resId);
                    conflicts.push({
                        type: 'resource_max',
                        id: resId,
                        period: t,
                        shortfall: slack[t],
                        bound,
                        related,
                        message_ar: `المورد "${resId}" يتجاوز حده الأقصى (${fmt(bound)}) بمقدار ${fmt(slack[t])} في الفترة ${t}. الأنشطة المرتبطة: ${related.join('، ') || '—'}.`,
                    });
                }
            }
        }
        for (const cc of diagGraph.coupling_constraints) {
            const s = sol.slacks.coupling[cc.id];
            if (!s)
                continue;
            const isLb = cc.id.startsWith(LB_PREFIX);
            if (!isLb && !hardCouplings.has(cc.id))
                continue;
            for (let t = 0; t < periods; t++) {
                const shortfall = (s.pos[t] ?? 0) + (s.neg[t] ?? 0);
                if (shortfall <= eps)
                    continue;
                if (isLb) {
                    const actId = cc.id.slice(LB_PREFIX.length);
                    const act = graph.activities.find((a) => a.id === actId);
                    const related = act ? act.resource_impacts.map((i) => i.resource_id) : [];
                    conflicts.push({
                        type: 'activity_lower_bound',
                        id: actId,
                        period: t,
                        shortfall,
                        bound: cc.rhs,
                        related,
                        message_ar: `النشاط "${actId}" مطلوب منه ${fmt(cc.rhs)} على الأقل في الفترة ${t}، لكن الممكن ${fmt(cc.rhs - shortfall)} فقط. الموارد المرتبطة: ${related.join('، ') || '—'}.`,
                    });
                }
                else {
                    const related = cc.terms.map((term) => term.activity_id);
                    conflicts.push({
                        type: `coupling_${cc.operator}`,
                        id: cc.id,
                        period: t,
                        shortfall,
                        bound: cc.rhs,
                        related,
                        message_ar: `القيد "${cc.id}" لا يمكن الوفاء به في الفترة ${t} بفارق ${fmt(shortfall)}. الأنشطة المرتبطة: ${related.join('، ')}.`,
                    });
                }
            }
        }
        return conflicts;
    }
    catch {
        return [];
    }
}
