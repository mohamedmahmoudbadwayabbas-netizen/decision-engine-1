import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { StateSnapshotSchema, applyStateSnapshot, type StateSnapshot } from './adapter.js';
import { explainRunResults, type LLMProvider } from './ai-bridge.js';
import { analyzeBottlenecks, type Bottleneck } from './analyzer.js';
import { auditSolution } from './auditor.js';
import { cleanSolveResult, compileAndSolve } from './compiler.js';
import { generateProposalsFromRun, type DecisionItem } from './queue.js';
import type {
  DecisionEngineRepository,
  QueuedDecisionRecord,
  SolverRunRecord,
} from './repository.js';
import { OntologyGraphSchema, type OntologyGraph } from './schema.js';
import type { SupabaseConfig } from './supabase-repository.js';

export const NibrasProductRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  title: z.string().optional(),
  price: z.number().nonnegative(),
  cost_price: z.number().nonnegative().optional(),
  stock_quantity: z.number().nonnegative().optional(),
  stock: z.number().nonnegative().optional(),
  min_stock: z.number().nonnegative().optional(),
  min_order_qty: z.number().positive().optional(),
  lead_time_periods: z.number().int().nonnegative().optional(),
  unit_space: z.number().positive().optional(),
  is_active: z.boolean().optional(),
});

export const NibrasOrderItemSchema = z.object({
  product_id: z.string().min(1),
  quantity: z.number().positive(),
  price: z.number().nonnegative().optional(),
});

export const NibrasOrderRowSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  total_amount: z.number().nonnegative().optional(),
  items: z.array(NibrasOrderItemSchema).optional(),
});

export const NibrasOperationalConfigSchema = z.object({
  horizon_periods: z.number().int().min(1).max(30).default(3),
  working_capital_egp: z.number().nonnegative(),
  warehouse_capacity_units: z.number().positive(),
  daily_delivery_capacity: z.number().positive(),
  default_margin_ratio: z.number().min(0.05).max(0.95).default(0.25),
  stockout_penalty: z.number().positive().default(50),
});

export const NibrasStoreDataSchema = z.object({
  products: z.array(NibrasProductRowSchema),
  orders: z.array(NibrasOrderRowSchema).default([]),
});

export type NibrasProductRow = z.infer<typeof NibrasProductRowSchema>;
export type NibrasOrderRow = z.infer<typeof NibrasOrderRowSchema>;
export type NibrasOperationalConfig = z.infer<typeof NibrasOperationalConfigSchema>;
export type NibrasOperationalConfigInput = z.input<typeof NibrasOperationalConfigSchema>;
export type NibrasStoreData = z.infer<typeof NibrasStoreDataSchema>;
export type NibrasStoreDataInput = z.input<typeof NibrasStoreDataSchema>;

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Reads active products and pending/processing orders from a live Supabase store
 * via PostgREST and validates them against Nibras schemas.
 */
export async function fetchNibrasStoreData(
  config: SupabaseConfig,
): Promise<NibrasStoreData> {
  const baseUrl = config.url.replace(/\/+$/, '');
  const fetchImpl = config.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    apikey: config.serviceRoleKey,
    "Content-Type": "application/json",
  };
  if (!config.serviceRoleKey.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${config.serviceRoleKey}`;
  }

  const [prodRes, orderRes] = await Promise.all([
    fetchImpl(`${baseUrl}/rest/v1/products?select=*`, { headers }),
    fetchImpl(
      `${baseUrl}/rest/v1/orders?status=in.(pending,processing)&select=*`,
      { headers },
    ),
  ]);

  if (!prodRes.ok) {
    const errText = await prodRes.text();
    throw new Error(
      `Failed to fetch Nibras products (${prodRes.status} ${prodRes.statusText}): ${errText}`,
    );
  }
  if (!orderRes.ok) {
    const errText = await orderRes.text();
    throw new Error(
      `Failed to fetch Nibras orders (${orderRes.status} ${orderRes.statusText}): ${errText}`,
    );
  }

  const rawProducts = z.array(NibrasProductRowSchema).parse(await prodRes.json());
  const rawOrders = z.array(NibrasOrderRowSchema).parse(await orderRes.json());

  return {
    products: rawProducts.filter((p) => p.is_active !== false),
    orders: rawOrders,
  };
}

/**
 * Compiles live Nibras/Al-Wadi Al-Akhdar products, pending orders, and operational
 * parameters into a validated OntologyGraph and StateSnapshot.
 */
export function buildNibrasGraphAndSnapshot(
  tenantId: string,
  storeDataInput: NibrasStoreDataInput,
  configInput: NibrasOperationalConfigInput,
  timestamp: string = new Date().toISOString(),
): { graph: OntologyGraph; snapshot: StateSnapshot } {
  const storeData = NibrasStoreDataSchema.parse(storeDataInput);
  const config = NibrasOperationalConfigSchema.parse(configInput);

  const activeProducts = storeData.products.filter((p) => p.is_active !== false);
  if (activeProducts.length === 0) {
    throw new Error('Cannot build Nibras graph: no active products found');
  }

  // Aggregate pending/processing order demand per product_id
  const pendingDemandByProduct = new Map<string, number>();
  for (const order of storeData.orders) {
    for (const item of order.items ?? []) {
      pendingDemandByProduct.set(
        item.product_id,
        (pendingDemandByProduct.get(item.product_id) ?? 0) + item.quantity,
      );
    }
  }

  let totalInitialWarehouseUnits = 0;
  for (const prod of activeProducts) {
    const stock = prod.stock_quantity ?? prod.stock ?? 0;
    const unitSpace = prod.unit_space ?? 1;
    totalInitialWarehouseUnits += stock * unitSpace;
  }

  const resources: OntologyGraph['resources'] = [
    {
      id: 'cash_egp',
      type: 'accumulating',
      initial_value: config.working_capital_egp,
      min_bound: 0,
    },
    {
      id: 'warehouse_units',
      type: 'accumulating',
      initial_value: totalInitialWarehouseUnits,
      min_bound: 0,
      max_bound: config.warehouse_capacity_units,
    },
    {
      id: 'daily_delivery_capacity',
      type: 'instantaneous_capacity',
      initial_value: 0,
      max_bound: config.daily_delivery_capacity,
    },
  ];

  const activities: OntologyGraph['activities'] = [];
  const couplingConstraints: OntologyGraph['coupling_constraints'] = [];

  const resourceStates: StateSnapshot['resource_states'] = {
    cash_egp: { initial_value: config.working_capital_egp },
    warehouse_units: {
      initial_value: totalInitialWarehouseUnits,
      max_bound: config.warehouse_capacity_units,
    },
    daily_delivery_capacity: { max_bound: config.daily_delivery_capacity },
  };
  const activityStates: StateSnapshot['activity_states'] = {};

  for (const prod of activeProducts) {
    const cleanId = sanitizeId(prod.id);
    const invResId = `inv_${cleanId}`;
    const buyActId = `buy_${cleanId}`;
    const sellActId = `sell_${cleanId}`;

    const stock = prod.stock_quantity ?? prod.stock ?? 0;
    const unitSpace = prod.unit_space ?? 1;
    const unitCost =
      prod.cost_price ?? prod.price * (1 - config.default_margin_ratio);
    const leadTime = prod.lead_time_periods ?? 0;
    const minBatch =
      prod.min_order_qty !== undefined && prod.min_order_qty > 1
        ? prod.min_order_qty
        : 0;

    const pendingQty = pendingDemandByProduct.get(prod.id) ?? 0;
    const minStock = prod.min_stock ?? 0;
    const demandCap = Math.max(
      10,
      Math.ceil(stock * 0.5) + pendingQty + Math.ceil(minStock),
    );
    const maxBuy = Math.max(demandCap * 2, minBatch, 100);

    resources.push({
      id: invResId,
      type: 'accumulating',
      initial_value: stock,
      min_bound: 0,
    });
    resourceStates[invResId] = { initial_value: stock };

    activities.push({
      id: buyActId,
      var_type: 'integer',
      lower_bound: 0,
      upper_bound: maxBuy,
      min_batch_if_active: minBatch,
      objective_coeff: -unitCost,
      resource_impacts: [
        { resource_id: 'cash_egp', per_unit: -unitCost, lag: 0 },
        { resource_id: invResId, per_unit: 1, lag: leadTime },
        { resource_id: 'warehouse_units', per_unit: unitSpace, lag: leadTime },
      ],
    });

    activities.push({
      id: sellActId,
      var_type: 'integer',
      lower_bound: 0,
      upper_bound: demandCap,
      min_batch_if_active: 0,
      objective_coeff: prod.price,
      resource_impacts: [
        { resource_id: invResId, per_unit: -1, lag: 0 },
        { resource_id: 'warehouse_units', per_unit: -unitSpace, lag: 0 },
        { resource_id: 'cash_egp', per_unit: prod.price, lag: 0 },
        { resource_id: 'daily_delivery_capacity', per_unit: 1, lag: 0 },
      ],
    });
    activityStates[sellActId] = { upper_bound: demandCap };

    const targetSla = Math.min(demandCap, Math.max(pendingQty, minStock));
    if (targetSla > 0) {
      couplingConstraints.push({
        id: `sla_${cleanId}`,
        terms: [{ activity_id: sellActId, coeff: 1, lag: 0 }],
        operator: 'geq',
        rhs: targetSla,
        soft_penalty: config.stockout_penalty,
      });
    }
  }

  const graph = OntologyGraphSchema.parse({
    horizon: { periods: config.horizon_periods, unit: 'day' },
    resources,
    activities,
    coupling_constraints: couplingConstraints,
  });

  const snapshot = StateSnapshotSchema.parse({
    tenant_id: tenantId,
    timestamp,
    resource_states: resourceStates,
    activity_states: activityStates,
  });

  return { graph, snapshot };
}

export interface SyncAndSolveNibrasParams {
  tenantId: string;
  repo: DecisionEngineRepository;
  config: NibrasOperationalConfigInput;
  storeData?: NibrasStoreDataInput;
  supabaseConfig?: SupabaseConfig;
  llm?: LLMProvider;
}

export interface SyncAndSolveNibrasResult {
  run: SolverRunRecord;
  bottlenecks: Bottleneck[];
  proposals: QueuedDecisionRecord[];
  explanation: string;
  graphVersion: number;
}

/**
 * End-to-end orchestrator: reads live Nibras store data (or uses injected storeData),
 * compiles & persists the OntologyGraph version, solves, audits, detects bottlenecks,
 * generates explanations, and queues DecisionItem proposals.
 */
export async function syncAndSolveNibras(
  params: SyncAndSolveNibrasParams,
): Promise<SyncAndSolveNibrasResult> {
  const { tenantId, repo, config, llm } = params;

  let storeData: NibrasStoreDataInput;
  if (params.storeData) {
    storeData = params.storeData;
  } else if (params.supabaseConfig) {
    storeData = await fetchNibrasStoreData(params.supabaseConfig);
  } else {
    throw new Error(
      'syncAndSolveNibras requires either storeData or supabaseConfig',
    );
  }

  const { graph, snapshot } = buildNibrasGraphAndSnapshot(
    tenantId,
    storeData,
    config,
  );

  const existingTenant = await repo.getTenant(tenantId);
  const graphRecord = existingTenant
    ? await repo.saveGraphVersion(tenantId, graph)
    : (
        await repo.createTenant(
          { id: tenantId, name: tenantId, currency: 'EGP' },
          graph,
        )
      ).graph;

  const startMs = performance.now();
  const savedSnapshot = await repo.saveSnapshot(tenantId, snapshot);
  const effectiveGraph = applyStateSnapshot(graphRecord.graph_json, snapshot);
  const rawResult = await compileAndSolve(effectiveGraph);
  auditSolution(effectiveGraph, rawResult);
  // remove solver float noise (e.g. -7e-15) before proposals / purchase orders are generated
  const solveResult = cleanSolveResult(effectiveGraph, rawResult);
  const bottlenecks = analyzeBottlenecks(effectiveGraph, solveResult);

  const runId = randomUUID();
  const proposals = generateProposalsFromRun(
    tenantId,
    effectiveGraph,
    solveResult,
    bottlenecks,
    { runId },
  );
  let explanation: string;
  try {
    explanation = await explainRunResults(effectiveGraph, solveResult, bottlenecks, proposals, llm);
  } catch {
    explanation = await explainRunResults(effectiveGraph, solveResult, bottlenecks, proposals, undefined);
  }
  const durationMs = performance.now() - startMs;

  const run = await repo.saveSolverRun({
    id: runId,
    tenant_id: tenantId,
    graph_version: graphRecord.version,
    snapshot_id: savedSnapshot.id,
    status: solveResult.status,
    objective_value: solveResult.objective_value,
    solution_json: solveResult,
    bottlenecks_json: bottlenecks,
    duration_ms: durationMs,
  });

  const queued = await repo.saveDecisions(
    proposals.map((p) => ({
      ...p,
      explanation_text: explanation,
    })),
  );

  return {
    run,
    bottlenecks,
    proposals: queued,
    explanation,
    graphVersion: graphRecord.version,
  };
}

export interface NibrasActionPayload {
  action_type: 'create_purchase_order' | 'allocate_fulfillment';
  product_id: string;
  period: number;
  quantity: number;
  estimated_egp: number;
  target_table: 'purchase_orders' | 'order_allocations';
  webhook_payload: DecisionItem['webhook_payload'];
}

/**
 * Translates an approved DecisionItem into an idempotent Nibras admin action payload.
 */
export function translateApprovedDecisionToNibrasAction(
  decision: DecisionItem,
): NibrasActionPayload {
  if (decision.status !== 'approved') {
    throw new Error(
      `Cannot translate decision "${decision.id}": status is "${decision.status}", expected "approved"`,
    );
  }

  if (decision.activity_id.startsWith('buy_')) {
    return {
      action_type: 'create_purchase_order',
      product_id: decision.activity_id.slice('buy_'.length),
      period: decision.period,
      quantity: decision.recommended_quantity,
      estimated_egp: decision.expected_profit_contribution,
      target_table: 'purchase_orders',
      webhook_payload: decision.webhook_payload,
    };
  }

  if (decision.activity_id.startsWith('sell_')) {
    return {
      action_type: 'allocate_fulfillment',
      product_id: decision.activity_id.slice('sell_'.length),
      period: decision.period,
      quantity: decision.recommended_quantity,
      estimated_egp: decision.expected_profit_contribution,
      target_table: 'order_allocations',
      webhook_payload: decision.webhook_payload,
    };
  }

  throw new Error(
    `Unsupported Nibras activity_id "${decision.activity_id}" for decision "${decision.id}"`,
  );
}
