import { Model, sum } from '@bubblyworld/highs-ts';
import {
  OntologyGraphSchema,
  normalizeOntologyGraph,
  periodLowerBound,
  periodUpperBound,
  type OntologyGraph,
  type OntologyGraphInput,
} from './schema.js';

/** Thrown when HiGHS does not return an optimal solution; carries the validated graph for diagnosis. */
export class SolverStatusError extends Error {
  constructor(
    public readonly status: string,
    public readonly graph: OntologyGraph,
  ) {
    super(`MILP solver did not reach optimality: status=${status}`);
    this.name = 'SolverStatusError';
  }
}

/** Constraint kinds that can be relaxed for sensitivity analysis (shadow prices). */
export type RelaxableKind =
  | 'resource_min'
  | 'resource_max'
  | 'coupling_leq'
  | 'coupling_geq'
  | 'coupling_eq';

export interface CompileOptions {
  /**
   * Loosens exactly one constraint row (kind, id, period) by `amount` units.
   * Used to measure the marginal value (shadow price) of a binding constraint.
   */
  relax?: { kind: RelaxableKind; id: string; period: number; amount: number };
}

export interface ShadowPrice {
  kind: RelaxableKind;
  id: string;
  period: number;
  value: number;
  bound: number;
  /** Change in the objective when this constraint is loosened by one unit. */
  shadow_price: number | null;
}

export interface CouplingSlack {
  pos: number[];
  neg: number[];
}

export interface ResourceTrajectoryEntry {
  resource_id: string;
  type: 'accumulating' | 'instantaneous_capacity';
  balances: number[];
  max_bound?: number;
  utilization_pct?: Array<number | null>;
  soft_min_slacks?: number[];
  soft_max_slacks?: number[];
}

export interface SolveResult {
  status: string;
  objective_value: number;
  activities: Record<string, number[]>;
  activity_indicators: Record<string, number[]>;
  resources: Record<string, number[]>;
  resource_trajectory: ResourceTrajectoryEntry[];
  slacks: {
    resource_min: Record<string, number[]>;
    resource_max: Record<string, number[]>;
    coupling: Record<string, CouplingSlack>;
  };
  /** Filled by refineBottlenecksWithShadowPrices (sensitivity.ts) after audit. */
  shadow_prices?: ShadowPrice[];
}

type VarRef = ReturnType<Model['numVar']>;
type LinExpr = ReturnType<VarRef['times']>;

function combineSum(terms: LinExpr[]): LinExpr | null {
  if (terms.length === 0) return null;
  if (terms.length === 1) return terms[0];
  return sum(...terms);
}

/**
 * Compiles an OntologyGraph into a deterministic MILP using @bubblyworld/highs-ts
 * and solves it to optimality.
 */
export async function compileAndSolve(
  graphInput: OntologyGraphInput,
  options: CompileOptions = {},
): Promise<SolveResult> {
  const graph: OntologyGraph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
  const periods = graph.horizon.periods;
  const model = new Model();
  const relax = options.relax;
  const relaxBy = (kind: RelaxableKind, id: string, t: number): number =>
    relax && relax.kind === kind && relax.id === id && relax.period === t ? relax.amount : 0;

  const activityVars: Record<string, VarRef[]> = {};
  const indicatorVars: Record<string, VarRef[]> = {};
  const resourceVars: Record<string, VarRef[]> = {};
  const resMinSlackVars: Record<string, VarRef[]> = {};
  const resMaxSlackVars: Record<string, VarRef[]> = {};
  const couplingPosSlackVars: Record<string, VarRef[]> = {};
  const couplingNegSlackVars: Record<string, VarRef[]> = {};

  const objTerms: LinExpr[] = [];

  // 1. Create activity decision variables (and optional min_batch_if_active indicators)
  for (const act of graph.activities) {
    activityVars[act.id] = [];
    if (act.min_batch_if_active > 0) {
      indicatorVars[act.id] = [];
    }

    for (let t = 0; t < periods; t++) {
      const varName = `act_${act.id}_${t}`;
      const lb = periodLowerBound(act, t);
      const ub = periodUpperBound(act, t);
      let x: VarRef;
      if (act.var_type === 'binary') {
        x = model.boolVar(varName);
        if (lb > 0) {
          model.addConstraint(x.geq(lb), `act_lb_${act.id}_${t}`);
        }
        if (ub < 1) {
          model.addConstraint(x.leq(ub), `act_ub_${act.id}_${t}`);
        }
      } else if (act.var_type === 'integer') {
        x = model.intVar(lb, ub, varName);
      } else {
        x = model.numVar(lb, ub, varName);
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
        model.addConstraint(
          x.minus(y.times(Math.max(ub, 0))).leq(0),
          `batch_max_${act.id}_${t}`,
        );
        model.addConstraint(
          x.minus(y.times(act.min_batch_if_active)).geq(0),
          `batch_min_${act.id}_${t}`,
        );
      }
    }
  }

  // 2. Create resource state variables, balance constraints, and bound constraints
  for (const res of graph.resources) {
    resourceVars[res.id] = [];
    if (res.soft_penalty !== undefined) {
      if (res.min_bound !== undefined) resMinSlackVars[res.id] = [];
      if (res.max_bound !== undefined) resMaxSlackVars[res.id] = [];
    }

    for (let t = 0; t < periods; t++) {
      const rVar = model.numVar(-Infinity, Infinity, `res_${res.id}_${t}`);
      resourceVars[res.id].push(rVar);

      const flowTerms: LinExpr[] = [];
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
        } else {
          const prevR = resourceVars[res.id][t - 1];
          const base = rVar.minus(prevR);
          const lhs = flowExpr ? base.minus(flowExpr) : base;
          model.addConstraint(lhs.eq(0), `bal_${res.id}_${t}`);
        }
      } else {
        // instantaneous_capacity: does not carry over from t - 1
        const lhs = flowExpr ? rVar.minus(flowExpr) : rVar.times(1);
        model.addConstraint(lhs.eq(0), `bal_${res.id}_${t}`);
      }

      if (res.holding_cost !== undefined && res.holding_cost > 0 && res.type === 'accumulating') {
        // storage cost on the balance carried at the end of period t
        objTerms.push(rVar.times(-res.holding_cost));
      }

      if (res.min_bound !== undefined) {
        const minBound = res.min_bound - relaxBy('resource_min', res.id, t);
        if (res.soft_penalty !== undefined) {
          const slackMin = model.numVar(
            0,
            res.max_slack ?? Infinity,
            `slack_res_min_${res.id}_${t}`,
          );
          resMinSlackVars[res.id].push(slackMin);
          model.addConstraint(
            rVar.plus(slackMin).geq(minBound),
            `res_min_${res.id}_${t}`,
          );
          objTerms.push(slackMin.times(-res.soft_penalty));
        } else {
          model.addConstraint(rVar.geq(minBound), `res_min_${res.id}_${t}`);
        }
      }

      if (res.max_bound !== undefined) {
        const maxBound = res.max_bound + relaxBy('resource_max', res.id, t);
        if (res.soft_penalty !== undefined) {
          const slackMax = model.numVar(
            0,
            res.max_slack ?? Infinity,
            `slack_res_max_${res.id}_${t}`,
          );
          resMaxSlackVars[res.id].push(slackMax);
          model.addConstraint(
            rVar.minus(slackMax).leq(maxBound),
            `res_max_${res.id}_${t}`,
          );
          objTerms.push(slackMax.times(-res.soft_penalty));
        } else {
          model.addConstraint(rVar.leq(maxBound), `res_max_${res.id}_${t}`);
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
      const lhsTerms: LinExpr[] = [];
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
      const rhs =
        cc.operator === 'leq'
          ? cc.rhs + relaxBy('coupling_leq', cc.id, t)
          : cc.operator === 'geq'
            ? cc.rhs - relaxBy('coupling_geq', cc.id, t)
            : cc.rhs + relaxBy('coupling_eq', cc.id, t);

      if (cc.soft_penalty !== undefined) {
        const slackUb = cc.max_slack ?? Infinity;
        if (cc.operator === 'leq') {
          const slack = model.numVar(0, slackUb, `slack_cc_neg_${cc.id}_${t}`);
          couplingNegSlackVars[cc.id].push(slack);
          model.addConstraint(lhsExpr.minus(slack).leq(rhs), `cc_${cc.id}_${t}`);
          objTerms.push(slack.times(-cc.soft_penalty));
        } else if (cc.operator === 'geq') {
          const slack = model.numVar(0, slackUb, `slack_cc_pos_${cc.id}_${t}`);
          couplingPosSlackVars[cc.id].push(slack);
          model.addConstraint(lhsExpr.plus(slack).geq(rhs), `cc_${cc.id}_${t}`);
          objTerms.push(slack.times(-cc.soft_penalty));
        } else {
          const slackPos = model.numVar(0, slackUb, `slack_cc_pos_${cc.id}_${t}`);
          const slackNeg = model.numVar(0, slackUb, `slack_cc_neg_${cc.id}_${t}`);
          couplingPosSlackVars[cc.id].push(slackPos);
          couplingNegSlackVars[cc.id].push(slackNeg);
          model.addConstraint(
            lhsExpr.plus(slackPos).minus(slackNeg).eq(rhs),
            `cc_${cc.id}_${t}`,
          );
          objTerms.push(slackPos.times(-cc.soft_penalty));
          objTerms.push(slackNeg.times(-cc.soft_penalty));
        }
      } else {
        if (cc.operator === 'leq') {
          model.addConstraint(lhsExpr.leq(rhs), `cc_${cc.id}_${t}`);
        } else if (cc.operator === 'geq') {
          model.addConstraint(lhsExpr.geq(rhs), `cc_${cc.id}_${t}`);
        } else {
          model.addConstraint(lhsExpr.eq(rhs), `cc_${cc.id}_${t}`);
        }
      }
    }
  }

  // 4. Set maximization objective and solve
  const objectiveExpr =
    combineSum(objTerms) ?? activityVars[graph.activities[0].id][0].times(0);
  model.maximize(objectiveExpr);

  const solution = await model.solve();
  if (solution.status !== 'optimal') {
    throw new SolverStatusError(solution.status, graph);
  }

  // 5. Extract solution values
  const activities: Record<string, number[]> = {};
  const activity_indicators: Record<string, number[]> = {};
  for (const act of graph.activities) {
    activities[act.id] = activityVars[act.id].map((v) => (solution.getValue(v) ?? 0));
    if (indicatorVars[act.id]) {
      activity_indicators[act.id] = indicatorVars[act.id].map((v) => (solution.getValue(v) ?? 0));
    }
  }

  const resources: Record<string, number[]> = {};
  const resource_min: Record<string, number[]> = {};
  const resource_max: Record<string, number[]> = {};
  for (const res of graph.resources) {
    resources[res.id] = resourceVars[res.id].map((v) => (solution.getValue(v) ?? 0));
    if (resMinSlackVars[res.id]) {
      resource_min[res.id] = resMinSlackVars[res.id].map((v) => (solution.getValue(v) ?? 0));
    }
    if (resMaxSlackVars[res.id]) {
      resource_max[res.id] = resMaxSlackVars[res.id].map((v) => (solution.getValue(v) ?? 0));
    }
  }

  const coupling: Record<string, CouplingSlack> = {};
  for (const cc of graph.coupling_constraints) {
    if (cc.soft_penalty !== undefined) {
      coupling[cc.id] = {
        pos: couplingPosSlackVars[cc.id]
          ? couplingPosSlackVars[cc.id].map((v) => (solution.getValue(v) ?? 0))
          : new Array<number>(periods).fill(0),
        neg: couplingNegSlackVars[cc.id]
          ? couplingNegSlackVars[cc.id].map((v) => (solution.getValue(v) ?? 0))
          : new Array<number>(periods).fill(0),
      };
    }
  }

  const resource_trajectory: ResourceTrajectoryEntry[] = graph.resources.map((res) => {
    const balances = resources[res.id] ?? [];
    const maxBound = res.max_bound;
    // Utilization only makes sense for capacities; for stocks (accumulating) balance/max is idle stock.
    const utilizationPct =
      res.type === 'instantaneous_capacity' && maxBound !== undefined && maxBound > 0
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

const round6 = (v: number): number => {
  if (!Number.isFinite(v)) return v;
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) || Math.abs(r) < 1e-9 ? 0 : r;
};

/**
 * Removes solver floating-point noise (e.g. 7000.000000000002, -7.5e-15) from a solve result
 * before it is shown to users or turned into decisions. Run it AFTER auditSolution, which must
 * check the raw solver values. Integer/binary activities are rounded to whole numbers and every
 * activity is clamped to its (per-period) bounds.
 */
export function cleanSolveResult(graphInput: OntologyGraphInput, result: SolveResult): SolveResult {
  const graph: OntologyGraph = OntologyGraphSchema.parse(normalizeOntologyGraph(graphInput));
  const activities: Record<string, number[]> = {};
  for (const act of graph.activities) {
    const series = result.activities[act.id] ?? [];
    activities[act.id] = series.map((v, t) => {
      let x = act.var_type === 'continuous' ? round6(v) : Math.round(v);
      x = Math.min(Math.max(x, periodLowerBound(act, t)), periodUpperBound(act, t));
      return Object.is(x, -0) ? 0 : x;
    });
  }
  const mapSeries = (rec: Record<string, number[]>, nonNeg = false) =>
    Object.fromEntries(
      Object.entries(rec).map(([k, vals]) => [k, vals.map((v) => (nonNeg ? Math.max(0, round6(v)) : round6(v)))]),
    );
  const resources = mapSeries(result.resources);
  const coupling: Record<string, CouplingSlack> = {};
  for (const [k, v] of Object.entries(result.slacks.coupling)) {
    coupling[k] = { pos: v.pos.map((x) => Math.max(0, round6(x))), neg: v.neg.map((x) => Math.max(0, round6(x))) };
  }
  const resource_trajectory = result.resource_trajectory.map((entry) => ({
    ...entry,
    balances: resources[entry.resource_id] ?? entry.balances.map(round6),
    ...(entry.utilization_pct
      ? { utilization_pct: entry.utilization_pct.map((u) => (u === null ? null : Math.round(u * 100) / 100)) }
      : {}),
    ...(entry.soft_min_slacks ? { soft_min_slacks: entry.soft_min_slacks.map((x) => Math.max(0, round6(x))) } : {}),
    ...(entry.soft_max_slacks ? { soft_max_slacks: entry.soft_max_slacks.map((x) => Math.max(0, round6(x))) } : {}),
  }));
  return {
    ...result,
    objective_value: round6(result.objective_value),
    activities,
    activity_indicators: Object.fromEntries(
      Object.entries(result.activity_indicators).map(([k, vals]) => [k, vals.map((v) => Math.round(v))]),
    ),
    resources,
    resource_trajectory,
    slacks: {
      resource_min: mapSeries(result.slacks.resource_min, true),
      resource_max: mapSeries(result.slacks.resource_max, true),
      coupling,
    },
    ...(result.shadow_prices
      ? {
          shadow_prices: result.shadow_prices.map((sp) => ({
            ...sp,
            value: round6(sp.value),
            shadow_price: sp.shadow_price === null ? null : round6(sp.shadow_price),
          })),
        }
      : {}),
  };
}
