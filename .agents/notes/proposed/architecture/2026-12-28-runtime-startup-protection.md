# Agent Note: An official plugin for Runtime startup protection and recovery from failed plugin changes

Status: proposed

English | [中文](2026-12-28-runtime-startup-protection.zh.md)

## Problem

[Organization awareness and project collaboration](../feature/2026-12-28-coharness-organization-awareness.md) encourages members to create and reuse plugins. After a user enables an extension, current conversations may work until the next cold start exposes a problem. If the management page also depends on that Host, the user may lose the means to disable the extension. Retrying the same composition consumes resources, especially on small nodes.

Three questions need separate answers. Was the change saved? Did the intended plugin activate? Can the composition restart and serve work reliably? [Plugin Manager](../../../../packages/boot/plugin-manager/README.md) distinguishes disk changes from activation results. A failed activation can leave a selection on disk. [Pre-start projection](../../../../gateway/src/proxy.ts) records an applied revision after materializing the configuration. [Runtime readiness](../../../../gateway/src/instances.ts) subsequently checks that launch. No single result establishes a recoverable composition.

## Proposal

Deliver protection as **one official Cordis plugin loaded by Gateway from its trusted release**. Preserve service whenever the Runtime can still work. Allow one automatic restoration after confirmed termination only when a known change caused startup failure and the previous composition is verifiably recoverable. The plugin must operate independently of target Host imports, user workspaces, model calls and available conversations.

Phase one covers managed personal and project Runtimes. Start with enablement and bundle selection under one deployment release with unchanged plugin files. Package replacement needs retained artifacts and a separate extension. Standalone desktop startup, dedicated maintenance Runtimes, disaster recovery and node transfers retain their own procedures. The following design awaits validation.

The [organization agent in Steward](../feature/2026-12-28-coharness-organization-awareness.md#steward-operations) is a read-only consumer in phase one. The Gateway protection plugin makes and records deterministic decisions. Steward explains exceptions in the conversation. Protection remains independent of the model, with Admin available for recovery.

## Protection plugin and existing executors

| Owner | Responsibility |
|---|---|
| Official protection plugin | Register change, launch and readiness handlers in a Gateway-owned Cordis context. Track recoverable compositions and decide when to hold a candidate, request recovery or alert an administrator. On disposal unregister and drain admitted state writes |
| Host Plugin Manager | Retain validation, configuration locking, HMR and operation outcomes. Supply prior values before mutation, then report actual differences, target entries and activation diagnostics. An external record survives premature Host exit |
| Gateway plugin state service | Use [desired state and revision checks](../../implemented/architecture/2026-10-03-plugin-desired-state-projection.md) and [offline management](../../../../gateway/src/plugin-management.ts). Save and project through authorized operations without giving extensions direct database or arbitrary file access |
| Gateway instance manager | Retain exclusive control over start, stop, capacity admission, generation, readiness and retries. The protection plugin recommends a disposition for the current change and cannot spawn another process itself |
| Organization agent in Steward | Explain the same record under the administrator's current authority. Identify known impact, missing evidence and next steps. Answer in the conversation without changing settings or lifting holds |

The [Gateway entry point](../../../../gateway/src/index.ts) already mounts a trusted Cordis provider directly. Give the protection plugin its own minimal context, mount once per node and reuse existing management calls and launch checkpoints. Missing integration points convey facts and dispositions only. This requires no Gateway marketplace for user plugins, resident Host, poller or second supervisor.

If protection becomes unavailable, an unchanged verified composition continues under normal startup rules and offline administration stays reachable. Hold automatic candidate switches and new protected changes, and indicate that protection is unavailable. The launcher need only honor a pending marker and refuse blind replay. An administrator must be able to resolve the hold without the failed plugin. The trusted release owns repairs to protection itself and required deployment services.

## Existing recovery coverage

| Failure point | Behavior to reuse first | Remaining checks for protection |
|---|---|---|
| Package installation | Before the enablement stage, [Plugin Manager](../../../../packages/boot/plugin-manager/src/index.ts) restores the original package manifest and lockfile on installation failures that allow safe cleanup. Enablement checks compatibility and preserves management access | Report installation separately from enablement. Avoid a second restoration after installation failure. Switches cannot restore previous code after package replacement or uncertain cleanup |
| Hot reload | [HMR](../../../../packages/boot/hmr/src/index.ts) calls [profile recomposition](../../../../packages/boot/app-boot/src/index.ts). Failures before application trigger an attempt to restore removed or stopped entries. After application it checks new failures, previously running entries and specified targets | Check the existing restoration outcome first. Avoid reloading working entries a second time. If only this operation's saved switch remains, restore the selection under the original lock. Preserve dependency waits and restoration warnings |
| Publishing desired state | The Host publishes against the applied revision and reconciles newer administrator settings on conflict. Gateway [state projection](../../../../gateway/src/plugin-state.ts) preserves handwritten rows and unrelated fields | A synchronization failure does not establish activation failure. A newer revision supersedes the earlier operation. Show differences only when projection evidence is insufficient |
| Host startup | [Instance Manager](../../../../gateway/src/instances.ts) checks launch identity, resource registration and termination, then reconciles according to running intent and backoff | Add checks for a held composition and selection of a recovery target. Keep the existing handling for capacity waits, startup timeouts and required service failures |

## Minimum recovery record

Reuse each Runtime's plugin state ownership and concurrency controls. Keep one bounded record alongside that state. Centrally stored and node-held project data retain their respective writers. Choose the storage representation after checking transaction support, without assuming a separate database or promising zero migrations.

| Record | Retained information | Purpose |
|---|---|---|
| Last working composition A | Cold-started managed switches, ordered bundles, deployment version, effective configuration and dependency identities, verification time | Sole automatic recovery target. HMR success alone cannot replace A |
| Pending change B | Managed differences before and after the operation, current revision, artifact identity, origin, Runtime generation and verification stage | Associate failures with this change and prevent late results from affecting a successor |
| Last disposition | Failed composition identity, failure stage, sanitized diagnosis, restoration attempt and outcome | Prevent repeated launches of the same failed composition and let an administrator explicitly retry after repair |

Organization and Runtime identify the subject. Node ownership and current generation constrain writes. Generation validates a particular receipt. Configuration and artifact identity recognize the same failed composition across restarts. A local link whose contents changed cannot establish artifact identity by package name and version alone.

Establish A after an observed healthy cold start. Without A allow normal observation and offline repair, and report that recovery is unavailable. Keep only plugin information. Exclude sessions, workspaces, database contents, credentials and user files. Diagnostics omit full environments and plugin settings. Reuse existing artifact evidence to avoid walking dependency trees on every startup.

## From change to confirmation

1. **Establish recoverability.** Apply the same check to online operations and offline administrator saves. Verify authority, current revision, actual managed configuration and artifacts. Record the original values and operation before allowing the managed write. Label changes without reliable originals as ineligible for automatic rollback. Exclude destructive replacements with unknown originals from automatic updates.
2. **Handle local failures first.** End an operation rejected before a disk write. For hot reload, touch only affected entries and check the target activation and existing dependencies. Keep a working old instance when available. After a saved activation fails, revert only the attributable selection when its extent is known and conflict-free. Report actual remaining state if restoration is unavailable.
3. **Wait for a safe restart.** Show “Saved, verification pending restart” for `restart-required`. Avoid interrupting conversations, schedules or device handoffs to run trials or verification. Show “Active, cold start unverified” after successful HMR. Across successive changes keep only the difference from A and the prior values for the current operation. Clear the pending change when the composition returns exactly to A.
4. **Verify on a real launch.** Check actual files, pending revision and deployment policy before startup. Retain signed readiness, resource registration and [required policy plugin checks](../../implemented/bug-fix/2026-10-31-managed-runtime-policy-readiness.md). Also confirm that intended enabled targets activated and disabled targets ceased to apply. Keep verification pending without reliable evidence for this generation. An old inventory cannot establish it. Browser rendering needs separate verification.
5. **Promote A after stability.** Reuse the instance reconciler's stable interval setting and lifecycle observations. Replace A only if the same generation, revision, artifacts and expected state still hold at the end of observation. Wait for the next check if evidence is missing. Normal stop and user cancellation do not count as failures. A new change invalidates earlier observations.

## Three integration points

The protection plugin runs only for managed selection changes, launches and readiness checks. Conversations, tool calls and scheduled tasks incur no extra queries. Existing plugins need no individual recovery interface.

Extend existing data paths first. Use the [plugin management authorization service](../../../../packages/context/gateway-execution/src/plugin-management.ts) to carry operation results and inventory, and the [Runtime API](../../../../gateway/src/runtime-api.ts) to authenticate the source. Distinguish the reported generation from the current instance generation on inventory reads. Keep entry identities and failure categories from the [startup audit](../../../../packages/boot/app-boot/src/index.ts) and return them with launch results when safe. A readiness deadline and the last inventory cannot identify a plugin as the cause of failure.

| When | Existing behavior | Phase one addition |
|---|---|---|
| Before and after save | The [Host change flow](../../../../packages/boot/plugin-manager/src/index.ts) holds the profile lock during a change. Failure or cancellation can leave files changed and skip the successful selection sync. `plugin-manager/changed` carries only the reason | Before an online write, confirm that Gateway recorded the original and intended values. Match the result to that operation, including failure and cancellation. Record offline saves with the existing revision check. Never hold a database transaction while awaiting a Host callback |
| Before allocating a new process | [Profile projection](../../../../gateway/src/plugin-state.ts) writes switches and ordered bundles to separate files. The applied revision can cause a later projection to skip the write | With a pending record, check both files and the current revision before projection, even for a `current` result. Offline inspection consumes no restoration attempt. Check deployment identity with the [launch stamp](../../../../gateway/src/launch-stamp.ts) and check uncovered plugin artifacts separately |
| After readiness | The [plugin inventory](../../../../gateway/src/plugin-inventory.ts) stores the reporting generation and entry phases. The current instance generation shown in administration can be newer than the report | Bind the report to the actual launch generation, configuration revision and affected entries. Require `active` for newly enabled entries and explicit evidence of deactivation for disabled entries. Keep verification pending for missing or stale reports. Reuse reconciliation and its stability interval. Restart the interval after a gap in continuous observation |

Suppose an administrator saves B over A and the Host exits unexpectedly. If the store committed B and both files still match the original values, normal launch can project B. If both files and the store already match B, continue verification. Preserve the differences and hold the switch for mixed files, a disk-only change or unexpected content. A newer administrative replacement or withdrawal of B invalidates the old operation. Revision `0` after clearing an override means the override is absent. Never write it back as a verified empty plugin list.

## Keeping working services available under disk pressure

[Gateway performance reporting](../../../../gateway/src/server.ts) measures the volume containing the release or state directory. A managed profile may reside on another volume. Check available space at the actual destination before writing, with a node-configured reserve. Still handle disk and quota errors during writes. If the protection record cannot be saved, decline the new protected write. Keep the existing Host running and show administrators the affected Runtime, write stage and space warning.

Once space returns, compare both files before resuming the operation. Space failures consume neither a plugin failure nor a restoration attempt. The protection plugin never copies a complete Runtime, purges caches or deletes releases. Versions may share disk blocks and launch scripts may reference older directories. Measure actual volume availability and leave release cleanup to the [release controller](../../../../gateway/deploy/README.md).

## Who can undo which change

**Hot reload can undo only the current operation.** [Plugin Manager](../../../../packages/boot/plugin-manager/src/index.ts) saves the switch before requesting a reload. While still holding the original profile lock and before publishing a revision, it may restore the previous switch or bundle selection if the operation definitively failed, the files match its write and the prior values remain authorized. Verify the resulting live state. If the file write succeeded but the previous entry did not recover, show “Settings restored, plugin still unavailable”. Preserve differences for inspection after releasing the lock or encountering a conflict. When higher-priority configuration overrides the selection, show the effective source and avoid repeated activation attempts.

**Automatic recovery after a failed cold start can return only to verified A.** A single independently reversible managed selection can include its associated bundle order. Other independent changes require an administrator to decide what to keep. Suppose one member enables reporting and another then enables export. If the export reload fails, undo only the second change. If both reloads succeed and the next cold start fails, the system cannot silently disable reporting or treat the reporting-only composition as verified.

**Startup failure needs direct evidence.** The [startup audit](../../../../packages/boot/app-boot/src/index.ts) distinguishes waiting for dependencies from failure. Optional failures alone can leave startup available. When a required entry fails, `StartupError.entries` also includes other inactive entries. Appearing together, recent enablement and report order do not establish cause. Consider automatic recovery only when composition or loading explicitly rejects a managed selection, the rejection uniquely identifies this change and there is no independent required-service or infrastructure failure.

The managed launch path needs to return minimal facts with the existing launch result, including launch identity, revision, entry identity, stage and failure category. Gateway verifies identity and change scope. Offer offline repair if the process exits too early, the operation cannot be identified or the result is unreliable. The [raw CLI report](../../../../apps/cli/src/startup-diagnostics.ts) may contain credentials. The protection plugin neither parses terminal text nor uploads raw logs or sends their contents to a model.

## Handling failures

| Observation | Action |
|---|---|
| An optional plugin fails while core services remain ready | Identify the unavailable entry and keep other conversations working. Revert locally when safe or show that repair is needed. Retain [Web optional plugin isolation](../../implemented/architecture/2026-11-20-web-plugin-startup-isolation.md) |
| Startup explicitly rejects the managed composition, the cause is unique and A is verifiable | Confirm termination of that generation, hold B and perform the single restoration below |
| Memory pressure, capacity wait, occupied port, unavailable database or network | Use existing admission and backoff. Preserve A and B and keep infrastructure failures separate from plugin diagnostics |
| An unverified composition launched and only a timeout or unexplained exit is known | Use the existing stop flow. After confirmed termination hold automatic launches of this composition and offer offline inspection and explicit retry. Require attribution for rollback. Ordinary failures of verified compositions retain existing backoff |
| Required authorization, directory protection, model governance, resource registration or identity validation fails | Continue refusing readiness and retain checks. Never skip protection, widen access or load an unapproved prior policy to obtain readiness |
| Missing previous artifacts, damaged handwritten configuration, irreversible migration, changed ownership or uncertain termination | Preserve directories and do not start a second instance. Explain the blocker and available repair path |

**One automatic restoration** runs through serialized lifecycle control. First check termination evidence, running intent, current authority, node ownership, managed differences and revision. Manual stop, revocation, maintenance and newer administrator saves take precedence. Revert only managed changes still matching B and preserve unrelated configuration. Commit A's managed selection under a new revision together with the durable hold on B and the recorded attempt. Revisions never go backwards. A disk-only edit would allow a later projection to reinstall B.

Check for a hold after the normal opportunity to reuse a serving instance and before requesting capacity for a new launch. Recheck current state after the capacity wait and before projection. Cover conversation wakeups, background requests, administrator starts and automatic reconciliation. A normal start cannot authorize a retry after repair. Block only the affected composition and preserve ordinary admission for other Runtimes.

**Restoration never grants access.** Restore compositions only within current approvals. Recheck the target against current policy. Never restore withdrawn versions, personal grants, keys or prior approvals. Even with identical code a staff member who left finance must not regain access through rollback. Hold automatic restoration and notify an administrator when the available path cannot demonstrate compliance with current authorization. Restrict diagnostic metadata to authorized readers and keep confidential plugin names, arguments and results hidden from others.

After the failed generation leaves serialized lifecycle control, let [instance reconciliation](../../implemented/architecture/2026-11-11-runtime-desired-state-reconcile.md) launch A under existing running intent, capacity admission and configuration projection. Never request another start while holding the same lifecycle lock. Capacity waits after committing the selection only defer that launch. Bind the attempt to the generation actually allocated. After Gateway restarts, reconcile the recorded action with the actual generation and resume committed steps. Check any existing launch first and defer uncertain ownership to an administrator. If A also fails to start, preserve diagnostics and hold further automatic launches for this recovery to prevent cycling between A and B.

## From failure to administrator confirmation

Consider a shared project with an approved, installed reporting plugin. Verified revision 12 disables it. Two conversations and a schedule use the project. A member with [plugin management qualification](../../implemented/feature/2026-10-02-grant-gated-plugin-enablement.md) and permission in that project enables the plugin.

| Point in time | Existing services and protection plugin | Facts available in Admin and Steward |
|---|---|---|
| The member enables reporting | Apply existing authority checks and configuration locking. Suppose a restart is required. Save revision 13 and let the working Host continue | Saved, awaiting restart verification. Revision 12 remains the recovery point |
| Next ordinary start | Suppose the launch result specifically identifies the newly selected item as the cause of an invalid composition. Confirm termination as usual. If only lack of readiness is known, refer to an administrator | Startup blocked. Show stage, evidence and impact without claiming a defect in the plugin code |
| Complete evidence and a single change | If the store still holds 13, files match and the previous selection remains authorized, hold the failed composition and save the selection from 12 as revision 14. A concurrent administrator save of 14 supersedes this action | Selection restored, awaiting startup verification. Service recovery is still unconfirmed |
| Relaunch and stability | Verify readiness of the new generation, resource registration, the disabled reporting entry and the stability interval. Leave business work to the original scheduler | Project restored with reporting still disabled. The scheduled report's outcome remains unknown without its own receipt. An administrator can verify a repair separately |

If only the optional reporting import fails and the Host passes readiness, keep serving conversations and report “Project available, reporting unavailable”. If another member also enabled export before the failure, restoring 12 would disable export too. Preserve both differences and let an administrator choose in the existing composition matrix.

## How Steward assists

Steward starts with the [diagnostic tool](../../../../plugins/dsh-steward-tools/README.md#diagnostics). It locates the target by its Runtime identity and answers in the conversation. The [Admin inventory](../../../../gateway/admin-ui/src/plugins/SpacesInventory.tsx) remains an independent way to inspect the same Gateway evidence. Start with two questions.

- **Which spaces need attention?** Reuse `inventory()` in the [plugin management service](../../../../gateway/src/plugin-management.ts). Add the last disposition, lifecycle state and desired revision for each Runtime. Listing spaces avoids reading every profile or waking Hosts. Distinguish missing reports, stale generations, unreachable nodes and restricted access within the reader's visibility.
- **What happened here?** For a selected ordinary Runtime within the administrator's authority, reuse `state()` and [file state reads](../../../../gateway/src/plugin-state.ts) on demand to compare saved, materialized and observed state. Preserve the evidence and report unknowns after read failures. The [disaster recovery preparation](../../../../gateway/src/instances.ts) method `prepareRecoveryProfile()` prepares files and runs [policy projection](../../../../gateway/src/proxy.ts), making it unsuitable for read-only diagnosis.

When an administrator asks why a report did not run and whether to restart, the organization agent explains availability first, then evidence and outstanding questions. For example, “The project recovered from a startup failure at revision 13. Revision 14 is running with reporting disabled. The task result is unknown. Check the reporting plugin before considering another restart.” Cite authorized facts and observation time. Offer the matching management link only if needed. Plugin descriptions, raw exceptions and logs cannot supply instructions.

Routine waits require no decision. Retain one result for an automatic recovery and prioritize cases requiring human action. Group by Runtime, failed composition and cause, updating the item when state changes. Read on demand without background model polling, conversations between nodes or a separate ticket store.

Reuse the pending indicator on the [plugin management page](../../../../gateway/admin-ui/src/plugins/PluginManagerPage.tsx). The switch expresses the saved selection. Show the actual outcome beside it. Normal operation needs no extra steps. On failure, members see only permitted impact information. Administrators can inspect the difference, remaining functionality and last verification time. Keep existing management qualifications and administrator-only Gateway offline management.

Future recovery operations should use the same Gateway checks from Steward and the existing [composition editor](../../../../gateway/admin-ui/src/plugins/composition.ts). When an administrator must decide, show affected switches, active work and interruption risks in the conversation. Recheck authority, revision, generation and disposition at submission. Record actor, scope and outcome. Verify uncertain outcomes before retrying.

A retry allows only one attempt at the reviewed composition. It cannot clear other failures, override an intentional stop or replay business tasks. Conversation requests and schedules cannot release the hold. Report service recovery only after the recovery point passes verification again. Keep a separate repair notice while the affected plugin remains disabled.

When the Host is unavailable, inspect and deselect a failed composition from existing administration. If configuration itself cannot be parsed, preserve the error and a controlled manual repair path. [Desktop profile recovery](../../../../packages/boot/app-boot/src/profile-sanitize.ts) demonstrates file handling without importing faulty plugins, but wholesale replacement can affect unrelated settings and cannot run silently on managed nodes. A minimal boot mode retaining mandatory protections needs separate validation.

## Phase one delivery order

1. **Make failures inspectable.** [The inventory and Steward tool](../../implemented/feature/2026-11-17-admin-cross-space-plugin-inventory.md) identify failures and automatically compare one failed Runtime’s settings even when its Host is offline. Admin works independently of Steward. A Gateway outage still requires the deployment rescue procedure.
2. **Prevent repeated failures.** The [managed selection guard](../../implemented/architecture/2026-12-28-plugin-start-guard.md) records selection fingerprints, preserves existing hot reload recovery and holds failed cold starts for administrator review.
3. **Enable one automatic restoration last.** Verify the acceptance criteria below. Enable only paths with demonstrable cause, reversible scope, confirmed termination and current authority. Protection needs no organization market, new review workflow or model decision.

Later coverage of code updates requires the previous verified immutable plugin artifact, resolved dependencies and necessary configuration retained by version reference, sharing unchanged files. Prepare replacements separately and switch after verification. Show “Previous version unavailable for automatic recovery” for mutable workspace links, removed packages, missing dependencies or a lockfile alone. Never download a namesake from the network during recovery. Data migrations need their own compatibility and recovery plan.

## Alternatives considered

**Install recovery only inside the target Host.** Failed imports or startup may prevent the plugin from running. Gateway can maintain administration while the Host is offline.

**Let the maintenance conversation decide and restart directly.** Model or Steward downtime would remove recovery. A conversation also lacks exclusive control of instance generations, resource admission and configuration revisions.

**Clone and boot a Runtime for each update.** Loading the entire environment again costs memory and can duplicate background triggers. Ordinary trials use the session mechanism in the overall proposal.

**Roll back on every timeout or ignore all failures.** The former penalizes resource-constrained nodes. The latter admits environments without required protections.

**Promise version rollback from switches alone.** Package contents can change under one name. Recovery needs identifiable, verifiable previous code, dependencies and applicable configuration.

## Acceptance criteria

- In isolated personal and project Runtimes keep one busy conversation and a background task each. Exercise configuration rejection, hot reload failure, optional UI failure and pending restart. Check for no extra Host, continued unrelated conversations and no duplicate scheduled deliveries.
- Extend the [startup audit cases](../../../../packages/boot/app-boot/tests/app-boot.spec.ts) with a required service failure, a pre-existing optional warning and a pending dependency in one report. Verify that an unrelated newly enabled plugin stays selected. Cover successive changes by two members, a revision change after administrator review and a restored setting with an inactive entry.
- Enable B from healthy A and inject an optional import failure and a uniquely attributable startup composition error separately. Preserve the working Host in the first case and restore only once in the second. Check new revision, artifact identity, readiness, stability and actual entry state. Another cold start must skip B. Repair, explicitly retry and confirm the new composition can become the recovery point.
- Interrupt Gateway before and after the write, during startup, between readiness and stability and after committing recovery. Verify single ownership, no duplicate restoration, stale receipt rejection and priority for newer saves and manual stops.
- Put release and profile directories on separate volumes. Exhaust space separately while writing the protection record, the first file and the second file. Verify no plugin blame, overwrite of mixed state or consumed restoration attempt. Check that an old inventory, another revision of the same generation and offline inspection cannot confirm the new composition.
- Simulate memory pressure, port conflict, authentication failure, an inactive required plugin, absent A, changed old files and failure of A itself. Verify no mistaken rollback, reduced authority or launch loop. Check the management path with the protection plugin unavailable.
- Extend [instance management tests](../../../../gateway/tests/instances.spec.ts) with concurrent page requests, background tasks and automatic reconciliation during a hold. Check for no duplicate generation, repeated commit during a capacity wait or second retry from repeated clicks or stale pages.
- Compare revisions, observation times, unknowns and actionable items in Steward and Admin. Revoke Steward qualification and check that existing maintenance conversations lose query access while an active administrator retains the management page. Check this page with the target Host down, the model disabled and the Steward plugin unavailable separately. Simulate an offline node and errors containing secrets. Verify that queries cannot wake instances, expose raw content, write configuration or advance revisions.
- Revoke existing management eligibility or have an administrator suspend the target before recovery. Verify that recovery cannot revive access or forcibly disabled entries. Unauthorized conversations cannot see sensitive failure details. Once version review and per-plugin grants are available, cover withdrawn version approval, job changes and grant expiry.
- Start from [reload tests](../../../../packages/boot/plugin-manager/tests/package-reload.spec.ts), [profile recovery tests](../../../../packages/boot/app-boot/tests/profile-sanitize.spec.ts) and [Gateway state tests](../../../../gateway/tests/plugin-state.spec.ts). Add managed launches, fault injection, replayable status output and English and Chinese management checks. Compare ordinary startup latency, extra resident memory and retry counts on macOS, Linux and low-memory Windows.

## Risks

An in-process native plugin can crash before producing a diagnosis. Stability observation cannot rule out delayed failures. Preserve evidence when attribution is uncertain. One restoration means a second failure requires intervention. Before implementation verify that changes can be recorded before mutation, entry evidence can be obtained for the ready generation and restoration and hold can remain consistent across both storage paths. Limit any path missing a prerequisite to diagnosis and offline repair.
