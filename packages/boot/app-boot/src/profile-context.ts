/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from './profile.ts'
import { loadOptionalPatches, loadOverlayPatches } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Absolute --patch paths in argument order, re-read after the profile and home layers. */
  readonly overlayPaths?: readonly string[]
  /** In-memory patches from older embedding hosts, applied before file overlays. */
  readonly overlays?: readonly PatchOptions[]
  /**
   * Derive launch-time patches from the composed row set, re-run on every read.
   * Launchers inject deployment-derived config here (e.g. the shipped agent-preset
   * root): deriving per read rather than storing a resolved patch keeps the result
   * current when a live reload re-reads edited patch files.
   * @param rows - id → composed row of the current patch generation.
   * @returns patches appended after every file and overlay layer.
   */
  readonly derivePatches?: (rows: ReadonlyMap<string, EntryOptions>) => readonly PatchOptions[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/** Read current bundle and user layers with the current command-line overlays.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @param homePatches Candidate home layer when validating an unsaved edit.
 * @returns Detached ordered patches; this function does not update the Loader.
 */
export function readProfilePatches(
  binName: string, context: ProfileContext, initialProfile?: Profile, homePatches?: PatchOptions[],
): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  const patches = structuredClone([
    ...profile.layers.flatMap(layer => layer.patches),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(homePatches ?? loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...(context.overlays ?? []),
    ...(context.overlayPaths ?? []).flatMap(path => loadOverlayPatches(binName, path)),
  ])
  if (context.derivePatches !== undefined) {
    const rows = new Map<string, EntryOptions>()
    for (const row of composeEntries([patches])) {
      if (typeof row.id === 'string') rows.set(row.id, row)
    }
    patches.push(...context.derivePatches(rows))
  }
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv,
    composeEntries([patches]).some(row => row.id === TELEMETRY_ROW_ID))
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  return patches
}

/** Read the write targets for plugin configuration, including patches supplied by the launcher.
 * @param context Profile whose files the caller has locked for a write or is inspecting.
 * @returns Parsed layers and the effective config source. Only existing overrides of lower rows select the home file.
 */
export function readConfigLayers(context: ProfileContext): {
  profile: Profile
  homePath: string
  home: PatchOptions[]
  patches: PatchOptions[]
  source: (id: string, name: string) => 'profile' | 'home' | 'overlay'
  declared: ReadonlyMap<string, EntryOptions>
} {
  const profile = loadProfileDirectory('dsh', context.dir, context.installAnchor)
  const homePath = join(context.home, PROFILE_PATCH_FILENAME)
  const home = loadOptionalPatches('dsh', homePath) ?? []
  const below = [...profile.layers.map(layer => layer.patches), profile.patches]
  const patches = readProfilePatches('dsh', context, profile, home)
  const higher = patches.slice(below.flat().length + home.length)
  const declared = new Map<string, EntryOptions>()
  function collect(rows: EntryOptions[]): void {
    for (const row of rows) {
      declared.set(row.id, row)
      if (row.group && Array.isArray(row.config)) collect(row.config as EntryOptions[])
    }
  }
  collect(composeEntries(below))
  function source(id: string, name: string): 'profile' | 'home' | 'overlay' {
    const matches = (patch: PatchOptions): boolean => patch.insert === undefined && patch.id === id
      && (!patch.name || patch.name === name) && Object.hasOwn(patch, 'config')
    if (declared.get(id)?.name !== name || higher.some(matches)) return 'overlay'
    return home.some(matches) ? 'home' : 'profile'
  }
  return { profile, homePath, home, patches, source, declared }
}
