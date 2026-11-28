import { z } from 'zod';
import {
  OntologyGraphSchema,
  type OntologyGraph,
  type OntologyGraphInput,
} from './schema.js';

export const ResourceStateOverrideSchema = z.object({
  initial_value: z.number().finite().optional(),
  min_bound: z.number().finite().optional(),
  max_bound: z.number().finite().optional(),
});

export const ActivityStateOverrideSchema = z.object({
  lower_bound: z.number().finite().optional(),
  upper_bound: z.number().finite().optional(),
  objective_coeff: z.number().finite().optional(),
});

export const StateSnapshotSchema = z.object({
  tenant_id: z.string().min(1, 'tenant_id must be non-empty'),
  timestamp: z.string().min(1, 'timestamp must be non-empty'),
  resource_states: z.record(z.string(), ResourceStateOverrideSchema).default({}),
  activity_states: z.record(z.string(), ActivityStateOverrideSchema).default({}),
});

export type ResourceStateOverride = z.infer<typeof ResourceStateOverrideSchema>;
export type ActivityStateOverride = z.infer<typeof ActivityStateOverrideSchema>;
export type StateSnapshot = z.infer<typeof StateSnapshotSchema>;
export type StateSnapshotInput = z.input<typeof StateSnapshotSchema>;

/**
 * Immutably injects live operational metrics from an external StateSnapshot
 * into a base OntologyGraph and validates the resulting graph.
 */
export function applyStateSnapshot(
  baseGraph: OntologyGraphInput,
  snapshotInput: StateSnapshotInput,
): OntologyGraph {
  const graph = OntologyGraphSchema.parse(baseGraph);
  const snapshot = StateSnapshotSchema.parse(snapshotInput);

  const resourceIds = new Set(graph.resources.map((r) => r.id));
  for (const resId of Object.keys(snapshot.resource_states)) {
    if (!resourceIds.has(resId)) {
      throw new Error(
        `StateSnapshot (${snapshot.tenant_id}@${snapshot.timestamp}) references unknown resource "${resId}"`,
      );
    }
  }

  const activityIds = new Set(graph.activities.map((a) => a.id));
  for (const actId of Object.keys(snapshot.activity_states)) {
    if (!activityIds.has(actId)) {
      throw new Error(
        `StateSnapshot (${snapshot.tenant_id}@${snapshot.timestamp}) references unknown activity "${actId}"`,
      );
    }
  }

  const nextResources = graph.resources.map((res) => {
    const override = snapshot.resource_states[res.id];
    if (!override) return res;
    return {
      ...res,
      ...(override.initial_value !== undefined ? { initial_value: override.initial_value } : {}),
      ...(override.min_bound !== undefined ? { min_bound: override.min_bound } : {}),
      ...(override.max_bound !== undefined ? { max_bound: override.max_bound } : {}),
    };
  });

  const nextActivities = graph.activities.map((act) => {
    const override = snapshot.activity_states[act.id];
    if (!override) return act;
    return {
      ...act,
      ...(override.lower_bound !== undefined ? { lower_bound: override.lower_bound } : {}),
      ...(override.upper_bound !== undefined ? { upper_bound: override.upper_bound } : {}),
      ...(override.objective_coeff !== undefined
        ? { objective_coeff: override.objective_coeff }
        : {}),
    };
  });

  return OntologyGraphSchema.parse({
    ...graph,
    resources: nextResources,
    activities: nextActivities,
  });
}
