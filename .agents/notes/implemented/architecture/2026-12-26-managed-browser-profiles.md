# Agent Note: Managed browser profiles with plaintext persistent fingerprints

Status: implemented

English | [中文](2026-12-26-managed-browser-profiles.zh.md)

## Problem

Remote Web users and Agents frequently need to operate authenticated Web accounts (such as shared Google Workspace, cloud consoles, or personal accounts) directly inside the right-sidebar browser without pasting passwords into chat or exposing raw Chrome cookie databases to Runtime shell tools. Running multiple accounts through one generic browser or letting browser fingerprints drift across restarts triggers multi-account linkage and anti-abuse lockouts, while concurrent users accessing the same login state without coordination risk cross-session leakage and conflicting input.

## Decision

Migration [gateway/deploy/postgres/migrations/166_browser_profiles.sql](../../../../gateway/deploy/postgres/migrations/166_browser_profiles.sql) introduces node-scoped managed browser profiles (`harness.browser_profiles`, including `engine_kind` and last probed exit-IP/ASN/risk metadata), Runtime-scoped grants (`harness.browser_profile_grants`), single-active exclusive leases (`harness.browser_profile_leases` with a partial unique index per active profile), strict FIFO wait queues (`harness.browser_profile_queue`), and profile audit events (`harness.browser_profile_audit_events`), with access-invalidation triggers emitting `browserProfileId` into [gateway/src/access-invalidation.ts](../../../../gateway/src/access-invalidation.ts). Two ownership scopes are supported: organization (`system`) profiles created by administrators—either isolated Gateway-managed directories (`managed`) or validated host Chrome directories (`mounted_host_profile`) strictly nested inside `HGW_BROWSER_HOST_MOUNT_ROOTS` and disjoint from Gateway, user, project, and release roots—and personal (`user`) profiles self-managed inside a user's personal Runtime.

[gateway/src/browser-profile-fingerprint.ts](../../../../gateway/src/browser-profile-fingerprint.ts) gives every profile an explicit, plaintext, OS-coherent persistent fingerprint (`version`, fixed 32-hex `seed`, 32-bit `fingerprintSeed`, `enforcementLevel`, `platform`, `platformString`, Chrome versions, `userAgent`, `secChUa*`, `locale`, `acceptLanguage`, `timezoneId`, `viewport`, `screen`, `hardwareConcurrency`, `deviceMemory`, `webglVendor`/`webglRenderer`, `cpuManufacturer`, `audioSampleRate`/`audioMaxChannelCount`, `webrtcPolicy`, optional per-profile `proxyServer` with display credentials stripped, `lockedAt`, and `collisionKey`). Creation selects a combination distinct from existing profiles on the same node, persists it verbatim in PostgreSQL and `<profileDir>/fingerprint.json` (`0600`), never randomizes on restart, and preserves it across one-click login-session resets. [gateway/src/browser-profile-proxy-check.ts](../../../../gateway/src/browser-profile-proxy-check.ts) adds real HTTPS exit-IP/ASN/datacenter risk checks (`1.1.1.1/cdn-cgi/trace` plus Team Cymru DNS TXT), country-to-timezone/locale alignment suggestions, Clash/Mihomo multi-port configuration guidance, and same-node cross-profile IP collision alerts.

The [Gateway](../../../../gateway/src/browser-profile-api.ts) coordinates exclusive leases by node and root session. Each authorized member of one root session can view the browser. Other personal and project sessions wait in FIFO order. Promotion rechecks access. When the root changes, the [broker](../../../../gateway/src/browser-profile-broker.ts) detaches the old generation and the [daemon](../../../../gateway/src/browser-profile-daemon.ts) closes the previous browser while preserving durable login data. External guests and sessions with active writable shares cannot use profiles. Grant revocation, expiry and membership changes trigger revalidation. Removing a viewing collaborator leaves the authorized lease holder connected. Reset blocks admission and promotion. Mounted directories support detachment only.

The [tools](../../../../packages/browser-use/tool-browser-profile/README.md) list, acquire and hand off identities. Background project tasks resolve actors from Gateway execution records. Acquisition reports lease or queue status. Administrators confirm a login through the [console](../../../../gateway/admin-ui/src/pages/BrowserProfilesPage.tsx) using the current maintenance lease ID. Only its holder can confirm. Startup failure releases only a newly acquired lease.

The fingerprint overview owns clipboard feedback so a delayed write cannot announce success in another profile. A retry clears the previous result. Failure messages omit the fingerprint and the browser's error text.

The console accepts a detail response only for the selected profile and its latest request. Closing or reopening the same ID retires the previous read. The page keeps the target fixed while a write awaits acknowledgement. Failure of the subsequent read pauses actions because the lease may have changed hands. Neither a failed read nor closing the page releases the lease.

Drafts retain field edits across reads. When a save succeeds, the editor applies only subsequent edits to the returned profile. The proxy field therefore shows the new masked address after a save, and an unchanged address stays out of the next update.

Only a check by profile ID can reuse stored credentials and record the exit in that profile’s history. The editor checks unsaved proxies separately. Each result belongs to one request in the current draft. Editing the proxy retires that request even when two credentials yield the same displayed address. A late acknowledgement can still update saved history. A new fingerprint timestamp invalidates a check of the stored proxy because credentials can change without altering its displayed address. The editor tracks suggested values separately from manual edits so withdrawing a suggestion reveals the previous edit or the latest saved value.

The Gateway applies omitted policy fields from the row locked for update. Sending the entire draft could overwrite another administrator’s changes. The console compares durations in whole seconds and rules as trimmed, distinct nonempty lines before saving. Only a change to the saved value displaces equivalent draft text, so a response can arrive between keystrokes without removing a trailing decimal point or line break. If the acknowledgement is lost, the editor retains explicit reversals of submitted fields until a read observes the change or a later save confirms the field. An unchanged policy sends no request, avoiding an audit entry and browser invalidation. Concurrent edits to the same field still follow the order of writes.

The two grant directories have independent requests and retry controls. Both must load before the console accepts a new grant. The [operator guide](../../../../gateway/README.md#shared-sign-in-state) describes recovery. The Gateway still resolves target IDs and enforces grant and lease ownership.

## Alternatives considered

**Mounting Chrome profile directories inside user or project Runtimes.** Rejected because any shell or filesystem tool inside the Runtime could read organization cookies and local storage directly from disk, defeating credential isolation.

**Generating random or opaque hidden fingerprints per launch.** Rejected because per-launch fingerprint drift and multi-account fingerprint collisions trigger account security lockouts and make proxy/locale debugging impossible; storing every parameter verbatim in plaintext ensures deterministic persistence and auditability.

**Relying on CDP `Emulation.setUserAgentOverride` or JS property shims to defeat strict anti-bot checks.** Rejected because DevTools protocol attachment, fake GREASE brands, and JS-level shims are reliably detected by modern WebAuthn/Cloudflare/Arkose challenges; strict accounts instead run C++ kernel-patched browsers (`camoucat_vnc` / `fingerprint_chromium_vnc`) inside an isolated virtual display streamed via RFB with zero CDP attached during human login.

**Allowing multiple sessions to view or share one browser live.** Rejected in favor of strict exclusive FIFO leasing per root session with zero screen exposure while queued, preventing accidental cross-user exposure of sensitive web pages and conflicting pointer/keyboard input.

## Consequences

The [VNC runner](../../../../gateway/src/browser-profile-vnc-runner.ts) requires an isolated Xvfb display or Docker container. Machine-wide desktops cannot isolate identities. Human operators control VNC sessions. Profiles requiring URL or developer tools restrictions use `chromium_lite`. Maintenance WebSockets use the administrator’s selected node. Account WebSockets follow the Runtime. Both routes check the ticket issuer’s node ID during the upgrade.
