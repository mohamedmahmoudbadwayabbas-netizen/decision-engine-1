-- Decision Intelligence Engine — Production PostgreSQL / Supabase DDL

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  webhook_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ontology_graphs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  graph_json JSONB NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, version)
);

CREATE INDEX IF NOT EXISTS idx_ontology_graphs_tenant_active
  ON ontology_graphs (tenant_id, is_active);

CREATE TABLE IF NOT EXISTS state_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  snapshot_json JSONB NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_state_snapshots_tenant_captured
  ON state_snapshots (tenant_id, captured_at DESC);

CREATE TABLE IF NOT EXISTS solver_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  graph_version INTEGER NOT NULL,
  snapshot_id UUID NOT NULL REFERENCES state_snapshots(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  objective_value DOUBLE PRECISION NOT NULL,
  solution_json JSONB NOT NULL,
  bottlenecks_json JSONB NOT NULL,
  duration_ms DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_solver_runs_tenant_created
  ON solver_runs (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS decision_queue (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES solver_runs(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  period INTEGER NOT NULL CHECK (period >= 0),
  recommended_quantity DOUBLE PRECISION NOT NULL,
  expected_profit_contribution DOUBLE PRECISION NOT NULL,
  explanation_text TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  webhook_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_decision_queue_tenant_status
  ON decision_queue (tenant_id, status, created_at DESC);
