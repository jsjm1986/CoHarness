# Development guide

English | [中文](development.zh.md)

The setup tutorial takes a new contributor from prerequisites to a checked checkout. The contributor reference that follows covers repository layout, daily workflow, and CI organization. Design rationale and implementation details belong to the linked Agent Notes and scripts.

## Setup tutorial

### Prerequisites

- Node.js supports 22.19+ and 24+. CI covers 22.19, 24, and 26; see the [Node engine floor Agent Note](../.agents/notes/implemented/process/2026-07-06-node-engine-floor.md).
- Use the pnpm version pinned by `packageManager` in [package.json](../package.json). Run `pnpm --version` from the repo root to check your installation.
- Run `pnpm run constraints` after changing package dependencies. It checks which workspace owns each local link, both lock formats in Gateway and Admin, and the npm locks for Desktop and the two private deployment plugins. Frozen installs check transitive resolution.
- Git 2.26 or newer; hook setup enables Git's worktree-specific configuration extension.
- Optional: a DeepSeek API key for the Web, headless, and ACP automation demos and real-API e2e tests.

### First-time setup

Install dependencies from the repo root:

```sh
pnpm install
```

The install also configures worktree-local Lefthook hooks and the `dsh-translation-pairing` Git merge driver through `scripts/install-lefthook.mjs`. The [worktree-local hooks Agent Note](../.agents/notes/implemented/process/2026-07-27-worktree-local-lefthook.md) owns the hook-path safety contract; the [automatic pairing merges Agent Note](../.agents/notes/implemented/process/2026-08-08-automatic-translation-pairing-merges.md) owns the merge driver.

If either integration is missing because dependencies were restored from cache or `postinstall` was skipped, install them manually:

```sh
node scripts/install-lefthook.mjs
```

If the wrapper rejects existing Git configuration or reports a stale lock, follow its diagnostic and the linked Agent Note rather than editing worktree metadata speculatively. After moving a checkout, rerun the wrapper to regenerate the owned path.

Run typecheck once after a fresh clone:

```sh
pnpm run typecheck
```

Setup is complete when `pnpm run typecheck` exits successfully.

## Contributor reference

### TypeScript project layout

The repository uses isolated Host and Client aggregates. An ordinary package is registered in exactly one aggregate: Host packages in `tsconfig.host.json` and Client packages in `tsconfig.client.json`.

| File | Role | Forms a program? |
|---|---|---|
| `tsconfig.json` | Solution root: `extends` base, `files: []`, and references to the two aggregates. It is the tsserver discovery entry and the entry for explicitly running the complete Project Reference graph; through the inherited `paths`, it is also the resolution config for tsx running `examples/` and `scripts/`. | No |
| `tsconfig.host.json` | Host aggregate: Host packages, examples, tests, scripts, website, and the Host projects of split-face packages. | Yes |
| `tsconfig.client.json` | Client aggregate: `packages/client/*` packages and their tests, `apps/web`, and the Client projects of split-face packages. | Yes |
| `tsconfig.base.json` | Shared compilerOptions and the source `paths` map. Also the resolution facade the vitest configs point vite-tsconfig-paths at: it has no `include`, so its `paths` apply to every importer. | No |
| `tsconfig.base.client.json` | Browser compiler settings (`jsx`, DOM libs, `types: []`) extended by the Client aggregate and every `packages/client/*` package. | No |

Host and Client stay two aggregate programs because both sides declaration-merge the cordis `Context` interface under the same keys with different services; one program seeing both merges reports a collision. The collision exists only inside a `ts.Program` — module resolution never triggers it — which is why the solution may reference both aggregates and one paths facade may span both sides. Three disciplines follow:

- `tsconfig.base.json` never gains `include` or `files`: they would leak into every extending package project and narrow the facade's match-all scope.
- A script that builds a repo-wide `ts.Program` seeds `tsconfig.host.json` or `tsconfig.client.json` explicitly — never the root solution, because flattening both aggregates into one program collides the `Context` merges.
- A new package is registered in exactly one aggregate. Having both a Node loader entry and a browser entry is not a reason to split a package; an ordinary Client plugin produces both runtime artifacts during the Client build phase.

Split Host and Client tsconfigs are reserved for packages whose Host entry participates in the Host program (for example, the Host Typert graph or Node runtime) while their Client entry targets the browser aggregate — [`api/remotes`](../packages/api/remotes/README.md) is the canonical Typert example, alongside other dual-face packages under `packages/api/*`, `packages/client/*`, and `packages/experimental/*`. In a split package, the package-root `tsconfig.json` is only a solution, and the two aggregates and direct consumers reference `tsconfig.host.json` or `tsconfig.client.json` respectively. The workspace `constraints` gate walks the reachable Project Reference graph and checks each referencing project's own compiler face: a single-config target remains valid from either face, while a split target must name the matching leaf rather than its solution root or opposite leaf; it discovers split packages from the presence of both leaf configs, so any new split joins the gate automatically. Keep ordinary packages in one aggregate unless a real Host/Client compiler-face split is required.

The root build follows the generated dependency order:

```sh
tsc -b tsconfig.host.json
tsdown --env.DSH_BUILD_FACE host
tsc -b tsconfig.client.json
tsdown --env.DSH_BUILD_FACE client
pnpm run build:web
```

Both tsdown passes use the same complete workspace match. They neither scan build artifacts to discover Client packages nor maintain a Host/Client package filter list. Package-local tsdown configs select entries for the current phase through `DSH_BUILD_FACE`: an ordinary Client plugin produces both its Node loader and browser bundle during the Client phase; `api-remotes` uses `hostPhase: true` to produce its Host entry early and only its browser bundle during the Client phase. Tsdown consumes only the JavaScript emitted to `lib/types` by the preceding tsc phase.

Typert runs only during Host tsdown, seeded by `tsconfig.host.json`. It analyzes Host types and generates both Host reflection artifacts and the Host-for-Client Remote projection; Client tsdown does not start Typert. Consequently, `pnpm run typecheck` runs the complete Host lib phase before Client tsc, while `pnpm run build` continues through Client tsdown and the Web build. The [API Remotes generated-contract build note](../.agents/notes/implemented/process/2026-08-08-api-remotes-generated-contract-build.md) records this ordering decision.

`pnpm run build` embeds the caller's exact `DSH_CLIENT_*` environment and uses no public client values when none are set. Run `pnpm run build:coharness` to build the CoHarness artifacts used by CI and release packaging. Each successful complete build records the public values and the digests of the Vite output and dynamic client bundles in a gitignored file. Release packaging and built Web tests require that record and verify the artifacts against it.

Static analysis and tests resolve workspace imports through the base `paths` map to `src` and must pass on a clean tree; gates that consume built `lib/` output declare that dependency explicitly. Generated Host-for-Client Remote declarations are the deliberate exception: the public `typecheck`, `lint`, and `doc-typecheck` commands generate them first, while internal `*:contracts-ready` scripts assume that an invoking public command or scheduler gate already depends on the Typert contract-generation pass or the complete build. See the [solution-root note](../.agents/notes/implemented/process/2026-07-22-tsconfig-solution-root-two-aggregates.md) for the two-aggregate setup, the [ts-build-config note](../.agents/notes/implemented/process/2026-06-17-ts-build-config.md) for tsc-first emit ownership, and the [Typert Remote note](../.agents/notes/implemented/architecture/2026-08-02-typert-remote-method-calls.md) for the gate-preparation contract.

Business services declare callable methods on the Host with `@Remote` or `@RemoteScope`; the Host build generates Host-for-Client types and runtime contributions, and the Client's `api-remotes` composition loads those contributions under `ctx.remote` and scoped `agentCtx.remote` namespaces. See [API Gateway](api-gateway.md) for the generated artifacts on both sides, their assembly relationships, the SRC development fallback, and the Web build order.

If a relevant local check consumes built package output, build once first:

```sh
pnpm run build
```

`pnpm run hygiene` includes `publint`, which validates package entrypoints against the built `lib/*.js` files, and `verify-node-next-types`, which validates built declarations against a temporary NodeNext consumer. A fresh worktree has no bundled JS or declarations until `pnpm run build` runs; ordinary commits and pushes do not require that build unless their selected checks consume it.

### Environment variables

The real DeepSeek adapter and key-backed agent demos read credentials from the environment or from a gitignored `.env` at the repo root:

```sh
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_BASE_URL=https://... # optional
```

`DEEPSEEK_BASE_URL` is optional and defaults to the public API. Never commit real credentials. The real-API e2e suites self-skip when `DEEPSEEK_API_KEY` is not set.

### Git integrations

The pairing merge driver derives a conflicted `.i18n.yaml` record from the confirmed ancestor, current, and other owner blobs when both language files use Git's default text strategy and merge cleanly. It fails closed on owner conflicts, non-text merge configuration, or invalid records; after an already-stopped merge, run `pnpm run resolve-translation-pairing-conflicts`, which stages every safe pairing record and exits unsuccessfully if other pairing conflicts still need manual work. See the [bilingual documentation contract](i18n/README.md#the-pairing-contract) for the exact files and states the driver accepts.

The installer probes the exact Node/tsx driver entrypoint before publishing its worktree configuration. If that runtime later becomes unavailable, the Node-independent launcher writes Git's ordinary text result, leaves the sidecar unresolved, and prints the recovery path; restore dependencies and run `pnpm run resolve-translation-pairing-conflicts`, or run `git merge --abort`. If `pre-merge-commit` rejects an otherwise clean merge, Git leaves the complete result staged without a commit; repair the failure and run `git commit`, or abort. The [automatic pairing merges Agent Note](../.agents/notes/implemented/process/2026-08-08-automatic-translation-pairing-merges.md#failure-contract) owns the exact index and `MERGE_HEAD` states.

lefthook is configured in `lefthook.yml` as a fast local checkpoint:

- `pre-commit` verifies staged pairing records against the staged owner blobs, validates staged files with the project-free `.oxlintrc.staged.json` profile and applies Oxlint fixes with one bounded retry, regenerates `THIRD_PARTY_NOTICES.md` when a staged file is one of its inputs, checks the staged diff for whitespace errors, and runs the vendor manifest guard.
- `pre-merge-commit` performs the same index-backed pairing check before Git creates an automatic merge commit.
- `pre-push` checks private values, runs `pnpm run verify-test-honesty`, checks each outgoing Git tree with `pnpm run verify-release-migrations --pre-push`, then runs `pnpm run typecheck`. Typecheck builds Host with Typert before checking Client.

Run `pnpm run verify-release-migrations` to check [migration history and release entries](../gateway/deploy/postgres/README.md) in the worktree. The PR preflight selects this check when its inputs change. Static CI reads the checked-out commit. The hook takes its target IDs from Git on standard input.

The vendor manifest guard checks that changes under `vendor/*/src` are staged with the matching `vendor/README.md` manifest update. See `vendor/README.md` before editing vendored code.

The test check scans worktree source for unexplained coverage directives and unconditional skips. It requires nonempty suite families, including website tests and recorded-session replays. Static inspection cannot follow arbitrary wrappers or evaluate runtime conditions. CI repeats the check on the submitted revision. Contributors run the [checks relevant to the changed behavior](../AGENTS.md#run-relevant-checks-locally) once; CI owns exhaustive coverage, built-artifact smokes, and the Node 22.19, 24, and 26 compatibility matrix.

The pre-push script `scripts/check-private-values.mjs` refuses the push when `HEAD` contains a value from a private list kept outside the repository. `DSH_PRIVATE_VALUES_FILE` names the list, one value per line.

Contributors can opt into the comprehensive local gate set with `pnpm run check:all`. It covers every check except the per-file coverage lane and the platform matrix, which CI owns. The command is independent of the Git hooks and is not an agent instruction.

### CI gates

The keyless [CI workflow](../.github/workflows/ci.yml) selects lanes by impact. Shared Session, Cordis, Typert, Gateway, LLM, subagent, sandbox, subprocess, terminal, vendored, native, and client-connection changes keep the full runtime inventory; ordinary leaf-package changes can use scoped coverage and consumers. The independent Gateway checks run for cloud-control-plane changes, while model-visible skills and preset inputs remain runtime inputs. Artifact consumers wait for one build within their lane. Release and Sandbox workflows are path-scoped, with scheduled or manual runs preserving platform coverage; the CI `full-audit` dispatch runs the complete Linux runtime and browser inventory for release candidates. The separate real-API workflow runs `pnpm run test:e2e` with its configured worker bound. The [upstream upgrade playbook](cookbook/upstream-upgrade-playbook.md) defines the two change tracks and the evidence record. See [scripts/run-gates.ts](../scripts/run-gates.ts) and the workflow files for the current gate and job inventory.

Dependency changes go through executed preflight and proof selection rather than manifest review alone: the scope job runs `pnpm run verify-dependency-cohorts` before lane selection, so a Vitest-family drift fails before classification, and installer or runtime inputs keep the runtime, platform, and packaging proofs their workflow owners select. The [controlled dependency upgrades](../.agents/notes/implemented/process/2026-10-08-controlled-dependency-upgrades.md) Agent Note owns the Dependabot cadence, grouping, and hold policy.

Register non-browser suites named `keyless` in the integration or built smoke list in `scripts/keyless-e2e-suites.ts`, including tests that pass placeholder keys to local endpoints. PR preflight reports missing registrations. An edit confined to registered suite files runs the keyless consumer checks without requiring a live provider. Changes to the registry, shared runtime or provider code still select their own checks.

Before selecting PR jobs, CI checks workflow dependencies, provider selection, test ownership and the required verdict. The `all checks passed` summary separates failures from missing, skipped or cancelled jobs. If a Windows coverage shard fails, start there before investigating a skipped Windows aggregate. When the plan requires DeepSeek, `DeepSeek prerequisites` checks that every other selected job passed for this commit before CI starts the paid tests. For a skipped provider job, resolve the earlier failure first. For a failed provider job, inspect the first failed step under `provider-proof / e2e`. Its verdict repeats the outcome.

### Daily commands

Run `pnpm run pr:preflight --base <verified-base-ref>` to inspect committed and worktree changes together. The read-only report lists the selected CI checks (including `gateway/test:postgres` when Gateway changes), generated files, bilingual pairs, and missing entries; it does not claim product checks passed or require repeating all CI work locally. `--check` runs the CI-isomorphic mechanical checks for the changed paths: registered deterministic catalog and graph generators, translation pairing, changed-file typed Oxlint, `verify-no-unknown-casts`, `verify-export-jsdoc`, `check-workspace-constraints`, `verify-coverage-exclusions`, `verify-test-honesty`, and active Agent Note checks. `--fix-generated` explicitly repairs registered deterministic outputs and prunes retired `no-unknown-casts` baseline entries (failing if any new unknown assertion exists), leaving reviewable differences; update translations manually and confirm named pairs only after reviewing both languages. See the [verification throughput decision](../.agents/notes/implemented/process/2026-09-22-pr-verification-throughput.md).

The root [contributor instructions](../AGENTS.md#commands) summarize common commands, while [`package.json`](../package.json) and [scripts/run-gates.ts](../scripts/run-gates.ts) own the current script and gate inventories. Select the smallest checks that cover the changed surface. Documentation changes use `pnpm run test:docs` locally; `pnpm run doc-sync` is the full acceptance lane CI owns. Package-public behavior changes also update the owning README or JSDoc, and built-artifact checks require `pnpm run build` first.

Batch related repairs and focused verification before pushing. Rerun failed jobs and their necessary dependencies for an unchanged SHA; a code change needs a fresh scope decision. Keep the original failure and each attempt. Update a stale base when preparing to merge, and enable auto-merge explicitly for that PR only after review, required candidate proofs, and the merge baseline are verified.

### Plugin surfaces and performance

`pnpm run test:web:focused -- --scenarios '<JSON array>'` runs registered scenario keys against an already complete build; the array must include every required smoke scenario. Use `--print-plan` to inspect the selection before execution. Groups and exact scenarios are mutually exclusive. `pnpm run verify:web-fixtures -- --focused --scenarios '<JSON array>'` validates recorded Session inputs before building. For ACP example recordings, a direct replay checks the named file. `selectedSessionFixture` checks the newest generation of the requested parent or child. A scenario that calls `launchPersonalComputersFixture` also needs the local seed, even for remote replay. Local `seed.jsonl` and `session.jsonl` files named by `join(REPO_ROOT, …)` must exist even when their snapshot directory contains other files. A shared file is decoded once per run. Local `DSH_SNAPSHOT=refresh` changes only the selected owners; follow it with the same selection under `DSH_SNAPSHOT=replay`. Keep complete assembly scenarios for shared chrome and capture feature goldens at their owning region without weakening text, state, order, or geometry assertions.

`pnpm run verify-plugin-surfaces` reports the runtime-plugin, static-client, Bundle, and browser-prefetch partition without adding runtime metadata. Ordinary Web launches deliver plugin roster changes to open pages without polling artifacts; set `DSH_CLIENT_HMR=1` when `pnpm run dev:web` is rebuilding bundles and no-refresh code replacement is required. `pnpm run perf:command -- --label <name> -- <command> [args...]` measures a built command with warm-up and P95 output; keep performance measurements outside correctness tests and compare like-for-like Node, platform, and artifact builds.

### Demos

Run the repository build separately before using these source-checkout demos:

```sh
pnpm run build
```

The one-shot Headless coding agent needs `DEEPSEEK_API_KEY` in the environment or repo-root `.env`:

```sh
pnpm dsh --profile headless "summarize this workspace"
```

The Cordis demo provides read-only inspection of its live runtime and needs the same credentials (`web` by default, or `acp`):

```sh
pnpm run demo:cordis
```

The ACP automation server exposes fresh agent sessions over JSON-RPC stdio and also needs `DEEPSEEK_API_KEY`:

```sh
pnpm run demo:acp
```

### TODO markers

Use one of three comment tags to flag known issues in the code, ordered by urgency:

- `FIXME` — an issue that should block a new release. A release should not ship with an open `FIXME` unless reviewers explicitly agree the change can be merged anyway.
- `TODO` — an issue that should be fixed soon, once we have the resources.
- `XXX` — an issue that we may fix someday; lowest priority, no commitment.

Pick the tag that matches the urgency so anyone scanning the code can tell a release blocker from a someday-maybe.

### Documenting types verbatim (`ts type-equiv`)

The [subsystems](subsystems/README.md) pages paste source-equivalent declarations together with their original JSDoc so a reader sees the exact type definition and source contract. To keep a paste from drifting when source changes, fence it as ` ```ts type-equiv ` (instead of ` ```ts `) and register it in `scripts/type-equiv.manifest.json` with the source file and symbol it mirrors:

```json
{ "doc": "docs/subsystems/session.md", "symbol": "SessionEvent", "source": "packages/core/session/src/types.ts" }
```

`pnpm run verify-type-equiv` (part of `doc-sync`) then extracts that symbol's declaration and attached JSDoc from source via the TypeScript parser and asserts the block matches both. For a class whose implementation bodies do not belong in the catalog, use ` ```ts public-api ` and set `"projection": "public-api"`; the checked projection retains the public fields, constructor, accessors, methods, and original class/member JSDoc while omitting bodies and private or protected members. Comparison ignores whitespace and non-JSDoc comments but requires every original JSDoc comment, including member documentation, so readers see the source contract beside the exact type definition. The gate enforces a 1:1 correspondence by document, symbol, and projection between primary blocks and manifest entries; a paired `.zh.md` block reuses its unsuffixed sibling's entry only when the whole tracked fence sequence is byte-identical and ordered identically. `doc-typecheck` applies the same derivative rule to compilable fences, while skipping both source-equivalence fence kinds from compilation and its opt-out ratio. When you change a documented declaration or its JSDoc, the gate fails until you update the paste; when you add or remove a primary block, update the manifest in the same change.
