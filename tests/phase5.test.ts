import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { OpenAICompatibleLLMProvider } from '../src/llm-provider.js';
import { InMemoryDecisionRepository } from '../src/repository.js';
import { createDecisionEngineServer } from '../src/server.js';
import { SupabaseDecisionRepository } from '../src/supabase-repository.js';
import { instantiateTemplate } from '../src/templates.js';

describe('Decision Engine Phase 5 — Production Runtime', () => {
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

  it('(a) SupabaseDecisionRepository sends expected PostgREST requests and handles CRUD lifecycle', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, headers, body });

      if (url.endsWith('/rest/v1/tenants') && method === 'POST') {
        return new Response(
          JSON.stringify([
            {
              id: 'nibras',
              name: 'Nibras',
              currency: 'EGP',
              webhook_url: null,
              created_at: '2026-11-28T00:00:00Z',
            },
          ]),
          { status: 201 },
        );
      }

      if (url.endsWith('/rest/v1/ontology_graphs') && method === 'POST') {
        const parsedBody = JSON.parse(body ?? '{}') as {
          tenant_id: string;
          version: number;
          graph_json: unknown;
          is_active: boolean;
        };
        return new Response(
          JSON.stringify([
            {
              id: 'graph-uuid-1',
              tenant_id: parsedBody.tenant_id,
              version: parsedBody.version,
              graph_json: parsedBody.graph_json,
              is_active: parsedBody.is_active,
              created_at: '2026-11-28T00:00:00Z',
            },
          ]),
          { status: 201 },
        );
      }

      if (url.includes('/rest/v1/ontology_graphs?tenant_id=eq.nibras&select=version') && method === 'GET') {
        return new Response(JSON.stringify([{ version: 1 }]), { status: 200 });
      }

      if (url.includes('/rest/v1/ontology_graphs?tenant_id=eq.nibras&is_active=eq.true') && method === 'PATCH') {
        return new Response(JSON.stringify([]), { status: 200 });
      }

      if (url.endsWith('/rest/v1/solver_runs') && method === 'POST') {
        const parsedBody = JSON.parse(body ?? '{}') as Record<string, unknown>;
        return new Response(
          JSON.stringify([
            {
              id: parsedBody.id ?? 'run-uuid-1',
              ...parsedBody,
              created_at: '2026-11-28T00:00:00Z',
            },
          ]),
          { status: 201 },
        );
      }

      if (url.includes('/rest/v1/decision_queue?id=eq.dec-1&tenant_id=eq.nibras') && method === 'GET') {
        return new Response(
          JSON.stringify([
            {
              id: 'dec-1',
              tenant_id: 'nibras',
              run_id: 'run-uuid-1',
              activity_id: 'fulfill_orders',
              period: 0,
              recommended_quantity: 30,
              expected_profit_contribution: 3300,
              bottleneck_notes: [],
              status: 'pending',
              explanation_text: 'test',
              webhook_payload: {
                event: 'decision.proposed',
                decision_id: 'dec-1',
                tenant_id: 'nibras',
                run_id: 'run-uuid-1',
                activity_id: 'fulfill_orders',
                period: 0,
                quantity: 30,
              },
              created_at: '2026-11-28T00:00:00Z',
              decided_at: null,
            },
          ]),
          { status: 200 },
        );
      }

      if (url.includes('/rest/v1/decision_queue?id=eq.dec-1&tenant_id=eq.nibras') && method === 'PATCH') {
        const parsedBody = JSON.parse(body ?? '{}') as Record<string, unknown>;
        return new Response(
          JSON.stringify([
            {
              id: 'dec-1',
              tenant_id: 'nibras',
              run_id: 'run-uuid-1',
              activity_id: 'fulfill_orders',
              period: 0,
              recommended_quantity: 30,
              expected_profit_contribution: 3300,
              bottleneck_notes: [],
              explanation_text: 'test',
              status: parsedBody.status,
              webhook_payload: parsedBody.webhook_payload,
              created_at: '2026-11-28T00:00:00Z',
              decided_at: parsedBody.decided_at,
            },
          ]),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    };

    const repo = new SupabaseDecisionRepository({
      url: 'https://example.supabase.co',
      serviceRoleKey: 'test-service-role-key',
      fetchFn: mockFetch,
    });

    const graph = instantiateTemplate('ecommerce_supermarket');
    const created = await repo.createTenant({ id: 'nibras', name: 'Nibras', currency: 'EGP' }, graph);
    expect(created.tenant.id).toBe('nibras');
    expect(created.graph.version).toBe(1);
    expect(calls[0].headers.apikey).toBe('test-service-role-key');
    expect(calls[0].headers.Prefer).toBe('return=representation');

    const v2 = await repo.saveGraphVersion('nibras', graph);
    expect(v2.version).toBe(2);

    const run = await repo.saveSolverRun({
      tenant_id: 'nibras',
      graph_version: 2,
      snapshot_id: 'snap-1',
      status: 'optimal',
      objective_value: 5000,
      solution_json: {
        status: 'optimal',
        objective_value: 5000,
        activities: {},
        activity_indicators: {},
        resources: {},
        resource_trajectory: [],
        slacks: { resource_min: {}, resource_max: {}, coupling: {} },
      },
      bottlenecks_json: [],
      duration_ms: 12.5,
    });
    expect(run.objective_value).toBe(5000);

    const approved = await repo.decide('nibras', 'dec-1', 'approve');
    expect(approved.status).toBe('approved');
    expect(approved.webhook_payload.event).toBe('decision.approved');
  });

  it('(b) OpenAICompatibleLLMProvider strips markdown JSON fences and throws on non-200 responses', async () => {
    const fencedMockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"hello":"world","count":42}\n```',
              },
            },
          ],
        }),
        { status: 200 },
      );

    const llm = new OpenAICompatibleLLMProvider({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test',
      model: 'google/gemini-2.5-flash',
      fetchFn: fencedMockFetch,
    });

    const parsed = await llm.completeJson('sys', 'user');
    expect(parsed).toEqual({ hello: 'world', count: 42 });

    const errorMockFetch: typeof fetch = async () =>
      new Response('Rate limit exceeded', { status: 429, statusText: 'Too Many Requests' });

    const failingLlm = new OpenAICompatibleLLMProvider({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test',
      model: 'google/gemini-2.5-flash',
      fetchFn: errorMockFetch,
    });

    await expect(failingLlm.completeText('sys', 'user')).rejects.toThrow(/LLM API error \(429/);
  });

  it('(c) createDecisionEngineServer enforces apiKey on /api/* while keeping GET /health public', async () => {
    const repo = new InMemoryDecisionRepository();
    const graph = instantiateTemplate('logistics_fleet');
    await repo.createTenant({ id: 'fleet1', name: 'Fleet One' }, graph);

    const server = createDecisionEngineServer(repo, undefined, { apiKey: 'secret-token-123' });
    serversToClose.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Public /health returns 200 without auth
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: 'ok' });

    // 2. /api/* without key returns 401
    const unauthRes = await fetch(`${baseUrl}/api/tenants/fleet1/graph`);
    expect(unauthRes.status).toBe(401);

    // 3. /api/* with wrong key returns 401
    const wrongRes = await fetch(`${baseUrl}/api/tenants/fleet1/graph`, {
      headers: { Authorization: 'Bearer wrong-key' },
    });
    expect(wrongRes.status).toBe(401);

    // 4. /api/* with valid Bearer token returns 200
    const authRes = await fetch(`${baseUrl}/api/tenants/fleet1/graph`, {
      headers: { Authorization: 'Bearer secret-token-123' },
    });
    expect(authRes.status).toBe(200);
    const body = (await authRes.json()) as { tenant_id: string; version: number };
    expect(body.tenant_id).toBe('fleet1');
    expect(body.version).toBe(1);
  });
});
