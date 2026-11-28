import { randomUUID } from 'node:crypto';
import { OntologyGraphSchema } from './schema.js';
/**
 * Zero-dependency in-memory implementation of DecisionEngineRepository
 * mirroring the 5 PostgreSQL tables in db/schema.sql.
 */
export class InMemoryDecisionRepository {
    tenants = new Map();
    graphs = new Map();
    snapshots = new Map();
    runs = new Map();
    decisions = new Map();
    async createTenant(input, initialGraph) {
        if (this.tenants.has(input.id)) {
            throw new Error(`Tenant "${input.id}" already exists`);
        }
        const validatedGraph = OntologyGraphSchema.parse(initialGraph);
        const now = new Date().toISOString();
        const tenant = {
            id: input.id,
            name: input.name,
            currency: input.currency ?? 'USD',
            webhook_url: input.webhook_url ?? null,
            created_at: now,
        };
        this.tenants.set(tenant.id, tenant);
        const graphRecord = {
            id: randomUUID(),
            tenant_id: tenant.id,
            version: 1,
            graph_json: structuredClone(validatedGraph),
            is_active: true,
            created_at: now,
        };
        this.graphs.set(tenant.id, [graphRecord]);
        return { tenant, graph: graphRecord };
    }
    async getTenant(tenantId) {
        return this.tenants.get(tenantId) ?? null;
    }
    async getActiveGraph(tenantId) {
        const list = this.graphs.get(tenantId) ?? [];
        return list.find((g) => g.is_active) ?? null;
    }
    async saveGraphVersion(tenantId, graph) {
        if (!this.tenants.has(tenantId)) {
            throw new Error(`Tenant "${tenantId}" not found`);
        }
        const validated = OntologyGraphSchema.parse(graph);
        const list = this.graphs.get(tenantId) ?? [];
        let maxVersion = 0;
        for (const g of list) {
            g.is_active = false;
            if (g.version > maxVersion)
                maxVersion = g.version;
        }
        const record = {
            id: randomUUID(),
            tenant_id: tenantId,
            version: maxVersion + 1,
            graph_json: structuredClone(validated),
            is_active: true,
            created_at: new Date().toISOString(),
        };
        list.push(record);
        this.graphs.set(tenantId, list);
        return record;
    }
    async saveSnapshot(tenantId, snapshot) {
        if (!this.tenants.has(tenantId)) {
            throw new Error(`Tenant "${tenantId}" not found`);
        }
        const record = {
            id: randomUUID(),
            tenant_id: tenantId,
            snapshot_json: structuredClone(snapshot),
            captured_at: snapshot.timestamp,
        };
        const list = this.snapshots.get(tenantId) ?? [];
        list.push(record);
        this.snapshots.set(tenantId, list);
        return record;
    }
    async saveSolverRun(run) {
        if (!this.tenants.has(run.tenant_id)) {
            throw new Error(`Tenant "${run.tenant_id}" not found`);
        }
        const record = {
            ...run,
            id: run.id ?? randomUUID(),
            created_at: run.created_at ?? new Date().toISOString(),
        };
        const list = this.runs.get(run.tenant_id) ?? [];
        list.push(record);
        this.runs.set(run.tenant_id, list);
        return record;
    }
    async getLatestSolverRun(tenantId) {
        const list = this.runs.get(tenantId) ?? [];
        return list.length > 0 ? list[list.length - 1] : null;
    }
    async saveDecisions(decisions) {
        const saved = [];
        for (const d of decisions) {
            if (this.decisions.has(d.id)) {
                throw new Error(`Decision "${d.id}" already exists`);
            }
            const copy = structuredClone(d);
            this.decisions.set(copy.id, copy);
            saved.push(copy);
        }
        return saved;
    }
    async listDecisions(tenantId, filter) {
        return Array.from(this.decisions.values()).filter((d) => {
            if (d.tenant_id !== tenantId)
                return false;
            if (filter?.status !== undefined && d.status !== filter.status)
                return false;
            if (filter?.run_id !== undefined && d.run_id !== filter.run_id)
                return false;
            return true;
        });
    }
    async getDecision(tenantId, decisionId) {
        const found = this.decisions.get(decisionId);
        if (!found || found.tenant_id !== tenantId)
            return null;
        return found;
    }
    async decide(tenantId, decisionId, action, reason) {
        const existing = await this.getDecision(tenantId, decisionId);
        if (!existing) {
            throw new Error(`Decision "${decisionId}" not found for tenant "${tenantId}"`);
        }
        if (existing.status !== 'pending') {
            throw new Error(`Decision "${decisionId}" is already "${existing.status}" and cannot be modified`);
        }
        const now = new Date().toISOString();
        const updated = {
            ...existing,
            status: action === 'approve' ? 'approved' : 'rejected',
            ...(action === 'reject' && reason !== undefined ? { rejection_reason: reason } : {}),
            decided_at: now,
            webhook_payload: {
                ...existing.webhook_payload,
                event: action === 'approve' ? 'decision.approved' : 'decision.rejected',
                ...(action === 'reject' && reason !== undefined ? { reason } : {}),
            },
        };
        this.decisions.set(updated.id, updated);
        return updated;
    }
}
