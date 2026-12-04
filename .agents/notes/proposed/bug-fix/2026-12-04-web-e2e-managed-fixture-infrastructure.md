# Agent Note: Rebuild the managed-composition fixture infrastructure for web e2e

Status: proposed

English | [中文](2026-12-04-web-e2e-managed-fixture-infrastructure.zh.md)

## Problem

`apps/web/tests/plugin-administration.e2e.ts` and `apps/web/tests/personal-directory-refresh.e2e.ts` fail deterministically at task-completion waits, reproduced locally on macOS with byte-identical failure signatures to the hosted lane. These are not branch regressions and not resource starvation: every link in the failing chain — the `resourceBudgetRequired` enforcement in `gateway-runtime`, the throwing `resourceBudgetOf` in `dsh-resource-budget`, the hard `executionAuthority` injection in `userdoc-gateway`, and the PostgreSQL-backed `NodeResourceBudget` — is byte-identical on master. The security waves landing on master since 2026-11-03 (`5ebdb18cc9` and successors) hardened managed execution so that every managed runtime must activate a resource admission provider whose coordinator handshake the fixture gateway cannot serve, while the web-verification lane stayed scoped out of nearly every pull request — including `c4b128dc63` (#375), which edited these very tests with the lane skipped. The debt surfaced now because this integration branch is the first full-scope change in months to actually execute the lane.

## Evidence chain

1. Local reproduction of the exact hosted failure: install dialog ends at `插件安装失败 / Managed execution requires its resource admission provider`; the `立即启用` button never appears because the install stream rejects.
2. Runtime boot log: `userdoc-gateway: pending (waiting for service: executionAuthority)` and `userdoc-http: pending (waiting for service: userDocs)`; after extending the launch overlay with the production `plugins/dsh-model-governance/cordis.patch.yml` insertions, activation progresses and then fails differently: `gateway-resource-budget: Resource coordinator rejected the operation` because the SQLite fixture gateway has no coordinator backing, and `userdoc-gateway` fails its document transport against the same fixture.
3. The production managed composition inserts `gateway-resource-budget`, `gateway-execution`, `archive-gateway`, and `model-governance` through the launch-time governance patch and rewires `llm`/`subprocess` to inject `resourceBudget`; the test launches `apps/cli/lib/bin.js` directly with an overlay naming only `gateway-runtime`, so no provider exists even though `gateway-runtime` force-provides `resourceBudgetRequired`.
4. `NodeResourceBudget` (`gateway/src/node-resource-budget.ts`) is hardwired to `pg.Pool`; the fixture gateway runs `openDb` SQLite, so the production coordinator cannot simply be wired in.

## Proposal

Build the missing fixture infrastructure in layers, validating each with the fast local loop (`DSH_SNAPSHOT=replay npx vitest run --config vitest.web.config.ts`, about 60 seconds per iteration):

1. **In-memory resource coordinator** inside the test fixture, serving the exact wire protocol of `dsh-resource-budget/wire.ts`: `POST /internal/runtime/resources/register` returning `{ nextSequence, policy }` per `resourceRegistrationSchema`, plus `request`, `statuses`, and `finish` with admit-immediately semantics. Mount it as a fixture HTTP handler alongside the real `createGatewayServer`, and extend the launch overlay with the full production governance insertion set so the runtime composition matches production truth.
2. **Document service transport** for `userdoc-gateway`: either implement the frame protocol surface the transport consumes, or scope the test composition to the local userdoc row when no real document service exists — decided by which behavior the acceptance workflow actually exercises.
3. Repeat the composition-truth audit for `personal-computers-fixture.ts` / `scaffold.ts` boot paths, whose task-completion waits fail for composition reasons still to be isolated after layer 1 lands; do not assume the same root cause without evidence.

## Alternatives considered

- **Scope the lane or the tests out of the merge gate.** The aggregate honestly derives its required set from the PR scope plan; carving out failures because they are pre-existing teaches the lane that red is acceptable and abandons the only acceptance coverage of the admin install workflow.
- **Expand the test overlay without the coordinator.** Verified insufficient locally: activation progresses past the missing-provider error and then fails the coordinator handshake, because `resourceBudgetRequired` makes the provider mandatory rather than optional.
- **Wire the production `NodeResourceBudget` into the fixture.** It requires PostgreSQL transactions and contention handling; the web-verification lane has no database service, and `pg-mem`-style shams do not implement the transactional semantics the coordinator relies on.

## Acceptance criteria

- Both tests pass locally and in the hosted web-verification lane with their existing assertions unchanged; the fixture composition contains every mandatory managed provider the production launch inserts, and the fixture coordinator answers the exact wire schemas of `dsh-resource-budget/wire.ts`.
