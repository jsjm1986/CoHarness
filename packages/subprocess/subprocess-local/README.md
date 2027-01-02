---
description: "The local host provider for the subprocess service: run OS-owned managed ranges and real terminal sessions on the host machine, with explicit weaker fallbacks."
kind: "package-reference"
---

# @deepseek-ai/dsh-subprocess-local

English | [中文](README.zh.md)

## Summary

Mount `dsh-subprocess-local` in any composition that runs child processes on the host. It resolves local executables, gives ordinary Linux and Windows commands plus supported Linux terminal sessions an OS-owned managed range, and provides real terminal sessions through `node-pty`; unsupported hosts use an explicit weaker fallback. It has no configuration, so every disposition, limit, terminal size, and grace arrives on the spawn request from the calling capability seam. Output collection keeps a bounded in-memory tail with optional spill files for full-stream recovery, children start from a scrubbed environment, and disposal terminates and joins every selected range or session.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the provider beside its consumers and start processes exactly as the subprocess service specifies; this package decides only how those processes run on the host. On Windows, non-terminal children and `taskkill` helpers start with their windows hidden so background operations do not take focus. This also hides GUI windows that honor the process startup visibility setting.

### Mounting the provider

Load the provider beside its consumers. Launch arguments and time limits come from each spawn request. `terminalEnvironment()` reads a nonempty `SHELL` on POSIX, falling back to the account login shell, or a nonempty `ComSpec` on Windows. Empty values are omitted so the consumer can choose its platform fallback.

Ordinary argument and grace validation, and terminal empty-program validation, occur before local launch. These known failures preserve their error and return the unused resource permit, allowing a subsequent request to use the same capacity. Launch failures with unconfirmed cleanup retain uncertain accounting.

Both allocation methods also reject null bytes in program names, arguments, directories and environment keys or values before launch. Those failures retain their original `ERR_INVALID_ARG_VALUE` code and message and return the unused permit.

```yaml
- name: '@deepseek-ai/dsh-subprocess-local'
- name: '@deepseek-ai/dsh-bash-local'
```

### Resolving executables

Absolute executable paths are verified; bare names resolve against the scrubbed PATH with platform-aware executable extensions (`.COM`/`.EXE`/`.BAT`/`.CMD` on Windows). Relative paths containing separators are rejected — provide an absolute path or a bare PATH name — and relative PATH entries resolve from the host process cwd.

Windows ordinary subprocesses start the private Job runner with `windowsHide` and request hidden initial windows for native targets. Standard streams and Job ownership remain independent of window visibility; commands that explicitly create their own windows are outside this guarantee.

Linux native pipe and PTY scopes preserve a managed local Runtime’s slice from kernel cgroup membership. Probe scopes use the same slice, retaining independently grouped processes and SDK descendants under outer Runtime ownership. Environment entries cannot select another slice. See [local Runtime supervision](../../../gateway/README.md#performance-and-runtime-admission).

### Collecting output

Collect mode keeps the last `maxBytes` of a stream in memory — errors and final results cluster at the end — and, when a `spill` cap is configured, appends the complete stream to a private file under the provider’s own default directory in the OS temp dir (a `0700` directory, `0600` random-named files). A stream larger than the spill cap discards its incomplete spill and returns only the marked truncated tail. Each spill append retries partial writes until all requested bytes are stored; zero progress is a spill failure. Spilling is best-effort: when the spill file cannot be opened or appended (the directory removed by a temporary-file cleaner, `EACCES`, `EMFILE`, `ENOSPC`), the collector discards the spill, logs one `error` through the plugin logger, and keeps collecting the in-memory tail, so the result is truncated with no spill path. Reads are offset-based and non-consuming, so background and batch readers coexist before and after exit.

`readFrom()` keeps the offset before an incomplete character until more bytes arrive or the stream closes. UTF-8 takes priority when the prefix is ambiguous. Otherwise, the configured Windows code page determines how many bytes must wait. The `./output` export shares this collector and retained-spill storage with process adapters. `snapshot()` returns the retained raw bytes and total byte count, allowing remote adapters to preserve offsets without forwarding the complete stream. Importing the module or choosing caller-owned spill storage adds no default-directory exit listener; the default-directory owner registers cleanup only after it first creates storage. Each provider owns its own directory. A bare fallback launch owns its default directory until collection settles.

### Control transport

An ordinary spawn can request the [subprocess control pipe](../subprocess/README.md#using-a-control-pipe). Explicit environment keys matching `DSH_SUBPROCESS_CONTROL` are reserved. Windows ignores key case and POSIX compares exact names. A Node target receives fd 7 on every supported host. If the native launcher returns a missing or null fd 7 slot, the parent handle exposes `control` as `undefined`. POSIX runners preserve that descriptor across `execve`. Windows Job and ACL runners establish it in the child's CRT startup table before Node initializes and close their own carrier copies after spawning. Standard streams and the runner's private management channel remain independent.

<a id="running-terminal-sessions"></a>
### Running terminal sessions

`spawnTerminal` allocates a real PTY and bridges UTF-8 text; you can inspect and signal the current foreground process group and await one `terminate()` operation. On supported Linux hosts, the original terminal argv runs directly inside a user-systemd scope, preserving the node-pty PID, session leader, controlling terminal, foreground `inputWaiting`, and readiness while the scope owns reparented or `setsid` descendants. On fallback hosts, cleanup retains exact identities from the rooted tree and observable session but cannot recover every escaped descendant. An exact Linux input wait requires a foreground thread whose fd 0 identifies the shell's controlling terminal and whose current syscall waits on that fd. An `epoll` wait requires `EPOLLIN` or `EPOLLRDNORM` on fd 0. If the kernel denies the syscall probe, the higher PTY backend uses its idle inference instead. On Windows, allocation waits for a positive shell PID before handing the terminal to its caller. SIGINT is delivered as a Ctrl-C input write, SIGTSTP and SIGHUP are unsupported, and teardown verifies the shell's termination through the process table because an externally killed shell may never fire the PTY exit notification.

Terminal teardown measures descendant and Windows shell grace periods with process-monotonic time. Wall-clock adjustments cannot prevent or prematurely trigger escalation. Grace expiry permits another termination tier; only verified process exit permits successful cleanup. On fallback hosts, teardown checks known descendants again after stopping the shell, including those still observed at the end of the first sweep. A partial or unverified POSIX process-table observation retains known descendants and refuses successful cleanup, including after root exit. Retry after observation recovers; the provider retains its host-exit callback until verified cleanup. Windows retains its direct per-identity liveness checks.

On Windows, a shell exit starts the bundled ConPTY output drain even when a process-tree stop caused the exit. The output worker closes after buffered output has been delivered.

On macOS, the provider records the spawned root's kernel start identity independently of the process-table helper. If the first table read times out, a later read can register descendants while it verifies the same live root. Without that proof the terminal keeps its cleanup ownership. During teardown, a timed-out table read permits one fresh observation before the cleanup operation fails.

On macOS, `ps` lists parent and child PIDs by default. With `nativeDarwinTerminalQueries` enabled in independent rescue, a helper starts at the verified terminal shell and calls `proc_listpids` once per parent, growing the buffer if needed. The provider checks parent, microsecond start time and zombie state with `proc_pidinfo`. Changed ancestry or a failed read prevents confirmation of cleanup. Cleanup checks each process’s identity and liveness before signalling it individually. Interactive foreground signals target the terminal’s process group.

macOS process inspection and Windows `taskkill` helpers each use the owning spawn’s `graceMs` as their execution deadline, rounded up to a whole millisecond. Deadline expiry sends `SIGKILL` to the helper and waits for its closure; it does not prove that the workload exited. Failed process observation remains unknown, and failed signalling retains the workload’s cleanup and resource ownership. This bounds each helper independently, not the complete teardown or uninterruptible kernel operations. Both Windows paths invoke `SystemRoot\System32\taskkill.exe` directly.


With `shellActivity: true`, plain non-login `bash -i` and `zsh -i` launches install private lifecycle records while retaining user startup files and prompt configuration. Bash requires version 4.4 or later and writable prompt hooks; Zsh observes an empty top-level ZLE prompt, excluding `vared`, selection and continuation prompts. Input, shell transitions and changed process observations advance activity revisions. Foreground, background and stopped descendants block idle; native Linux also requires exactly one task in the systemd scope, including ownership beyond the process tree; incomplete process-table scans, custom traps and Zsh asynchronous descriptor handlers yield unknown. A failure to enumerate the process table rejects the observation; activity remains unknown and cleanup retains ownership until a readable table permits verification. Private files are removed after successful process cleanup. Other shells, Windows, custom arguments and sandbox-wrapped executables remain usable with unknown activity.

Activity reads accept only regular records of at most 128 bytes. Terminal shutdown cancels its exit timer when the exit arrives. Process ownership is released after native quiescence even if converting the published outcome fails.

Opted-in root exit does not terminate surviving descendants. A confirmed empty Linux managed range or complete empty Linux session can authorize reclamation of its retained record; macOS cannot confirm an unobserved process range after root exit and keeps that record unknown. The existing fallback visibility limits still apply: shell lifecycle records do not make escaped, unobserved descendants discoverable. Lifecycle records coordinate ordinary shell behavior, not hostile same-user processes.

### Shutdown behavior

Normal disposal terminates every running managed range and terminal session and awaits quiescence. During a JavaScript-observable host exit — direct `process.exit()`, default uncaught exceptions, default unhandled rejections — synchronous finalization asks a Linux scope to kill its members, kills each Windows runner so its sole Job handle closes, and uses the existing PGID, `taskkill`, or captured-identity operation for fallbacks. It creates no promises or timers and does not claim quiescence. Normal provider disposal and JavaScript-observable exit remove an empty default spill directory and its exit callback. Completed spill files remain readable until external cleanup. Unhandled `SIGTERM`/`SIGINT`/`SIGHUP`, `SIGKILL`, fatal OOM, native crashes, and power loss need an external supervisor.

The provider installs its exit callback when it owns a spawned process range or terminal. It releases the callback after all managed processes, terminals and retained control endpoints are gone. A failed disposal keeps exit protection until later cleanup confirms release of the final owner.

The Linux launcher encrypts each request with a fresh key. The bootstrap takes the key from its private environment and removes it before dispatch. If the parent exits before consumption, the temporary file contains ciphertext. Existing files from older launches remain outside this cleanup.

Linux ordinary and terminal cancellation preserves the observed termination signal even before the bootstrap consumes its launch request. An unconsumed request still reports startup failure when no matching termination was requested; a recorded pre-exec error always takes precedence. `waitForExit()` independently proves the scope empty, including a scope the manager leaves active with no processes after a payload dies before it enters that scope's cgroup. State queries interrupted by a termination signal are repeated before deciding whether cleanup succeeded. After termination, a consumed launch request and zero scope processes prove quiescence even before the direct-process exit notification. If the final scope signal fails, an accepted direct `SIGKILL` or verified direct-process absence permits one wait for the pending direct-process settlement before rechecking an active range not yet proven empty. This wait is independent of output draining and whole-range settlement. The fresh scope observation must prove the range empty; surviving processes or an unknown process count retain the signal failure.

Linux native-control probes and queries have a five-second command deadline that force-kills stalled clients, including those ignoring SIGTERM. Query failure preserves unknown scope ownership; client closure does not prove the task range empty. The same deadline covers synchronous signal and empty-unit cleanup commands and does not limit the target task. See the [native control ownership decision](../../../.agents/notes/implemented/bug-fix/2026-10-25-systemd-control-command-ownership.md).

### What can go wrong

An executable that cannot be resolved fails loud with a stable error. `done` rejects when spawn or provider failure prevents a direct outcome, and that rejection does not prove whether target execution began. `waitForExit()` rejects if the selected owner can no longer prove its range empty, and cleanup still attempts termination. A read past the retained tail is `lossy` and points at the spill file when one exists. A fallback process group or observed terminal session can miss a descendant that escapes before observation — see the limitations below.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the provider and points at the code that realizes them; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

Each spawn selects one owner for both signalling and quiescence. Supported Linux ordinary and terminal launches use transient user-systemd scopes, while supported Windows ordinary launches use a helper-owned kill-on-close Job. macOS, unavailable user-systemd, and unavailable Windows native support use the existing detached process-group, `taskkill`, or terminal-session observations with one warning. The provider never replays a command through fallback after a native path may have started it.

Linux process-group fallback keeps ownership when an unreadable or malformed process row prevents a complete zombie-only observation. Finding a live group member still establishes occupancy. Final POSIX terminal cleanup retries incomplete process-table observations within the spawn’s configured `graceMs`; expiry still refuses ownership release. See the [process observation decision](../../../.agents/notes/implemented/bug-fix/2026-10-29-incomplete-process-group-observation.md).

POSIX identity queries reject an absent row in an incomplete snapshot. A visible row still establishes its own identity and state. Linux direct identity reads treat `ENOENT` and `ESRCH` as absence; other read failures, malformed stat data and PID mismatches reject the observation. Stat rows must match the PID requested from `/proc`, mounted for the Runtime’s PID namespace. These checks preserve unknown state rather than reporting an unverified exit.

Windows terminal cleanup reports a process-table or identity-read failure with its Win32 API and error code. Access denial or a failed wait cannot prove process exit; known descendants and the provider's exit protection remain owned until a successful retry confirms cleanup.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Service wiring: live-handle sets, disposal, host-exit finalization, executable lookup |
| [`src/spawn.ts`](src/spawn.ts) | Shared process plumbing: direct outcomes, tail-keep collection, spill files, and fallback spawning |
| [`src/managed-owner.ts`](src/managed-owner.ts) | Private signal-and-wait owner used by each ordinary handle |
| [`src/linux-scope.ts`](src/linux-scope.ts) | Linux user-systemd capability checks, scope launch, signalling, and quiescence |
| [`src/linux-execve.ts`](src/linux-execve.ts) | Linux libc image replacement and inherited-standard-descriptor preservation |
| [`src/windows-job.ts`](src/windows-job.ts) | Windows Job capability checks and helper launch |
| [`src/runner-launch.ts`](src/runner-launch.ts) | Source, built, and packaged private-runner selection |
| [`src/spawn-runner.ts`](src/spawn-runner.ts) | Linux one-shot exec bootstrap and Windows Job runner |
| [`src/runner-protocol.ts`](src/runner-protocol.ts) | Strict Linux launch/startup files and Windows IPC messages |
| [`src/terminal.ts`](src/terminal.ts) | `node-pty` handle: Linux scope attachment, foreground inspection, and fallback cleanup |
| [`src/process-inspector.ts`](src/process-inspector.ts) | POSIX process-tree and session inspection |
| [`src/windows-inspector.ts`](src/windows-inspector.ts) | Windows Toolhelp32 process-table inspection via koffi |

### Main flow

When Node runs the private [runner entry](src/bin.ts) directly, it consumes `DSH_SUBPROCESS_RUNNER` before dispatch and exits with code 127 if the selector is missing. Importing the entry leaves the selector untouched. Packaged hosts consume it themselves and pass its value to `runSelectedSubprocessRunner`.

A spawn synchronously validates the final argv, cwd, and environment, selects containment before the user command can run, and returns a handle while target identity remains private. Linux ordinary and terminal launches use a private one-shot request whose scoped bootstrap restores the target cwd and environment, resolves the executable, clears close-on-exec on fd 0 through fd 2 and optional control fd 7, and enters libc `execve()` with the original argv. Windows ordinary launches isolate runner fd 0 through fd 2, reserve fd 3 for IPC, and carry target stdio on fd 4 through fd 6 plus fd 7 when control is requested; the runner resolves those CRT descriptors to OS handles, creates the target suspended, assigns it to the Job, resumes it, and closes its standard-stream carriers and optional fd-7 carrier. `done` settles the direct command after its stdio barrier, while `waitForExit()` separately waits for the selected scope, Job, process group, or observed session to become empty.

### Safety invariants

Windows reports an unusable system temporary directory directly. POSIX hosts can retry under `/tmp`. A short output tail releases an oversized backing buffer. Executable lookup propagates unexpected filesystem errors to its caller. The provider resolves a relative temporary root against its working directory before creating the private directory.

Spill files are opened `0600` with `O_EXCL` and random names under a `0700` default directory, defeating symlink planting in shared temp dirs; a failed open, append, or final close withholds the spill path and never interrupts collection, because collection runs inside the stream's `'data'` listener where a thrown error would kill the host process. Fallback process identities carry start times, so cleanup never follows PID reuse. A selected native failure is reported instead of replaying argv through fallback, and a range is removed from the live set only after cleanup completes or the failure remains observable. Host-exit finalization creates no promises or timers, preserves the host exit code and diagnostic, contains each target's failure, and does not claim quiescence.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the provider-level contract is not enough. They move from the exhaustive type reference to the abstract contract and the decisions behind the host mechanics.

- [Subprocess subsystem](../../../docs/subsystems/subprocess.md) — spawn specs, output readers, outcomes, and the `DSH_*` environment in full.
- [dsh-subprocess](../subprocess/README.md) — the abstract contract this provider implements.
- [dsh-bash-local](../../shell/bash-local/README.md) — the largest consumer and the concrete stdio shapes it asks for.
- [Subprocess seam Agent Note](../../../.agents/notes/archived/architecture/2026-07-26-subprocess-seam.md) — why the process half became its own seam.
- [Synchronous subprocess exit cleanup](../../../.agents/notes/archived/bug-fix/2026-08-11-synchronous-subprocess-exit-cleanup.md) — the host-exit finalization decision and its failure modes.

-----

Terminal allocation advertises the caller-provided `terminalType` through TERM and node-pty. Dynamic resize updates the existing PTY. Output backpressure pauses native reads until the consumer drains; explicit termination resumes a paused reader to receive the exit notification.

<a id="model-experience"></a>
## Model Experience

Indirectly, through consumer seams such as the bash executor family, which own all model-facing rendering of spawned process output and lifecycle.

#### KV Cache effect

No direct invalidation; the named consumers own any request-prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the provider is a poor fit or needs special operational care. They are current package constraints, not a general platform comparison or a task backlog.

- **Linux direct exit has no independent deadline** — after direct `SIGKILL` is acknowledged, uninterruptible kernel I/O can keep disposal pending indefinitely; `graceMs` and scope-query polling budgets do not bound this wait.
- **Native ownership has explicit host requirements** — Linux needs a readable user manager whose `systemd-run` supports `--collect` (systemd 236 and later) and keeps scope arguments literal: version 254 and later receive `--expand-environment=no`, and earlier versions, whose scope mode never expands arguments, run without it. Hosts without a usable user manager use the warned PGID fallback. macOS always uses that fallback because no supported public persistent owner exists.
- **Native selection has bounded per-spawn costs** — Linux checks the bootstrap entry, libc `execve`/`fcntl` bindings, reachable user manager, and literal-argv scope probe on the first eligible ordinary or terminal spawn and keeps that verdict, including a failed or timed-out probe. The user manager is identified by the process listening on `$XDG_RUNTIME_DIR/systemd/private`, the socket `systemd-run --user` connects through, as listed in the kernel's unix socket table (`/proc/net/unix`) for the same network namespace; reading the table costs time proportional to its size. After a positive verdict, each eligible spawn probes again when the `systemd-run` found through `PATH` has a different device, inode, size, or modification time, and otherwise confirms the manager: a listener confirms it without a child process; otherwise one `systemctl --user show` query decides, and that spawn uses the fallback when the query fails. A scope launch whose bootstrap never consumed its launch request, such as one sent to a hung manager that still listens, fails that command, as do scope launches issued before that failure arrives, and the next eligible spawn probes again. After a negative verdict the provider skips the launcher check while no manager is listening. A new listener or a changed launcher on the same manager triggers a fresh probe. Windows rechecks the runner entry, bindings, and current Job support before every ordinary spawn. Fallback-warning de-duplication also persists for the provider lifetime. All probes finish before the user command can run; each child-process probe has a 5-second timeout, and a `systemd-run` that rejects `--expand-environment=no` is probed once more without it. Each Linux launch creates a private request directory, checks unresolved scope establishment every 50 milliseconds, then exponentially backs off an established active scope to at most 5 seconds between queries; a Windows ordinary launch keeps one runner and IPC channel until the Job reports zero active processes. Target standard handles are inherited directly, with no named-pipe stdio or result files.
- **Windows Job inheritance has defined exclusions** — ordinary descendants inherit the Job by default, but breakaway processes are outside the guarantee. The target starts only after Job assignment; external termination of the runner in the narrow create-to-assignment interval can leave a suspended target behind.
- **Windows terminal signalling is console-wide** — SIGINT is delivered as a `\x03` Ctrl-C input write that the console host turns into a console-wide CTRL_C event (on Windows that host is node-pty's bundled OpenConsole); SIGTSTP and SIGHUP are rejected as unavailable; a `taskkill` without `/F` does not terminate console processes, so the teardown TERM tier is a grace wait before the `/F` escalation. The Windows provider reports no foreground process group. A shell backend can observe its own line editor independently of console signalling.
- **Windows terminal allocation requires node-pty's bundled console host assets** — every Windows terminal is spawned with `useConptyDll: true`, so allocation resolves `conpty/conpty.dll` and `OpenConsole.exe` relative to node-pty's own addon; an asset that is missing or unpacked wrong makes `spawnTerminal` throw instead of falling back to the operating system console host. node-pty marks the option experimental, so a node-pty upgrade can change this behaviour. See the [bundled console host note](../../../.agents/notes/implemented/bug-fix/2026-09-28-pty-bundled-console-host.md).
- **Fallback terminal ownership remains observational** — on macOS or Linux without usable user-systemd, a child that reparents before any foreground-inspection snapshot or leaves the owned terminal session can escape the process-table scan. The local provider does not add a continuous process-table monitor; supported Linux native mode instead retains these descendants through scope membership.
- **In-process cleanup requires a JavaScript-observable exit** — direct `process.exit()`, default uncaught exceptions, and default unhandled rejections emit Node's synchronous `exit` event. The default OS disposition for an unhandled `SIGTERM`, `SIGINT`, or `SIGHUP` bypasses that event; an application covers those signals only by installing a handler that performs normal disposal or calls `process.exit()`. `SIGKILL`, fatal OOM, `process.abort()`, native crashes, power loss, and any failure that cannot run JavaScript require an external supervisor, container init, or equivalent OS owner.
- **The credential scrub is a name heuristic** — `*KEY*`/`*PASSWORD*`/`*SECRET*`/`*TOKEN*` only; differently named secrets (for example `*PASSPHRASE*`) pass through, and a whitelist for over-scrubbed variables is noted future work.
- **Completed spill files require external cleanup.** Their paths remain readable after the provider or launch retires.
- **A cleaner can remove an active default spill directory.** Spills in that provider instance then retain the in-memory tail and log an `error`. Mounting a new provider allocates new storage.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
