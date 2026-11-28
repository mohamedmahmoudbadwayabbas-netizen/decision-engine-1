import { describe, expect, it } from 'vitest';
import { applyStateSnapshot } from '../src/adapter.js';
import type { LLMProvider } from '../src/ai-bridge.js';
import { auditSolution } from '../src/auditor.js';
import { compileAndSolve } from '../src/compiler.js';
import {
  groundRawPayloadToSnapshot,
  suggestGroundingProfile,
  type GroundingProfileInput,
} from '../src/grounding.js';
import {
  getVerticalTemplate,
  instantiateTemplate,
  listVerticalTemplates,
} from '../src/templates.js';

describe('Decision Engine Phase 4 — Vertical Templates & Semantic Grounding', () => {
  it('(a) Instantiates ecommerce_supermarket template with overrides, solves, and audits', async () => {
    const allTemplates = listVerticalTemplates();
    expect(allTemplates.map((t) => t.vertical)).toEqual([
      'ecommerce_supermarket',
      'manufacturing_fmcg',
      'logistics_fleet',
    ]);

    const tpl = getVerticalTemplate('ecommerce_supermarket');
    expect(tpl.questions.length).toBeGreaterThanOrEqual(3);

    const graph = instantiateTemplate('ecommerce_supermarket', {
      horizonPeriods: 2,
      initialValues: {
        cash: 3000,
        warehouse_space: 30,
      },
    });

    expect(graph.horizon.periods).toBe(2);
    const result = await compileAndSolve(graph);
    auditSolution(graph, result);

    // Day 0: warehouse=30, max fulfillment=50 -> fulfill[0]=30, procure[0]=50 (cash=3000+3300-2000=4300)
    // Day 1: warehouse=50, fulfill[1]=50 -> total fulfill=80*110=8800, procure=50*-40=-2000 -> obj=6800
    expect(result.objective_value).toBeCloseTo(6800, 6);
    expect(result.activities.fulfill_orders).toEqual([30, 50]);
  });

  it('(b) Grounds raw POS/ERP payload with unit multipliers into StateSnapshot and solves', async () => {
    const baseGraph = instantiateTemplate('ecommerce_supermarket', { horizonPeriods: 2 });

    const profile: GroundingProfileInput = {
      profile_name: 'pos_erp_v1',
      rules: [
        {
          source_field: 'erp_bank_balance_k_egp',
          target_type: 'resource',
          target_id: 'cash',
          target_property: 'initial_value',
          multiplier: 1000,
        },
        {
          source_field: 'wms_on_hand_units',
          target_type: 'resource',
          target_id: 'warehouse_space',
          target_property: 'initial_value',
          multiplier: 1,
        },
        {
          source_field: 'daily_demand_forecast',
          target_type: 'activity',
          target_id: 'fulfill_orders',
          target_property: 'upper_bound',
          multiplier: 1,
        },
        {
          source_field: 'optional_missing_field',
          target_type: 'resource',
          target_id: 'daily_fulfillment_capacity',
          target_property: 'max_bound',
          multiplier: 1,
        },
      ],
    };

    const rawPayload = {
      erp_bank_balance_k_egp: 4, // -> 4000
      wms_on_hand_units: 25, // -> 25
      daily_demand_forecast: 35, // -> upper_bound = 35
    };

    const snapshot = groundRawPayloadToSnapshot(
      'nibras',
      '2026-11-28T10:00:00Z',
      rawPayload,
      profile,
    );

    expect(snapshot.resource_states.cash?.initial_value).toBe(4000);
    expect(snapshot.resource_states.warehouse_space?.initial_value).toBe(25);
    expect(snapshot.activity_states.fulfill_orders?.upper_bound).toBe(35);

    const liveGraph = applyStateSnapshot(baseGraph, snapshot);
    const result = await compileAndSolve(liveGraph);
    auditSolution(liveGraph, result);

    // Day 0: fulfill=25 (from initial stock), procure=35 (for day 1)
    // Day 1: fulfill=35 -> total fulfill=60*110=6600, procure=35*-40=-1400 -> obj=5200
    expect(result.objective_value).toBeCloseTo(5200, 6);
    expect(result.activities.fulfill_orders).toEqual([25, 35]);
  });

  it('(c) suggestGroundingProfile validates LLM mappings and filters out unknown graph IDs', async () => {
    const graph = instantiateTemplate('logistics_fleet');
    const mockLlm: LLMProvider = {
      completeJson: async () => ({
        profile_name: 'fleet_erp',
        rules: [
          {
            source_field: 'fuel_card_balance',
            target_type: 'resource',
            target_id: 'fuel_budget',
            target_property: 'initial_value',
            multiplier: 1,
          },
          {
            source_field: 'hallucinated_metric',
            target_type: 'resource',
            target_id: 'non_existent_resource',
            target_property: 'initial_value',
            multiplier: 1,
          },
          {
            source_field: 'cold_chain_orders',
            target_type: 'activity',
            target_id: 'refrigerated_delivery_run',
            target_property: 'upper_bound',
            multiplier: 1,
          },
        ],
      }),
      completeText: async () => '',
    };

    const profile = await suggestGroundingProfile(
      graph,
      { fuel_card_balance: 1500, cold_chain_orders: 12 },
      mockLlm,
    );

    expect(profile.profile_name).toBe('fleet_erp');
    expect(profile.rules).toHaveLength(2);
    expect(profile.rules.map((r) => r.target_id)).toEqual([
      'fuel_budget',
      'refrigerated_delivery_run',
    ]);
  });
});
