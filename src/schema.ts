import { z } from 'zod';

export const IdentifierSchema = z
  .string()
  .min(1, 'Identifier must be non-empty')
  .max(128, 'Identifier must be at most 128 characters')
  .regex(/^\S+$/, 'Identifier must not contain whitespace')
  // Ids are rendered in dashboards and embedded in decision ids / webhooks:
  // restrict them to a safe charset so markup or quotes can never be injected.
  .regex(/^[A-Za-z0-9_.-]+$/, "Identifier may only contain letters, digits, '_', '-' and '.'");

export const HorizonSchema = z.object({
  periods: z.number().int().min(1, 'Horizon must have at least 1 period'),
  unit: z.string().min(1).optional(),
});

export const ResourceTypeSchema = z.enum(['accumulating', 'instantaneous_capacity']);

export const ResourceSchema = z
  .object({
    id: IdentifierSchema,
    type: ResourceTypeSchema,
    initial_value: z.number().finite().default(0),
    min_bound: z.number().finite().optional(),
    max_bound: z.number().finite().optional(),
    hard_min_bound: z.number().finite().optional(),
    hard_max_bound: z.number().finite().optional(),
    soft_penalty: z.number().finite().positive('soft_penalty must be > 0 when defined').optional(),
    max_slack: z.number().finite().nonnegative('max_slack must be >= 0 when defined').optional(),
    /** Cost per unit of balance left at the end of each period (storage / cooling). Accumulating resources only. */
    holding_cost: z.number().finite().nonnegative('holding_cost must be >= 0 when defined').optional(),
  })
  .superRefine((res, ctx) => {
    if (res.holding_cost !== undefined && res.type !== 'accumulating') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource "${res.id}" has holding_cost but is not "accumulating"`,
      });
    }
    if (
      res.min_bound !== undefined &&
      res.max_bound !== undefined &&
      res.min_bound > res.max_bound
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource "${res.id}" has min_bound (${res.min_bound}) > max_bound (${res.max_bound})`,
      });
    }
    if (
      res.hard_min_bound !== undefined &&
      res.hard_max_bound !== undefined &&
      res.hard_min_bound > res.hard_max_bound
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource "${res.id}" has hard_min_bound (${res.hard_min_bound}) > hard_max_bound (${res.hard_max_bound})`,
      });
    }
  });

export const ResourceImpactSchema = z.object({
  resource_id: IdentifierSchema,
  per_unit: z.number().finite(),
  lag: z.number().int().min(0).default(0),
});

export const ActivityVarTypeSchema = z.enum(['continuous', 'integer', 'binary']);

export const ActivitySchema = z
  .object({
    id: IdentifierSchema,
    var_type: ActivityVarTypeSchema.default('continuous'),
    lower_bound: z.number().finite().default(0),
    upper_bound: z.number().finite(),
    min_batch_if_active: z.number().finite().min(0).default(0),
    objective_coeff: z.number().finite().default(0),
    excluded_periods: z.array(z.number().int().min(0)).optional(),
    /** Optional per-period bounds (length = horizon.periods); override lower_bound / upper_bound for that period. */
    period_lower_bounds: z.array(z.number().finite()).optional(),
    period_upper_bounds: z.array(z.number().finite()).optional(),
    resource_impacts: z.array(ResourceImpactSchema).default([]),
  })
  .superRefine((act, ctx) => {
    const n = Math.max(act.period_lower_bounds?.length ?? 0, act.period_upper_bounds?.length ?? 0);
    for (let t = 0; t < n; t++) {
      const lb = act.period_lower_bounds?.[t] ?? act.lower_bound;
      const ub = act.period_upper_bounds?.[t] ?? act.upper_bound;
      if (lb > ub) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Activity "${act.id}" has lower bound (${lb}) > upper bound (${ub}) in period ${t}`,
        });
      }
      if (act.var_type === 'binary' && (lb < 0 || ub > 1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Binary activity "${act.id}" must have bounds within [0, 1] in period ${t}`,
        });
      }
    }
    if (act.lower_bound > act.upper_bound) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Activity "${act.id}" has lower_bound (${act.lower_bound}) > upper_bound (${act.upper_bound})`,
      });
    }
    if (act.var_type === 'binary' && (act.lower_bound < 0 || act.upper_bound > 1)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Binary activity "${act.id}" must have bounds within [0, 1]`,
      });
    }
    if (act.min_batch_if_active > 0 && act.upper_bound < act.min_batch_if_active) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Activity "${act.id}" has upper_bound (${act.upper_bound}) < min_batch_if_active (${act.min_batch_if_active})`,
      });
    }
  });

export const CouplingTermSchema = z.object({
  activity_id: IdentifierSchema,
  coeff: z.number().finite(),
  lag: z.number().int().min(0).default(0),
});

export const CouplingOperatorSchema = z.enum(['leq', 'geq', 'eq']);

export const CouplingConstraintSchema = z.object({
  id: IdentifierSchema,
  terms: z.array(CouplingTermSchema).min(1, 'Coupling constraint must have at least one term'),
  operator: CouplingOperatorSchema,
  rhs: z.number().finite(),
  soft_penalty: z.number().finite().positive('soft_penalty must be > 0 when defined').optional(),
  max_slack: z.number().finite().nonnegative('max_slack must be >= 0 when defined').optional(),
});

export const OntologyGraphSchema = z
  .object({
    horizon: HorizonSchema,
    resources: z.array(ResourceSchema).default([]),
    activities: z.array(ActivitySchema).min(1, 'OntologyGraph must define at least one activity'),
    coupling_constraints: z.array(CouplingConstraintSchema).default([]),
  })
  .superRefine((graph, ctx) => {
    const resourceIds = new Set<string>();
    for (const res of graph.resources) {
      if (resourceIds.has(res.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate resource id "${res.id}"`,
        });
      }
      resourceIds.add(res.id);
    }

    const activityIds = new Set<string>();
    for (const act of graph.activities) {
      if (activityIds.has(act.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate activity id "${act.id}"`,
        });
      }
      activityIds.add(act.id);

      for (const key of ['period_lower_bounds', 'period_upper_bounds'] as const) {
        const arr = act[key];
        if (arr !== undefined && arr.length !== graph.horizon.periods) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Activity "${act.id}" ${key} has ${arr.length} entries but horizon has ${graph.horizon.periods} periods`,
          });
        }
      }

      for (const impact of act.resource_impacts) {
        if (!resourceIds.has(impact.resource_id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Activity "${act.id}" references unknown resource "${impact.resource_id}"`,
          });
        }
      }
    }

    const couplingIds = new Set<string>();
    for (const cc of graph.coupling_constraints) {
      if (couplingIds.has(cc.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate coupling constraint id "${cc.id}"`,
        });
      }
      couplingIds.add(cc.id);

      for (const term of cc.terms) {
        if (!activityIds.has(term.activity_id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Coupling constraint "${cc.id}" references unknown activity "${term.activity_id}"`,
          });
        }
      }
    }
  });

export type Horizon = z.infer<typeof HorizonSchema>;
export type Resource = z.infer<typeof ResourceSchema>;
export type ResourceImpact = z.infer<typeof ResourceImpactSchema>;
export type Activity = z.infer<typeof ActivitySchema>;
export type CouplingTerm = z.infer<typeof CouplingTermSchema>;
export type CouplingConstraint = z.infer<typeof CouplingConstraintSchema>;
export type OntologyGraph = z.infer<typeof OntologyGraphSchema>;
export type OntologyGraphInput = z.input<typeof OntologyGraphSchema>;

/** Effective lower bound of an activity in period t (per-period override or scalar bound). */
export function periodLowerBound(act: Activity, t: number): number {
  return act.period_lower_bounds?.[t] ?? act.lower_bound;
}

/** Effective upper bound of an activity in period t (per-period override or scalar bound). */
export function periodUpperBound(act: Activity, t: number): number {
  return act.period_upper_bounds?.[t] ?? act.upper_bound;
}

/**
 * Normalizes raw OntologyGraph input before Zod validation:
 * - per-period bound arrays → scalar bound + period_*_bounds;
 * - negative per_unit values on instantaneous_capacity resources → Math.abs(per_unit)
 *   so capacity limits cannot be bypassed by sign inversions.
 */
export function normalizeOntologyGraph<T>(raw: T): T {
  return normalizeCapacitySigns(normalizePeriodBoundArrays(raw));
}

/**
 * Accepts `upper_bound` / `lower_bound` given as one number per period (e.g. daily demand [10, 0, 5])
 * and rewrites them into the canonical scalar bound + `period_upper_bounds` / `period_lower_bounds`.
 */
export function normalizePeriodBoundArrays<T>(raw: T): T {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.activities)) return raw;
  const isNumArray = (v: unknown): v is number[] =>
    Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number');
  let changed = false;
  const activities = obj.activities.map((act) => {
    if (!act || typeof act !== 'object') return act;
    const a = act as Record<string, unknown>;
    const next: Record<string, unknown> = { ...a };
    if (isNumArray(a.upper_bound)) {
      next.period_upper_bounds = a.upper_bound;
      next.upper_bound = Math.max(...a.upper_bound);
      changed = true;
    }
    if (isNumArray(a.lower_bound)) {
      next.period_lower_bounds = a.lower_bound;
      next.lower_bound = Math.min(...a.lower_bound);
      changed = true;
    }
    return next;
  });
  return changed ? ({ ...obj, activities } as T) : raw;
}

function normalizeCapacitySigns<T>(raw: T): T {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.resources) || !Array.isArray(obj.activities)) return raw;

  const instantaneousIds = new Set<string>();
  for (const res of obj.resources) {
    if (
      res &&
      typeof res === 'object' &&
      (res as Record<string, unknown>).type === 'instantaneous_capacity' &&
      typeof (res as Record<string, unknown>).id === 'string'
    ) {
      instantaneousIds.add((res as Record<string, unknown>).id as string);
    }
  }

  if (instantaneousIds.size === 0) return raw;

  const normalizedActivities = obj.activities.map((act) => {
    if (!act || typeof act !== 'object') return act;
    const actObj = act as Record<string, unknown>;
    if (!Array.isArray(actObj.resource_impacts)) return act;
    return {
      ...actObj,
      resource_impacts: actObj.resource_impacts.map((imp) => {
        if (!imp || typeof imp !== 'object') return imp;
        const impObj = imp as Record<string, unknown>;
        if (
          typeof impObj.resource_id === 'string' &&
          instantaneousIds.has(impObj.resource_id) &&
          typeof impObj.per_unit === 'number'
        ) {
          return { ...impObj, per_unit: Math.abs(impObj.per_unit) };
        }
        return imp;
      }),
    };
  });

  return {
    ...obj,
    activities: normalizedActivities,
  } as T;
}
