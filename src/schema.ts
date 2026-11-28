import { z } from 'zod';

const IdentifierSchema = z
  .string()
  .min(1, 'Identifier must be non-empty')
  .regex(/^\S+$/, 'Identifier must not contain whitespace');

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
  })
  .superRefine((res, ctx) => {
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
    resource_impacts: z.array(ResourceImpactSchema).default([]),
  })
  .superRefine((act, ctx) => {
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

/**
 * Normalizes raw OntologyGraph input before Zod validation:
 * converts negative per_unit values on instantaneous_capacity resources to Math.abs(per_unit)
 * so capacity limits cannot be bypassed by sign inversions.
 */
export function normalizeOntologyGraph<T>(raw: T): T {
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
