# Agent Note: Node-owned independent rescue deployment

Status: implemented

English | [中文](2026-12-09-node-owned-rescue-deployment.zh.md)

## Problem

A resident maintenance process does not provide recovery access when its authentication, conversation storage and model proxy depend on a failed Gateway or database. Centralizing maintenance on a preferred computer also makes that computer and the inter-node network prerequisites for every other computer's repair.

## Decision

Each computer can run an independently supervised standalone Web profile with its own fixed installation, Harness home, native browser authentication, direct model connection and local conversation storage. The [deployment renderer](../../../../gateway/src/steward-rescue-deployment.ts) generates separate operating-system service definitions. Its [filesystem preflight](../../../../gateway/src/steward-rescue-files.ts) canonicalizes declared paths, rejects ordinary deployment overlap and external installation symlinks, checks private state permissions and refuses to replace existing service files. Generation never installs or starts a service. Artifact assembly uses the [locked runtime closure](../../../../scripts/executable-packaging.ts), rather than a CLI-only production deployment, so peer-only runtime libraries remain available without workspace development dependencies.

The [rescue overlay](../../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml) disables configuration and client HMR, online plugin management and session upload. The launch uses an explicit clean environment and an independent invocation directory, not the maintained source checkout. Operator-provisioned model credentials remain separate from managed Runtime credentials. Interactive terminals use the selected non-root maintenance account's OS permissions; ordinary agent permission and approval controls remain active. Passwordless Windows startup uses an explicit maintenance identity rather than a SYSTEM task, preserving the selected operator's identity instead of substituting a machine-wide principal.

Main-system discovery is optional. `HGW_STEWARD_RESCUE_URLS` maps compute-node identities to distinct credential-free HTTPS origins. Account context publishes an entry only for a currently admitted administrator steward on that node. The existing space picker opens it separately without calling managed Runtime preparation. Discovery neither supplies a login token nor treats a Gateway heartbeat as rescue-service health. Direct addresses remain usable without the main application.

The environment chooser groups each authorized node’s maintenance links with the rescue console link from the node that hosts it. The same node grant covers both links, while the independent service owns sign-in at the console URL. The [fleet renderer](../../../../gateway/src/steward-rescue-fleet.ts) derives primary/fallback discovery and identical offline directory copies from one node manifest; its release label is a plan identifier, not installation or availability evidence. Offline copies provide navigation during Gateway failure without moving authentication or execution into a central service.

The [per-node steward project decision](2026-11-07-per-node-steward-projects.md), [managed maintenance-space decision](../feature/2026-10-10-steward-maintenance-space.md), and [retention fix](../bug-fix/2026-12-09-steward-terminal-residency.md) retain their separate authority over managed projects, audited SQL and lifecycle protections. Independent services have separate histories and authentication; no process or committed Session generation is migrated or removed by enabling discovery.

The standalone rescue profile omits the built-in DeepSeek adapter and preserves explicitly configured pi-ai routes. The public editor reuses the main provider cards and discovery implementation. A ten-minute grant binds the authenticated cookie, origin and namespace revision. Only the rescue service generates credential references. Changing an endpoint or protocol requires a fresh key, so an edited URL cannot receive the stored credential. The service stages a new credential before publishing a revision-checked route, then retires the old key. A failed settings write leaves the previous route usable. The [assembled test](../../../../apps/cli/tests/profiles/web/tests/steward-rescue.expected.e2e.ts) covers discovery, capability selection, direct requests and restart with the general configuration RPCs still restricted.

## Alternatives considered

**One rescue Runtime on the primary computer.** A primary-computer failure or inter-node partition removes the other computers' maintenance access. A unified list is useful; a unique execution dependency is not.

**A second Gateway route to the managed Runtime.** A route does not remove the database, credential, model-proxy or release-lifecycle dependencies and can share the very failure it must repair.

**Live plugin mutation of the resident service.** It couples maintenance capability changes to the resident process's composition and cleanup. Rescue uses a fixed composition; expanding tools must not silently restart it.

## Consequences

The independent entry is an operator-level capability, not an organization-role bypass. Main-system revocation does not revoke its native cookie or launch credential. Each node's operator owns separate credential issuance, revocation, TLS, routing and service registration. Program and state paths outside ordinary releases prevent ordinary release activation and cleanup from owning the rescue process.

Recovery from host power loss and upstream outages requires infrastructure outside the service. POSIX supervisors restart the runtime and the maintenance process opens its own private logs after privilege selection. Windows pairs a boot task with a periodic watchdog that requests a start even after clean exit. Controlled upgrades require a separate explicit operation. The [operator guide](../../../../docs/user/guide/steward-rescue.md) owns setup and isolation checks.

## Verification

- [Deployment tests](../../../../gateway/tests/steward-rescue-deployment.spec.ts), [filesystem tests](../../../../gateway/tests/steward-rescue-files.spec.ts), and [URL tests](../../../../gateway/tests/steward-rescue-url.spec.ts) exercise path isolation, clean launches, service rendering, private publication, origin separation and overwrite refusal.
- The [real Web profile smoke](../../../../apps/cli/tests/profiles/web/tests/steward-rescue.expected.e2e.ts) exercises native authentication, disabled composition mutation, terminal creation and closure, a direct local Messages upstream, and durable local history across a test-only restart without a managed Gateway or database.
- Account-context and collaboration component tests verify exact-node publication. The [assembled browser scenario](../../../../apps/web/tests/project-collaboration.e2e.ts) records independent navigation without managed scope preparation, opener state or referrer sharing; responsive checks retain reachable controls.
