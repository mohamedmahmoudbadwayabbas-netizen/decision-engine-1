import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildNibrasGraphAndSnapshot,
  fetchNibrasStoreData,
  syncAndSolveNibras,
  translateApprovedDecisionToNibrasAction,
  type NibrasOperationalConfigInput,
  type NibrasStoreDataInput,
} from '../src/nibras-connector.js';
import { InMemoryDecisionRepository } from '../src/repository.js';
import { createDecisionEngineServer } from '../src/server.js';

const MOCK_STORE_DATA: NibrasStoreDataInput = {
  products: [
    {
      id: 'olive-oil-1l',
      name: 'Al-Wadi Olive Oil 1L',
      price: 200,
      cost_price: 120,
      stock_quantity: 5, // low stock!
      min_stock: 10,
      min_order_qty: 10, // MOQ = 10
      lead_time_periods: 1, // arrives t + 1
      unit_space: 1,
      is_active: true,
    },
    {
      id: 'dates-box-500g',
      name: 'Medjool Dates 500g',
      price: 150,
      cost_price: 90,
      stock_quantity: 20,
      min_stock: 5,
      min_order_qty: 1,
      lead_time_periods: 0,
      unit_space: 1,
      is_active: true,
    },
  ],
  orders: [
    {
      id: 'ord-1001',
      status: 'pending',
      total_amount: 1900,
      items: [
        { product_id: 'olive-oil-1l', quantity: 8, price: 200 },
        { product_id: 'dates-box-500g', quantity: 2, price: 150 },
      ],
    },
  ],
};

const OPERATIONAL_CONFIG: NibrasOperationalConfigInput = {
  horizon_periods: 3,
  working_capital_egp: 10000,
  warehouse_capacity_units: 200,
  daily_delivery_capacity: 40,
  default_margin_ratio: 0.25,
  stockout_penalty: 50,
};

describe('Decision Engine Phase 6 — Al-Wadi Al-Akhdar & Nibras Live Connector', () => {
  const serversToClose: Array<ReturnType<typeof createDecisionEngineServer>> = [];

  afterAll(async () => {
    await Promise.all(
      serversToClose.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('(a) fetchNibrasStoreData & buildNibrasGraphAndSnapshot compile live products and pending orders', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/v1/products')) {
        return new Response(
          JSON.stringify([
            ...MOCK_STORE_DATA.products,
            {
              id: 'archived-sku',
              name: 'Archived Item',
              price: 50,
              is_active: false,
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/rest/v1/orders')) {
        return new Response(JSON.stringify(MOCK_STORE_DATA.orders), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const fetched = await fetchNibrasStoreData({
      url: 'https://nibras.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn: mockFetch,
    });

    expect(fetched.products).toHaveLength(2);
    expect(fetched.orders).toHaveLength(1);

    const { graph, snapshot } = buildNibrasGraphAndSnapshot(
      'nibras',
      fetched,
      OPERATIONAL_CONFIG,
      '2026-11-28T12:00:00Z',
    );

    expect(graph.resources.map((r) => r.id)).toEqual([
      'cash_egp',
      'warehouse_units',
      'daily_delivery_capacity',
      'inv_olive-oil-1l',
      'inv_dates-box-500g',
    ]);
    const buyOlive = graph.activities.find((a) => a.id === 'buy_olive-oil-1l');
    expect(buyOlive?.min_batch_if_active).toBe(10);
    expect(
      buyOlive?.resource_impacts.find((i) => i.resource_id === 'inv_olive-oil-1l')?.lag,
    ).toBe(1);
    expect(snapshot.resource_states['inv_olive-oil-1l']?.initial_value).toBe(5);
  });

  it('(b) syncAndSolveNibras persists graph, run, proposals, and translates approved procurement action', async () => {
    const repo = new InMemoryDecisionRepository();

    const result = await syncAndSolveNibras({
      tenantId: 'nibras',
      repo,
      config: OPERATIONAL_CONFIG,
      storeData: MOCK_STORE_DATA,
    });

    expect(result.graphVersion).toBe(1);
    expect(result.run.status).toBe('optimal');
    expect(result.run.objective_value).toBeGreaterThan(0);
    expect(result.proposals.length).toBeGreaterThan(0);

    const buyProposal = result.proposals.find((p) => p.activity_id === 'buy_olive-oil-1l');
    expect(buyProposal).toBeDefined();
    expect(buyProposal!.recommended_quantity).toBeGreaterThanOrEqual(10); // respects MOQ = 10

    const approved = await repo.decide('nibras', buyProposal!.id, 'approve');
    const action = translateApprovedDecisionToNibrasAction(approved);

    expect(action.action_type).toBe('create_purchase_order');
    expect(action.target_table).toBe('purchase_orders');
    expect(action.product_id).toBe('olive-oil-1l');
    expect(action.quantity).toBe(buyProposal!.recommended_quantity);
    expect(action.webhook_payload.event).toBe('decision.approved');
  });

  it('(c) POST /api/tenants/:tenantId/sync-nibras executes end-to-end over HTTP', async () => {
    const repo = new InMemoryDecisionRepository();
    const server = createDecisionEngineServer(repo);
    serversToClose.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const res = await fetch(`${baseUrl}/api/tenants/nibras/sync-nibras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: OPERATIONAL_CONFIG,
        storeData: MOCK_STORE_DATA,
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      graph_version: number;
      run: { status: string; objective_value: number };
      proposals: Array<{ id: string }>;
      explanation: string;
    };

    expect(json.graph_version).toBe(1);
    expect(json.run.status).toBe('optimal');
    expect(json.run.objective_value).toBeGreaterThan(0);
    expect(json.proposals.length).toBeGreaterThan(0);
    expect(json.explanation).toContain('Objective Value:');
  });
});
