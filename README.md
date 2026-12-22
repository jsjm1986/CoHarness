<p align="center"><img src="apps/web/public/favicon-coharness.svg" alt="CoHarness" width="88"></p>

# CoHarness

English | [中文](README.zh.md)

<p align="center">
  <a href="https://github.com/jsjm1986/CoHarness/actions/workflows/ci.yml"><img src="https://github.com/jsjm1986/CoHarness/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://jsjm1986.github.io/CoHarness/"><img src="https://img.shields.io/badge/official%20site-jsjm1986.github.io%2FCoHarness-f59e0b.svg" alt="Official site"></a>
</p>

<p align="center">
  <a href="https://jsjm1986.github.io/CoHarness/">Official site</a> · <a href="gateway/docs/user/README.md">User guide</a> · <a href="gateway/docs/admin/README.md">Admin guide</a> · <a href="SAFETY.md">Safety notice</a>
</p>

<p align="center">
  <b><a href="https://github.com/jsjm1986/CoHarness/releases?q=desktop&amp;expanded=true">Download the app</a></b> · macOS · Windows · Linux · Android
</p>

<p align="center"><img src="https://jsjm1986.github.io/CoHarness/assets/demo-conversation.gif" alt="The CoHarness workbench in a live session" width="860"></p>

**CoHarness is a fully pluginized harness for teams to build, validate, and strengthen their own patterns for people-and-agent work.**

CoHarness combines the Cordis plugin runtime from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with a product layer for authenticated teams. It does not prescribe one fixed kind of agent or one fixed collaboration workflow. A team can assemble the models, tools, roles, context, permissions, delegation paths, and workflows that fit its work, then capture practices proven in real projects as plugins, skills, profiles, bundles, or workflows. The user-facing brand is CoHarness; runtime package names, plugin ids, file conventions, and compatibility-facing APIs intentionally retain the `dsh` vocabulary so upstream alignment remains practical.

CoHarness is an independent derivative project, not a rebranded upstream release. Upstream DSH remains the reference for the underlying plugin and agent-runtime contracts. CoHarness adds and maintains its own Gateway, collaboration, administration, document, deployment, and Android capabilities. Synchronization with upstream is selective and behavior-based; this repository does not promise byte-for-byte or commit-for-commit parity with every upstream release.

<a id="contents"></a>

## Contents

Choose your entry point by role:

- **Regular users and team members**: the [user guide](gateway/docs/user/README.md) walks through personal spaces, project collaboration, conversations, documents, and workspaces with screen recordings of the real interface — most readers start here.
- **Organization administrators**: the [admin console guide](gateway/docs/admin/README.md) explains users, projects, models, usage, archives, and audit page by page; for deployment and operations see the [deployment manual](gateway/deploy/README.md).
- **Personal users trying it on one machine**: jump to [Start as a personal user](#individual).
- **Developers and integrators**: the [architecture document](docs/architecture.md), the [repository map](#repo-layout), and [development and verification](#development).

On this page: [Who it is for](#audience) · [Choose a setup](#deployment-options) · [Desktop and mobile apps](#apps) · [Start as a personal user](#individual) · [Use it as a team](#team) · [Collaboration philosophy](#philosophy) · [What it provides](#capabilities) · [Run locally](#run) · [Repository map](#repo-layout) · [Development and verification](#development) · [Status and compatibility](#status) · [Contributing and support](#support) · [License and attribution](#license)

<a id="audience"></a>

## Who it is for

- **Personal users** can use the same durable work model on one machine without a Gateway or PostgreSQL.
- **Team members and project leads** can contribute to shared project work, take over an ongoing task, review agent activity, and respond to decisions within their authority.
- **Organization administrators** can establish the project, membership, model, usage, audit, and runtime rules that make collaboration accountable.
- **Integrators and developers** can extend the same collaboration model through plugins, SDKs, JSON-RPC, ACP, and new agent providers.

<a id="deployment-options"></a>

## Choose a setup

| Situation | Recommended setup | What it gives you |
| --- | --- | --- |
| Try the product on one computer | Local `dsh web` | A browser workspace using local files and local session storage; no Gateway or PostgreSQL required. |
| Run repeatable automation | Headless, JSON-RPC, ACP, or an SDK | Non-interactive sessions, streamed events, and integration with scripts or services. |
| Give a team authenticated access | Gateway plus Web runtimes | Users, personal spaces, shared projects, permissions, model governance, usage, and audit. |
| Enforce stronger Linux isolation | Gateway with systemd deployment | Per-runtime accounts, mount namespaces, directory grants, and kernel-level project confinement. |
| Access a hosted workspace on mobile | Web UI or the Android shell | Browser or Capacitor access to an already deployed Gateway; push notifications are optional. |

Linux systemd provides stronger process and directory confinement than macOS; the macOS launcher is intended for trusted-team development or deployments whose host permissions provide the required protection. Read the [safety notice](SAFETY.md), [Gateway reference](gateway/README.md), and [deployment runbook](gateway/deploy/README.md) before exposing a service to users.

<a id="apps"></a>

## Desktop and mobile apps

The desktop shell and the Android shell are thin clients over a deployed Gateway: the interface and its behavior ship with the server, so the applications themselves rarely need updating. Builds for every platform are published on the [application releases page](https://github.com/jsjm1986/CoHarness/releases?q=desktop&expanded=true).

| Platform | Artifact | Install notes |
| --- | --- | --- |
| macOS | `CoHarness-macOS-arm64.zip` or `CoHarness-macOS-x64.zip` | Unsigned build: right-click the app and choose Open on first launch, or run `xattr -d com.apple.quarantine` on the extracted app. |
| Windows | `CoHarness-Windows-Setup.exe` | One installer selects x64 or ARM64 automatically; for unsigned builds SmartScreen requires "More info" then "Run anyway". |
| Linux | `CoHarness-Linux-x86_64.AppImage` or `CoHarness-Linux-arm64.AppImage` | Mark the file executable and run it directly; there is no installation step. |
| Android | `CoHarness-Android-debug.apk` | Internal debug-signed build; allow installation from the browser or file manager when the system prompts. |

On first launch the application asks for a server address — the gateway domain your organization gives you — verifies that the address is really a CoHarness gateway, and then loads it exactly like a browser would. Several organizations can stay open side by side: the desktop shell gives every server its own windows and isolated sign-in state, and the Android shell keeps a server list one long-press on the launcher icon away. The same releases page is linked inside the application under Settings → General → Application download, so teammates can always find the current builds.

<a id="individual"></a>

## Start as a personal user

The shortest local path is:

1. Start the [Web UI](#run-from-source) from the directory that contains the files the agent should use.
2. Open **Settings → Models** and configure a DeepSeek key or another supported provider.
3. Choose the workspace directory in the Web UI.
4. Ask the agent to inspect, explain, edit, or organize the workspace. File changes, commands, and other governed operations can require approval under the active permission policy.
5. Return to the same workspace later to resume durable sessions and review their conversation and tool history.

The [Web user guide](docs/user/guide/index.md) covers the first session, model configuration, workspaces, and follow-up tasks. Use the [CLI reference](apps/cli/reference/README.md) for headless jobs, profiles, and plugin-managed setups.

<a id="team"></a>

## Use it as a team

The Gateway turns the collaboration model into an authenticated project boundary. Each account has a personal space, while a shared project uses one project-scoped runtime and persistence — including project-scoped memory — so members do not receive disconnected copies of the same conversation. Project members receive `ro` or `rw` access, and a root conversation can be project-visible or creator-private with visibility inherited by its descendants. Permissions are enforced by the host and Gateway, not trusted to the browser.

A team can let one person start an investigation, another add context, a specialist agent inspect code or tests, and an authorized participant decide whether a waiting action may proceed. The shared history records those contributions and decisions, while selected child-agent reports keep the main task useful without importing every internal detail. A member can return to the project later and continue work from the same durable state.

Administrators manage users, projects, invitations, model-route authorization, quotas, usage summaries, audit records, and runtime health. Organization-managed model routes can be authorized per role, user, and project. Personal users may use their own BYOK routes; shared project runtimes remain catalog-controlled. Usage records attribute activity without storing API keys, prompts, or responses in the ledger.

<p align="center"><img src="https://jsjm1986.github.io/CoHarness/assets/admin-users.jpg" alt="CoHarness admin center: users and runtime instances" width="860"></p>

Read the [Gateway reference](gateway/README.md) for the control-plane behavior and the [deployment runbook](gateway/deploy/README.md) for PostgreSQL, releases, isolation, TLS, backups, upgrades, and rollback. Administrators can read the [Admin console user guide](gateway/docs/admin/README.md) for a page-by-page tour of every management feature — its purpose, design intent, business rules, and usage scenarios. Team members can follow the [Gateway user guide](gateway/docs/user/README.md), which explains personal and project spaces, conversations, collaboration, documents, and workspaces with screen-recorded walkthroughs.

<a id="philosophy"></a>

## Collaboration philosophy

CoHarness treats collaboration as something a team builds, not a feature a team merely consumes. The team decides how agents should participate in its work, then assembles and refines that approach through plugins, profiles, bundles, skills, and workflows. The project is where those choices meet real work: it provides a shared environment and durable history in which people and agents can test a way of working, learn from it, and carry it forward.

The unit of collaboration is shared work, not a shared chat link. A project can hold one continuing agent environment, participant contributions, delegation relationships, pending decisions, and recoverable progress. People contribute direction, context, judgment, and authorization; agents investigate, execute, explain, and report. Sharing context does not grant unlimited access: membership, conversation visibility, and read/write authority continue to define each participant's role.

A primary agent can delegate part of the work to a specialist agent with a clear relationship, scope, and responsibility. A child agent may be a one-time specialist or a continuing collaborator that accepts later messages, resumes after interruption, and reports selected results back to its parent. Child work does not silently inherit every capability or permission, and its internal transcript does not flood the parent context. The team can therefore shape not only what agents can do, but also how responsibility and information move between them.

Human decisions are part of the work rather than a final review step. An approval authorizes a controlled action, while a question supplies the business judgment or missing context needed to continue. In a shared project, one valid participant claims a pending decision and the result becomes part of the common history, so concurrent responses do not produce competing outcomes.

Practices that work can be reused and strengthened. A successful delegation pattern, review step, context source, or tool policy can become part of the team's next plugin, skill, profile, bundle, or workflow. Contributions, delegation, pending decisions, progress, and outcomes remain available after a browser closes or an individual agent stops. CoHarness is built around these principles:

- Shared work, not shared chat, is the unit of collaboration.
- Identity and contribution belong in the work context, not only in the interface.
- Delegation follows explicit relationships and limits rather than copying every permission.
- Information moves to the people and agents who need it, instead of spreading without purpose.
- Human judgment is a first-class part of progressing work.
- Every task should be possible to continue, hand over, recover, and review.

<a id="capabilities"></a>

## What it provides

| Area | Current capability |
| --- | --- |
| Agent runtime | Cordis profiles and bundles, event-sourced sessions, durable resume/fork, prompt and tool composition, model requests, approvals, questions, plans, goals, todos, jobs, durable scheduled reminders, workflows, compaction, telemetry, and session projections. |
| Tools and execution | Workspace filesystem tools, image reading, shell and persistent terminal sessions, LSP, web search/fetch providers, skills, structured attachments, user documents, and sandbox or directory policies. |
| Models | DeepSeek and pi-ai adapters, catalog and custom Providers, OpenAI-compatible and other supported protocols, per-user BYOK routes, organization-managed routes, model selection, reasoning controls, image admission/canonicalization, Files uploads with fallback, and credential references that keep secrets out of logs. |
| Web UI | Responsive browser application for sessions, live conversation history, model selection, command and `@` suggestions, image/document attachments, document management, a Memory panel, workspace selection, permission controls, goals, subagents, jobs, settings, localization, themes, and feedback. |
| Projects | Personal and shared project scopes, one shared runtime per project, `ro`/`rw` membership, invitations, project or creator-private conversations, participant attribution, root-inherited visibility, directory grants, administrator authority, and project-level default authorization for organization models. |
| Documents | Named user documents, uploads and downloads, attach-to-conversation workflows, scope-aware browsing, cross-scope copies, snapshot lineage, operation history, collision-safe targets, and PostgreSQL metadata reconciliation while file bytes stay in runtime-owned directories. The default has no per-document size cap; transport, filesystem, and deployment storage limits still apply. |
| Memory | Durable agent memory scoped to personal, workspace, or project space: profile, guidance, background, and resource entries; a bounded per-session catalog shown to the model; `memory_search`/`memory_read`/`memory_save`/`memory_delete` tools; opt-in extraction and consolidation curation; and Web UI management. |
| Session retrieval | Authorized queries over live and durable session history, independent of compaction: exact logs, filtered lists, relationship traces, SQLite full-text search, five workspace-authorized model tools, and the Web `/export` command for session ZIP downloads. |
| Gateway and Admin | PostgreSQL-backed authentication, users, projects, personal and project runtime instances, collaboration, plugin management, model Providers and catalog, quotas, usage, audit records, document catalog, webhook endpoints and delivery, SSH targets, terminals, managed desktops, conversation archives, deployment control, a reserved maintenance space, push notifications, HTTP/WebSocket proxying, runtime principals, health diagnostics, and a separate Admin SPA. |
| Security and deployment | Linux systemd mount namespaces, `dsh-directory-guard`, sandbox policies, Landlock/native launchers, macOS local/launchd operation, Nginx or tunnel frontends, owner-only credential files, immutable production releases, and SQLite-to-PostgreSQL import/rollback tooling. |
| Integrations | TypeScript SDK, Python SDK and bundled runtime, JSON-RPC, Agent Client Protocol (ACP), an MCP client with resources, Codex and Claude Code hook bridges, optional Codex/Claude subagent providers, and a Capacitor Android shell with optional FCM/JPush/vendor notifications. |

<a id="run"></a>

## Run locally

### From source

<a id="run-from-source"></a>

Requirements: Node.js `^22.19.0` or `>=24.0.0`, Corepack, and a supported platform for the local runtime.

```sh
git clone https://github.com/jsjm1986/CoHarness.git
cd CoHarness
corepack enable
pnpm install
pnpm run build
pnpm dsh web --no-open
```

Open the URL printed by the command, normally `http://127.0.0.1:3080`. The invoking directory becomes the initial filesystem location. The Web UI starts without a selected workspace; choose a directory before starting a conversation.

Configure a model in **Settings → Models**. DeepSeek keys, catalog Providers, and custom Provider/model routes are supported. Personal users may add arbitrary Provider and model identities; the Gateway records non-secret registration activity for administrators but does not use that history as an approval list. See [model configuration](docs/user/guide/providers.md).

Run a one-shot task without the browser:

```sh
pnpm dsh --profile headless "Inspect this repository and summarize the main risks."
```

The headless profile writes a durable session and prints the final assistant response. Profiles and external plugin bundles are managed through the [`dsh` CLI reference](apps/cli/reference/README.md).

### Deploy the multi-user Gateway

The Gateway is the production path for authenticated users and shared projects. It uses PostgreSQL 17, a configured organization and compute node, a release-built Web/Admin bundle, and either Linux systemd or the macOS launchd/local launcher. It can sit behind Nginx or a tunnel such as Cloudflare Tunnel.

```sh
pnpm install --frozen-lockfile
pnpm run build:production
```

Follow [gateway/deploy/README.md](gateway/deploy/README.md) for database preparation, migrations, credential files, project roots, runtime confinement, cutover, backup, and rollback. Do not expose a Gateway or runtime port directly when deploying a public service.

<a id="repo-layout"></a>

## Repository map

| Path | Responsibility |
| --- | --- |
| [`apps/cli/`](apps/cli/README.md) | `dsh` launcher, profiles, Web/headless entry modes, and plugin management. |
| [`apps/web/`](apps/web) | Web application entry and production frontend build. |
| [`apps/android-shell/`](apps/android-shell/README.md) | Capacitor Android shell for a hosted CoHarness Web UI. |
| [`gateway/`](gateway/README.md) | Authenticated PostgreSQL control plane, Admin SPA, proxy, runtime lifecycle, governance, usage, audit, and deployment assets. |
| [`packages/`](packages/README.md) | Cordis capability packages and browser/host UI packages. |
| [`engineering/`](engineering/README.md) | Cross-package quality, performance, and security records. |
| [`upgrades/`](upgrades/README.md) | Per-release upstream plans, manifests, alignment matrices, and audits. |
| [`plugins/`](plugins) | Tree-external policy and security plugins, including model governance and directory enforcement. |
| [`python/`](python/README.md) | Python SDK and bundled runtime carriers. |
| [`native/`](native/README.md) | Native launchers, including Landlock-based process confinement. |
| [`docs/`](docs) | Architecture, user, developer, protocol, testing, and generated reference documentation. |
| [`website/`](website) | VitePress projection of selected `docs/` sources into the public documentation site. |
| [`examples/`](examples) | Runnable Cordis compositions and integration examples. |

<a id="development"></a>

## Development and verification

Read [AGENTS.md](AGENTS.md) and [docs/architecture.md](docs/architecture.md) before changing runtime packages. Common checks are:

```sh
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run doc-sync
```

Gateway-specific checks run from `gateway/`:

```sh
npm install
npm run typecheck
npm test
npm run test:postgres
```

PostgreSQL tests require a disposable `HGW_TEST_DATABASE_URL`; provider e2e tests require their documented credentials and self-skip only when the test policy permits it. Keyless snapshots, documentation gates, and built-artifact checks are part of the repository verification process. See [docs/testing.md](docs/testing.md) and [docs/development.md](docs/development.md).

<a id="status"></a>

## Status and compatibility

CoHarness is in pre-release development. Public APIs, configuration, database schemas, session formats, and deployment procedures may change without compatibility guarantees. PostgreSQL migrations are applied by the Gateway startup runner; SQLite is retained as a stopped-writes import and rollback source rather than the production control plane.

The project targets teams that want to run the complete workspace themselves. A deployment may use only the local DSH runtime, only the Gateway, or both. Features that depend on PostgreSQL, Linux systemd, Android vendor services, Codex, Claude Code, or external model Providers require those dependencies to be configured; they are not silently replaced by an unrelated fallback.

<a id="support"></a>

## Contributing and support

- Report CoHarness issues and product questions in [GitHub Issues](https://github.com/jsjm1986/CoHarness/issues).
- The project website is [jsjm1986.github.io/CoHarness](https://jsjm1986.github.io/CoHarness/).
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before preparing a change.
- Use the [developer documentation](docs/user/develop/basic/index.md) for plugins, tools, services, and LLM adapters.
- For upstream DSH contracts, ecosystem packages, and upstream discussions, consult [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

<a id="license"></a>

## License and attribution

CoHarness is distributed under the [Apache License 2.0](LICENSE). The repository is an independent derivative of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), with upstream copyright and license notices retained as required.

Third-party dependencies, vendored sources, and their licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The repository license does not replace third-party notices or provider, platform, and service terms that apply outside the source tree.
