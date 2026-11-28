import { z } from 'zod';
import { StateSnapshotSchema, type StateSnapshot } from './adapter.js';
import type { LLMProvider } from './ai-bridge.js';
import type { OntologyGraph } from './schema.js';

export const FieldMappingRuleSchema = z
  .object({
    source_field: z.string().min(1),
    target_type: z.enum(['resource', 'activity']),
    target_id: z.string().min(1).regex(/^\S+$/),
    target_property: z.enum([
      'initial_value',
      'min_bound',
      'max_bound',
      'upper_bound',
      'objective_coeff',
    ]),
    multiplier: z.number().finite().positive().default(1),
  })
  .superRefine((rule, ctx) => {
    const resourceProps = new Set(['initial_value', 'min_bound', 'max_bound']);
    const activityProps = new Set(['upper_bound', 'objective_coeff']);

    if (rule.target_type === 'resource' && !resourceProps.has(rule.target_property)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource mapping cannot target property "${rule.target_property}"`,
      });
    }
    if (rule.target_type === 'activity' && !activityProps.has(rule.target_property)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Activity mapping cannot target property "${rule.target_property}"`,
      });
    }
  });

export const GroundingProfileSchema = z.object({
  profile_name: z.string().min(1).default('default'),
  rules: z.array(FieldMappingRuleSchema),
});

export type FieldMappingRule = z.infer<typeof FieldMappingRuleSchema>;
export type GroundingProfile = z.infer<typeof GroundingProfileSchema>;
export type GroundingProfileInput = z.input<typeof GroundingProfileSchema>;

/**
 * Deterministically maps a raw external POS/ERP/CSV payload into a validated StateSnapshot
 * using a GroundingProfile. Skips missing optional fields cleanly.
 */
export function groundRawPayloadToSnapshot(
  tenantId: string,
  timestamp: string,
  rawPayload: Record<string, unknown>,
  profileInput: GroundingProfileInput,
): StateSnapshot {
  const profile = GroundingProfileSchema.parse(profileInput);

  const resourceStates: Record<string, Record<string, number>> = {};
  const activityStates: Record<string, Record<string, number>> = {};

  for (const rule of profile.rules) {
    const rawValue = rawPayload[rule.source_field];
    if (rawValue === undefined || rawValue === null) {
      continue;
    }

    let numericValue: number;
    if (typeof rawValue === 'number') {
      numericValue = rawValue;
    } else if (typeof rawValue === 'string' && rawValue.trim() !== '') {
      numericValue = Number(rawValue);
    } else {
      throw new Error(
        `Field "${rule.source_field}" has non-numeric value (${String(rawValue)})`,
      );
    }

    if (!Number.isFinite(numericValue)) {
      throw new Error(
        `Field "${rule.source_field}" produced non-finite number (${String(rawValue)})`,
      );
    }

    const scaled = numericValue * rule.multiplier;
    if (rule.target_type === 'resource') {
      resourceStates[rule.target_id] ??= {};
      resourceStates[rule.target_id][rule.target_property] = scaled;
    } else {
      activityStates[rule.target_id] ??= {};
      activityStates[rule.target_id][rule.target_property] = scaled;
    }
  }

  return StateSnapshotSchema.parse({
    tenant_id: tenantId,
    timestamp,
    resource_states: resourceStates,
    activity_states: activityStates,
  });
}

/**
 * Uses an LLMProvider to propose a GroundingProfile mapping sample external keys
 * to existing OntologyGraph resource/activity IDs, filtering out any invalid references.
 */
export async function suggestGroundingProfile(
  graph: OntologyGraph,
  samplePayload: Record<string, unknown>,
  llm: LLMProvider,
): Promise<GroundingProfile> {
  const systemPrompt =
    'You are a semantic schema mapper. Propose a GroundingProfile JSON object mapping samplePayload keys to the provided graph resource and activity IDs. Never compute optimization math.';
  const userPrompt = JSON.stringify({
    resources: graph.resources.map((r) => r.id),
    activities: graph.activities.map((a) => a.id),
    sample_fields: Object.keys(samplePayload),
  });

  const raw = await llm.completeJson(systemPrompt, userPrompt);
  const parsed = GroundingProfileSchema.parse(raw);

  const resourceIds = new Set(graph.resources.map((r) => r.id));
  const activityIds = new Set(graph.activities.map((a) => a.id));

  return {
    profile_name: parsed.profile_name,
    rules: parsed.rules.filter((rule) =>
      rule.target_type === 'resource'
        ? resourceIds.has(rule.target_id)
        : activityIds.has(rule.target_id),
    ),
  };
}
