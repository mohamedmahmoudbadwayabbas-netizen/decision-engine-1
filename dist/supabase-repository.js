import { OntologyGraphSchema } from './schema.js';
/**
 * Production PostgreSQL / Supabase PostgREST implementation of DecisionEngineRepository
 * using Node's built-in fetch (zero external SDK dependencies).
 */
export class SupabaseDecisionRepository {
    baseUrl;
    serviceRoleKey;
    fetchImpl;
    constructor(config) {
        this.baseUrl = config.url.replace(/\/+$/, '');
        this.serviceRoleKey = config.serviceRoleKey;
        this.fetchImpl = config.fetchFn ?? fetch;
    }
    async request(path, init = {}) {
        const url = `${this.baseUrl}/rest/v1${path}`;
        const res = await this.fetchImpl(url, {
            ...init,
            headers: {
                apikey: this.serviceRoleKey,
                Authorization: `Bearer ${this.serviceRoleKey}`,
                'Content-Type': 'application/json',
                Prefer: 'return=representation',
                ...(init.headers ?? {}),
            },
        });
        if (!res.ok) {
            const errorText = await res.text();
            throw new Error(`Supabase PostgREST error (${res.status} ${res.statusText}) on ${init.method ?? 'GET'} ${path}: ${errorText}`);
        }
        const text = await res.text();
        if (!text)
            return undefined;
        return JSON.parse(text);
    }
    async createTenant(input, initialGraph) {
        const validatedGraph = OntologyGraphSchema.parse(initialGraph);
        const tenants = await this.request('/tenants', {
            method: 'POST',
            body: JSON.stringify({
                id: input.id,
                name: input.name,
                currency: input.currency ?? 'USD',
                webhook_url: input.webhook_url ?? null,
            }),
        });
        const graphs = await this.request('/ontology_graphs', {
            method: 'POST',
            body: JSON.stringify({
                tenant_id: input.id,
                version: 1,
                graph_json: validatedGraph,
                is_active: true,
            }),
        });
        return { tenant: tenants[0], graph: graphs[0] };
    }
    async getTenant(tenantId) {
        const rows = await this.request(`/tenants?id=eq.${encodeURIComponent(tenantId)}&limit=1`);
        return rows[0] ?? null;
    }
    async getActiveGraph(tenantId) {
        const rows = await this.request(`/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&is_active=eq.true&order=version.desc&limit=1`);
        return rows[0] ?? null;
    }
    async saveGraphVersion(tenantId, graph) {
        const validatedGraph = OntologyGraphSchema.parse(graph);
        const latest = await this.request(`/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&select=version&order=version.desc&limit=1`);
        const nextVersion = (latest[0]?.version ?? 0) + 1;
        await this.request(`/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&is_active=eq.true`, {
            method: 'PATCH',
            body: JSON.stringify({ is_active: false }),
        });
        const inserted = await this.request('/ontology_graphs', {
            method: 'POST',
            body: JSON.stringify({
                tenant_id: tenantId,
                version: nextVersion,
                graph_json: validatedGraph,
                is_active: true,
            }),
        });
        return inserted[0];
    }
    async saveSnapshot(tenantId, snapshot) {
        const rows = await this.request('/state_snapshots', {
            method: 'POST',
            body: JSON.stringify({
                tenant_id: tenantId,
                snapshot_json: snapshot,
                captured_at: snapshot.timestamp,
            }),
        });
        return rows[0];
    }
    async saveSolverRun(run) {
        const rows = await this.request('/solver_runs', {
            method: 'POST',
            body: JSON.stringify({
                ...(run.id !== undefined ? { id: run.id } : {}),
                tenant_id: run.tenant_id,
                graph_version: run.graph_version,
                snapshot_id: run.snapshot_id,
                status: run.status,
                objective_value: run.objective_value,
                solution_json: run.solution_json,
                bottlenecks_json: run.bottlenecks_json,
                duration_ms: run.duration_ms,
                ...(run.created_at !== undefined ? { created_at: run.created_at } : {}),
            }),
        });
        return rows[0];
    }
    async getLatestSolverRun(tenantId) {
        const rows = await this.request(`/solver_runs?tenant_id=eq.${encodeURIComponent(tenantId)}&order=created_at.desc&limit=1`);
        return rows[0] ?? null;
    }
    async saveDecisions(decisions) {
        if (decisions.length === 0)
            return [];
        return this.request('/decision_queue', {
            method: 'POST',
            body: JSON.stringify(decisions),
        });
    }
    async listDecisions(tenantId, filter) {
        let query = `/decision_queue?tenant_id=eq.${encodeURIComponent(tenantId)}&order=created_at.desc`;
        if (filter?.status !== undefined) {
            query += `&status=eq.${encodeURIComponent(filter.status)}`;
        }
        if (filter?.run_id !== undefined) {
            query += `&run_id=eq.${encodeURIComponent(filter.run_id)}`;
        }
        return this.request(query);
    }
    async getDecision(tenantId, decisionId) {
        const rows = await this.request(`/decision_queue?id=eq.${encodeURIComponent(decisionId)}&tenant_id=eq.${encodeURIComponent(tenantId)}&limit=1`);
        return rows[0] ?? null;
    }
    async decide(tenantId, decisionId, action, reason) {
        const existing = await this.getDecision(tenantId, decisionId);
        if (!existing) {
            throw new Error(`Decision "${decisionId}" not found for tenant "${tenantId}"`);
        }
        if (existing.status !== 'pending') {
            throw new Error(`Decision "${decisionId}" is already "${existing.status}" and cannot be modified`);
        }
        const nextStatus = action === 'approve' ? 'approved' : 'rejected';
        const decidedAt = new Date().toISOString();
        const updatedWebhookPayload = {
            ...existing.webhook_payload,
            event: action === 'approve' ? 'decision.approved' : 'decision.rejected',
            ...(action === 'reject' && reason !== undefined ? { reason } : {}),
        };
        const rows = await this.request(`/decision_queue?id=eq.${encodeURIComponent(decisionId)}&tenant_id=eq.${encodeURIComponent(tenantId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
                status: nextStatus,
                decided_at: decidedAt,
                webhook_payload: updatedWebhookPayload,
            }),
        });
        return rows[0];
    }
}
