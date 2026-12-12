# Agent Note: Preserve accepted input, user selections and retained upgrade data

Status: implemented

English | [中文](2026-12-12-audit-input-and-upgrade-recovery.zh.md)

## Problem

A failed admission could lose one queue, leave only part of the accepted input in history or duplicate a child prompt after its response was lost. A late completion could clear newer drafts or another Runtime’s preset selection. Historical Gateway migrations also assumed that every retained row had a current owner and that every SQL connection used the same time zone.

## Decision

The Agent loop claims both queues in one append and publishes the step before committing the system and accepted user messages together. Reopening an interrupted turn restores claimed inputs that never entered history. The [pre-step inbox lifecycle](../architecture/2026-07-31-claimed-pre-step-inbox-lifecycle.md) still owns explicit rejection and replacement. Each parallel tool group resolves its current concurrency limit.

A continuable child checks its own inbox insertions under the delivery lock after verifying the parent. It returns the accepted message ID for a retry from the same participant with the same request ID and contents. An open client Session retains that ID across a lost response. Host stream initialization limits pending notifications by both item count and serialized bytes.

Workspace changes preserve edits made after confirmation and drafts already present at the destination. A settings transaction removes the default only while the stored user selection still points to the deleted preset. Cancelled title generation cannot write its result. Persistent shells follow changes to retained text during rollover and report partial output at the deadline. Python callbacks reject same-thread reentry into an active Session, and stderr continues past undecodable bytes.

The Gateway recognizes one historical node migration checksum for a comment change. Compatibility steps apply only to identified governance SQL releases. They preserve original event bytes, human search rows with their source event identifiers, unassigned records from deleted accounts and archived cleanup with no known computer. A conflicting [Steward name](../architecture/2026-11-07-per-node-steward-projects.md) receives an available suffix. Migration 157 includes retained plugin inventory. Migration 158 fixes the digest time zone after checking existing document approvals. Both use the same recovery column inventory as version 156.

The npm publisher checks the complete order and the evidence for the exact tarballs before registry operations. The macOS controller publishes a complete PID record atomically, sharing the configuration worker’s lock and takeover rules.

The personal Runtime reports only a flushed turn’s identifiers. A replayed database batch can update a failed or expired delivery but cannot create a historical notification for a new device. Interrupted messages retain matching replay entries, and generation checks recognize the complete metadata from earlier writers.

The settings mirror ignores late replies after disposal and older namespace revisions after a write. A catalog read cannot cancel a pending model selection. The plan view indexes each immutable node array once. File references preserve absolute roots when navigating to a parent.

Each watch build derives dependency rules from its own package manifest. Static CSS emission deduplicates imports within one build. A new build reads the stylesheet again even when JavaScript stays unchanged.

A caller unloading while storage creates a Session releases the in-process reservation. The pending backend receives cancellation and a late handle is closed without publication.

The Host root owns the asynchronous request mode. A nested call into another Host reads that Host’s own mode. Personal archive membership survives a failed log removal. Pinning updates only the target computer’s saved orders while its view is mounted.

Task and store owners drain admitted operations before releasing the projection or storage domain. Each mod owns its command and tool registrations. An Agent reopening an id waits for the prior session cleanup. A translation is dispatched and returned only after participating checkpoints for the request and result respectively.

Archive commands lock the idempotency key before checking permissions and prior results. Retention rechecks eligibility under the row lock so a restore can cancel pending deletion. The recorded batch checksum distinguishes replay after draft promotion from a new append. A failed project notification listener leaves the other listeners active. Only an explicit FCM `UNREGISTERED` error retires a registration.

Conversation reads and writes share a cancellation signal for one account and connection. A late response cannot update the next account or settle its pending read. A failed visibility change stays visible until a retry or a change of visibility. Archive cleanup scans ignored files and index flags because a clean Git status alone can hide local edits that Git would discard.

Agent creation reserves its id separately from live Session registration. Setup and its synchronous commit run before the first seed append. A failed setup can retry the same id, and SDK observers see a child only after its scoped listeners and private history are ready. Committed history remains immutable if later publication fails.

Session creation passes only the private setup suffix to observers. The SDK announces the child before streaming the suffix once. The desktop launcher may acknowledge a request before the application reads it, so quota eviction waits for a configurable grace period, recounts bytes and skips edited or busy copies. Host teardown drains all native openers. File previews and Host admission use the same list of supported suffixes.

The Memory editor shows the latest version after a conflict and keeps locally changed fields for explicit review. Deletion requires fresh confirmation. Memory links resolve Session ids in the selected Runtime. Loader writes isolate saved entries from overlays. Plugin replacement waits for activation and restores prior registrations on failure. Timer reads settle in request order and configuration serialization preserves extension keys.

A desktop assignment, a model policy and a document restore can each succeed before a secondary read or refresh fails. Administrative pages distinguish unavailable data from an empty list. The Host reports pending document synchronization, and model policy refreshes reuse the bounded retry worker. Administrator handoff files and inventory evidence are synced before exclusive publication.

An approval can commit while its receipt is lost. Both conversation stores recheck access before confirming an identical decision by the original responder for the same Runtime, root, approval and tool call. A different decision cannot replace the first one. Cached translations can use one revision query only when the provider also checks current access to the body.

The Windows launcher keeps a handle to an unassigned child until exit can be confirmed. The Linux provider rechecks an unavailable launcher when its identity changes. A control pipe requires a real descriptor. Source and built CLI entry points resolve the same worker projects.

The project Runtime can remove a Session tree directly. Its transaction captures the deleted attachment records, registers their digests and byte lengths against a purged archive on the owning node, and rolls back if an active archive still owns them. The same worker handles these files and ordinary archive purges.

The Gateway orders grant projection and restart by owner. Attachment hashing checks the retained transactions between chunks. The Host retains workspace membership state across retries for the same draft. JSONL leaves queued events untouched when a flush has already been cancelled. A Cordis mixin can bind a supplied object, and Loader waits for nested configuration updates before the entry settles.

Each desktop handoff records the process, private directory identity, file version, digest, and earliest retirement time. A later Host checks receipts for the same local profile under a recovery lock. It preserves unrecognized directories, live owners, edited files, and extra files in the handoff directory. Existing directories without a receipt cannot establish ownership.

On macOS, the process inspector reads the parent, start time in microseconds, and exit state from a native record. The final process check looks up the individual PID before signaling. Linux readiness checks include descriptor zero and both supported read masks.

The Gateway publishes complete grant files and rechecks the installed policy on refresh. Cancellation removes queued PowerShell work immediately. Active work keeps its slot until the process closes. Database initialization honors cancellation before opening a connection and permits reuse after successful rollback. Control responses have bounded reads, including on unsuccessful requests.

A terminal becomes visible only after its initial status and launch data are available. Explicit subprocess environment names follow host case rules. Task text limits count Unicode code points and workspace prefixes reject NUL. History pagination considers every complete group when selecting the longest suffix within the byte budget. The Python smoke reads the recorded turns before resuming the Session in a fresh SDK instance.

Vendored plugin registrations retain their own configuration and disposal order. The [vendor manifest](../../../../vendor/README.md) records changes to event dispatch, child groups, diagnostics and value helpers. A partitioned coverage run holds the checkout writer lock through cleanup. Documentation checks require at least one compilable example even when every example is marked as ignored.

Directory entries distinguish a symbolic link from its resolved target locally and over SSH. The mods bridge limits timeout values to the scheduler's integer range. Synchronous timer creation returns a timer directly and cannot be intercepted as an event. Team mode requires a successful persistence participant. The Team and prompt receipt projections use version 2 private checkpoints, rebuilding from the original events and keeping historical records in immutable batches. This keeps board scans proportional to current tasks and avoids copying every receipt on each append.

The Host preserves a single transmission snapshot per queued frame. It ignores obsolete pin order results and removes the submitted draft key from model discovery errors. The client discards obsolete requests after a workspace change. Retrying a partially failed document copy preserves the target directory and the original destination Session. A model selection can close only the menu that initiated it.

Configured startup tracks the Session instance being released. The same identifier can belong to a different live owner, so an identifier alone cannot justify waiting. Deleting inbox entries is always allowed during quota recovery. Translation history reads have an event limit and verify the revision across pages. A failed cleanup observer cannot change the result returned to a worktree owner.

Archive cursors retain the per-Session lower bound and add an ordering key across Sessions. Backup verification uses the observed database version and rejects stale writes. Directory errors expose the Node errno convention with or without an attached path. Windows temporary directory errors stay visible, and the output collector copies short tails out of oversized allocations.

The JSONL writer publishes a recovery frame before replacing an uncommitted compressed tail. New handles can read the complete events if replacement stops partway through. Keep the repair record with the original file until recovery finishes. A different inode cannot reuse it. Windows denies truncation on append-only handles. Repair opens the existing log for update and writes the replacement at the verified cut, retrying short writes. An interrupted repair keeps the staged frame for the next writer. Linux requests use a separate key per launch so the environment does not persist in plaintext if the host exits early.

Runtime archive reads require an identified administrator. Internal jobs without an actor retain the indexed view. A deployment approval applies to the open inventory revision that passed review. Desktop details keep current grants and waiting requests visible as each history advances independently.

A cleanup worker can stop between the database commit and filesystem acknowledgement. The queue retains the claim during that interval. The next worker checks the same receipt and byte identity, then rechecks references under short, nonblocking database locks. A busy writer delays cleanup. A new reference restores the file when the original name is free.

Cordis tracks ancestors separately for each error or configuration branch. The loader attaches entry settings to the requesting fiber. Each reload owns its batch while the watcher collects later changes. Typert scopes edits and project checks to one analysis and validates Remote names across merged batches.

A terminal owner can begin removal while a different backend is still rolling back. Access stops at the reservation, independently of how long rollback takes. For streamed document overviews the Gateway reserves space for a terminal error and charges every UTF-8 frame to the same response limit. A child reaching its output cap reports overflow. Only an existing project name policy requires its keyring during maintenance.

A pending model write owns its acknowledgement and error across catalog refreshes. The two selection entries share the same busy state. A plan preview releases its retained Session on cancellation even when a history provider ignores the signal. A replaced archive dialog cannot settle an earlier request after unmount.

Migration 159 recovers desktop generations missed by migration 082 without changing its published checksum. The coordinator stores a bare node UUID and puts the organization in the resource key. A matching node and organization qualify each observation before it can raise a user or project generation.

The workspace and row renderer share one list of Session row slots, including trailing actions. Plan review waits for the target Sidebar to accept its document before recording an open. A missing store permits a retry. Invalid resource ownership still fails. Sidebar tests extend the same public parameter map as the resource providers.

A relative filename starting with a hyphen reaches macOS and Linux launchers with a `./` prefix. Expanding or normalizing the path could change which file a symlink followed by `..` selects. WSL translates the prefixed path before it asks Explorer to open the file.

The Web entry reports a shell startup rejection through the same reload prompt as a missing application chunk. Native push registration reports its own error without replacing the mounted page. Deep freezing follows enumerable symbol keys as well as string keys, while skipping live cancellation signals and non-enumerable children.

Browser startup coalesces edits and ownership notifications arriving during draft preparation. A single follow-up reads the latest text and checks the eligible Session again. An unavailable writer alone never schedules another attempt.

Markdown titles stop at hard breaks and fold soft wraps into spaces. The complete text keeps code indentation and empty table columns. Cosmokit copies each selected value to an enumerable own property so column names that overlap inherited accessors survive JSON serialization.

Native addon preparation validates all staged binaries before replacing the installed set. Each replacement has a reverse move. A failed version change restores the exact manifest and lockfile bytes. These steps handle reported errors while the script is running. A hard interruption still requires checking the files.

Blank Session reuse records a changed preset before publication through the resume writer. A live flush would reject this unpublished Session. Preparing a new scheduled task hands the draft to the editor before the task page unmounts. Direct creation retains the page lifetime. The hidden list footer reserves space without intercepting clicks during a directory refresh.

Dictionary registration checks all case-insensitive locale IDs in each batch before publishing any translation. Disposal releases those IDs once, even when a new registration reuses the same dictionary object.

The base SDK, ACP and headless profiles already supply the Node PTC runtime for workflows. Overlays select the tool mode and reuse that provider. They must not register a second entry under the same identifier. The full SDK profile also owns the string replacement editor. The keyless artifact checks cover configuring its existing entry and rejecting duplicate IDs. The headless PTY example reuses the base sandbox policy. Codex and Claude Code bundles register their default tools, so the examples add only the extra instances.

A rejected Agent creation emits disposal even when the bridge has not yet seen creation. While a previous Session end is pending, that disposal cannot clear the earlier hooks or replace the promise awaited by a later attempt.

The desktop application can move or change a copy before the launch returns. Admission counts all files in each live handoff directory. Retirement rechecks the file revision and directory contents, removes at most the selected unchanged file and uses an empty-directory removal. Shutdown and failed launches preserve edits and neighboring files.

The project discovery handler follows the internal error chain to distinguish blocked network addresses. Only a fixed error code is returned to the caller.

An exclusive organization writer may also revoke membership. A membership writer updates the organization access revision by trigger. Account and administrator admission acquire a key-share lock on the organization before waiting for the actor. That lock admits the revision update. The final shared read of organization status follows the actor locks.

A placeholder credential can let a local test start without any external request. The registered suites determine which files run without provider secrets. Each remaining input independently selects its proofs. The verdict requires both native Windows coverage and the aggregate, and reports skipped dependencies separately from direct failures.

The active computer can expand while Playwright waits to click. The browser checks expansion and toggles a collapsed row in the same task. The conversation opens through a pointer click. During offline recovery the editor can mount before the destination workspace response finishes. The browser waits for that response before reloading or closing the page.

Gateway identifies the Node entry before hashing launch inputs. A custom command can name a readiness file after its entry script. The file appears while the original Runtime is starting. Hashing it as code would cause a restarted Gateway to deny forwarding to that live generation. The [launch stamp](../../../../gateway/src/launch-stamp.ts) retains the argument string, so changing the configured path still invalidates the stamp. Entry and preload file changes invalidate it as well.

## Alternatives considered

**Replay by text alone.** A user can intentionally send the same prompt twice. Only a matching request identity within the child and participant can prove acceptance.

**Rewrite historical migration files or infer ownership.** Rewriting changes deployed checksums. An inferred node could receive data or cleanup work for another computer. The retained records stay unassigned and new writes still require a valid owner.

**Expire deployment locks by age.** A slow activation can still own the lock. Reclamation requires proof that the recorded process exited.

## Consequences

An old lock directory without a PID still requires operator verification. Existing approval sets that match neither UTC nor the upgrade connection’s time zone block the migration. The search fix preserves surviving evidence during upgrade and cannot reconstruct deleted text. Reloading the browser discards its in-memory child retry identity.

## Verification

The desktop handoff tests exercise POSIX ownership and access bits independently of the runner's operating system. A real directory link on POSIX and a junction on Windows must be rejected before any document enters the linked directory.

The POSIX executable smoke launches the built runner with the same one-use request writer as the Host. The target checks the working directory, the restored environment marker and the absence of the bootstrap key. The caller checks that the request was consumed before cleanup.

Focused tests cover a bounded JSONL writer, concurrent and cold child delivery, shared file settings, both shell tools, Python callbacks and diagnostics, and an interrupted controller in a temporary release directory. Disposable PostgreSQL databases exercise the original migration prefixes and governance recovery inventories. The [earlier remediation](2026-12-06-baseline-audit-remediation.md) documents the separate lifecycle fixes.
