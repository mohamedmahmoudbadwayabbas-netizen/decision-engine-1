import { z } from 'zod';
import {
  ActivitySchema,
  CouplingConstraintSchema,
  OntologyGraphSchema,
  ResourceSchema,
  type OntologyGraph,
  type OntologyGraphInput,
} from './schema.js';

export type ResourceInput = z.input<typeof ResourceSchema>;
export type ActivityInput = z.input<typeof ActivitySchema>;
export type CouplingConstraintInput = z.input<typeof CouplingConstraintSchema>;
export type NodeKind = 'resource' | 'activity' | 'coupling_constraint';

export type GraphMutation =
  | { type: 'add_resource'; resource: ResourceInput }
  | { type: 'update_resource'; id: string; patch: Partial<Omit<ResourceInput, 'id'>> }
  | { type: 'add_activity'; activity: ActivityInput }
  | { type: 'update_activity'; id: string; patch: Partial<Omit<ActivityInput, 'id'>> }
  | { type: 'add_coupling_constraint'; constraint: CouplingConstraintInput }
  | { type: 'remove_node'; kind: NodeKind; id: string }
  | { type: 'set_activity_period'; id: string; period: number; value: number };

/**
 * Adds a new resource to the graph immutably and validates the resulting OntologyGraph.
 */
export function addResource(
  graph: OntologyGraphInput,
  resource: ResourceInput,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const parsedResource = ResourceSchema.parse(resource);
  return OntologyGraphSchema.parse({
    ...current,
    resources: [...current.resources, parsedResource],
  });
}

/**
 * Updates an existing resource by id immutably and validates the resulting OntologyGraph.
 */
export function updateResource(
  graph: OntologyGraphInput,
  id: string,
  patch: Partial<Omit<ResourceInput, 'id'>>,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const idx = current.resources.findIndex((r) => r.id === id);
  if (idx === -1) {
    throw new Error(`Cannot update resource "${id}": not found`);
  }

  const updated = ResourceSchema.parse({
    ...current.resources[idx],
    ...patch,
    id,
  });

  const nextResources = current.resources.map((r, i) => (i === idx ? updated : r));
  return OntologyGraphSchema.parse({
    ...current,
    resources: nextResources,
  });
}

/**
 * Adds a new activity to the graph immutably and validates the resulting OntologyGraph.
 */
export function addActivity(
  graph: OntologyGraphInput,
  activity: ActivityInput,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const parsedActivity = ActivitySchema.parse(activity);
  return OntologyGraphSchema.parse({
    ...current,
    activities: [...current.activities, parsedActivity],
  });
}

/**
 * Updates an existing activity by id immutably and validates the resulting OntologyGraph.
 */
export function updateActivity(
  graph: OntologyGraphInput,
  id: string,
  patch: Partial<Omit<ActivityInput, 'id'>>,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const idx = current.activities.findIndex((a) => a.id === id);
  if (idx === -1) {
    throw new Error(`Cannot update activity "${id}": not found`);
  }

  const updated = ActivitySchema.parse({
    ...current.activities[idx],
    ...patch,
    id,
  });

  const nextActivities = current.activities.map((a, i) => (i === idx ? updated : a));
  return OntologyGraphSchema.parse({
    ...current,
    activities: nextActivities,
  });
}

/**
 * Adds a new coupling constraint to the graph immutably and validates the resulting OntologyGraph.
 */
export function addCouplingConstraint(
  graph: OntologyGraphInput,
  constraint: CouplingConstraintInput,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const parsedConstraint = CouplingConstraintSchema.parse(constraint);
  return OntologyGraphSchema.parse({
    ...current,
    coupling_constraints: [...current.coupling_constraints, parsedConstraint],
  });
}

/**
 * Removes a resource, activity, or coupling constraint immutably while preserving
 * referential integrity across downstream arrays.
 */
export function removeNode(
  graph: OntologyGraphInput,
  kind: NodeKind,
  id: string,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);

  if (kind === 'resource') {
    if (!current.resources.some((r) => r.id === id)) {
      throw new Error(`Cannot remove resource "${id}": not found`);
    }
    return OntologyGraphSchema.parse({
      ...current,
      resources: current.resources.filter((r) => r.id !== id),
      activities: current.activities.map((act) => ({
        ...act,
        resource_impacts: act.resource_impacts.filter((imp) => imp.resource_id !== id),
      })),
    });
  }

  if (kind === 'activity') {
    if (!current.activities.some((a) => a.id === id)) {
      throw new Error(`Cannot remove activity "${id}": not found`);
    }
    return OntologyGraphSchema.parse({
      ...current,
      activities: current.activities.filter((a) => a.id !== id),
      coupling_constraints: current.coupling_constraints
        .map((cc) => ({
          ...cc,
          terms: cc.terms.filter((term) => term.activity_id !== id),
        }))
        .filter((cc) => cc.terms.length > 0),
    });
  }

  if (!current.coupling_constraints.some((cc) => cc.id === id)) {
    throw new Error(`Cannot remove coupling_constraint "${id}": not found`);
  }
  return OntologyGraphSchema.parse({
    ...current,
    coupling_constraints: current.coupling_constraints.filter((cc) => cc.id !== id),
  });
}

/**
 * Pins one activity in one period to an exact value (lower = upper = value for that period only),
 * leaving every other period untouched. Used for "what if we change THIS decision" scenarios.
 */
export function setActivityPeriod(
  graph: OntologyGraphInput,
  id: string,
  period: number,
  value: number,
): OntologyGraph {
  const current = OntologyGraphSchema.parse(graph);
  const periods = current.horizon.periods;
  if (!Number.isInteger(period) || period < 0 || period >= periods) {
    throw new Error(`Cannot pin activity "${id}": period ${period} is outside the horizon 0..${periods - 1}`);
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Cannot pin activity "${id}": value must be a finite number >= 0`);
  }
  const idx = current.activities.findIndex((a) => a.id === id);
  if (idx === -1) {
    throw new Error(`Cannot pin activity "${id}": not found`);
  }
  const act = current.activities[idx];
  const lowers = Array.from({ length: periods }, (_, t) => act.period_lower_bounds?.[t] ?? act.lower_bound);
  const uppers = Array.from({ length: periods }, (_, t) => act.period_upper_bounds?.[t] ?? act.upper_bound);
  const pinned = act.var_type === 'continuous' ? value : Math.round(value);
  lowers[period] = pinned;
  uppers[period] = pinned;
  const updated = ActivitySchema.parse({
    ...act,
    // keep the scalar bounds consistent with the widest period so schema checks still hold
    lower_bound: Math.min(...lowers),
    upper_bound: Math.max(...uppers),
    period_lower_bounds: lowers,
    period_upper_bounds: uppers,
  });
  return OntologyGraphSchema.parse({
    ...current,
    activities: current.activities.map((a, i) => (i === idx ? updated : a)),
  });
}

/**
 * Applies a sequence of serializable GraphMutation operations immutably.
 */
export function applyMutations(
  graph: OntologyGraphInput,
  mutations: GraphMutation[],
): OntologyGraph {
  let current = OntologyGraphSchema.parse(graph);
  for (const mutation of mutations) {
    switch (mutation.type) {
      case 'add_resource':
        current = addResource(current, mutation.resource);
        break;
      case 'update_resource':
        current = updateResource(current, mutation.id, mutation.patch);
        break;
      case 'add_activity':
        current = addActivity(current, mutation.activity);
        break;
      case 'update_activity':
        current = updateActivity(current, mutation.id, mutation.patch);
        break;
      case 'add_coupling_constraint':
        current = addCouplingConstraint(current, mutation.constraint);
        break;
      case 'remove_node':
        current = removeNode(current, mutation.kind, mutation.id);
        break;
      case 'set_activity_period':
        current = setActivityPeriod(current, mutation.id, mutation.period, mutation.value);
        break;
    }
  }
  return current;
}
