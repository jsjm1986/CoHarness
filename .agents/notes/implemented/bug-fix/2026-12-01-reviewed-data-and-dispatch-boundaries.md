# Agent Note: Protect stored data and report accepted work accurately

Status: implemented

English | [中文](2026-12-01-reviewed-data-and-dispatch-boundaries.zh.md)

## Problem

Deletion and shutdown can overlap accepted writes or process cleanup. Some callers received completion before the resource owner could confirm it. The same review found that a prepared scope switch could change the shared browser default while a draft was still open, and that release validation could miss files shipped by application packages.

## Decision

JSONL removal takes the writer's kernel lease and preserves the POSIX lock name. Closing stops admission and waits for already reserved publications or their rollback before draining the write buffer. An attachment cleanup item may delete only bytes identified by evidence saved before purge. Existing items without evidence are quarantined for inspection with their remaining data.

Steward rename previews retain the column privilege PostgreSQL checks during planning. A restrictive row policy rules out actual Stewards' updates independently of permissive policies. The retirement identity function is available to the database owner instead of the default role group.

SDK command execution owns the inbox admission it causes. The observer uses the message identity and claimed turn, and uses the goal identity for goal activity. The client preserves existing subscriptions through stdout closure. Browser MCP protocol closure follows the connection, while its process owner retains failed accounting cleanup for retry. Shell job cancellation waits for a separate managed-range exit observation when the provider supplies one.

The local subprocess provider attaches its host-exit finalizer when it owns a managed range or terminal. It keeps the finalizer while process, terminal, or control state may still need cleanup, including after an unsuccessful disposal. Idle providers without retained work require no host-exit listener.

A standalone browser scope switch prepares the destination through the Gateway. After the live draft check, the browser submits the navigation with its verified account ID. The Gateway compares that ID with the current authenticated account before starting a Runtime or committing the shared cookie. A login in another tab can change the account between the two requests. Explicit Runtime navigation remains bound to its tab.

Windows ACL retirement records closure before waiting for the Job admission lock. Failed Job verification retains the private grant, control state, and cleanup failure. The Windows ACL runner records pre-launch failures through private per-launch evidence and preserves the executed command's exit status. Identified terminal process signals retain the inspected Windows process handle through the tree signalling call so the root PID stays allocated. [Windows process object lifetime](https://devblogs.microsoft.com/oldnewthing/20110107-00/?p=11803%2F)

Publication checks read the workspace package manager's packed file list, including CLI and Web application manifests. Packaging claims a new output directory and records publish order only after every package succeeds. Workspace source exports are available in the checkout. Installed packages rely on their declared runtime exports and all their generated local dependencies.

## Alternatives considered

**Check state before performing the operation.** An earlier check leaves room for another owner to change the state. The operation must hold the lease, permission, or identity evidence through the relevant write or release.

**Infer publication contents from source globs.** The package manager already resolves file selection and exclusions for each package. Another resolver can disagree with the tarball.

## Consequences

Shutdown can wait for admitted work and may report a cleanup failure after the calling protocol closes. An attachment without an original digest and byte length stays quarantined. Release callers supply a fresh output directory for every attempt.

## Verification

Storage tests hold independent writer leases and gate publication through close. PostgreSQL tests cover old cleanup items and deployment migration, organization role privilege checks, and approved rename preview and execution. SDK tests control concurrent commands and stdout tail delivery. MCP tests interrupt lease reporting while the process exits. Subprocess tests cover multiple idle providers, fresh work after release, retained cleanup failures, and synchronous finalization in a real child host. Client tests add input while scope preparation is in flight. Publication tests cover real pack membership and refuse directories already owned by another operation or process.
