import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { ZodError, z } from 'zod';
import { StateSnapshotSchema, applyStateSnapshot } from './adapter.js';
import { GraphMutationsArraySchema, answerWithFacts, classifyAndTranslateAsk, explainRunResults, translateIntentToMutations, translateOnboardingToGraphChecked, } from './ai-bridge.js';
import { analyzeBottlenecks } from './analyzer.js';
import { auditSolution } from './auditor.js';
import { SolverStatusError, cleanSolveResult, compileAndSolve } from './compiler.js';
import { LlmApiError, OpenAICompatibleLLMProvider } from './llm-provider.js';
import { applyMutations } from './mutator.js';
import { NibrasOperationalConfigSchema, NibrasStoreDataSchema, syncAndSolveNibras, } from './nibras-connector.js';
import { DecisionStatusSchema, generateProposalsFromRun } from './queue.js';
import { IdentifierSchema, OntologyGraphSchema, normalizePeriodBoundArrays, } from './schema.js';
import { semanticIssues } from './semantics.js';
import { diagnoseInfeasibility, refineBottlenecksWithShadowPrices } from './sensitivity.js';
import { simulateWhatIf } from './simulator.js';
class HttpError extends Error {
    statusCode;
    extra;
    constructor(statusCode, message, extra = {}) {
        super(message);
        this.statusCode = statusCode;
        this.extra = extra;
    }
}
/** Free-text display names: trimmed, length-limited, and stripped of markup characters. */
const DisplayNameSchema = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .transform((v) => v.replace(/[<>]/g, ''));
const CreateTenantBodySchema = z.object({
    id: IdentifierSchema,
    name: DisplayNameSchema,
    currency: z.string().min(1).optional(),
    webhook_url: z.string().url().nullable().optional(),
    // accepts per-period bound arrays (e.g. "upper_bound": [10, 0, 5])
    graph: z.preprocess((raw) => normalizePeriodBoundArrays(raw), OntologyGraphSchema),
});
const MutateGraphBodySchema = z.object({
    mutations: GraphMutationsArraySchema.optional(),
    intent: z.string().min(1).optional(),
});
const WhatIfBodySchema = z.object({
    mutations: GraphMutationsArraySchema,
    snapshot: StateSnapshotSchema.optional(),
});
const DecideBodySchema = z.object({
    action: z.enum(['approve', 'reject']),
    reason: z.string().optional(),
});
const BulkDecideBodySchema = z.object({
    action: z.enum(['approve', 'reject']),
    reason: z.string().optional(),
    period: z.number().int().min(0).optional(),
});
const SyncNibrasBodySchema = z.object({
    config: NibrasOperationalConfigSchema,
    storeData: NibrasStoreDataSchema.optional(),
});
const DemoChatOnboardBodySchema = z.object({
    problemDescription: z.string().min(1, 'problemDescription is required'),
    constraintsText: z.string().min(1, 'constraintsText is required'),
    tenantName: DisplayNameSchema.optional(),
    llmApiKey: z.string().optional(),
});
const AskTenantBodySchema = z.object({
    question: z.string().min(1, 'question is required'),
    llmApiKey: z.string().optional(),
});
async function readJsonBody(req) {
    const chunks = [];
    for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw)
        return {};
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new HttpError(400, 'Invalid JSON request body');
    }
}
function sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders,
    });
    res.end(body);
}
const round6 = (v) => Math.round(v * 1e6) / 1e6 || 0;
/**
 * Solve → audit the RAW solver values → keep only real bottlenecks (shadow prices from
 * one-unit relaxations) → clean floating-point noise for display and decisions.
 */
async function solveAuditAndRefine(graph) {
    const raw = await compileAndSolve(graph);
    auditSolution(graph, raw);
    const primalBottlenecks = analyzeBottlenecks(graph, raw);
    const refined = await refineBottlenecksWithShadowPrices(graph, raw, primalBottlenecks);
    const solveResult = cleanSolveResult(graph, { ...raw, shadow_prices: refined.shadowPrices });
    const bottlenecks = refined.bottlenecks.map((b) => ({
        ...b,
        value: round6(b.value),
        slack: round6(b.slack),
        shadow_price: b.shadow_price === null || b.shadow_price === undefined ? null : round6(b.shadow_price),
    }));
    return { solveResult, bottlenecks };
}
function sendHtml(res, statusCode, html) {
    res.writeHead(statusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
}
function resolveRequestLlm(req, defaultLlm, bodyApiKey) {
    const headerKey = req.headers['x-llm-api-key'];
    const overrideKey = (typeof headerKey === 'string' ? headerKey.trim() : '') ||
        (bodyApiKey?.trim() ?? '');
    if (overrideKey.length > 0) {
        const baseUrl = process.env.LLM_BASE_URL?.trim() ||
            'https://generativelanguage.googleapis.com/v1beta/openai';
        const model = process.env.LLM_MODEL?.trim() || 'gemini-3.5-flash-lite';
        return new OpenAICompatibleLLMProvider({
            baseUrl,
            apiKey: overrideKey,
            model,
        });
    }
    return defaultLlm;
}
function isAuthorized(req, apiKey) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice('Bearer '.length).trim();
        if (token === apiKey)
            return true;
    }
    const xApiKey = req.headers['x-api-key'];
    if (typeof xApiKey === 'string' && xApiKey.trim() === apiKey) {
        return true;
    }
    return false;
}
/**
 * Creates a standalone multi-tenant HTTP API server backed by DecisionEngineRepository
 * and optional LLMProvider using Node's built-in node:http.
 */
export function createDecisionEngineServer(repo, llm, options) {
    return createServer(async (req, res) => {
        try {
            const method = req.method ?? 'GET';
            const url = new URL(req.url ?? '/', 'http://localhost');
            const path = url.pathname;
            // Public healthcheck (kept exact for compatibility)
            if (method === 'GET' && path === '/health') {
                sendJson(res, 200, { status: 'ok' });
                return;
            }
            // Detailed runtime status for /demo UI
            if (method === 'GET' && path === '/demo/status') {
                sendJson(res, 200, {
                    status: 'ok',
                    llm: llm ? 'enabled' : 'disabled',
                    storage: options?.storageMode ?? 'in-memory',
                    model: options?.llmModel ?? (process.env.LLM_MODEL?.trim() || 'gemini-3.5-flash-lite'),
                });
                return;
            }
            // Root landing page linking to /demo
            if (method === 'GET' && path === '/') {
                sendHtml(res, 200, '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>Decision Intelligence Engine</title></head><body style="font-family:system-ui,sans-serif;background:#faf8f5;color:#064e3b;padding:2rem;"><h1>محرك ذكاء القرارات الحتمي (MILP)</h1><p><a href="/demo" style="color:#064e3b;font-weight:700;">فتح واجهة العرض الحي (/demo)</a> | <a href="/health">/health</a></p></body></html>');
                return;
            }
            // Serve public/demo.html on GET /demo
            if (method === 'GET' && path === '/demo') {
                const demoPath = resolve(process.cwd(), 'public/demo.html');
                if (!existsSync(demoPath)) {
                    throw new HttpError(404, 'public/demo.html not found');
                }
                sendHtml(res, 200, readFileSync(demoPath, 'utf8'));
                return;
            }
            // Optional API key authentication for /api/* routes
            if (options?.apiKey && path.startsWith('/api/')) {
                if (!isAuthorized(req, options.apiKey)) {
                    throw new HttpError(401, 'Unauthorized');
                }
            }
            // POST /api/demo/chat-onboard
            if (method === 'POST' && path === '/api/demo/chat-onboard') {
                const body = DemoChatOnboardBodySchema.parse(await readJsonBody(req));
                const activeLlm = resolveRequestLlm(req, llm, body.llmApiKey);
                if (!activeLlm) {
                    throw new HttpError(503, 'LLM_API_KEY is not configured. Please add your Google AI Studio key to .env or paste it in the UI header.');
                }
                const { graph, warnings: modelWarnings } = await translateOnboardingToGraphChecked({
                    problemDescription: body.problemDescription,
                    constraintsText: body.constraintsText,
                    tenantName: body.tenantName ?? 'Demo Tenant',
                }, activeLlm);
                const tenantId = `demo_${randomUUID().slice(0, 8)}`;
                const created = await repo.createTenant({
                    id: tenantId,
                    name: body.tenantName ?? 'Demo Tenant',
                    currency: 'EGP',
                }, graph);
                const snapshot = StateSnapshotSchema.parse({
                    tenant_id: tenantId,
                    timestamp: new Date().toISOString(),
                    resource_states: {},
                    activity_states: {},
                });
                const startMs = performance.now();
                const savedSnapshot = await repo.saveSnapshot(tenantId, snapshot);
                const { solveResult, bottlenecks } = await solveAuditAndRefine(created.graph.graph_json);
                const runId = randomUUID();
                const proposals = generateProposalsFromRun(tenantId, created.graph.graph_json, solveResult, bottlenecks, { runId });
                const explanation = await explainRunResults(created.graph.graph_json, solveResult, bottlenecks, proposals, activeLlm, 'ar');
                const durationMs = performance.now() - startMs;
                const run = await repo.saveSolverRun({
                    id: runId,
                    tenant_id: tenantId,
                    graph_version: created.graph.version,
                    snapshot_id: savedSnapshot.id,
                    status: solveResult.status,
                    objective_value: solveResult.objective_value,
                    solution_json: solveResult,
                    bottlenecks_json: bottlenecks,
                    duration_ms: durationMs,
                });
                const queued = await repo.saveDecisions(proposals.map((p) => ({
                    ...p,
                    explanation_text: explanation,
                })));
                sendJson(res, 201, {
                    tenant: created.tenant,
                    graph: created.graph.graph_json,
                    graph_version: created.graph.version,
                    run,
                    resource_trajectory: solveResult.resource_trajectory,
                    bottlenecks,
                    proposals: queued,
                    explanation,
                    // the math audit passed (it throws otherwise); the badge is only green when the
                    // extracted model also passed the business-sense checks
                    audit_passed: modelWarnings.length === 0,
                    math_audit_passed: true,
                    model_warnings: modelWarnings,
                    shadow_prices: solveResult.shadow_prices ?? [],
                });
                return;
            }
            // POST /api/tenants/:tenantId/ask
            const askMatch = path.match(/^\/api\/tenants\/([^/]+)\/ask$/);
            if (method === 'POST' && askMatch) {
                const tenantId = decodeURIComponent(askMatch[1]);
                const active = await repo.getActiveGraph(tenantId);
                if (!active) {
                    throw new HttpError(404, `Active graph not found for tenant "${tenantId}"`);
                }
                const body = AskTenantBodySchema.parse(await readJsonBody(req));
                const activeLlm = resolveRequestLlm(req, llm, body.llmApiKey);
                if (!activeLlm) {
                    throw new HttpError(503, 'LLM_API_KEY is not configured. Please add your Google AI Studio key to .env or paste it in the UI header.');
                }
                let classification;
                try {
                    classification = await classifyAndTranslateAsk(active.graph_json, body.question, activeLlm);
                }
                catch (err) {
                    if (err instanceof LlmApiError)
                        throw err;
                    throw new HttpError(422, 'تعذّر تحويل السؤال إلى تعديل صالح على النموذج. أعد صياغة السؤال مع ذكر المورد أو النشاط والقيمة الجديدة.', {
                        error_code: 'ASK_TRANSLATION_FAILED',
                        details: err instanceof ZodError ? err.issues : err instanceof Error ? err.message : String(err),
                    });
                }
                if (classification.mode === 'what_if' && classification.mutations.length > 0) {
                    const whatIf = await simulateWhatIf(active.graph_json, classification.mutations);
                    const answer = await answerWithFacts({
                        mode: 'what_if',
                        baseline_objective: whatIf.baseline.solution.objective_value,
                        scenario_objective: whatIf.scenario.solution.objective_value,
                        objective_delta: whatIf.objectiveDelta,
                        activity_deltas: whatIf.activityDeltas,
                        resolved_bottlenecks: whatIf.resolvedBottlenecks,
                        new_bottlenecks: whatIf.newBottlenecks,
                    }, body.question, activeLlm);
                    sendJson(res, 200, { mode: 'what_if', answer, whatIf });
                    return;
                }
                if (classification.mode === 'mutate' && classification.mutations.length > 0) {
                    const nextGraph = applyMutations(active.graph_json, classification.mutations);
                    const savedGraph = await repo.saveGraphVersion(tenantId, nextGraph);
                    const snapshot = StateSnapshotSchema.parse({
                        tenant_id: tenantId,
                        timestamp: new Date().toISOString(),
                        resource_states: {},
                        activity_states: {},
                    });
                    const startMs = performance.now();
                    const savedSnapshot = await repo.saveSnapshot(tenantId, snapshot);
                    const { solveResult, bottlenecks } = await solveAuditAndRefine(savedGraph.graph_json);
                    const runId = randomUUID();
                    const proposals = generateProposalsFromRun(tenantId, savedGraph.graph_json, solveResult, bottlenecks, { runId });
                    const durationMs = performance.now() - startMs;
                    const run = await repo.saveSolverRun({
                        id: runId,
                        tenant_id: tenantId,
                        graph_version: savedGraph.version,
                        snapshot_id: savedSnapshot.id,
                        status: solveResult.status,
                        objective_value: solveResult.objective_value,
                        solution_json: solveResult,
                        bottlenecks_json: bottlenecks,
                        duration_ms: durationMs,
                    });
                    const queued = await repo.saveDecisions(proposals.map((p) => ({ ...p, explanation_text: null })));
                    const answer = await answerWithFacts({
                        mode: 'mutate',
                        graph_version: savedGraph.version,
                        objective_value: solveResult.objective_value,
                        activities: solveResult.activities,
                        bottlenecks,
                    }, body.question, activeLlm);
                    sendJson(res, 200, {
                        mode: 'mutate',
                        answer,
                        graph_version: savedGraph.version,
                        graph: savedGraph.graph_json,
                        run,
                        resource_trajectory: solveResult.resource_trajectory,
                        bottlenecks,
                        proposals: queued,
                    });
                    return;
                }
                const latestRun = await repo.getLatestSolverRun(tenantId);
                const decisions = await repo.listDecisions(tenantId);
                const answer = await answerWithFacts({
                    mode: 'explain',
                    graph_version: active.version,
                    latest_run: latestRun
                        ? {
                            status: latestRun.status,
                            objective_value: latestRun.objective_value,
                            activities: latestRun.solution_json.activities,
                            resources: latestRun.solution_json.resources,
                            bottlenecks: latestRun.bottlenecks_json,
                        }
                        : null,
                    decisions: decisions.map((d) => ({
                        id: d.id,
                        activity_id: d.activity_id,
                        period: d.period,
                        quantity: d.recommended_quantity,
                        status: d.status,
                    })),
                }, body.question, activeLlm);
                sendJson(res, 200, { mode: 'explain', answer });
                return;
            }
            // POST /api/tenants
            if (method === 'POST' && path === '/api/tenants') {
                const body = CreateTenantBodySchema.parse(await readJsonBody(req));
                const existing = await repo.getTenant(body.id);
                if (existing) {
                    throw new HttpError(422, `Tenant "${body.id}" already exists`);
                }
                const created = await repo.createTenant({
                    id: body.id,
                    name: body.name,
                    currency: body.currency,
                    webhook_url: body.webhook_url ?? null,
                }, body.graph);
                sendJson(res, 201, { ...created, model_warnings: semanticIssues(created.graph.graph_json) });
                return;
            }
            // GET /api/tenants/:tenantId/graph
            const graphMatch = path.match(/^\/api\/tenants\/([^/]+)\/graph$/);
            if (method === 'GET' && graphMatch) {
                const tenantId = decodeURIComponent(graphMatch[1]);
                const active = await repo.getActiveGraph(tenantId);
                if (!active) {
                    throw new HttpError(404, `Active graph not found for tenant "${tenantId}"`);
                }
                sendJson(res, 200, {
                    tenant_id: tenantId,
                    version: active.version,
                    graph: active.graph_json,
                    created_at: active.created_at,
                });
                return;
            }
            // POST /api/tenants/:tenantId/mutations
            const mutationsMatch = path.match(/^\/api\/tenants\/([^/]+)\/mutations$/);
            if (method === 'POST' && mutationsMatch) {
                const tenantId = decodeURIComponent(mutationsMatch[1]);
                const active = await repo.getActiveGraph(tenantId);
                if (!active) {
                    throw new HttpError(404, `Active graph not found for tenant "${tenantId}"`);
                }
                const body = MutateGraphBodySchema.parse(await readJsonBody(req));
                let mutations;
                if (body.mutations) {
                    mutations = body.mutations;
                }
                else if (body.intent) {
                    if (!llm) {
                        throw new HttpError(400, 'LLMProvider is not configured for natural-language intent');
                    }
                    mutations = await translateIntentToMutations(active.graph_json, body.intent, llm);
                }
                else {
                    throw new HttpError(400, 'Request must include either "mutations" or "intent"');
                }
                const nextGraph = applyMutations(active.graph_json, mutations);
                const saved = await repo.saveGraphVersion(tenantId, nextGraph);
                sendJson(res, 200, {
                    tenant_id: tenantId,
                    version: saved.version,
                    graph: saved.graph_json,
                    mutations_applied: mutations.length,
                });
                return;
            }
            // POST /api/tenants/:tenantId/solve
            const solveMatch = path.match(/^\/api\/tenants\/([^/]+)\/solve$/);
            if (method === 'POST' && solveMatch) {
                const tenantId = decodeURIComponent(solveMatch[1]);
                const active = await repo.getActiveGraph(tenantId);
                if (!active) {
                    throw new HttpError(404, `Active graph not found for tenant "${tenantId}"`);
                }
                const rawBody = (await readJsonBody(req));
                const snapshot = StateSnapshotSchema.parse({
                    tenant_id: tenantId,
                    timestamp: new Date().toISOString(),
                    ...rawBody,
                });
                if (snapshot.tenant_id !== tenantId) {
                    throw new HttpError(400, `Snapshot tenant_id "${snapshot.tenant_id}" does not match route "${tenantId}"`);
                }
                const startMs = performance.now();
                const savedSnapshot = await repo.saveSnapshot(tenantId, snapshot);
                const effectiveGraph = applyStateSnapshot(active.graph_json, snapshot);
                const { solveResult, bottlenecks } = await solveAuditAndRefine(effectiveGraph);
                const runId = randomUUID();
                const proposals = generateProposalsFromRun(tenantId, effectiveGraph, solveResult, bottlenecks, { runId });
                const explanation = await explainRunResults(effectiveGraph, solveResult, bottlenecks, proposals, llm);
                const durationMs = performance.now() - startMs;
                const run = await repo.saveSolverRun({
                    id: runId,
                    tenant_id: tenantId,
                    graph_version: active.version,
                    snapshot_id: savedSnapshot.id,
                    status: solveResult.status,
                    objective_value: solveResult.objective_value,
                    solution_json: solveResult,
                    bottlenecks_json: bottlenecks,
                    duration_ms: durationMs,
                });
                const queued = await repo.saveDecisions(proposals.map((p) => ({
                    ...p,
                    explanation_text: explanation,
                })));
                sendJson(res, 200, {
                    run,
                    resource_trajectory: solveResult.resource_trajectory,
                    bottlenecks,
                    shadow_prices: solveResult.shadow_prices ?? [],
                    proposals: queued,
                    explanation,
                });
                return;
            }
            // POST /api/tenants/:tenantId/what-if
            const whatIfMatch = path.match(/^\/api\/tenants\/([^/]+)\/what-if$/);
            if (method === 'POST' && whatIfMatch) {
                const tenantId = decodeURIComponent(whatIfMatch[1]);
                const active = await repo.getActiveGraph(tenantId);
                if (!active) {
                    throw new HttpError(404, `Active graph not found for tenant "${tenantId}"`);
                }
                const body = WhatIfBodySchema.parse(await readJsonBody(req));
                const baseGraph = body.snapshot
                    ? applyStateSnapshot(active.graph_json, body.snapshot)
                    : active.graph_json;
                const result = await simulateWhatIf(baseGraph, body.mutations);
                sendJson(res, 200, result);
                return;
            }
            // GET /api/tenants/:tenantId/decisions
            const decisionsListMatch = path.match(/^\/api\/tenants\/([^/]+)\/decisions$/);
            if (method === 'GET' && decisionsListMatch) {
                const tenantId = decodeURIComponent(decisionsListMatch[1]);
                const tenant = await repo.getTenant(tenantId);
                if (!tenant) {
                    throw new HttpError(404, `Tenant "${tenantId}" not found`);
                }
                const statusParam = url.searchParams.get('status');
                const status = statusParam ? DecisionStatusSchema.parse(statusParam) : undefined;
                const decisions = await repo.listDecisions(tenantId, status ? { status } : undefined);
                sendJson(res, 200, { decisions });
                return;
            }
            // POST /api/tenants/:tenantId/decisions/:decisionId/decide
            const decideMatch = path.match(/^\/api\/tenants\/([^/]+)\/decisions\/([^/]+)\/decide$/);
            if (method === 'POST' && decideMatch) {
                const tenantId = decodeURIComponent(decideMatch[1]);
                const decisionId = decodeURIComponent(decideMatch[2]);
                const tenant = await repo.getTenant(tenantId);
                if (!tenant) {
                    throw new HttpError(404, `Tenant "${tenantId}" not found`);
                }
                const body = DecideBodySchema.parse(await readJsonBody(req));
                const updated = await repo.decide(tenantId, decisionId, body.action, body.reason);
                sendJson(res, 200, {
                    decision: updated,
                    webhook_payload: updated.webhook_payload,
                });
                return;
            }
            // POST /api/tenants/:tenantId/decisions/bulk-decide (period-0 bulk approval)
            const bulkDecideMatch = path.match(/^\/api\/tenants\/([^/]+)\/decisions\/bulk-decide$/);
            if (method === 'POST' && bulkDecideMatch) {
                const tenantId = decodeURIComponent(bulkDecideMatch[1]);
                const tenant = await repo.getTenant(tenantId);
                if (!tenant) {
                    throw new HttpError(404, `Tenant "${tenantId}" not found`);
                }
                const body = BulkDecideBodySchema.parse(await readJsonBody(req));
                const decisions = await repo.listDecisions(tenantId);
                const targetDecisions = decisions.filter((d) => d.status === 'pending' && (body.period === undefined || d.period === body.period));
                const updated = await Promise.all(targetDecisions.map((d) => repo.decide(tenantId, d.id, body.action, body.reason)));
                sendJson(res, 200, {
                    updated_count: updated.length,
                    decisions: updated,
                });
                return;
            }
            // POST /api/tenants/:tenantId/sync-nibras
            const syncNibrasMatch = path.match(/^\/api\/tenants\/([^/]+)\/sync-nibras$/);
            if (method === 'POST' && syncNibrasMatch) {
                const tenantId = decodeURIComponent(syncNibrasMatch[1]);
                const body = SyncNibrasBodySchema.parse(await readJsonBody(req));
                const supabaseUrl = process.env.SUPABASE_URL?.trim();
                const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
                const supabaseConfig = !body.storeData && supabaseUrl && supabaseServiceRoleKey
                    ? { url: supabaseUrl, serviceRoleKey: supabaseServiceRoleKey }
                    : undefined;
                if (!body.storeData && !supabaseConfig) {
                    throw new HttpError(400, 'storeData is required when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not configured');
                }
                const synced = await syncAndSolveNibras({
                    tenantId,
                    repo,
                    config: body.config,
                    storeData: body.storeData,
                    supabaseConfig,
                    llm,
                });
                sendJson(res, 200, {
                    run: synced.run,
                    bottlenecks: synced.bottlenecks,
                    proposals: synced.proposals,
                    explanation: synced.explanation,
                    graph_version: synced.graphVersion,
                });
                return;
            }
            sendJson(res, 404, { error: `Route not found: ${method} ${path}` });
        }
        catch (err) {
            if (err instanceof HttpError) {
                sendJson(res, err.statusCode, { error: err.message, ...err.extra });
                return;
            }
            if (err instanceof SolverStatusError) {
                if (err.status === 'infeasible') {
                    const conflicts = await diagnoseInfeasibility(err.graph);
                    sendJson(res, 422, {
                        error: conflicts.length > 0
                            ? `النموذج غير قابل للحل: توجد قيود متعارضة. ${conflicts[0].message_ar}`
                            : 'النموذج غير قابل للحل: توجد قيود متعارضة لا يمكن تحقيقها معاً.',
                        error_code: 'INFEASIBLE',
                        solver_status: err.status,
                        conflicts,
                        graph: err.graph,
                    });
                    return;
                }
                sendJson(res, 422, {
                    error: `تعذّر الوصول إلى حل أمثل (حالة الحلّال: ${err.status}).`,
                    error_code: 'SOLVER_NOT_OPTIMAL',
                    solver_status: err.status,
                });
                return;
            }
            if (err instanceof LlmApiError) {
                console.error('[llm]', err.message);
                if (err.status === 429) {
                    const retryAfter = err.retryAfterSec ?? 30;
                    sendJson(res, 503, {
                        error: `خدمة نموذج اللغة مشغولة حالياً (تم بلوغ حد الاستخدام). حاول مرة أخرى بعد ${retryAfter} ثانية.`,
                        error_code: 'LLM_RATE_LIMITED',
                        retry_after_seconds: retryAfter,
                    }, { 'Retry-After': String(retryAfter) });
                    return;
                }
                sendJson(res, 502, {
                    error: 'تعذّر الاتصال بخدمة نموذج اللغة. حاول مرة أخرى لاحقاً.',
                    error_code: 'LLM_ERROR',
                    llm_status: err.status,
                });
                return;
            }
            if (err instanceof ZodError) {
                sendJson(res, 400, { error: 'Validation error', details: err.issues });
                return;
            }
            const message = err instanceof Error ? err.message : 'Internal error';
            const status = message.toLowerCase().includes('not found') ? 404 : 422;
            sendJson(res, status, { error: message });
        }
    });
}
