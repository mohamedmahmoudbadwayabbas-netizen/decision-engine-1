import { describe, expect, it } from 'vitest';
import { auditSolution } from '../src/auditor.js';
import { compileAndSolve } from '../src/compiler.js';
import type { OntologyGraphInput } from '../src/schema.js';

describe('Decision Engine Phase 1 — Golden Tests', () => {
  it('Golden 1: Multi-period accumulating cash & lagged production/sales', async () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 3, unit: 'week' },
      resources: [
        {
          id: 'cash',
          type: 'accumulating',
          initial_value: 100,
          min_bound: 0,
        },
        {
          id: 'inventory',
          type: 'accumulating',
          initial_value: 0,
          min_bound: 0,
        },
      ],
      activities: [
        {
          id: 'produce',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 20,
          objective_coeff: -2,
          resource_impacts: [
            { resource_id: 'cash', per_unit: -5, lag: 0 },
            { resource_id: 'inventory', per_unit: 1, lag: 1 },
          ],
        },
        {
          id: 'sell',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 15,
          objective_coeff: 12,
          resource_impacts: [
            { resource_id: 'inventory', per_unit: -1, lag: 0 },
            { resource_id: 'cash', per_unit: 12, lag: 0 },
          ],
        },
      ],
      coupling_constraints: [],
    };

    const result = await compileAndSolve(graph);
    auditSolution(graph, result);

    expect(result.status).toBe('optimal');
    expect(result.objective_value).toBeCloseTo(300, 6);
    expect(result.activities.sell[0]).toBeCloseTo(0, 6);
    expect(result.activities.sell[1]).toBeCloseTo(15, 6);
    expect(result.activities.sell[2]).toBeCloseTo(15, 6);
    expect(result.activities.produce[2]).toBeCloseTo(0, 6);
    expect(result.resources.cash[2]).toBeCloseTo(310, 6);
    expect(result.resources.inventory[2]).toBeCloseTo(0, 6);
  });

  it('Golden 2: Instantaneous capacity resource resets each period', async () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 2, unit: 'day' },
      resources: [
        {
          id: 'labor_hours',
          type: 'instantaneous_capacity',
          initial_value: 0,
          max_bound: 10,
        },
      ],
      activities: [
        {
          id: 'task_a',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          objective_coeff: 5,
          resource_impacts: [{ resource_id: 'labor_hours', per_unit: 2, lag: 0 }],
        },
        {
          id: 'task_b',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          objective_coeff: 4,
          resource_impacts: [{ resource_id: 'labor_hours', per_unit: 1, lag: 0 }],
        },
      ],
      coupling_constraints: [],
    };

    const result = await compileAndSolve(graph);
    auditSolution(graph, result);

    expect(result.status).toBe('optimal');
    expect(result.objective_value).toBeCloseTo(80, 6);
    expect(result.activities.task_a).toEqual([0, 0]);
    expect(result.activities.task_b).toEqual([10, 10]);
    expect(result.resources.labor_hours).toEqual([10, 10]);
  });

  it('Golden 3: min_batch_if_active forces infeasible batch activity to zero', async () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 1 },
      resources: [
        {
          id: 'budget',
          type: 'accumulating',
          initial_value: 10,
          min_bound: 0,
        },
      ],
      activities: [
        {
          id: 'run_line',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          min_batch_if_active: 6,
          objective_coeff: 3,
          resource_impacts: [{ resource_id: 'budget', per_unit: -2, lag: 0 }],
        },
        {
          id: 'small_job',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          min_batch_if_active: 0,
          objective_coeff: 1,
          resource_impacts: [{ resource_id: 'budget', per_unit: -2, lag: 0 }],
        },
      ],
      coupling_constraints: [],
    };

    const result = await compileAndSolve(graph);
    auditSolution(graph, result);

    expect(result.status).toBe('optimal');
    expect(result.objective_value).toBeCloseTo(5, 6);
    expect(result.activities.run_line[0]).toBeCloseTo(0, 6);
    expect(result.activity_indicators.run_line[0]).toBeCloseTo(0, 6);
    expect(result.activities.small_job[0]).toBeCloseTo(5, 6);
  });

  it('Golden 4: Soft coupling constraint penalty is subtracted from objective', async () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 1 },
      resources: [],
      activities: [
        {
          id: 'x1',
          var_type: 'integer',
          lower_bound: 0,
          upper_bound: 10,
          objective_coeff: 10,
          resource_impacts: [],
        },
      ],
      coupling_constraints: [
        {
          id: 'cap',
          terms: [{ activity_id: 'x1', coeff: 1, lag: 0 }],
          operator: 'leq',
          rhs: 4,
          soft_penalty: 6,
        },
      ],
    };

    const result = await compileAndSolve(graph);
    auditSolution(graph, result);

    expect(result.status).toBe('optimal');
    expect(result.activities.x1[0]).toBeCloseTo(10, 6);
    expect(result.slacks.coupling.cap.neg[0]).toBeCloseTo(6, 6);
    expect(result.objective_value).toBeCloseTo(64, 6);
  });

  it('Golden 5: Independent auditor rejects tampered solutions', async () => {
    const graph: OntologyGraphInput = {
      horizon: { periods: 1 },
      resources: [
        {
          id: 'cap',
          type: 'instantaneous_capacity',
          initial_value: 0,
          max_bound: 10,
        },
      ],
      activities: [
        {
          id: 'batch_act',
          var_type: 'continuous',
          lower_bound: 0,
          upper_bound: 10,
          min_batch_if_active: 4,
          objective_coeff: 5,
          resource_impacts: [{ resource_id: 'cap', per_unit: 1, lag: 0 }],
        },
      ],
      coupling_constraints: [],
    };

    const validResult = await compileAndSolve(graph);
    expect(() => auditSolution(graph, validResult)).not.toThrow();

    // Tamper 1: Activity bound violation
    const badBounds = structuredClone(validResult);
    badBounds.activities.batch_act[0] = 11;
    expect(() => auditSolution(graph, badBounds)).toThrow(/violates bounds/);

    // Tamper 2: Resource balance mismatch
    const badBalance = structuredClone(validResult);
    badBalance.resources.cap[0] = 999;
    expect(() => auditSolution(graph, badBalance)).toThrow(/balance mismatch/);

    // Tamper 3: Batch indicator violation
    const badBatch = structuredClone(validResult);
    badBatch.activity_indicators.batch_act[0] = 0;
    expect(() => auditSolution(graph, badBatch)).toThrow(/batch upper link violated/);

    // Tamper 4: Objective mismatch
    const badObj = structuredClone(validResult);
    badObj.objective_value = 999;
    expect(() => auditSolution(graph, badObj)).toThrow(/objective mismatch/);
  });
});
