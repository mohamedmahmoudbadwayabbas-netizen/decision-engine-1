# Decision Intelligence Engine — Project Constitution (`SPEC.md`)

## 1. System Vision (Context Only — Phases 2–3 Deferred)

A domain-agnostic **Decision Intelligence Engine** with the following end-to-end architecture:

```
Dynamic Business Ontology Graph
  -> Deterministic MILP Compiler
  -> Post-Solve Auditor
  -> AI Explainer & Approval Queue
```

- **Phase 1 (Core Deterministic Engine):** Ontology Graph schema validation, MILP compilation & solving via `@bubblyworld/highs-ts`, independent pure-arithmetic post-solve auditing, and hand-calculated golden test verification.
- **Phase 2 (Live Graph Mutation, Bottleneck Detection & What-If Simulator):** Immutable graph mutation helpers & serializable `GraphMutation` union (`src/mutator.ts`), primal-only bottleneck/binding-constraint detection (`src/analyzer.ts`), and baseline-vs-scenario what-if simulation (`src/simulator.ts`).
- **Phase 3A (Universal Data Adapter, Approval Queue, Backtest Engine & Nibras Benchmark):** External `StateSnapshot` ingestion (`src/adapter.ts`), `DecisionQueueStore` & approval workflow (`src/queue.ts`), rolling-horizon `runBacktest` (`src/backtest.ts`), and Tenant #1 ("Nibras") benchmark (`tests/nibras.benchmark.test.ts`).
- **Phase 3B (PostgreSQL Schema, Guardrailed AI Bridge & Multi-Tenant HTTP API):** Production PostgreSQL/Supabase DDL (`db/schema.sql`), multi-tenant repository interface & in-memory store (`src/repository.ts`), guardrailed AI translator/explainer (`src/ai-bridge.ts`), standalone `node:http` multi-tenant API (`src/server.ts`), and end-to-end tests (`tests/phase3b.test.ts`).
- **Phase 4 (Industry Vertical Templates & Semantic Grounding):** Guided onboarding templates (`src/templates.ts`) for `ecommerce_supermarket`, `manufacturing_fmcg`, and `logistics_fleet`, plus deterministic/LLM-assisted POS/ERP payload mapping (`src/grounding.ts`) and tests (`tests/phase4.test.ts`).
- **Phase 5 (Production Runtime):** Zero-dependency Supabase PostgREST repository (`src/supabase-repository.ts`), OpenAI-compatible `fetch` LLM provider (`src/llm-provider.ts`), optional API-key server auth & `/health` (`src/server.ts`), production entrypoint (`src/index.ts`, `.env.example`, `tsconfig.build.json`), and runtime tests (`tests/phase5.test.ts`).
- **Phase 6 (Al-Wadi Al-Akhdar & Nibras Live Data Connector):** Live Supabase `products` & `orders` ingestion (`src/nibras-connector.ts`), dynamic `OntologyGraph` + `StateSnapshot` builder, `syncAndSolveNibras`, `translateApprovedDecisionToNibrasAction`, `POST /api/tenants/:tenantId/sync-nibras` (`src/server.ts`), and connector tests (`tests/nibras.connector.test.ts`). All core architectural phases are complete.

---

## 2. Tech Stack

- **Language:** TypeScript (strict mode)
- **Runtime:** Node.js (ESM, `"type": "module"`)
- **MILP Solver:** `@bubblyworld/highs-ts` (zero-dependency WASM MILP solver)
- **Schema Validation:** `zod`
- **Testing:** `vitest`

---

## 3. File Manifest

### Phase 1
1. `package.json` & `tsconfig.json` — TypeScript ESM (`"type": "module"`), strict mode.
2. `src/schema.ts` — Zod schemas for `OntologyGraph`: `horizon`, `resources`, `activities`, `coupling_constraints`.
3. `src/compiler.ts` — Deterministic MILP compiler using `@bubblyworld/highs-ts`.
4. `src/auditor.ts` — Independent pure-arithmetic Post-Solve Auditor (no `@bubblyworld/highs-ts` import).
5. `tests/golden.test.ts` — 5 hand-calculated Vitest test cases.

### Phase 2
6. `src/mutator.ts` — Pure, immutable graph mutation helpers (`addResource`, `updateResource`, `addActivity`, `updateActivity`, `addCouplingConstraint`, `removeNode`), serializable `GraphMutation` union, and `applyMutations`. Preserves referential integrity and validates with `OntologyGraphSchema`.
7. `src/analyzer.ts` — Primal-only `analyzeBottlenecks` (flags resources/coupling constraints at `min_bound`/`max_bound` within `1e-6` or with `slack > 1e-6`; no LP duals/shadow prices).
8. `src/simulator.ts` — `simulateWhatIf` deep-clones `baseGraph`, applies mutations, compiles/solves/audits/analyzes both baseline and scenario, and returns `objectiveDelta`, `activityDeltas`, `resolvedBottlenecks`, and `newBottlenecks`.
9. `tests/phase2.test.ts` — Vitest tests for dynamic constraint mutation, what-if budget simulation, and `removeNode` referential cleanup.

### Phase 3A
10. `src/adapter.ts` — `StateSnapshotSchema` and `applyStateSnapshot` for immutably injecting live store/ERP metrics (`resource_states`, `activity_states`) into an `OntologyGraph`.
11. `src/queue.ts` — `DecisionProposalSchema`, `DecisionQueueStore`, `generateProposalsFromRun`, `approveDecision`, and `rejectDecision` with deterministic webhook payloads.
12. `src/backtest.ts` — Rolling-horizon `runBacktest` over historical `StateSnapshot` series, auditing every solve and aggregating total profit, profit lift vs. baseline, and chronic bottlenecks.
13. `tests/nibras.benchmark.test.ts` — Tenant #1 ("Nibras") end-to-end live snapshot, approval queue, and 3-snapshot rolling-horizon backtest benchmark.

### Phase 3B
14. `db/schema.sql` — Production PostgreSQL / Supabase DDL (`tenants`, `ontology_graphs`, `state_snapshots`, `solver_runs`, `decision_queue`).
15. `src/repository.ts` — `DecisionEngineRepository` interface and zero-dependency `InMemoryDecisionRepository` mirroring the 5 SQL tables.
16. `src/ai-bridge.ts` — Guardrailed `LLMProvider` bridge (`translateOnboardingToGraph`, `translateIntentToMutations`, fact-locked `explainRunResults`); LLM never performs math or emits raw LP strings.
17. `src/server.ts` — Standalone multi-tenant `node:http` API (`createDecisionEngineServer`) exposing `/api/tenants`, `/graph`, `/mutations`, `/solve`, `/what-if`, `/decisions`, and `/decide`.
18. `tests/phase3b.test.ts` — Vitest tests for AI guardrails and the full multi-tenant HTTP lifecycle.

### Phase 4
19. `src/templates.ts` — `IndustryVertical` templates (`ecommerce_supermarket`, `manufacturing_fmcg`, `logistics_fleet`), onboarding questions, and `instantiateTemplate`.
20. `src/grounding.ts` — `GroundingProfileSchema`, deterministic `groundRawPayloadToSnapshot` with unit multipliers, and guardrailed `suggestGroundingProfile`.
21. `tests/phase4.test.ts` — Vitest tests for template instantiation, raw payload grounding + solving, and LLM grounding profile filtering.

### Phase 5
22. `src/supabase-repository.ts` — `SupabaseDecisionRepository` implementing `DecisionEngineRepository` over Supabase PostgREST using built-in `fetch`.
23. `src/llm-provider.ts` — `OpenAICompatibleLLMProvider` implementing `LLMProvider` over `/chat/completions` with `AbortController` timeout and markdown fence stripping.
24. `src/index.ts`, `tsconfig.build.json` & `.env.example` — Production server entrypoint (`PORT`, `HOST`, `ENGINE_API_KEY`, `SUPABASE_*`, `LLM_*`), graceful `SIGINT`/`SIGTERM` shutdown, and build config.
25. `tests/phase5.test.ts` — Vitest tests for `SupabaseDecisionRepository`, `OpenAICompatibleLLMProvider`, and API-key protected `createDecisionEngineServer` + public `/health`.

### Phase 6
26. `src/nibras-connector.ts` — Al-Wadi Al-Akhdar & Nibras live store connector (`fetchNibrasStoreData`, `buildNibrasGraphAndSnapshot`, `syncAndSolveNibras`, `translateApprovedDecisionToNibrasAction`).
27. `POST /api/tenants/:tenantId/sync-nibras` in `src/server.ts` — Live sync-and-solve endpoint.
28. `tests/nibras.connector.test.ts` — Vitest tests for live store ingestion, MOQ + lead-time graph compilation, approval action translation, and `/sync-nibras` HTTP route.

---

## 4. Strict API & Mathematical Rules

### 4.1 Verified `@bubblyworld/highs-ts` API Only
- Import via `import { Model, sum } from '@bubblyworld/highs-ts';`.
- Variable constructors: `model.numVar(lb, ub, name)`, `model.intVar(lb, ub, name)`, `model.boolVar(name)`.
- Expressions: `.plus()`, `.minus()`, `.times()`, `sum(...)`.
- Constraints: `model.addConstraint(expr.leq(rhs), name)`, `.geq(rhs)`, `.eq(rhs)`.
- Objective & Solve: `model.maximize(expr)`, `const solution = await model.solve()`, `solution.getValue(varRef)`.
- Every variable and constraint `name` MUST be a whitespace-free string (e.g., `act_buy_0`, `res_cash_1`).

### 4.2 Objective Function Penalty
- Subtract `soft_penalty * slack` from the maximization objective for every slack variable created:
  $$\text{maximize } \sum (\text{objective\_coeff} \cdot x) - \sum (\text{soft\_penalty} \cdot \text{slack})$$
- Never leave slack variables with zero objective cost.

### 4.3 Resource & Constraint Semantics
- **`accumulating` resources:**
  `res[t] = (t === 0 ? initial_value : res[t-1]) + sum(per_unit * x[t - lag])` for all `t - lag >= 0`.
- **`instantaneous_capacity` resources:**
  `res[t] = sum(per_unit * x[t - lag])` for all `t - lag >= 0` (does not carry over from `t - 1`).
- **Resource bounds:** Apply `min_bound` and `max_bound` on `res[t]` at every period `t` (using non-negative continuous slack variables if `soft_penalty` is defined).
- **Minimum batch if active:** When `min_batch_if_active > 0` on an activity, create binary indicator `y = model.boolVar(...)` and enforce:
  - `x <= upper_bound * y`
  - `x >= min_batch_if_active * y`
- **Coupling constraints:** Apply `coupling_constraints` per period `t` across all periods `0 ... periods - 1` (with optional non-negative slack and `soft_penalty`).

### 4.4 Independent Post-Solve Auditor (`src/auditor.ts`)
- Must NOT import `@bubblyworld/highs-ts`.
- Verify all variable bounds, batch rules (`min_batch_if_active`), resource balances, resource bounds, and coupling constraints (including solved slack) using pure arithmetic within `1e-6` tolerance.
- Throw an explicit `Error` on any violation.
