import { randomUUID } from 'node:crypto';
import type { StateSnapshot } from './adapter.js';
import type { Bottleneck } from './analyzer.js';
import type { SolveResult } from './compiler.js';
import type { DecisionItem, DecisionStatus } from './queue.js';
import { OntologyGraphSchema, type OntologyGraph } from './schema.js';

export interface TenantRecord {
  id: string;
  name: string;
  currency: string;
  webhook_url: string | null;
  created_at: string;
}

export interface OntologyGraphRecord {
  id: string;
  tenant_id: string;
  version: number;
  graph_json: OntologyGraph;
  is_active: boolean;
  created_at: string;
}

export interface StateSnapshotRecord {
  id: string;
  tenant_id: string;
  snapshot_json: StateSnapshot;
  captured_at: string;
}

export interface SolverRunRecord {
  id: string;
  tenant_id: string;
  graph_version: number;
  snapshot_id: string;
  status: string;
  objective_value: number;
  solution_json: SolveResult;
  bottlenecks_json: Bottleneck[];
  duration_ms: number;
  created_at: string;
}

export interface QueuedDecisionRecord extends DecisionItem {
  explanation_text: string | null;
}

export interface CreateTenantInput {
  id: string;
  name: string;
  currency?: string;
  webhook_url?: string | null;
}

export interface DecisionEngineRepository {
  createTenant(
    input: CreateTenantInput,
    initialGraph: OntologyGraph,
  ): Promise<{ tenant: TenantRecord; graph: OntologyGraphRecord }>;
  getTenant(tenantId: string): Promise<TenantRecord | null>;
  getActiveGraph(tenantId: string): Promise<OntologyGraphRecord | null>;
  saveGraphVersion(tenantId: string, graph: OntologyGraph): Promise<OntologyGraphRecord>;
  saveSnapshot(tenantId: string, snapshot: StateSnapshot): Promise<StateSnapshotRecord>;
  saveSolverRun(
    run: Omit<SolverRunRecord, 'id' | 'created_at'> & { id?: string; created_at?: string },
  ): Promise<SolverRunRecord>;
  getLatestSolverRun(tenantId: string): Promise<SolverRunRecord | null>;
  saveDecisions(decisions: QueuedDecisionRecord[]): Promise<QueuedDecisionRecord[]>;
  listDecisions(
    tenantId: string,
    filter?: { status?: DecisionStatus; run_id?: string },
  ): Promise<QueuedDecisionRecord[]>;
  getDecision(tenantId: string, decisionId: string): Promise<QueuedDecisionRecord | null>;
  decide(
    tenantId: string,
    decisionId: string,
    action: 'approve' | 'reject',
    reason?: string,
  ): Promise<QueuedDecisionRecord>;
}

/**
 * Zero-dependency in-memory implementation of DecisionEngineRepository
 * mirroring the 5 PostgreSQL tables in db/schema.sql.
 */
export class InMemoryDecisionRepository implements DecisionEngineRepository {
  private readonly tenants = new Map<string, TenantRecord>();
  private readonly graphs = new Map<string, OntologyGraphRecord[]>();
  private readonly snapshots = new Map<string, StateSnapshotRecord[]>();
  private readonly runs = new Map<string, SolverRunRecord[]>();
  private readonly decisions = new Map<string, QueuedDecisionRecord>();

  async createTenant(
    input: CreateTenantInput,
    initialGraph: OntologyGraph,
  ): Promise<{ tenant: TenantRecord; graph: OntologyGraphRecord }> {
    if (this.tenants.has(input.id)) {
      throw new Error(`Tenant "${input.id}" already exists`);
    }

    const validatedGraph = OntologyGraphSchema.parse(initialGraph);
    const now = new Date().toISOString();

    const tenant: TenantRecord = {
      id: input.id,
      name: input.name,
      currency: input.currency ?? 'USD',
      webhook_url: input.webhook_url ?? null,
      created_at: now,
    };
    this.tenants.set(tenant.id, tenant);

    const graphRecord: OntologyGraphRecord = {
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

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    return this.tenants.get(tenantId) ?? null;
  }

  async getActiveGraph(tenantId: string): Promise<OntologyGraphRecord | null> {
    const list = this.graphs.get(tenantId) ?? [];
    return list.find((g) => g.is_active) ?? null;
  }

  async saveGraphVersion(tenantId: string, graph: OntologyGraph): Promise<OntologyGraphRecord> {
    if (!this.tenants.has(tenantId)) {
      throw new Error(`Tenant "${tenantId}" not found`);
    }
    const validated = OntologyGraphSchema.parse(graph);
    const list = this.graphs.get(tenantId) ?? [];

    let maxVersion = 0;
    for (const g of list) {
      g.is_active = false;
      if (g.version > maxVersion) maxVersion = g.version;
    }

    const record: OntologyGraphRecord = {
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

  async saveSnapshot(tenantId: string, snapshot: StateSnapshot): Promise<StateSnapshotRecord> {
    if (!this.tenants.has(tenantId)) {
      throw new Error(`Tenant "${tenantId}" not found`);
    }
    const record: StateSnapshotRecord = {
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

  async saveSolverRun(
    run: Omit<SolverRunRecord, 'id' | 'created_at'> & { id?: string; created_at?: string },
  ): Promise<SolverRunRecord> {
    if (!this.tenants.has(run.tenant_id)) {
      throw new Error(`Tenant "${run.tenant_id}" not found`);
    }
    const record: SolverRunRecord = {
      ...run,
      id: run.id ?? randomUUID(),
      created_at: run.created_at ?? new Date().toISOString(),
    };
    const list = this.runs.get(run.tenant_id) ?? [];
    list.push(record);
    this.runs.set(run.tenant_id, list);
    return record;
  }

  async getLatestSolverRun(tenantId: string): Promise<SolverRunRecord | null> {
    const list = this.runs.get(tenantId) ?? [];
    return list.length > 0 ? list[list.length - 1] : null;
  }

  async saveDecisions(decisions: QueuedDecisionRecord[]): Promise<QueuedDecisionRecord[]> {
    const saved: QueuedDecisionRecord[] = [];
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

  async listDecisions(
    tenantId: string,
    filter?: { status?: DecisionStatus; run_id?: string },
  ): Promise<QueuedDecisionRecord[]> {
    return Array.from(this.decisions.values()).filter((d) => {
      if (d.tenant_id !== tenantId) return false;
      if (filter?.status !== undefined && d.status !== filter.status) return false;
      if (filter?.run_id !== undefined && d.run_id !== filter.run_id) return false;
      return true;
    });
  }

  async getDecision(tenantId: string, decisionId: string): Promise<QueuedDecisionRecord | null> {
    const found = this.decisions.get(decisionId);
    if (!found || found.tenant_id !== tenantId) return null;
    return found;
  }

  async decide(
    tenantId: string,
    decisionId: string,
    action: 'approve' | 'reject',
    reason?: string,
  ): Promise<QueuedDecisionRecord> {
    const existing = await this.getDecision(tenantId, decisionId);
    if (!existing) {
      throw new Error(`Decision "${decisionId}" not found for tenant "${tenantId}"`);
    }
    if (existing.status !== 'pending') {
      throw new Error(
        `Decision "${decisionId}" is already "${existing.status}" and cannot be modified`,
      );
    }

    const now = new Date().toISOString();
    const updated: QueuedDecisionRecord = {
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
