import { z } from 'zod';
import type { Bottleneck } from './analyzer.js';
import type { SolveResult } from './compiler.js';
import { applyMutations, type GraphMutation } from './mutator.js';
import type { DecisionItem } from './queue.js';
import { semanticIssues } from './semantics.js';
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
  holding_cost: z.number().finite().nonnegative().optional(),
});

const ActivityPatchSchema = z.object({
  var_type: z.enum(['continuous', 'integer', 'binary']).optional(),
  lower_bound: z.number().finite().optional(),
  upper_bound: z.number().finite().optional(),
  min_batch_if_active: z.number().finite().min(0).optional(),
  objective_coeff: z.number().finite().optional(),
  excluded_periods: z.array(z.number().int().min(0)).optional(),
  period_lower_bounds: z.array(z.number().finite()).optional(),
  period_upper_bounds: z.array(z.number().finite()).optional(),
  resource_impacts: z
    .array(
      z.object({
        resource_id: z.string().min(1).regex(/^[A-Za-z0-9_.-]+$/),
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
  z.object({
    type: z.literal('set_activity_period'),
    id: z.string().min(1),
    period: z.number().int().min(0),
    value: z.number().finite().min(0),
  }),
]);

/** Human/LLM-readable description of the mutation JSON shapes, used in prompts. */
export const MUTATION_SCHEMA_DOC = [
  'GraphMutation JSON shapes (use EXACTLY these keys; "patch" is REQUIRED for update_*):',
  '- { "type": "update_resource", "id": "<resource id>", "patch": { "initial_value"?: n, "min_bound"?: n, "max_bound"?: n, "hard_min_bound"?: n, "hard_max_bound"?: n, "soft_penalty"?: n>0, "holding_cost"?: n>=0 } }',
  '- { "type": "update_activity", "id": "<activity id>", "patch": { "lower_bound"?: n, "upper_bound"?: n, "objective_coeff"?: n, "min_batch_if_active"?: n, "excluded_periods"?: int[], "period_upper_bounds"?: n[], "period_lower_bounds"?: n[] } }',
  '- { "type": "set_activity_period", "id": "<activity id>", "period": <int>, "value": <n >= 0> }   (change ONE activity in ONE period only)',
  '- { "type": "add_resource", "resource": { "id", "type": "accumulating"|"instantaneous_capacity", "initial_value", ... } }',
  '- { "type": "add_activity", "activity": { "id", "upper_bound", "objective_coeff", "resource_impacts": [{ "resource_id", "per_unit", "lag" }] } }',
  '- { "type": "add_coupling_constraint", "constraint": { "id", "terms": [{ "activity_id", "coeff", "lag" }], "operator": "leq"|"geq"|"eq", "rhs" } }',
  '- { "type": "remove_node", "kind": "resource"|"activity"|"coupling_constraint", "id": "<id>" }',
  'Examples:',
  '- "ماذا لو زادت سعة التوصيل اليومية إلى 50؟" → [{ "type": "update_resource", "id": "daily_delivery_capacity", "patch": { "max_bound": 50 } }]',
  '- "ماذا لو أصبح رأس المال 6000؟" → [{ "type": "update_resource", "id": "cash_egp", "patch": { "initial_value": 6000 } }]',
  '- "ماذا لو أصبح سعر البيع 250؟" → [{ "type": "update_activity", "id": "sell_x", "patch": { "objective_coeff": 250 } }] (also update the matching cash impact via resource_impacts if present)',
  '- "ماذا لو ألغينا buy_x في الفترة 0؟" → [{ "type": "set_activity_period", "id": "buy_x", "period": 0, "value": 0 }]',
].join('\n');

const KNOWN_MUTATION_TYPES = new Set([
  'add_resource',
  'update_resource',
  'add_activity',
  'update_activity',
  'add_coupling_constraint',
  'remove_node',
  'set_activity_period',
]);

/**
 * Repairs the most common LLM deviations from the GraphMutation shape before validation:
 * - a bare object instead of an array, or { mutations: [...] };
 * - update_* without "patch" (fields put at top level) → moved into "patch";
 * - invented type names (e.g. "update_resource_bound", "set_capacity") → inferred from the id
 *   (resource id → update_resource, activity id → update_activity).
 */
export function normalizeLlmMutations(raw: unknown, graph: OntologyGraph): unknown {
  let list: unknown = raw;
  if (list && typeof list === 'object' && !Array.isArray(list)) {
    const obj = list as Record<string, unknown>;
    list = Array.isArray(obj.mutations) ? obj.mutations : [obj];
  }
  if (!Array.isArray(list)) return raw;
  const resourceIds = new Set(graph.resources.map((r) => r.id));
  const activityIds = new Set(graph.activities.map((a) => a.id));
  const structural = new Set(['type', 'id', 'kind', 'resource', 'activity', 'constraint', 'patch', 'period', 'value']);

  return list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const m = { ...(item as Record<string, unknown>) };
    let type = typeof m.type === 'string' ? m.type : '';
    const id = typeof m.id === 'string' ? m.id : undefined;
    if (!KNOWN_MUTATION_TYPES.has(type) && id) {
      if (resourceIds.has(id)) type = 'update_resource';
      else if (activityIds.has(id)) type = 'update_activity';
    }
    m.type = type;
    if ((type === 'update_resource' || type === 'update_activity') && (m.patch === undefined || m.patch === null)) {
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(m)) {
        if (!structural.has(k)) {
          patch[k] = v;
          delete m[k];
        }
      }
      // some models put the change under "changes" / "updates" / "fields"
      for (const alt of ['changes', 'updates', 'fields', 'set']) {
        const v = patch[alt];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          Object.assign(patch, v as Record<string, unknown>);
          delete patch[alt];
        }
      }
      m.patch = patch;
    }
    return m;
  });
}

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
 * The LLM output is sanitized, normalized, and strictly validated via OntologyGraphSchema
 * (1-step self-healing retry on schema errors), then checked for business-sense errors
 * (semanticIssues) with one repair round. Remaining issues are returned as `warnings`.
 */
export async function translateOnboardingToGraphChecked(
  answers: Record<string, unknown>,
  llm: LLMProvider,
  options: { repairRounds?: number } = {},
): Promise<{ graph: OntologyGraph; warnings: string[] }> {
  const systemPrompt = [
    'You are an ontology translator for a deterministic MILP optimization engine.',
    'Convert the user business description and constraints (which may be in Arabic or English) into a valid OntologyGraph JSON object.',
    'Never perform optimization math or invent solved quantities.',
    'Schema rules:',
    '- All "id" fields MUST be short, whitespace-free ASCII snake_case strings (e.g. "cash_egp", "produce_a", "daily_cap").',
    '- "horizon": { "periods": integer >= 1 (default 3 if unspecified), "unit": string (e.g. "day" or "week") }.',
    '- "resources": array of { "id": string, "type": "accumulating" | "instantaneous_capacity", "initial_value": number, "min_bound"?: number, "max_bound"?: number, "hard_min_bound"?: number, "hard_max_bound"?: number, "soft_penalty"?: number > 0, "max_slack"?: number >= 0, "holding_cost"?: number >= 0 }.',
    '  * Use "accumulating" for cash, inventory, raw materials that carry over across periods.',
    '  * Whenever a physical inventory or cash resource has a soft safety-stock min_bound > 0 with soft_penalty, automatically set hard_min_bound: 0 to prevent phantom negative stock.',
    '  * Use "instantaneous_capacity" for daily labor hours, machine hours, delivery slots, trucks that reset each period (initial_value: 0).',
    '- "activities": non-empty array of { "id": string, "var_type": "continuous" | "integer" | "binary", "lower_bound": number >= 0, "upper_bound": number, "min_batch_if_active": number >= 0, "objective_coeff": number (positive for profit/revenue, negative for cost), "excluded_periods"?: number[] (0-indexed periods where activity is forbidden), "period_upper_bounds"?: number[] (one per period), "resource_impacts": [{ "resource_id": string, "per_unit": number, "lag": integer >= 0 }] }.',
    '  * CRITICAL: per_unit on "instantaneous_capacity" resources MUST be POSITIVE consumption (e.g. +1, +2).',
    '  * CRITICAL SIGN RULES on "accumulating" resources: consuming/using/selling a material or product is NEGATIVE per_unit on that stock; buying/producing it is POSITIVE. Selling ADDS cash (positive per_unit on cash, positive objective_coeff); buying/paying REMOVES cash (negative per_unit on cash, negative objective_coeff). The sign of the cash impact must equal the sign of objective_coeff.',
    '  * Every sold or consumed item must come from a stock resource that something fills (purchase or production). Never sell from nothing.',
    '  * A supplier minimum order / الحد الأدنى للطلب / MOQ is "min_batch_if_active" (either 0 or at least MOQ), NEVER "lower_bound".',
    '  * "lower_bound" > 0 only for true obligations (e.g. contractual minimum sales).',
    '  * Cash and physical stock cannot go negative: set hard_min_bound: 0 unless the text explicitly allows credit/backorders. If the text says payment is upfront, cash must have hard_min_bound: 0.',
    '  * Capacities must be expressed in the SAME unit as the activity that uses them (a truck carrying 20000 litres → capacity 20000 litres, not 1 truck, unless you model trips as a separate integer activity).',
    '  * Keep independent capacities separate (e.g. commercial-flight tonnage is NOT limited by a chartered plane\'s capacity).',
    '  * "at least / لا يقل عن / على الأقل" → operator "geq"; "at most / لا يزيد عن / بحد أقصى" → "leq".',
    '  * Demand that differs by period → "period_upper_bounds": one number per period.',
    '  * Storage / cooling cost per unit per period → "holding_cost" on the accumulating stock resource.',
    '  * Extract period-specific prohibitions (e.g. "no charter flight in period 4") into excluded_periods.',
    '- "coupling_constraints": array of { "id": string, "terms": [{ "activity_id": string, "coeff": number, "lag": 0 }], "operator": "leq" | "geq" | "eq", "rhs": number, "soft_penalty"?: number > 0, "max_slack"?: number >= 0 }.',
    'Return ONLY the JSON object.',
  ].join('\n');

  const userPayload = JSON.stringify(answers);
  const raw = await llm.completeJson(systemPrompt, userPayload);
  let graph: OntologyGraph;
  try {
    graph = OntologyGraphSchema.parse(normalizeOntologyGraph(sanitizeOntologyGraphIds(raw)));
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPayload}\n\nYour previous JSON failed schema validation with error:\n${errMsg}\nFix the JSON and return ONLY the valid OntologyGraph JSON object.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    graph = OntologyGraphSchema.parse(normalizeOntologyGraph(sanitizeOntologyGraphIds(retriedRaw)));
  }

  // Business-sense check (sign flips, stocks filled but never used, missing floors): one repair round.
  let warnings = semanticIssues(graph);
  if (warnings.length > 0 && (options.repairRounds ?? 1) > 0) {
    try {
      const repairPrompt = `${userPayload}\n\nYour previous OntologyGraph:\n${JSON.stringify(graph)}\n\nIt is schema-valid but has these modelling errors:\n- ${warnings.join('\n- ')}\nFix ONLY these errors (keep ids and everything else) and return ONLY the corrected OntologyGraph JSON object.`;
      const repairedRaw = await llm.completeJson(systemPrompt, repairPrompt);
      const repaired = OntologyGraphSchema.parse(normalizeOntologyGraph(sanitizeOntologyGraphIds(repairedRaw)));
      const repairedWarnings = semanticIssues(repaired);
      if (repairedWarnings.length < warnings.length) {
        graph = repaired;
        warnings = repairedWarnings;
      }
    } catch {
      // keep the first graph and report its warnings
    }
  }
  return { graph, warnings };
}

/**
 * Backwards-compatible wrapper: returns only the graph.
 */
export async function translateOnboardingToGraph(
  answers: Record<string, unknown>,
  llm: LLMProvider,
): Promise<OntologyGraph> {
  return (await translateOnboardingToGraphChecked(answers, llm)).graph;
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
  const systemPrompt = [
    'You are an ontology mutation translator. Return a JSON object { "mutations": GraphMutation[] } using ONLY the current graph IDs. Never compute optimal quantities.',
    MUTATION_SCHEMA_DOC,
  ].join('\n');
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
    const parsed = GraphMutationsArraySchema.parse(normalizeLlmMutations(raw, graph)) as GraphMutation[];

    // Dry-run mutations to guarantee the resulting graph passes OntologyGraphSchema
    applyMutations(graph, parsed);
    return parsed;
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPrompt}\n\nPrevious JSON failed validation with error:\n${errMsg}\nFix and return ONLY valid JSON array of GraphMutation objects.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    const parsed = GraphMutationsArraySchema.parse(normalizeLlmMutations(retriedRaw, graph)) as GraphMutation[];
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
          '- Write PLAIN TEXT only: no Markdown (no **, ##, ###, backticks, tables). Use short lines and "-" bullets.',
          '- Glossary: MILP = "البرمجة الخطية المختلطة بالأعداد الصحيحة"، Optimal = "الحل الأمثل"، Objective = "دالة الهدف (صافي الربح)". Do not invent other translations.',
          '- Round numbers to at most 2 decimals; never print values like 1e-15 (treat them as 0).',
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
    '- For "what_if"/"mutate", mutations must be non-empty and use ONLY ids from current_graph_ids.',
    '- Percent changes ("بنسبة 10%") are applied to the current value given in current_graph_ids.',
    'Never compute optimal numbers.',
    MUTATION_SCHEMA_DOC,
  ].join('\n');

  const userPrompt = JSON.stringify({
    current_graph_ids: {
      resources: graph.resources.map((r) => ({ id: r.id, initial_value: r.initial_value, min_bound: r.min_bound, max_bound: r.max_bound, hard_min_bound: r.hard_min_bound, hard_max_bound: r.hard_max_bound })),
      activities: graph.activities.map((a) => ({ id: a.id, lower_bound: a.lower_bound, upper_bound: a.upper_bound, objective_coeff: a.objective_coeff, excluded_periods: a.excluded_periods })),
      periods: graph.horizon.periods,
      coupling_constraints: graph.coupling_constraints.map((c) => ({ id: c.id, rhs: c.rhs })),
    },
    question,
  });

  const normalizeAsk = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const obj = value as Record<string, unknown>;
    return obj.mutations === undefined ? obj : { ...obj, mutations: normalizeLlmMutations(obj.mutations, graph) };
  };

  const raw = await llm.completeJson(systemPrompt, userPrompt);
  try {
    const parsed = AskClassificationSchema.parse(normalizeAsk(raw)) as {
      mode: 'explain' | 'what_if' | 'mutate';
      mutations: GraphMutation[];
    };
    if (parsed.mutations.length > 0) {
      applyMutations(graph, parsed.mutations);
    }
    return parsed;
  } catch (firstErr) {
    const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    const retryPrompt = `${userPrompt}\n\nPrevious JSON failed validation with error:\n${errMsg}\nFix and return ONLY valid JSON.`;
    const retriedRaw = await llm.completeJson(systemPrompt, retryPrompt);
    const parsed = AskClassificationSchema.parse(normalizeAsk(retriedRaw)) as {
      mode: 'explain' | 'what_if' | 'mutate';
      mutations: GraphMutation[];
    };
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
    'Answer the user question in clear, concise Arabic PLAIN TEXT (no Markdown such as ** or ###) using ONLY the verified solver facts provided below. Never invent, alter, or recalculate any numbers.',
    'Terminology: describe soft-bound slack > 0 as "مقدار التجاوز / العجز عن الحد المرن" (never "الوفر"), hard-bound slack = 0 as "الهامش المتبقي = 0 (مستغل بالكامل / عنق زجاجة)" (never "الفاقد"), and distinguish "تكلفة / تدفق خارج" from "إيراد / تدفق داخل".',
  ].join(' ');
  const text = await llm.completeText(
    systemPrompt,
    JSON.stringify({ question, verified_facts: facts }),
  );
  return text.trim();
}
