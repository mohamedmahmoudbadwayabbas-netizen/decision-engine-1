import { describe, expect, it } from 'vitest';
import { analyzeBottlenecks } from '../src/analyzer.js';
import { auditSolution } from '../src/auditor.js';
import { compileAndSolve } from '../src/compiler.js';
import {
  addCouplingConstraint,
  addResource,
  removeNode,
  updateActivity,
} from '../src/mutator.js';
import type { OntologyGraphInput } from '../src/schema.js';
import { simulateWhatIf } from '../src/simulator.js';

describe('Decision Engine Phase 2 — Mutator, Analyzer & What-If Simulator', () => {
  it('(a) Dynamically adds a warehouse/shipping constraint via mutators and respects it on re-solve', async () => {
    const baseGraph: OntologyGraphInput = {
      horizon: { periods: 2, unit: 'day' },
      resources: [
        {
          id: 'cash',
          type: 'accumulating',
          initial_value: 1000,
          min_bound: 0,
        },
      ],
      activities: [
        {
          id: 'ship_a',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 50,
          objective_coeff: 10,
          resource_impacts: [{ resource_id: 'cash', per_unit: -2, lag: 0 }],
        },
        {
          id: 'ship_b',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 50,
          objective_coeff: 6,
          resource_impacts: [{ resource_id: 'cash', per_unit: -1, lag: 0 }],
        },
      ],
      coupling_constraints: [],
    };

    // Mutate immutably: add warehouse_space capacity and a shipping dock coupling limit
    let mutated = addResource(baseGraph, {
      id: 'warehouse_space',
      type: 'instantaneous_capacity',
      initial_value: 0,
      max_bound: 30,
    });
    mutated = updateActivity(mutated, 'ship_a', {
      resource_impacts: [
        { resource_id: 'cash', per_unit: -2, lag: 0 },
        { resource_id: 'warehouse_space', per_unit: 1, lag: 0 },
      ],
    });
    mutated = addCouplingConstraint(mutated, {
      id: 'daily_shipping_dock',
      terms: [
        { activity_id: 'ship_a', coeff: 1, lag: 0 },
        { activity_id: 'ship_b', coeff: 1, lag: 0 },
      ],
      operator: 'leq',
      rhs: 40,
    });

    // Original graph must remain untouched
    expect(baseGraph.resources).toHaveLength(1);
    expect(baseGraph.coupling_constraints).toHaveLength(0);

    const result = await compileAndSolve(mutated);
    auditSolution(mutated, result);

    // Per period: ship_a capped at 30 by warehouse_space, leaving 10 dock slots for ship_b
    // Objective per period = 30*10 + 10*6 = 360 -> 2 periods = 720
    expect(result.objective_value).toBeCloseTo(720, 6);
    expect(result.activities.ship_a).toEqual([30, 30]);
    expect(result.activities.ship_b).toEqual([10, 10]);

    const bottlenecks = analyzeBottlenecks(mutated, result);
    const keys = bottlenecks.map((b) => b.key);
    expect(keys).toContain('resource_max:warehouse_space:0');
    expect(keys).toContain('resource_max:warehouse_space:1');
    expect(keys).toContain('coupling_leq:daily_shipping_dock:0');
    expect(keys).toContain('coupling_leq:daily_shipping_dock:1');
  });

  it('(b) simulateWhatIf budget increase computes exact objectiveDelta and bottleneck transitions', async () => {
    const baseGraph: OntologyGraphInput = {
      horizon: { periods: 1 },
      resources: [
        {
          id: 'budget',
          type: 'accumulating',
          initial_value: 20,
          min_bound: 0,
        },
        {
          id: 'machine_hrs',
          type: 'instantaneous_capacity',
          initial_value: 0,
          max_bound: 10,
        },
      ],
      activities: [
        {
          id: 'make_widget',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 100,
          objective_coeff: 15,
          resource_impacts: [
            { resource_id: 'budget', per_unit: -4, lag: 0 },
            { resource_id: 'machine_hrs', per_unit: 1, lag: 0 },
          ],
        },
      ],
      coupling_constraints: [],
    };

    const sim = await simulateWhatIf(baseGraph, [
      { type: 'update_resource', id: 'budget', patch: { initial_value: 60 } },
    ]);

    // Baseline: budget=20 -> make_widget=5 -> obj=75 (budget hits min_bound=0)
    expect(sim.baseline.solution.objective_value).toBeCloseTo(75, 6);
    expect(sim.baseline.solution.activities.make_widget[0]).toBeCloseTo(5, 6);

    // Scenario: budget=60 -> machine_hrs=10 binds -> make_widget=10 -> obj=150
    expect(sim.scenario.solution.objective_value).toBeCloseTo(150, 6);
    expect(sim.scenario.solution.activities.make_widget[0]).toBeCloseTo(10, 6);

    expect(sim.objectiveDelta).toBeCloseTo(75, 6);
    expect(sim.activityDeltas.make_widget[0]).toBeCloseTo(5, 6);

    expect(sim.resolvedBottlenecks.map((b) => b.key)).toContain('resource_min:budget:0');
    expect(sim.newBottlenecks.map((b) => b.key)).toContain('resource_max:machine_hrs:0');
  });

  it('(c) removeNode cleans up downstream resource_impacts and coupling_constraints', () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 1 },
      resources: [
        { id: 'cash', type: 'accumulating', initial_value: 100, min_bound: 0 },
        { id: 'steel', type: 'accumulating', initial_value: 50, min_bound: 0 },
      ],
      activities: [
        {
          id: 'act_a',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          objective_coeff: 5,
          resource_impacts: [
            { resource_id: 'cash', per_unit: -2, lag: 0 },
            { resource_id: 'steel', per_unit: -1, lag: 0 },
          ],
        },
        {
          id: 'act_b',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          objective_coeff: 3,
          resource_impacts: [{ resource_id: 'cash', per_unit: -1, lag: 0 }],
        },
      ],
      coupling_constraints: [
        {
          id: 'only_a',
          terms: [{ activity_id: 'act_a', coeff: 1, lag: 0 }],
          operator: 'leq',
          rhs: 5,
        },
        {
          id: 'shared_ab',
          terms: [
            { activity_id: 'act_a', coeff: 1, lag: 0 },
            { activity_id: 'act_b', coeff: 1, lag: 0 },
          ],
          operator: 'leq',
          rhs: 8,
        },
      ],
    };

    // 1. Remove resource 'steel' -> stripped from act_a.resource_impacts
    const withoutSteel = removeNode(graph, 'resource', 'steel');
    expect(withoutSteel.resources.map((r) => r.id)).toEqual(['cash']);
    expect(withoutSteel.activities[0].resource_impacts).toEqual([
      { resource_id: 'cash', per_unit: -2, lag: 0 },
    ]);

    // 2. Remove activity 'act_a' -> 'only_a' dropped (empty terms), 'shared_ab' retains only 'act_b'
    const withoutActA = removeNode(withoutSteel, 'activity', 'act_a');
    expect(withoutActA.activities.map((a) => a.id)).toEqual(['act_b']);
    expect(withoutActA.coupling_constraints).toHaveLength(1);
    expect(withoutActA.coupling_constraints[0].id).toBe('shared_ab');
    expect(withoutActA.coupling_constraints[0].terms).toEqual([
      { activity_id: 'act_b', coeff: 1, lag: 0 },
    ]);
  });
});
