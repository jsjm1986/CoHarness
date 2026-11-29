/**
 * Shared profile boot for every `dsh` surface: resolve the profile, stack its
 * patch layers (bundle layers in `dsh.profile.bundles` order, the profile's
 * own `cordis.patch.yml`, `--patch` overlays, the telemetry switch), mount the
 * tree over the profile's empty root config, and wire fail-loud plus bounded shutdown.
 *
 * App flags are not the launcher's business: the invocation's inner arguments
 * are provided to the tree through `ctx.cmdlineArgs`, where any injected app
 * plugin may read the same immutable snapshot.
 * @module @deepseek-ai/dsh/profile-boot
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import type { PreloadedResourceRegistration } from '@deepseek-ai/dsh-gateway-runtime'
import { installAgentExecutionAdmission } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { isJsExpr, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  boot,
  composeEntries,
  readProfilePatches,
  createRuntimeResolution,
  healProfilesModuleFallback,
  healIsolatedProfileModuleFallback,
  initProfile,
  installFailLoud,
  loadOverlayPatches,
  loadProfile,
  PluginPackages,
  reportSkippedBundles,
  PROFILE_PATCH_FILENAME,
  PROFILE_TEMPLATES,
  resolveProfileDir,
  readRecoveryPolicy,
  installRecoveryPolicy,
  type ProfileContext,
  type Profile,
  type RuntimeResolution,
  type ProfileResolutionMode,
} from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY, launchedByGateway, type LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { provideCmdline, type AppReady } from '@deepseek-ai/dsh-cmdline'
import { installManagedProcessShutdown } from './managed-process-shutdown.ts'
import { createProcessShutdown, type ProcessShutdown } from './process-shutdown.ts'

const NAME = 'dsh'
const EARLY_RESOURCE_REGISTER_TIMEOUT_MS = 5_000

/**
 * Overlap loopback resource registration with profile composition and plugin imports.
 * Malformed or non-loopback credentials silently return undefined for GatewayRuntime to reject.
 */
function startEarlyResourceRegistration(credentialText: string): PreloadedResourceRegistration | undefined {
  let raw: unknown
  try { raw = JSON.parse(credentialText) } catch { return undefined }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const fields = raw as Record<string, unknown>
  if (fields.version !== 1 || typeof fields.gatewayUrl !== 'string' || typeof fields.token !== 'string' || fields.token === '') {
    return undefined
  }
  let url: URL
  try { url = new URL(fields.gatewayUrl) } catch { return undefined }
  if (url.protocol !== 'http:'
    || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]' && url.hostname !== 'localhost')
    || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return undefined
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => { controller.abort() }, EARLY_RESOURCE_REGISTER_TIMEOUT_MS)
  timeout.unref()
  const token = fields.token
  const target = new URL('/internal/runtime/resources/register', url)
  const promise: Promise<unknown> = fetch(target, {
    method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  }).then(async (response) => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
    const { readResourceResponse } = await import('@deepseek-ai/dsh-gateway-runtime/resource-budget')
    return await readResourceResponse(response, controller.signal)
  }).catch(() => undefined).finally(() => { clearTimeout(timeout) })
  return {
    gatewayUrl: url.origin,
    token,
    promise,
    abort: () => {
      clearTimeout(timeout)
      controller.abort()
    },
  }
}

/** Launcher-owned readiness signal committed only after boot and host setup succeed. */
function createAppReady(): { service: AppReady; commit(): void } {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener) {
        if (ready) {
          listener()
          return () => {}
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}

/**
 * The home-level user patch layer (`$DSH_HOME/cordis.patch.yml`), applied
 * over every profile's own layer. Resolved per call, not at module load:
 * `$DSH_HOME` may be set by the test or launcher after import.
 * @returns the absolute patch-file path.
 */
export function homePatchPath(): string {
  return join(resolveDshHome(), PROFILE_PATCH_FILENAME)
}

/** Absolute path of this dsh installation's package.json (both anchors: src/ and lib/ sit one level under apps/cli). */
export const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** The empty root entry list every profile tree patches over. */
const PROFILE_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

/** Root config filename inside a profile directory. */
export const PROFILE_ROOT_FILENAME = 'cordis.yml'

/**
 * Replace the named custom profile with a fresh copy of one shipped template.
 * This copies only the template's bundle list; local state from the
 * same-named shipped profile is not read, and no inheritance metadata is
 * persisted. The new profile is assembled in a `.<name>.staging-*` directory
 * under the profiles directory and moved into place; only then is any previous
 * target directory, including its dependencies and user patch, deleted. A
 * failed move restores the previous directory; when restoring also fails, it
 * stays in the staging directory. Shipped profile names, compared without
 * case, are reserved. Concurrent replacements leave one complete copy; each
 * one either succeeds or reports the concurrent recreation.
 * @param name - the profile name to create or replace.
 * @param fromDefaultProfile - shipped profile template to copy.
 * @param home - Harness home containing the profile directory.
 * @throws when the template is unknown, the target name is shipped, another process recreates the target
 *   between the two renames, or a file-system operation fails; a restore failure is an `AggregateError`
 *   that names the staging path holding the previous profile.
 */
export function initializeProfileFromDefault(
  name: string,
  fromDefaultProfile: string,
  home: string = resolveDshHome(),
): void {
  const dir = resolveProfileDir(name, home)
  const template = Object.hasOwn(PROFILE_TEMPLATES, fromDefaultProfile)
    ? PROFILE_TEMPLATES[fromDefaultProfile]
    : undefined
  if (template === undefined) {
    const expected = Object.keys(PROFILE_TEMPLATES).sort().map(value => JSON.stringify(value)).join(', ')
    throw new Error(
      `${NAME}: unknown default profile ${JSON.stringify(fromDefaultProfile)}; expected one of ${expected}`,
    )
  }
  // Case-insensitive file systems resolve a case variant such as `Web` to the shipped directory.
  const shipped = Object.keys(PROFILE_TEMPLATES).find(shippedName => shippedName.toLowerCase() === name.toLowerCase())
  if (shipped !== undefined) {
    throw new Error(
      `${NAME}: profile ${JSON.stringify(name)} names shipped profile ${JSON.stringify(shipped)} and cannot be a custom profile target; `
      + 'omit --from-default-profile to use it',
    )
  }
  mkdirSync(dirname(dir), { recursive: true })
  // The staging directory sits beside the target so both renames stay on one filesystem.
  const staging = mkdtempSync(join(dirname(dir), `.${name}.staging-`))
  const previous = join(staging, 'previous')
  try {
    const fresh = join(staging, 'new', name)
    initProfile(fresh, template.bundles)
    let moved = false
    try {
      renameSync(dir, previous)
      moved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      renameSync(fresh, dir)
    } catch (error) {
      // Windows reports EPERM instead of EEXIST or ENOTEMPTY, so the target's state identifies a concurrent winner.
      if (existsSync(dir)) {
        // The concurrent replacement supersedes the previous profile.
        rmSync(previous, { recursive: true, force: true })
        throw new Error(`${NAME}: profile ${JSON.stringify(name)} was recreated concurrently at ${dir}`, { cause: error })
      }
      if (moved) {
        try {
          renameSync(previous, dir)
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            `${NAME}: profile replacement failed and ${dir} could not be restored from ${previous}`,
          )
        }
      }
      throw error
    }
  } catch (error) {
    // A previous profile that could not be restored stays in staging at the reported path.
    if (!existsSync(previous)) rmSync(staging, { recursive: true, force: true })
    throw error
  }
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch (error) {
    // The replacement is complete; leftover files only occupy space.
    process.stderr.write(`${NAME}: replaced profile ${JSON.stringify(name)} but could not remove ${staging}: ${String(error)}\n`)
  }
}
/**
 * Load a resolved profile for `name` and (re)write the empty root config. The
 * root is always rewritten: the whole composition is patch layers, and the
 * vendored Loader's tree write-back (a plugin self-disposing persists the
 * current tree) can bake composed rows into this file — which would duplicate
 * every bundle insert on the next boot. The file exists on disk only because
 * the Loader needs a real include root to anchor `baseUrl` at the profile
 * directory (the config dump anchors on the same file, so both compose over
 * the identical base).
 * @param name - the profile name.
 * @param userLayer - `false` skips parsing `cordis.patch.yml` (the default dump).
 * @param fromDefaultProfile - shipped template that replaces the profile before loading it.
 * @returns the loaded profile.
 * @throws when explicit initialization names an unknown template or a shipped target.
 */
export function prepareProfile(name: string, userLayer = true, fromDefaultProfile?: string): Profile {
  if (fromDefaultProfile !== undefined) initializeProfileFromDefault(name, fromDefaultProfile)
  const profile = loadProfile(NAME, name, INSTALL_ANCHOR, undefined, { userLayer })
  reportSkippedBundles(NAME, profile)
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  return profile
}

/** One profile's patch layers, in application order. */
interface ComposedProfile {
  profile: Profile
  /** Immutable package fallback selected before any plugin imports. */
  resolution: RuntimeResolution
  /** Command-line overlay contents, frozen for this invocation. */
  overlays: PatchOptions[]
}

/**
 * Load `name` and compose its effective patch stack: bundle layers in
 * `dsh.profile.bundles` order (a base-backed profile gets the base bundle's
 * platform-gated shell rows), the profile's user layer, the home-level user
 * layer (`$DSH_HOME/cordis.patch.yml` — machine-local preferences that apply
 * to every profile, so it outranks the per-profile layer), `--patch` overlays,
 * then the telemetry switch.
 * @param name - the profile name.
 * @param patchFiles - `--patch` overlay paths, in argv order.
 * @param resolutionMode - runtime lookup, disk links, or dual verification of both.
 * @param fromDefaultProfile - shipped template that replaces the named profile.
 * @param resolvedProfile - application-owned profile and installation.
 * @returns the profile and its patch layers.
 */
/** Shipped agent-preset root: beside this app's own config, in both source and built layouts. */
const SHIPPED_PRESET_ROOT = fileURLToPath(new URL('../config/agent-presets/', import.meta.url))

/**
 * Index one composed entry list by row id.
 * @param layers - patch lists in application order.
 * @returns id → row for every named row in the composition.
 */
export function composeRows(layers: readonly PatchOptions[][]): Map<string, EntryOptions> {
  const rows = new Map<string, EntryOptions>()
  for (const row of composeEntries(layers)) {
    if (typeof row.id === 'string') rows.set(row.id, row)
  }
  return rows
}

/**
 * Derive the shipped agent-preset-root patch from one composed row set.
 * @param rows - id → row of the composed tree the patch applies over.
 * @returns the roster patch, or `undefined` when the composition has no roster row.
 */
export function resolveShippedPresetPatch(rows: ReadonlyMap<string, EntryOptions>): PatchOptions | undefined {
  const row = rows.get('agent-preset-registry')
  if (row === undefined) return undefined
  const config: unknown = row.config ?? {}
  if (typeof config !== 'object' || config === null || Array.isArray(config) || isJsExpr(config)) {
    throw new TypeError(`${NAME}: agent-presets config must be a literal mapping — the launcher prepends the shipped preset root into it`)
  }
  const configured = (config as Record<string, unknown>).roots ?? []
  if (!Array.isArray(configured)) {
    throw new TypeError(`${NAME}: agent-presets config.roots must be a literal array — the launcher prepends the shipped preset root into it`)
  }
  return {
    id: 'agent-preset-registry',
    config: {
      ...(config as Record<string, unknown>),
      roots: [{ path: SHIPPED_PRESET_ROOT, trust: 'system' }, ...(configured as unknown[])],
    },
  }
}

/**
 * Compose one generation's full patch stack, including the launcher-derived
 * shipped preset root after all user layers.
 * @param layers - patch lists in application order.
 * @returns the flattened stack with the derived roster patch appended.
 */
export function composeProfilePatches(layers: readonly PatchOptions[][]): PatchOptions[] {
  const presetPatch = resolveShippedPresetPatch(composeRows(layers))
  return [...layers.flat(), ...(presetPatch === undefined ? [] : [presetPatch])]
}

async function composeProfile(
  name: string,
  patchFiles: readonly string[],
  resolutionMode: ProfileResolutionMode,
  fromDefaultProfile?: string,
  resolvedProfile?: ResolvedProfileRuntime,
): Promise<ComposedProfile> {
  const profile = resolvedProfile?.profile ?? prepareProfile(name, true, fromDefaultProfile)
  if (resolvedProfile !== undefined) writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  const resolutionOptions = { installAnchor: resolvedProfile?.installAnchor ?? INSTALL_ANCHOR, profile }
  if (resolvedProfile !== undefined && resolutionMode !== 'runtime') healIsolatedProfileModuleFallback(resolvedProfile)
  const resolution = resolutionMode === 'runtime' || resolvedProfile !== undefined
    ? await createRuntimeResolution(resolutionOptions)
    : await healProfilesModuleFallback(resolutionOptions)
  const overlays = patchFiles.flatMap(file => loadOverlayPatches(NAME, resolve(file)))
  return { profile, resolution, overlays }
}

/** An application-owned profile and its independent installation fallback. */
export interface ResolvedProfileRuntime {
  /** Profile already loaded from the application's own directory. */
  profile: Profile
  /** Absolute package.json path of the application's dsh installation. */
  installAnchor: string
}

/** Options for {@link runProfile}. */
export interface RunProfileOptions {
  /** This run's frozen environment snapshot, provided before any entry mounts. */
  environment: LaunchEnvironmentSnapshot
  /** The profile name to boot. */
  profile: string
  /** Loaded application profile; bypasses named profile initialization when supplied. */
  resolvedProfile?: ResolvedProfileRuntime | undefined
  /** Shipped template that replaces the named profile before boot. */
  fromDefaultProfile?: string | undefined
  /** `--patch` overlay paths, in argv order. */
  patchFiles: readonly string[]
  /** The invocation's inner arguments, handed to the tree through `ctx.cmdlineArgs`. */
  args: readonly string[]
  /** Application-owned package runtime, scoped to plugin package operations. */
  packageManager?: ProfileContext['packageManager']
  /** Module fallback backend; defaults to runtime. Plain Node callers may override it; pkg executables always use runtime. */
  resolutionMode?: ProfileResolutionMode
}

/**
 * Boot one profile invocation end to end and leave process lifetime to the
 * mounted plugins (or to a one-shot runner the composition mounts). Inherited
 * Gateway channels require managed authorization before SDK bootstrap or profile entries run.
 * @param options - environment snapshot, profile name, overlays, and the booted app's own arguments.
 * @returns the settled root context and the shutdown controller.
 * @throws after disposing startup resources; cleanup failures retain the original error.
 */
export async function runProfile(options: RunProfileOptions): Promise<{ ctx: Context; shutdown: ProcessShutdown }> {
  const managed = launchedByGateway(options.environment)
  // Drain the inherited credential channel before composing profiles and importing plugins so
  // launcher pipe writes complete promptly and resource registration overlaps plugin boot.
  let preloadedCredentialText: string | undefined
  let preloadedResourceRegistration: PreloadedResourceRegistration | undefined
  if (managed) {
    const fdText = options.environment.getFrom('DSH_GATEWAY_CREDENTIAL_FD', ['process'])?.value
    const filePath = options.environment.getFrom('DSH_GATEWAY_CREDENTIAL_FILE', ['process'])?.value
    if (fdText !== undefined && filePath === undefined) {
      const fd = Number(fdText)
      if (Number.isSafeInteger(fd) && fd >= 3) {
        try { preloadedCredentialText = readFileSync(fd, 'utf8') } catch { /* Unreadable descriptors remain for GatewayRuntime to diagnose at mount. */ }
      }
    } else if (fdText === undefined && filePath !== undefined && filePath !== '') {
      try { preloadedCredentialText = readFileSync(filePath, 'utf8') } catch { /* Unreadable files remain for GatewayRuntime to diagnose at mount. */ }
    }
  }
  const startupStart = managed ? performance.now() : 0
  const startupMarks: {
    entryUptimeMs: number
    proxyInstalledMs?: number
    profileComposedMs?: number
    patchesReadMs?: number
    hostPreparedMs?: number
    bootSettledMs?: number
    notifySettled?: () => void
  } | undefined = managed ? { entryUptimeMs: process.uptime() * 1000 } : undefined
  const recoveryFile = options.environment.getFrom('HGW_RECOVERY_POLICY_FILE', ['process'])?.value
  const recoveryDigest = options.environment.getFrom('HGW_RECOVERY_POLICY_SHA256', ['process'])?.value
  let recoveryPolicy: ReturnType<typeof readRecoveryPolicy> | undefined
  if (recoveryFile !== undefined || recoveryDigest !== undefined) {
    if (recoveryFile === undefined || recoveryDigest === undefined) throw new Error('Recovery launch requires its policy file and digest together.')
    recoveryPolicy = readRecoveryPolicy(recoveryFile, recoveryDigest)
  }
  // Before the first plugin mounts and before anything can issue a request: Node's fetch ignores the
  // proxy environment on its own, so every profile would otherwise connect directly. Resolving from
  // the launcher's snapshot — not `process.env` — is what lets a proxy declared in a `.env` layer
  // work, which the NODE_USE_ENV_PROXY flag cannot do because Node samples the environment at start.
  const disposeProxy = await installProxyFromEnvironment(
    options.environment,
    (message) => { process.stderr.write(`${NAME}: ${message}\n`) },
  )
  if (startupMarks !== undefined) startupMarks.proxyInstalledMs = performance.now() - startupStart

  const packaged = (process as NodeJS.Process & { pkg?: unknown }).pkg !== undefined
  const resolutionMode = packaged ? 'runtime' : options.resolutionMode ?? 'runtime'
  const app: { current?: Context } = {}
  const managedStartup = managed ? Promise.withResolvers<Context | undefined>() : undefined
  const signalShutdown = new AbortController()
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => disposal ??= (async () => {
    preloadedResourceRegistration?.abort()
    await preloadedResourceRegistration?.promise
    preloadedResourceRegistration = undefined
    const failures: unknown[] = []
    for (const release of [() => app.current?.fiber.dispose(), disposeProxy]) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'dsh: profile cleanup failed')
  })()
  const forceManagedStop = managedStartup === undefined ? undefined : installManagedProcessShutdown(async () => {
    signalShutdown.abort(new Error('managed Runtime is stopping'))
    const failures = new Set<unknown>()
    // Cordis logs contained disposer failures. The observer lives beyond root disposal.
    let stopObserving: (() => Promise<unknown>) | undefined
    try {
      const ctx = await managedStartup.promise
      const loop = ctx?.get('agentLoop')
      if (ctx === undefined || loop === undefined || ctx.fiber.state !== FiberState.ACTIVE) {
        throw new Error('managed shutdown could not reach an active Agent loop')
      }
      const diagnostics = new Context()
      diagnostics.logger = ctx.logger
      stopObserving = diagnostics.logger.exporter({
        levels: { default: 0 },
        export: ({ type, fiber, args }) => {
          if (type === 'error' && fiber?.deref()?.state === FiberState.UNLOADING) failures.add(args[0])
        },
      })
      await loop.stopForShutdown()
      if (ctx.agents.list().length > 0 || ctx.sessions.list().length > 0) {
        throw new Error('managed shutdown left live Agents or Sessions outside the loop lifecycle')
      }
    } catch (error: unknown) { failures.add(error) }
    try { await dispose() } catch (error: unknown) { failures.add(error) }
    await stopObserving?.()
    if (failures.size === 1) throw failures.values().next().value
    if (failures.size > 1) throw new AggregateError(failures, 'dsh: managed shutdown and cleanup failed')
  }, options.environment.getFrom('DSH_GATEWAY_SHUTDOWN_RECEIPT', ['process'])?.value,
  options.environment.getFrom('DSH_GATEWAY_CREDENTIAL_FILE', ['process'])?.value)
  try {
    if (preloadedCredentialText !== undefined) preloadedResourceRegistration = startEarlyResourceRegistration(preloadedCredentialText)
    const composed = await composeProfile(
      options.profile, options.patchFiles, resolutionMode, options.fromDefaultProfile, options.resolvedProfile,
    )
    if (startupMarks !== undefined) startupMarks.profileComposedMs = performance.now() - startupStart
    const appReady = createAppReady()
    const shutdown = createProcessShutdown(dispose)
    const interrupt = (code: number): void => {
      signalShutdown.abort()
      shutdown.interrupt(code)
    }
    // Signals own teardown throughout the startup window, not only after boot()
    // settles: an inserted provider can publish before sibling rows finish mounting.
    if (!managed) process.on('SIGTERM', () => { interrupt(0) })
    process.on('SIGINT', () => {
      if (forceManagedStop?.() !== true) interrupt(130)
    })
    installFailLoud(NAME, process, async () => {
      await app.current?.fiber.dispose()
    })

    const rootConfig = join(composed.profile.dir, PROFILE_ROOT_FILENAME)
    const profileContext: ProfileContext = {
      name: options.profile,
      ...(options.packageManager === undefined ? {} : { packageManager: options.packageManager }),
      dir: composed.profile.dir, patchPath: composed.profile.patchPath,
      installAnchor: options.resolvedProfile?.installAnchor ?? INSTALL_ANCHOR,
      startedBundles: composed.profile.layers.map(layer => layer.packageName),
      cwd: process.cwd(), home: resolveDshHome(),
      overlays: composed.overlays, telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
      // Re-derived on every patch-generation read, including HMR reconciliation:
      // a stored resolved patch would go stale against edited patch files.
      derivePatches: (rows) => {
        const patch = resolveShippedPresetPatch(rows)
        return patch === undefined ? [] : [patch]
      },
    }
    const patches = readProfilePatches(NAME, profileContext, composed.profile)
    if (startupMarks !== undefined) startupMarks.patchesReadMs = performance.now() - startupStart
    const ctx = await boot(NAME, rootConfig, patches, async (hostCtx) => {
      app.current = hostCtx
      if (startupMarks !== undefined) {
        hostCtx.effect(() => hostCtx.reflect.provide('runtimeStartupMarks', startupMarks), 'managed launch: startup timing marks')
      }
      if (preloadedCredentialText !== undefined) {
        let registration = preloadedResourceRegistration
        hostCtx.effect(() => hostCtx.provide('gatewayLaunchPreload', {
          takeCredential: () => {
            const text = preloadedCredentialText
            preloadedCredentialText = undefined
            return text
          },
          takeRegistration: () => {
            const current = registration
            registration = undefined
            return current
          },
        }), 'managed launch: Gateway bootstrap inputs')
        hostCtx.effect(() => async () => {
          preloadedCredentialText = undefined
          registration = undefined
          preloadedResourceRegistration?.abort()
          await preloadedResourceRegistration?.promise
          preloadedResourceRegistration = undefined
        }, 'managed launch: resource registration')
      }
      if (recoveryPolicy !== undefined) {
        installRecoveryPolicy(hostCtx, recoveryPolicy, (context, ids) => {
          installAgentExecutionAdmission(context, ids.map(SessionId))
        })
      }
      hostCtx.provide('profileContext', profileContext)
      // Before any config-tree entry mounts, so plugins resolve all launch-time
      // environment values from the same immutable launch snapshot.
      const parentBootstrap = process.env.DSH_SDK_PARENT_BOOTSTRAP
      const privateParentName = (name: string): boolean =>
        ['DSH_SDK_PARENT_BOOTSTRAP', 'DSH_SDK_PARENT_CONTROL'].includes(name.toUpperCase())
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, parentBootstrap === undefined ? options.environment : {
        get: name => privateParentName(name) ? undefined : options.environment.get(name),
        getFrom: (name, sources) => privateParentName(name) ? undefined : options.environment.getFrom(name, sources),
      } satisfies LaunchEnvironmentSnapshot)
      if (managed) {
        hostCtx.effect(() => hostCtx.provide('agentShutdownSignal', signalShutdown.signal), 'managed launch: Agent shutdown admission')
        for (const key of ['modelAccessRequired', 'resourceBudgetRequired', 'executionAuthorityRequired'] as const) {
          hostCtx.effect(() => hostCtx.provide(key, true), `managed launch: ${key}`)
        }
      }
      if (parentBootstrap !== undefined) {
        if (recoveryPolicy !== undefined) throw new Error('Recovery launch does not permit an SDK bootstrap module.')
        delete process.env.DSH_SDK_PARENT_BOOTSTRAP
        const moduleUrl = new URL(parentBootstrap)
        if (moduleUrl.protocol !== 'file:') throw new TypeError('SDK parent bootstrap must be a local module URL.')
        // Managed admission precedes every profile plugin, including startup probes.
        await hostCtx.plugin(await import(moduleUrl.href))
      }
      await hostCtx.plugin(PluginPackages, resolutionMode === 'link' ? {} : {
        resolution: composed.resolution,
        behavior: resolutionMode === 'dual' ? 'verify' : 'enforce',
      })
      // The command line and bounded exit request are launcher facts available
      // to every app plugin that injects the argument snapshot.
      provideCmdline(hostCtx, {
        args: options.args,
        exit: (code) => {
          if (!managed || !signalShutdown.signal.aborted) void shutdown.shutdown(code)
        },
        ready: appReady.service,
      })
      if (startupMarks !== undefined) startupMarks.hostPreparedMs = performance.now() - startupStart
    })
    if (startupMarks !== undefined) {
      startupMarks.bootSettledMs = performance.now() - startupStart
      startupMarks.notifySettled?.()
    }
    app.current = ctx
    if (!signalShutdown.signal.aborted
      && ctx.fiber.state === FiberState.ACTIVE
      && ctx.get('loader') !== undefined) {
      appReady.commit()
    }
    managedStartup?.resolve(ctx)
    return { ctx, shutdown }
  } catch (error) {
    if (startupMarks !== undefined) {
      try {
        const round = (ms: number): number => Math.round(Math.max(0, ms) * 100) / 100
        console.info(`[runtime-boot-failed] ${JSON.stringify({
          entryUptimeMs: round(startupMarks.entryUptimeMs),
          ...(startupMarks.proxyInstalledMs === undefined ? {} : { proxyInstalledMs: round(startupMarks.proxyInstalledMs) }),
          ...(startupMarks.profileComposedMs === undefined ? {} : { profileComposedMs: round(startupMarks.profileComposedMs) }),
          ...(startupMarks.patchesReadMs === undefined ? {} : { patchesReadMs: round(startupMarks.patchesReadMs) }),
          ...(startupMarks.hostPreparedMs === undefined ? {} : { hostPreparedMs: round(startupMarks.hostPreparedMs) }),
          failedUptimeMs: round(process.uptime() * 1000),
          errorName: error instanceof Error ? error.name : 'UnknownError',
        })}`)
      } catch { /* Startup failure diagnostics cannot replace the original error. */ }
    }
    managedStartup?.resolve(undefined)
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'dsh: profile startup and cleanup failed')
    }
    throw error
  }
}
