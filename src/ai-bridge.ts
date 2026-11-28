import { z } from 'zod';
import type { Bottleneck } from './analyzer.js';
import type { SolveResult } from './compiler.js';
import { applyMutations, type GraphMutation } from './mutator.js';
import type { DecisionItem } from './queue.js';
import {
  ActivitySchema,
  CouplingConstraintSchema,
  OntologyGraphSchema,
  ResourceSchema,
  normalizeOntologyGraph,
  type OntologyGraph,
} from './schema.js';

export interface LLMProvider {
  completeJson(systemPrompt: string, userPrompt: string): Promise<unknown>;
  completeText(systemPrompt: string, userPrompt: string): Promise<string>;
}

const ResourcePatchSchema = z.object({
  type: z.enum(['accumulating', 'instantaneous_capacity']).optional(),
  initial_value: z.number().finite().optional(),
  min_bound: z.number().finite().optional(),
  max_bound: z.number().finite().optional(),
  hard_min_bound: z.number().finite().optional(),
  hard_max_bound: z.number().finite().optional(),
  soft_penalty: z.number().finite().positive().optional(),
  max_slack: z.number().finite().nonnegative().optional(),
});

const ActivityPatchSchema = z.object({
  var_type: z.enum(['continuous', 'integer', 'binary']).optional(),
  lower_bound: z.number().finite().optional(),
  upper_bound: z.number().finite().optional(),
  min_batch_if_active: z.number().finite().min(0).optional(),
  objective_coeff: z.number().finite().optional(),
  excluded_periods: z.array(z.number().int().min(0)).optional(),
  resource_impacts: z
    .array(
      z.object({
        resource_id: z.string().min(1).regex(/^\S+$/),
        per_unit: z.number().finite(),
        lag: z.number().int().min(0).default(0),
      }),
    )
    .optional(),
});

export const GraphMutationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('add_resource'), resource: ResourceSchema }),
  z.object({ type: z.literal('update_resource'), id: z.string().min(1), patch: ResourcePatchSchema }),
  z.object({ type: z.literal('add_activity'), activity: ActivitySchema }),
  z.object({ type: z.literal('update_activity'), id: z.string().min(1), patch: ActivityPatchSchema }),
  z.object({ type: z.literal('add_coupling_constraint'), constraint: CouplingConstraintSchema }),
  z.object({
    type: z.literal('remove_node'),
    kind: z.enum(['resource', 'activity', 'coupling_constraint']),
    id: z.string().min(1),
  }),
]);

export const GraphMutationsArraySchema = z.array(GraphMutationSchema);

function sanitizeIdentifier(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'id';
}

function sanitizeOntologyGraphIds(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  return {
    ...obj,
    resources: Array.isArray(obj.resources)
      ? obj.resources.map((r) =>
          r && typeof r === 'object' && typeof (r as Record<string, unknown>).id === 'string'
            ? { ...(r as Record<string, unknown>), id: sanitizeIdentifier((r as Record<string, unknown>).id as string) }
            : r,
        )
      : obj.resources,
    activities: Array.isArray(obj.activities)
      ? obj.activities.map((a) => {
          if (!a || typeof a !== 'object') return a;
          const act = a as Record<string, unknown>;
          return {
            ...act,
            ...(typeof act.id === 'string' ? { id: sanitizeIdentifier(act.id) } : {}),
            ...(Array.isArray(act.resource_impacts)
              ? {
                  resource_impacts: act.resource_impacts.map((imp) =>
                    imp && typeof imp === 'object' && typeof (imp as Record<string, unknown>).resource_id === 'string'
                      ? {
                          ...(imp as Record<string, unknown>),
                          resource_id: sanitizeIdentifier((imp as Record<string, unknown>).resource_id as string),
                        }
                      : imp,
                  ),
                }
              : {}),
          };
        })
      : obj.activities,
    coupling_constraints: Array.isArray(obj.coupling_constraints)
      ? obj.coupling_constraints.map((c) => {
          if (!c || typeof c !== 'object') return c;
          const cc = c as Record<string, unknown>;
          return {
            ...cc,
            ...(typeof cc.id === 'string' ? { id: sanitizeIdentifier(cc.id) } : {}),
            ...(Array.isArray(cc.terms)
              ? {
                  terms: cc.terms.map((t) =>
                    t && typeof t === 'object' && typeof (t as Record<string, unknown>).activity_id === 'string'
                      ? {
                          ...(t as Record<string, unknown>),
                          activity_id: sanitizeIdentifier((t as Record<string, unknown>).activity_id as string),
                        }
                      : t,
                  ),
                }
              : {}),
          };
        })
      : obj.coupling_constraints,
  };
}

/**
 * Translates structured onboarding answers into a validated OntologyGraph.
 * The LLM output is sanitized, normalized, and strictly validated via OntologyGraphSchema,
 * with a 1-step self-healing retry if validation fails.
 */
export async function translateOnboardingToGraph(
  answers: Record<string, unknown>,
  llm: LLMProvider,
): Promise<OntologyGraph> {
  const systemPrompt = [
    'You are an ontology translator for a deterministic MILP optimization engine.',
    'Convert the user business description and constraints (which may be in Arabic or English) into a valid OntologyGraph JSON object.',
    'Never perform optimization math or invent solved quantities.',
    'Schema rules:',
    '- All "id" fields MUST be short, whitespace-free ASCII snake_case strings (e.g. "cash_egp", "produce_a", "daily_cap").',
    '- "horizon": { "periods": integer >= 1 (default 3 if unspecified), "unit": string (e.g. "day" or "week") }.',
    '- "resources": array of { "id": string, "type": "accumulating" | "instantaneous_capacity", "initial_value": number, "min_bound"?: number, "max_bound"?: number, "hard_min_bound"?: number, "hard_max_bound"?: number, "soft_penalty"?: number > 0, "max_slack"?: number >= 0 }.',
    '  * Use "accumulating" for cash, inventory, raw materials that carry over across periods.',
    '  * Whenever a physical inventory or cash resource has a soft safety-stock min_bound > 0 with soft_penalty, automatically set hard_min_bound: 0 to prevent phantom negative stock.',
    '  * Use "instantaneous_capacity" for daily labor hours, machine hours, delivery slots, trucks that reset each period (initial_value: 0).',
    '- "activities": non-empty array of { "id": string, "var_type": "continuous" | "integer" | "binary", "lower_bound": number >= 0, "upper_bound": number, "min_batch_if_active": number >= 0, "objective_coeff": number (positive for profit/revenue, negative for cost), "excluded_periods"?: number[] (0-indexed periods where activity is forbidden), "resource_impacts": [{ "resource_id": string, "per_unit": number, "lag": integer >= 0 }] }.',
    '  * CRITICAL: per_unit on "instantaneous_capacity" resources MUST be POSITIVE consumption (e.g. +1, +2).',
    '  * Extract period-specific prohibitions (e.g. "no charter flight in period 4") into excluded_periods.',
    '- "coupling_constraints": array of { "id": string, "terms": [{ "activity_id": string, "coeff": number, "lag": 0 }], "operator": "leq" | "geq" | "eq", "rhs": number, "soft_penalty"?: number > 0, "max_slack"?: number >= 0 }.',
    'Return ONLY the JSON object.',
  ].join('\n');

  const userPayload = JSON.stringify(answers);
  const raw = await llm.completeJson(systemPrompt, userPayload);
  try {
    return OntologyGraphSchema.parse(normalizeOntologyGraph(sanitizeOntologyGraphIds(raw)));
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPayload}\n\nYour previous JSON failed schema validation with error:\n${errMsg}\nFix the JSON and return ONLY the valid OntologyGraph JSON object.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    return OntologyGraphSchema.parse(normalizeOntologyGraph(sanitizeOntologyGraphIds(retriedRaw)));
  }
}

/**
 * Translates natural-language user intent into a validated array of GraphMutation objects,
 * and dry-runs applyMutations(graph, mutations) to guarantee referential integrity.
 * Includes a 1-step self-healing retry if mutation dry-run validation fails.
 */
export async function translateIntentToMutations(
  graph: OntologyGraph,
  userIntent: string,
  llm: LLMProvider,
): Promise<GraphMutation[]> {
  const systemPrompt =
    'You are an ontology mutation translator. Return a JSON array of GraphMutation objects matching the current graph IDs. Never compute optimal quantities.';
  const userPrompt = JSON.stringify({
    current_graph_ids: {
      resources: graph.resources.map((r) => r.id),
      activities: graph.activities.map((a) => a.id),
      coupling_constraints: graph.coupling_constraints.map((c) => c.id),
    },
    intent: userIntent,
  });

  const raw = await llm.completeJson(systemPrompt, userPrompt);
  try {
    const parsed = GraphMutationsArraySchema.parse(raw);

    // Dry-run mutations to guarantee the resulting graph passes OntologyGraphSchema
    applyMutations(graph, parsed);
    return parsed;
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPrompt}\n\nPrevious JSON failed validation with error:\n${errMsg}\nFix and return ONLY valid JSON array of GraphMutation objects.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    const parsed = GraphMutationsArraySchema.parse(retriedRaw);
    applyMutations(graph, parsed);
    return parsed;
  }
}

/**
 * Builds a deterministic, fact-locked executive explanation using ONLY exact solved numbers
 * from solveResult, bottlenecks, and proposals. Optionally delegates phrasing to an LLM
 * with a deterministic fallback.
 */
export async function explainRunResults(
  graph: OntologyGraph,
  solveResult: SolveResult,
  bottlenecks: Bottleneck[],
  proposals: DecisionItem[],
  llm?: LLMProvider,
  language: 'en' | 'ar' = 'en',
): Promise<string> {
  const activityLines = graph.activities.map((act) => {
    const vals = solveResult.activities[act.id] ?? [];
    return `- ${act.id}: [${vals.join(', ')}]`;
  });

  const bottleneckLines =
    bottlenecks.length === 0
      ? ['- None']
      : bottlenecks.map(
          (b) =>
            `- ${b.kind} "${b.id}" at period ${b.period}: value=${b.value}, bound=${b.bound}, slack=${b.slack}`,
        );

  const proposalLines =
    proposals.length === 0
      ? ['- No active proposals']
      : proposals.map(
          (p) =>
            `- ${p.activity_id} (period ${p.period}): qty=${p.recommended_quantity}, profit_contribution=${p.expected_profit_contribution}`,
        );

  const deterministicSummary = [
    `Status: ${solveResult.status} | Objective Value: ${solveResult.objective_value}`,
    `Activities:`,
    ...activityLines,
    `Bottlenecks:`,
    ...bottleneckLines,
    `Proposals (${proposals.length}):`,
    ...proposalLines,
  ].join('\n');

  if (!llm) {
    return deterministicSummary;
  }

  const langInstruction =
    language === 'ar'
      ? [
          'Respond in clear, executive Arabic.',
          'Strict Arabic OR & financial terminology rules:',
          '- If a soft bound is breached (slack > 0 / is_soft_violation), describe slack as "مقدار التجاوز / العجز عن الحد المرن" — NEVER call a violation "الوفر".',
          '- If slack === 0 on a hard bound, describe it as "الهامش المتبقي = 0 (مستغل بالكامل / عنق زجاجة)" — NEVER call it "الفاقد".',
          '- Clearly distinguish "تكلفة / تدفق خارج" (objective_coeff < 0) from "إيراد / تدفق داخل" (objective_coeff > 0).',
        ].join(' ')
      : 'Respond concisely in English.';
  const systemPrompt = `${langInstruction} Summarize the following verified MILP optimization facts for an operations commander. Use ONLY the exact numbers provided; do not invent or recalculate any figures.`;
  const llmText = await llm.completeText(systemPrompt, deterministicSummary);
  return llmText.trim().length > 0 ? llmText.trim() : deterministicSummary;
}

const AskClassificationSchema = z.object({
  mode: z.enum(['explain', 'what_if', 'mutate']),
  mutations: GraphMutationsArraySchema.default([]),
});

export async function classifyAndTranslateAsk(
  graph: OntologyGraph,
  question: string,
  llm: LLMProvider,
): Promise<{ mode: 'explain' | 'what_if' | 'mutate'; mutations: GraphMutation[] }> {
  const systemPrompt = [
    'Classify the user question about an optimization model and optionally translate requested parameter changes into GraphMutation objects.',
    'Return JSON: { "mode": "explain" | "what_if" | "mutate", "mutations": GraphMutation[] }.',
    '- Use "what_if" if the user asks a hypothetical question ("ماذا لو", "what if", "لو زودنا", "if we increase").',
    '- Use "mutate" only if the user explicitly asks to permanently update/save the model.',
    '- Use "explain" if the user asks why a decision was made, what the bottlenecks are, or general analysis (with mutations: []).',
    'Never compute optimal numbers.',
  ].join('\n');

  const userPrompt = JSON.stringify({
    current_graph_ids: {
      resources: graph.resources.map((r) => ({ id: r.id, initial_value: r.initial_value, min_bound: r.min_bound, max_bound: r.max_bound, hard_min_bound: r.hard_min_bound, hard_max_bound: r.hard_max_bound })),
      activities: graph.activities.map((a) => ({ id: a.id, upper_bound: a.upper_bound, objective_coeff: a.objective_coeff, excluded_periods: a.excluded_periods })),
      coupling_constraints: graph.coupling_constraints.map((c) => ({ id: c.id, rhs: c.rhs })),
    },
    question,
  });

  const raw = await llm.completeJson(systemPrompt, userPrompt);
  try {
    const parsed = AskClassificationSchema.parse(raw);
    if (parsed.mutations.length > 0) {
      applyMutations(graph, parsed.mutations);
    }
    return parsed;
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPrompt}\n\nPrevious JSON failed validation with error:\n${errMsg}\nFix and return ONLY valid JSON.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    const parsed = AskClassificationSchema.parse(retriedRaw);
    if (parsed.mutations.length > 0) {
      applyMutations(graph, parsed.mutations);
    }
    return parsed;
  }
}

export async function answerWithFacts(
  facts: Record<string, unknown>,
  question: string,
  llm: LLMProvider,
): Promise<string> {
  const systemPrompt = [
    'Answer the user question in clear, concise Arabic using ONLY the verified solver facts provided below. Never invent, alter, or recalculate any numbers.',
    'Terminology: describe soft-bound slack > 0 as "مقدار التجاوز / العجز عن الحد المرن" (never "الوفر"), hard-bound slack = 0 as "الهامش المتبقي = 0 (مستغل بالكامل / عنق زجاجة)" (never "الفاقد"), and distinguish "تكلفة / تدفق خارج" from "إيراد / تدفق داخل".',
  ].join(' ');
  const text = await llm.completeText(
    systemPrompt,
    JSON.stringify({ question, verified_facts: facts }),
  );
  return text.trim();
}
