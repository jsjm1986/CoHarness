# SSH

English | [中文](ssh.zh.md)

The [SSH provider family](../../packages/ssh/README.md) supplies one remote filesystem/process world through a deployment-owned OpenSSH connection. The Harness, model transport and Session storage remain on the host. The family implements the existing filesystem, subprocess and sandbox APIs; it introduces no SSH-specific model tools.

## Execution coordinates

Filesystem identities, executable lookup, process cwd, sandbox workspace roots and language-server file URLs refer to the SSH host. Providers canonicalize paths where the files exist, preserving filesystem interpretation of `symlink/..`. The policy resolver carries absolute execution-world spelling without trying to resolve remote paths on the Harness host.

`processPath()` supplies a path usable by the paired subprocess provider. `processPathFromHostPath()` remains unavailable for SSH; installing a remote artifact does not make an arbitrary host path portable. [`NodePtcRuntime`](../../packages/ptc-runtime/ptc-runtime-node/README.md) therefore takes the verified remote launch configuration: an installed script bootstrap or the [helper executable’s embedded worker](../../packages/ssh/ssh-helper-runtime/README.md).

## Transport and trust

Administrative RPC uses the helper’s SSH exec streams. Ordinary stdin, stdout, stderr, terminal output and optional fd 7 control traffic have separately authenticated channels. Linux and macOS multiplex Unix-socket forwards. Windows negotiates dedicated loopback TCP forwards to the helper. Each stream has its own SSH channel window.

Deployment authentication, installed artifact verification and per-stream TLS authentication belong to [`dsh-ssh`](../../packages/ssh/ssh/README.md). The helper executes filesystem and process requests with trusted local providers on the remote machine. SSH is a transport; the selected remote sandbox provider enforces file effects.

## Process lifetime and cancellation

A process is reserved before its streams are connected, and launch is accepted at most once. `done` reports the direct result; `waitForExit` observes the remote managed range. Terminal operations retain the asynchronous shared API. Preparation cancellation, launched-process termination and provider disposal release their owned resources through the helper.

Administrative deadlines bound individual RPC observations; they do not replace the execution deadline chosen by a Bash or ptc-runtime consumer. Remote waits can remain pending while other requests progress. SSH loss invalidates pending operations; helper EOF, signals and lease expiry start remote cleanup. The client reports unconfirmed outcomes honestly and never reconnects to replay a possibly executed action.

## Composition scope

Headless records and checks Session cwd through the mounted filesystem provider. Remote FS, Bash, terminal, LSP and PTC consumers can therefore share those coordinates. Web workspace views that assume host filesystem access need separate integration; replacing providers alone does not make those views remote-aware.

A managed deployment can bind one session to a registered SSH target through `SessionHeader.sshTarget`: the API proxy mounts the providers inside a subject-scoped standing realm before the preset composition loads, persists the binding on the header, and re-authorizes every joining caller. See the [session-binding decision](../../.agents/notes/implemented/architecture/2026-09-24-session-bound-ssh-execution.md) for the realm mechanics and authorization model.

See the [launch decision record](../../.agents/notes/implemented/architecture/2026-09-11-posix-ssh-runtime.md) and the [provider decision record](../../.agents/notes/implemented/architecture/2026-09-23-ssh-execution-providers.md) for the alternatives and verification obligations.

## Connection API

```ts type-equiv
/** Installed helper invocation; script deployments may also install a PTC bootstrap. */
type HelperLaunch = {
  /** Run the installed script with a separately installed Node executable. */
  kind: 'node-script'
  /** Absolute remote Node executable. */
  node: string
  /** Absolute remote PTC bootstrap; requires bootstrapHash. */
  bootstrapPath?: string
  /** Lowercase SHA-256 of bootstrapPath; requires that path. */
  bootstrapHash?: string
} | {
  /** Run the helper executable with its embedded Node and PTC worker. */
  kind: 'executable'
}
```

```ts type-equiv
/** Deployment-owned SSH identity and installed helper; no model argument selects these values. */
interface Config {
  /** OpenSSH host alias, including its existing user, key and known-host configuration. */
  host: string
  /** Absolute local OpenSSH configuration file. Omit to use OpenSSH's default files. */
  sshConfigFile?: string
  /** Absolute local OpenSSH executable. Windows defaults to the client shipped with Git for Windows. */
  sshExecutable?: string
  /** Explicit script or self-contained executable invocation. */
  launch: HelperLaunch
  /** Absolute path to the installed, bundled helper entry. */
  helper: string
  /** SHA-256 of that bundled helper; mismatches refuse the connection. */
  helperHash: string
  /** Absolute remote default workspace. */
  workspace: string
  /**
   * Credential reference supplying the account password. When set, OpenSSH
   * reads the secret through `SSH_ASKPASS` instead of `BatchMode`; the value
   * is resolved per connection and never enters argv, the process
   * environment, session data, or logs.
   */
  passwordRef?: string
  /** Connection and administrative-request deadline, at most 2,147,483,647 milliseconds. */
  requestTimeoutMs?: number
  /** Maximum JSON payload bytes per helper request or response. */
  maxFrameBytes?: number
  /** Maximum ordinary requests; heartbeat and bounded resource cleanup have reserved capacity. */
  maxPending?: number
  /** Remote helper lease; loss of heartbeats starts remote managed cleanup. */
  leaseMs?: number
}
```

```ts type-equiv
/** Remote loopback listener owned by one local service and this SSH connection. */
interface SshLoopbackForward {
  /** Dynamically allocated TCP port on the remote loopback interface. */
  readonly port: number
  /**
   * Drain the local consumer, cancel the remote listener and confirm cancellation through the helper.
   * @returns after consumer cleanup and forwarding removal; failure invalidates the connection.
   */
  close(): Promise<void>
}
```

```ts public-api
/** One non-reconnecting SSH session; loss invalidates all active operations. */
declare class SshConnection extends Service {
  static Config: schema<Config>;
  /** Verified remote helper coordinates; callers must await this before launch. */
  readonly ready: Promise<Hello>;
  constructor(ctx: Context, config: Config, verification?: { readonly verificationId: string });
  /** Hold plugin readiness until the remote identity and helper digest are verified. */
  async [Service.init](): Promise<void>;
  /**
   * Keep admitted resource cleanup owned until it settles, including consumer-only disposal.
   * @param cleanup - stop allocation and drain resources before the SSH transport closes.
   * @returns the shared cleanup disposer; failed cleanup remains retained by the connection.
   */
  retainConsumer(cleanup: () => Promise<void>): () => Promise<void>;
  /** Verified remote PTC launch configuration; script deployments require a verified bootstrap. */
  get ptcLaunch(): { kind: 'embedded'; executable: string } | { kind: 'node-script'; executable: string; bootstrapPath: string };
  /**
     * Send a helper operation; admitted process termination and wait remain usable while closing.
     * Cancellation never replays an ambiguous mutation.
     * @param method - the private helper operation.
     * @param params - JSON request fields validated by the helper.
     * @param result - response validation before returning provider-visible data.
     * @param signal - cancellation, which does not undo completed remote effects.
     * @param wait - allow a process observation to outlast the administrative deadline.
     * @returns the validated remote result.
     */
  async request<T>(method: string, params: unknown, result: z.ZodType<T>, signal?: AbortSignal, wait: boolean = false): Promise<T>;
  /**
     * Forward one authenticated stream through an independent SSH channel.
     * @param endpoint - private coordinates issued by this connection's helper.
     * @param signal - cancellation of allocation and the resulting socket.
     * @returns a paused socket; attach a consumer before resuming it.
     * @throws Failed forwarding rollback invalidates the connection and joins its native process observation.
     */
  async connectStream(endpoint: SshStreamEndpoint, signal?: AbortSignal): Promise<Socket>;
  /**
     * Expose one local service exclusively through a remote loopback listener.
     * @param localPort - TCP port of the caller-owned service on local 127.0.0.1.
     * @param beforeClose - abort and join that service before its SSH transport is released.
     * @param signal - optional cancellation; omission keeps the forward until explicit or connection cleanup.
     * An allocation already sent to OpenSSH settles before cancellation rolls it back.
     * @returns the requested remote loopback port and its idempotent, retained cleanup owner.
     * @throws On Windows, before allocating a remote listener.
     */
    forwardLoopback(localPort: number, beforeClose: () => Promise<void>, signal?: AbortSignal): Promise<SshLoopbackForward>;
  /** Drain retained consumers and the reachable helper before awaiting the local SSH process range. */
  dispose(): Promise<void>;
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxssh--sshconnection"></a>

### `ctx.ssh` — `SshConnection`

One non-reconnecting SSH session; loss invalidates all active operations.

```ts cordis-catalog
/**
 * Keep admitted resource cleanup owned until it settles, including consumer-only disposal.
 * @param cleanup - stop allocation and drain resources before the SSH transport closes.
 * @returns the shared cleanup disposer; failed cleanup remains retained by the connection.
 */
retainConsumer(cleanup: () => Promise<void>): () => Promise<void>

/**
 * Send a helper operation; admitted process termination and wait remain usable while closing.
 * Cancellation never replays an ambiguous mutation.
 * @param method - the private helper operation.
 * @param params - JSON request fields validated by the helper.
 * @param result - response validation before returning provider-visible data.
 * @param signal - cancellation, which does not undo completed remote effects.
 * @param wait - allow a process observation to outlast the administrative deadline.
 * @returns the validated remote result.
 */
async request<T>(method: string, params: unknown, result: z.ZodType<T>, signal?: AbortSignal, wait: boolean = false): Promise<T>

/**
 * Forward one authenticated stream through an independent SSH channel.
 * @param endpoint - private coordinates issued by this connection's helper.
 * @param signal - cancellation of allocation and the resulting socket.
 * @returns a paused socket; attach a consumer before resuming it.
 * @throws Failed forwarding rollback invalidates the connection and joins its native process observation.
 */
async connectStream(endpoint: SshStreamEndpoint, signal?: AbortSignal): Promise<Socket>

/**
 * Expose one local service exclusively through a remote loopback listener.
 * @param localPort - TCP port of the caller-owned service on local 127.0.0.1.
 * @param beforeClose - abort and join that service before its SSH transport is released.
 * @param signal - optional cancellation; omission keeps the forward until explicit or connection cleanup.
 * An allocation already sent to OpenSSH settles before cancellation rolls it back.
 * @returns the requested remote loopback port and its idempotent, retained cleanup owner.
 * @throws On Windows, before allocating a remote listener.
 */
forwardLoopback(localPort: number, beforeClose: () => Promise<void>, signal?: AbortSignal): Promise<SshLoopbackForward>

/** Drain retained consumers and the reachable helper before awaiting the local SSH process range. */
dispose(): Promise<void>
```

Source: [`packages/ssh/ssh/src/index.ts`](../../packages/ssh/ssh/src/index.ts)
<!-- END GENERATED cordis-surface -->
