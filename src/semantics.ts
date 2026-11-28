import { type OntologyGraph } from './schema.js';

/**
 * Business-sense checks on an OntologyGraph that a schema cannot express. A graph can be
 * mathematically valid (and pass the post-solve audit) while describing nonsense, e.g. a
 * "sell" activity that COSTS cash and ADDS stock. These checks catch the patterns seen in
 * LLM-translated models; they return human-readable warnings (empty = no issue found).
 */

const CASH_RE = /(cash|capital|money|budget|fund|treasury|egp|usd|sar|aed|نقد|رأس_?المال|سيولة)/i;

export function isCashResourceId(id: string): boolean {
  return CASH_RE.test(id);
}

export function semanticIssues(graph: OntologyGraph): string[] {
  const issues: string[] = [];
  const accumulating = graph.resources.filter((r) => r.type === 'accumulating');
  const cashIds = new Set(accumulating.filter((r) => isCashResourceId(r.id)).map((r) => r.id));

  const producers = new Map<string, number>();
  const consumers = new Map<string, number>();

  for (const act of graph.activities) {
    // net cash effect per unit (an activity may list several cash impacts, e.g. cost + revenue)
    let netCash = 0;
    let touchesCash = false;
    for (const imp of act.resource_impacts) {
      if (imp.per_unit > 0) producers.set(imp.resource_id, (producers.get(imp.resource_id) ?? 0) + 1);
      if (imp.per_unit < 0) consumers.set(imp.resource_id, (consumers.get(imp.resource_id) ?? 0) + 1);
      if (cashIds.has(imp.resource_id)) {
        netCash += imp.per_unit;
        touchesCash = true;
      }
    }

    // 1) money direction must agree with profit direction
    if (touchesCash && act.objective_coeff !== 0 && netCash !== 0 && Math.sign(netCash) !== Math.sign(act.objective_coeff)) {
      issues.push(
        `activity "${act.id}": objective_coeff is ${act.objective_coeff} but its net cash impact is ${netCash} per unit (sign flip: revenue must add cash, costs must remove it)`,
      );
    }
  }

  for (const res of accumulating) {
    const p = producers.get(res.id) ?? 0;
    const c = consumers.get(res.id) ?? 0;
    const isCash = cashIds.has(res.id);

    // 2) a stock that is only ever filled and never used is almost always a sign flip on consumption
    if (!isCash && p > 0 && c === 0) {
      issues.push(
        `resource "${res.id}": only increased by activities and never consumed (consumption impacts must be negative per_unit)`,
      );
    }

    // 3) physical stock / cash that is drawn down without any floor can go negative
    if (c > 0 && res.min_bound === undefined && res.hard_min_bound === undefined) {
      issues.push(
        isCash
          ? `resource "${res.id}": cash is spent but has no floor (add hard_min_bound: 0 unless a credit line is intended)`
          : `resource "${res.id}": stock is consumed but has no floor (add hard_min_bound: 0 so it cannot go negative)`,
      );
    }
  }

  return issues;
}
