# Agent Note: Rebuild the managed-composition fixture infrastructure for web e2e

Status: implemented

English | [中文](2026-12-04-web-e2e-managed-fixture-infrastructure.zh.md)

## Problem

`apps/web/tests/plugin-administration.e2e.ts` and `apps/web/tests/personal-directory-refresh.e2e.ts` fail deterministically at task-completion waits, reproduced locally on macOS with byte-identical failure signatures to the hosted lane. These are not branch regressions and not resource starvation: every link in the failing chain — the `resourceBudgetRequired` enforcement in `gateway-runtime`, the throwing `resourceBudgetOf` in `dsh-resource-budget`, the hard `executionAuthority` injection in `userdoc-gateway`, and the PostgreSQL-backed `NodeResourceBudget` — is byte-identical on master. The security waves landing on master since 2026-11-03 (`5ebdb18cc9` and successors) hardened managed execution so that every managed runtime must activate a resource admission provider whose coordinator handshake the fixture gateway cannot serve, while the web-verification lane stayed scoped out of nearly every pull request — including `c4b128dc63` (#375), which edited these very tests with the lane skipped. The debt surfaced now because this integration branch is the first full-scope change in months to actually execute the lane.

## Evidence chain

1. Local reproduction of the exact hosted failure: install dialog ends at `插件安装失败 / Managed execution requires its resource admission provider`; the `立即启用` button never appears because the install stream rejects.
2. Runtime boot log: `userdoc-gateway: pending (waiting for service: executionAuthority)` and `userdoc-http: pending (waiting for service: userDocs)`; after extending the launch overlay with the production `plugins/dsh-model-governance/cordis.patch.yml` insertions, activation progresses and then fails differently: `gateway-resource-budget: Resource coordinator rejected the operation` because the SQLite fixture gateway has no coordinator backing, and `userdoc-gateway` fails its document transport against the same fixture.
3. The production managed composition inserts `gateway-resource-budget`, `gateway-execution`, `archive-gateway`, and `model-governance` through the launch-time governance patch and rewires `llm`/`subprocess` to inject `resourceBudget`; the test launches `apps/cli/lib/bin.js` directly with an overlay naming only `gateway-runtime`, so no provider exists even though `gateway-runtime` force-provides `resourceBudgetRequired`.
4. `NodeResourceBudget` (`gateway/src/node-resource-budget.ts`) is hardwired to `pg.Pool`; the fixture gateway runs `openDb` SQLite, so the production coordinator cannot simply be wired in.

## Decision
The fixture infrastructure landed in layers, each validated with the fast local loop (`npx vitest run --config vitest.web.config.ts`, about 90 seconds per iteration) before the browser assertion advanced:

1. **Composition truth**: the launch overlay inserts `gateway-resource-budget`, `gateway-execution`, and `archive-gateway` beside `gateway-runtime`, mirroring the production governance-patch insertion set (`model-governance` is not resolvable from the fixture profile root and carries no behavior this acceptance path exercises).
2. **In-memory resource coordinator** as a fixture `runtime` handler inside `createGatewayServer`'s handler surface, serving the exact wire schemas of `dsh-resource-budget/wire.ts`: `register` returns `{ nextSequence, policy }` per `resourceRegistrationSchema`; `request` and per-operation `statuses` answer `{ state: 'active' }` (admit-immediately); `finish` accepts every completion. `runtimeAuthorize` authenticates the one credential the fixture issues and returns its `RuntimeCredentialSubject`.
3. **Management plane**: `POST /internal/runtime/plugin-management/authorize` answers 204 for the fixture administrator, and in-memory desired-state, inventory, and access stores implement the decimal-revision optimistic-concurrency semantics the admin workflow and the runtime wire protocol share, so the browser observes install progress through the real polling endpoints.
4. **Operator policy**: the fixture credential carries `pluginInstallSources: 'registry,path'`, the production credential field whose absence silently restricted managed installs to registry specs and rejected the local bundle path with `install-source`.
5. **Golden refresh**: `install.expected.md` gained the two startup-enable rows the inventory rendering grew on 2026-10-24 while the lane never ran — verified as legitimate product evolution, not divergence.

The diagnosis loop that isolated these layers matters as much as the layers: a direct probe posting `installBundleStream` to the runtime proved the install machinery healthy end-to-end (`changed: true, application: "applied"`) once the source policy admitted path specs, which redirected attention from the runtime to the browser-facing observation plane. One diagnostic probe installed the same bundle the browser workflow later installs and produced a misleading `already-installed` refusal — instrument only read-only observations in a shared-fixture test, or run mutating probes against an independent fixture instance.

## Consequences
- **Document transport implementation** (`/internal/runtime/documents/*`): unnecessary. `userdoc-gateway` degrades to warnings and its entries stay inactive, yet the composition reloads and the install applies; the acceptance path never reads documents. The earlier reload-hang theory was falsified by the direct probe.
- **Workspace catalog and archive snapshot endpoints** (`/internal/runtime/workspace/catalog`, `/internal/runtime/archive/snapshot`): the runtime tolerates their 404s as metadata degradation; the acceptance path does not depend on them.
- **`personal-computers-fixture.ts` composition audit**: `personal-directory-refresh.e2e.ts` passes locally unmodified in seconds; no fixture gap exists there. Its hosted timeouts are consistent with CPU starvation inside a lane that ran beside the broken sibling's never-quiescent runtime processes, not with a composition defect — a distinction only the hosted lane verdict can settle.

## Alternatives considered

- **Scope the lane or the tests out of the merge gate.** The aggregate honestly derives its required set from the PR scope plan; carving out failures because they are pre-existing teaches the lane that red is acceptable and abandons the only acceptance coverage of the admin install workflow.
- **Expand the test overlay without the coordinator.** Verified insufficient locally: activation progresses past the missing-provider error and then fails the coordinator handshake, because `resourceBudgetRequired` makes the provider mandatory rather than optional.
- **Wire the production `NodeResourceBudget` into the fixture.** It requires PostgreSQL transactions and contention handling; the web-verification lane has no database service, and `pg-mem`-style shams do not implement the transactional semantics the coordinator relies on.
