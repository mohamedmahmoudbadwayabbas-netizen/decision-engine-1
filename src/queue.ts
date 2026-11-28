import { z } from 'zod';
import type { Bottleneck } from './analyzer.js';
import type { SolveResult } from './compiler.js';
import { OntologyGraphSchema, type OntologyGraphInput } from './schema.js';

export const DecisionStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const WebhookPayloadSchema = z.object({
  event: z.enum(['decision.proposed', 'decision.approved', 'decision.rejected']),
  decision_id: z.string().min(1),
  tenant_id: z.string().min(1),
  run_id: z.string().min(1),
  activity_id: z.string().min(1),
  period: z.number().int().min(0),
  quantity: z.number().finite(),
  reason: z.string().optional(),
});

export const DecisionProposalSchema = z.object({
  id: z.string().min(1),
  tenant_id: z.string().min(1),
  run_id: z.string().min(1),
  activity_id: z.string().min(1),
  period: z.number().int().min(0),
  recommended_quantity: z.number().finite().positive(),
  expected_profit_contribution: z.number().finite(),
  bottleneck_notes: z.array(z.string()),
  status: DecisionStatusSchema,
  rejection_reason: z.string().optional(),
  webhook_payload: WebhookPayloadSchema,
  created_at: z.string().min(1),
  decided_at: z.string().nullable(),
});

export type DecisionItem = z.infer<typeof DecisionProposalSchema>;

export interface DecisionFilter {
  tenant_id?: string;
  status?: DecisionStatus;
  run_id?: string;
}

/**
 * In-memory store for DecisionItem proposals awaiting or completing human/system approval.
 */
export class DecisionQueueStore {
  private readonly items = new Map<string, DecisionItem>();

  enqueue(proposals: DecisionItem[]): DecisionItem[] {
    const stored: DecisionItem[] = [];
    for (const proposal of proposals) {
      const parsed = DecisionProposalSchema.parse(proposal);
      if (this.items.has(parsed.id)) {
        throw new Error(`Decision "${parsed.id}" already exists in queue`);
      }
      this.items.set(parsed.id, parsed);
      stored.push(parsed);
    }
    return stored;
  }

  get(decisionId: string): DecisionItem | undefined {
    return this.items.get(decisionId);
  }

  list(filter?: DecisionFilter): DecisionItem[] {
    const all = Array.from(this.items.values());
    if (!filter) return all;
    return all.filter((item) => {
      if (filter.tenant_id !== undefined && item.tenant_id !== filter.tenant_id) return false;
      if (filter.status !== undefined && item.status !== filter.status) return false;
      if (filter.run_id !== undefined && item.run_id !== filter.run_id) return false;
      return true;
    });
  }

  update(item: DecisionItem): DecisionItem {
    const parsed = DecisionProposalSchema.parse(item);
    if (!this.items.has(parsed.id)) {
      throw new Error(`Decision "${parsed.id}" not found in queue`);
    }
    this.items.set(parsed.id, parsed);
    return parsed;
  }
}

export interface GenerateProposalsOptions {
  runId?: string;
  createdAt?: string;
  tolerance?: number;
}

/**
 * Converts positive solved activity quantities (> tolerance) into pending DecisionItem
 * proposals with deterministic webhook payloads and relevant bottleneck annotations.
 */
export function generateProposalsFromRun(
  tenantId: string,
  graphInput: OntologyGraphInput,
  solveResult: SolveResult,
  bottlenecks: Bottleneck[],
  options: GenerateProposalsOptions = {},
): DecisionItem[] {
  const graph = OntologyGraphSchema.parse(graphInput);
  const periods = graph.horizon.periods;
  const tolerance = options.tolerance ?? 1e-6;
  const createdAt = options.createdAt ?? new Date().toISOString();
  const runId = options.runId ?? `run_${tenantId}_${createdAt}`;

  const proposals: DecisionItem[] = [];

  for (const act of graph.activities) {
    const impactedResources = new Set(act.resource_impacts.map((imp) => imp.resource_id));
    const relatedCouplingIds = new Set(
      graph.coupling_constraints
        .filter((cc) => cc.terms.some((term) => term.activity_id === act.id))
        .map((cc) => cc.id),
    );

    const series = solveResult.activities[act.id] ?? [];
    for (let t = 0; t < periods; t++) {
      const qty = series[t] ?? 0;
      if (qty <= tolerance) continue;

      const bottleneckNotes = bottlenecks
        .filter((b) => {
          if (b.period !== t) return false;
          if (b.kind === 'resource_min' || b.kind === 'resource_max') {
            return impactedResources.has(b.id);
          }
          return relatedCouplingIds.has(b.id);
        })
        .map(
          (b) =>
            `${b.kind}:${b.id}@t=${b.period} (value=${b.value}, bound=${b.bound}, slack=${b.slack})`,
        );

      const decisionId = `${runId}__${act.id}__t${t}`;
      proposals.push(
        DecisionProposalSchema.parse({
          id: decisionId,
          tenant_id: tenantId,
          run_id: runId,
          activity_id: act.id,
          period: t,
          recommended_quantity: qty,
          expected_profit_contribution: act.objective_coeff * qty,
          bottleneck_notes: bottleneckNotes,
          status: 'pending',
          webhook_payload: {
            event: 'decision.proposed',
            decision_id: decisionId,
            tenant_id: tenantId,
            run_id: runId,
            activity_id: act.id,
            period: t,
            quantity: qty,
          },
          created_at: createdAt,
          decided_at: null,
        }),
      );
    }
  }

  return proposals;
}

/**
 * Approves a pending DecisionItem in the store and updates its webhook payload.
 */
export function approveDecision(
  store: DecisionQueueStore,
  decisionId: string,
  decidedAt: string = new Date().toISOString(),
): DecisionItem {
  const existing = store.get(decisionId);
  if (!existing) {
    throw new Error(`Cannot approve decision "${decisionId}": not found`);
  }
  if (existing.status !== 'pending') {
    throw new Error(
      `Cannot approve decision "${decisionId}": status is "${existing.status}", expected "pending"`,
    );
  }

  return store.update({
    ...existing,
    status: 'approved',
    decided_at: decidedAt,
    webhook_payload: {
      ...existing.webhook_payload,
      event: 'decision.approved',
    },
  });
}

/**
 * Rejects a pending DecisionItem in the store with an optional reason.
 */
export function rejectDecision(
  store: DecisionQueueStore,
  decisionId: string,
  reason?: string,
  decidedAt: string = new Date().toISOString(),
): DecisionItem {
  const existing = store.get(decisionId);
  if (!existing) {
    throw new Error(`Cannot reject decision "${decisionId}": not found`);
  }
  if (existing.status !== 'pending') {
    throw new Error(
      `Cannot reject decision "${decisionId}": status is "${existing.status}", expected "pending"`,
    );
  }

  return store.update({
    ...existing,
    status: 'rejected',
    ...(reason !== undefined ? { rejection_reason: reason } : {}),
    decided_at: decidedAt,
    webhook_payload: {
      ...existing.webhook_payload,
      event: 'decision.rejected',
      ...(reason !== undefined ? { reason } : {}),
    },
  });
}
