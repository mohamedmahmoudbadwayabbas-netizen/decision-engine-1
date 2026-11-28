import type { StateSnapshot } from './adapter.js';
import type { DecisionStatus } from './queue.js';
import type {
  CreateTenantInput,
  DecisionEngineRepository,
  OntologyGraphRecord,
  QueuedDecisionRecord,
  SolverRunRecord,
  StateSnapshotRecord,
  TenantRecord,
} from './repository.js';
import { OntologyGraphSchema, type OntologyGraph } from './schema.js';

export interface SupabaseConfig {
  url: string;
  serviceRoleKey: string;
  fetchFn?: typeof fetch;
}

/**
 * Production PostgreSQL / Supabase PostgREST implementation of DecisionEngineRepository
 * using Node's built-in fetch (zero external SDK dependencies).
 */
export class SupabaseDecisionRepository implements DecisionEngineRepository {
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SupabaseConfig) {
    this.baseUrl = config.url.replace(/\/+$/, '');
    this.serviceRoleKey = config.serviceRoleKey;
    this.fetchImpl = config.fetchFn ?? fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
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
      throw new Error(
        `Supabase PostgREST error (${res.status} ${res.statusText}) on ${init.method ?? 'GET'} ${path}: ${errorText}`,
      );
    }

    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async createTenant(
    input: CreateTenantInput,
    initialGraph: OntologyGraph,
  ): Promise<{ tenant: TenantRecord; graph: OntologyGraphRecord }> {
    const validatedGraph = OntologyGraphSchema.parse(initialGraph);

    const tenants = await this.request<TenantRecord[]>('/tenants', {
      method: 'POST',
      body: JSON.stringify({
        id: input.id,
        name: input.name,
        currency: input.currency ?? 'USD',
        webhook_url: input.webhook_url ?? null,
      }),
    });

    const graphs = await this.request<OntologyGraphRecord[]>('/ontology_graphs', {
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

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    const rows = await this.request<TenantRecord[]>(
      `/tenants?id=eq.${encodeURIComponent(tenantId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async getActiveGraph(tenantId: string): Promise<OntologyGraphRecord | null> {
    const rows = await this.request<OntologyGraphRecord[]>(
      `/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&is_active=eq.true&order=version.desc&limit=1`,
    );
    return rows[0] ?? null;
  }

  async saveGraphVersion(tenantId: string, graph: OntologyGraph): Promise<OntologyGraphRecord> {
    const validatedGraph = OntologyGraphSchema.parse(graph);

    const latest = await this.request<Array<{ version: number }>>(
      `/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&select=version&order=version.desc&limit=1`,
    );
    const nextVersion = (latest[0]?.version ?? 0) + 1;

    await this.request<OntologyGraphRecord[]>(
      `/ontology_graphs?tenant_id=eq.${encodeURIComponent(tenantId)}&is_active=eq.true`,
      {
        method: 'PATCH',
        body: JSON.stringify({ is_active: false }),
      },
    );

    const inserted = await this.request<OntologyGraphRecord[]>('/ontology_graphs', {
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

  async saveSnapshot(tenantId: string, snapshot: StateSnapshot): Promise<StateSnapshotRecord> {
    const rows = await this.request<StateSnapshotRecord[]>('/state_snapshots', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: tenantId,
        snapshot_json: snapshot,
        captured_at: snapshot.timestamp,
      }),
    });
    return rows[0];
  }

  async saveSolverRun(
    run: Omit<SolverRunRecord, 'id' | 'created_at'> & { id?: string; created_at?: string },
  ): Promise<SolverRunRecord> {
    const rows = await this.request<SolverRunRecord[]>('/solver_runs', {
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

  async getLatestSolverRun(tenantId: string): Promise<SolverRunRecord | null> {
    const rows = await this.request<SolverRunRecord[]>(
      `/solver_runs?tenant_id=eq.${encodeURIComponent(tenantId)}&order=created_at.desc&limit=1`,
    );
    return rows[0] ?? null;
  }

  async saveDecisions(decisions: QueuedDecisionRecord[]): Promise<QueuedDecisionRecord[]> {
    if (decisions.length === 0) return [];
    return this.request<QueuedDecisionRecord[]>('/decision_queue', {
      method: 'POST',
      body: JSON.stringify(decisions),
    });
  }

  async listDecisions(
    tenantId: string,
    filter?: { status?: DecisionStatus; run_id?: string },
  ): Promise<QueuedDecisionRecord[]> {
    let query = `/decision_queue?tenant_id=eq.${encodeURIComponent(tenantId)}&order=created_at.desc`;
    if (filter?.status !== undefined) {
      query += `&status=eq.${encodeURIComponent(filter.status)}`;
    }
    if (filter?.run_id !== undefined) {
      query += `&run_id=eq.${encodeURIComponent(filter.run_id)}`;
    }
    return this.request<QueuedDecisionRecord[]>(query);
  }

  async getDecision(tenantId: string, decisionId: string): Promise<QueuedDecisionRecord | null> {
    const rows = await this.request<QueuedDecisionRecord[]>(
      `/decision_queue?id=eq.${encodeURIComponent(decisionId)}&tenant_id=eq.${encodeURIComponent(tenantId)}&limit=1`,
    );
    return rows[0] ?? null;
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

    const nextStatus: DecisionStatus = action === 'approve' ? 'approved' : 'rejected';
    const decidedAt = new Date().toISOString();
    const updatedWebhookPayload = {
      ...existing.webhook_payload,
      event: action === 'approve' ? ('decision.approved' as const) : ('decision.rejected' as const),
      ...(action === 'reject' && reason !== undefined ? { reason } : {}),
    };

    const rows = await this.request<QueuedDecisionRecord[]>(
      `/decision_queue?id=eq.${encodeURIComponent(decisionId)}&tenant_id=eq.${encodeURIComponent(tenantId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextStatus,
          decided_at: decidedAt,
          webhook_payload: updatedWebhookPayload,
        }),
      },
    );

    return rows[0];
  }
}
