// Shared scaffold for the keyless browser e2e lane (Agent Note:
// .agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.md).
// Boots the REAL web composition — the dsh-base and dsh-web-app bundle
// patches over the empty profile root through the vendored Loader (the same
// layer stack the profile boot composes), patched the
// snapshot way — so a real chromium exercises the real HTTP uplink/WebSocket
// downlink, api-gateway, agent loop, tools, and persistence. Modes ride $DSH_SNAPSHOT:
// replay (default, keyless: normally disables the llm-deepseek row and
// inserts dsh-llm-replay in providers mode), record (real adapter + key,
// harvests fixtures from live session memory), refresh (keyless replay that
// rewrites goldens). A first-run option keeps the real adapter mounted while
// masking its credential, without making a model call.
//
// Composition divergences from `dsh web`, all deliberate, all via include
// patches after the shipped bundle layers, over the SAME tree (never a
// second yml): private Session/document storage outside the workspace;
// host-level skill roots confined to the temp workspace while project skill
// discovery remains real; agent-instructions
// disabled (recorded fixtures must not embed this repo's AGENTS.md);
// session-title-llm disabled (its fire-and-forget title call would race the
// loop for the session's replay cursor); webserver pinned to port 0 with the
// built dist; ordinary keyless modes disable llm-deepseek and fill the open
// llm seam post-boot with installLlmReplay on the settled root ctx
// (the plugin-row path discards the ReplayHandle; the direct install keeps
// assertConsumed for the teardown fixture-consumption check).
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright'
import { expect } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { stringifyEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { scrubModelRequestBulk, stabilizeFixtureMessageIds } from '@deepseek-ai/dsh-session-snapshot'
import type {} from '@deepseek-ai/dsh-client-connection'
import { assertSessionFixtureVersion, parseSessionFixtureName, parseSnapshotManifest, redactSessionSnapshotIds, sessionFixtureFiles, sessionFixtureName } from '@deepseek-ai/dsh-session-snapshot'
import {
  auditStartupEntries,
  composeEntries,
  healProfilesModuleFallback,
  initProfile,
  loadOverlayPatches,
  loadProfileDirectory,
  mountRootInclude,
  readProfileManifest,
  readProfilePatches,
  writeProfileManifest,
  type Profile,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { AssistantStreamAccumulator, expandAssistantStream, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  AssistantStreamRecord, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, RetryPolicyConfig, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ReplayHandle } from '@deepseek-ai/dsh-llm-replay'
import { installLlmReplay, parseSessionLog, prepareSessionSnapshotFixtureForComparison } from '@deepseek-ai/dsh-llm-replay'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
// Empty type imports carry the webServer/agents/sessionPersistence Context merges and the jobs event-map merge.
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-agent'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { REPO_ROOT, requireDist } from './support.ts'

import { webSnapshotMode, type WebSnapshotMode } from './expected.ts'
import { normalizeAria, type AriaPathDecl } from './aria-normalize.ts'
export { webSnapshotMode, compareOrRefreshGolden } from './expected.ts'

/** The shipped composition under test: the dsh-base and dsh-web-app bundle patches over the empty profile root. */
const BASE_PATCH_PATH = join(REPO_ROOT, 'packages/bundle/base/cordis.patch.yml')
const WEB_PATCH_PATH = join(REPO_ROOT, 'packages/bundle/web-app/cordis.patch.yml')
/** The installation anchor whose dependency surface the profile module fallback mirrors. */
const INSTALL_ANCHOR = join(REPO_ROOT, 'apps/cli/package.json')
/** In-profile bundle carrying this harness's deployment defaults, below editable profile values. */
const SCAFFOLD_DEFAULTS_BUNDLE = 'dsh-web-scaffold-defaults'
/** The deployment's own agent-preset root, shipped beside the app's config. */
const SHIPPED_PRESET_DIR = join(REPO_ROOT, 'apps/cli/config/agent-presets')

// Replay publishes the provider catalog the gateway routes to (providers
// mode, never catch-all: with llm-deepseek disabled no adapter exists, so a
// catch-all would leave resolveModelInfo unroutable and compaction-basic's
// post-step pressure check would warn every step). The published
// contextWindow keeps that pressure path provably inert for small fixtures.
const REPLAY_PROVIDERS = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [
    { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 128_000 },
    {
      id: 'deepseek-v4-flash-vision-exp',
      name: 'DeepSeek-V4-Flash-Vision-Exp',
      contextWindow: 1_000_000,
      inputModalities: ['text', 'image'] as const,
      defaultMaxTokens: 256_000,
      reasoningEfforts: ['off', 'low', 'high', 'max'],
      defaultReasoningEffort: 'high',
    },
  ],
}]


/**
 * The routes a shipped composition always has, with no ability to stream.
 * A fixture-less keyless scenario issues no model calls, but its tree must
 * still answer `listProviders()` — surfaces legitimately gate on whether any
 * adapter serves a session's route, and an empty registry is a test artifact,
 * not a product state.
 */
class RouteOnlyAdapter extends LlmAdapter {
  constructor(private readonly providers: typeof REPLAY_PROVIDERS) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.providers.find(entry => entry.id === provider)?.name ?? provider }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve((this.providers.find(entry => entry.id === provider)?.models ?? [])
      .map(model => ({ provider, id: model.id, name: model.name })))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const listed = this.providers.find(entry => entry.id === provider)?.models
      .find(entry => entry.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: listed?.name ?? model,
      ...listed?.contextWindow === undefined ? {} : { contextWindow: listed.contextWindow },
    })
  }

  override async *stream(): AsyncIterable<StreamChunk> {
    throw new Error(
      'web e2e scaffold: a model call was issued by a scenario that declared no replay fixture'
      + ' — pass replayFixture, or keep the scenario free of model calls',
    )
  }
}

function replayProviders(contextWindow: number | undefined): typeof REPLAY_PROVIDERS {
  if (contextWindow === undefined) return REPLAY_PROVIDERS
  return REPLAY_PROVIDERS.map(provider => ({
    ...provider,
    models: provider.models.map(model => ({ ...model, contextWindow })),
  }))
}

/** A booted web scaffold: real composition, mode-selected model backend, temp world. */
export interface WebScaffold {
  /** The active snapshot mode this scaffold booted under. */
  mode: WebSnapshotMode
  /** Browser-facing origin for the bound test server. */
  baseUrl: string
  /**
   * `baseUrl` carrying this process's launch token. The first navigation to it
   * mints the browser-session cookie; a page may then reach `baseUrl` paths
   * directly.
   */
  authenticatedUrl: string
  /**
   * Node-side fetch against the bound server with the browser session cookie
   * attached; connects over loopback so remote authorities stay resolvable.
   */
  hostFetch(path: string, init?: RequestInit): Promise<Response>
  /** Settled root context (the in-process readiness barrier; headless event subscription is its sanctioned use). */
  ctx: Context
  /** Temp project directory sessions run in (shell/fs tool cwd). */
  workspaceCwd: string
  /** Temp persistence root (seeded sessions land here through the real API). */
  persistenceRoot: string
  /** Temp userdoc upload root; rendered document text embeds paths below it. */
  documentRoot: string
  /** Isolated harness home the settings/credentials rows write ($DSH_HOME double). */
  harnessHome: string
  /** Await a settled turn end: in-process turn/end, then the agent's idle flip (which follows the persistence flush). */
  whenTurnSettled(timeoutMs?: number): Promise<SessionId>
  /**
   * Tear everything down; asserts the replay fixture was fully consumed first
   * (replay/refresh), unless booted with replayProvidersOnly (whose fixture
   * is validated call-free at boot).
   */
  close(): Promise<void>
}

/** Options for {@link launchWebScaffold}. */
export interface LaunchOptions {
  /** Record actual storage roots inside this isolated Harness home for backup integration scenarios. */
  managedDataInventory?: boolean
  /** Minimum free bytes reserved by document uploads in this isolated workspace. */
  documentUploadMinFreeBytes?: number
  /** Compose the optional multi-session workbench; ordinary scenarios exercise single-session fallback. */
  workbench?: boolean
  /** Disable the optional native Open In app rows when the host package is not built in a fixture. */
  openInApp?: boolean
  /**
   * Optional product overlay applied after the shipped Web surface and before
   * the scaffold's hermetic test patches, matching the launcher's `--patch`
   * ordering.
   */
  extraOverlayPath?: string | readonly string[]
  /**
   * Additional package manifests whose dependency closures supply experimental
   * profile layers named by {@link extraOverlayPath}.
   */
  extraInstallAnchors?: string[]
  /**
   * Replay fixture (session.jsonl) served by the inserted dsh-llm-replay row
   * in replay/refresh modes; ignored in record mode (the real adapter
   * answers). Omit for scenarios issuing no model calls — a stray stream then
   * fails loud with NO_ADAPTER (llm-deepseek is disabled and no replay row
   * mounts). With {@link replayProvidersOnly}, the fixture must record no
   * model calls (its header alone mounts the catalog).
   */
  replayFixture?: string
  /**
   * Mount the replay provider catalog (the model directory the UI shows)
   * without consuming any recorded script: for scenarios that never call a
   * model but need the real provider/model labels rendered. Requires
   * {@link replayFixture} whose log records no model calls, and rejects
   * {@link replayOverride} and {@link replayChildFixtures}; the teardown
   * consumption check is skipped for this mode. `replayFixture` without this
   * flag keeps the consumption check.
   */
  replayProvidersOnly?: boolean
  /**
   * Recorded child logs assigned in child creation order. Each child owns its
   * own positional replay cursor across initial and continuation turns.
   */
  replayChildFixtures?: string[]
  /**
   * Sidecar overrides indexed parallel to {@link replayChildFixtures}: a bare
   * entry array replaces that child's derived script, `{ patches }` swaps the
   * named call indexes. For nested-agent scenarios whose child calls need
   * throw/hang entries a recorded log cannot express; replay/refresh only.
   */
  replayChildOverrideFiles?: string[]
  /**
   * Optional replay.override.json sidecar (whole-script replacement or
   * `{ patches }` augmentation) for throw/hang scenarios not expressible as
   * recorded chunks; replay/refresh only.
   */
  replayOverride?: string
  /**
   * Retry policy registered on every replay provider route, for failure-
   * injection scenarios that must exhaust recovery quickly instead of walking
   * the shared normal default's five backed-off retries; replay/refresh only.
   */
  replayRetryPolicy?: RetryPolicyConfig
  /** Per-chunk replay pacing (ms) so the browser observes genuinely incremental SSE; replay/refresh only. */
  paceMs?: number
  /** Synthetic model capacity for UI scenarios whose seeded history must remain uncompacted. */
  replayContextWindow?: number
  /**
   * Tool presentation mode patched onto the shipped `tools` row (`code`
   * collapses the wire to run_code + the SDK prompt section). Omit for the
   * yml default. The code runtime row is always in the tree, so no extra
   * insertion is needed.
   */
  toolsMode?: 'native' | 'ptc'
  /**
   * Insert the opt-in model-facing Cordis tool provider into the shipped tree.
   * Record and replay use the same tool surface, so captured request headers
   * remain reconstructable without making the tools a product default.
   */
  cordisTools?: boolean
  /**
   * Keep the shipped DeepSeek adapter mounted while masking the process
   * environment's DEEPSEEK_API_KEY for this scaffold lifetime. This is the
   * keyless first-run configuration lane; the default disables the adapter.
   */
  deepSeekMissingCredential?: boolean
  /**
   * Patch the shipped DeepSeek search row to a deterministic endpoint and
   * credential reference. Browser search scenarios keep the real provider and
   * credentials seam while avoiding external search traffic and ambient keys.
   */
  deepSeekSearch?: {
    /** Anthropic-compatible base URL; the provider appends `/messages`. */
    baseURL?: string
    /** Credential reference resolved by the shipped search provider. */
    apiKeyEnv: string
  }
  /**
   * Patch the shipped DeepSeek Search and Fetch API row to a deterministic
   * endpoint and credential reference, optionally selecting both providers as
   * the settings switch does.
   */
  deepSeekWebApi?: {
    /** Search and Fetch API base URL; the providers append `/search` or `/fetch`. */
    baseURL?: string
    /** Credential reference resolved by both providers. */
    apiKeyEnv: string
    /** Select `deepseek-search-api` and `deepseek-fetch-api` in place of the shipped selection. */
    select?: boolean
  }
  /**
   * Replace the roster the scaffold mounts by default (the shipped directory
   * at `system` trust, default `standard`). Supply this only to change WHICH
   * presets a scenario sees — a writable user root, a different default —
   * never to turn the roster on: without one every session composes an agent
   * with no tools, no persona, and no token meter, which is not a shape the
   * product ever boots in. The patch lands after the default, so it wins.
   */
  agentPresets?: {
    /** Roots to discover, in precedence order; the shipped directory is `system`. */
    roots: { path: string; trust: 'system' | 'user' }[]
    /** The preset a session that names none is composed from. */
    default: string
  }
  /**
   * Patch the telemetry exporter URL while preserving the shipped enabled
   * setting. A scenario-owned loopback collector contains all fixture uploads.
   */
  telemetryUrl?: string
  /** Mode when telemetryUrl is supplied; defaults to FEEDBACK_ONLY without enabling a disabled row. */
  telemetryMode?: 'FEEDBACK_ONLY'
  /** SDK batch cadence for a scenario-owned collector; omitted to retain the SDK default. */
  telemetryScheduledDelayMillis?: number
  /**
   * Browse through a trusted non-loopback hostname that the browser resolves
   * to loopback (for example `*.localhost`). The test server stays bound to
   * 127.0.0.1; a non-resolving authority fails before Host trust is exercised.
   */
  remoteAuthority?: string
  /** Reuse an existing harness home so a second Host can verify user settings across origins. */
  harnessHome?: string
}

/** Dispose the booted tree and remove its workspace and private storage, reporting every cleanup failure. */
async function cleanupScaffoldWorld(ctx: Context, workspaceCwd: string, storageRoot: string): Promise<unknown[]> {
  const failures: unknown[] = []
  await Promise.resolve(ctx.fiber.dispose()).catch((error: unknown) => failures.push(error))
  await rm(workspaceCwd, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
  await rm(storageRoot, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
  return failures
}

/**
 * Boot the real web composition under the current snapshot mode.
 * @param options - replay fixture selection and pacing.
 * @returns the running scaffold.
 */
export async function launchWebScaffold(options: LaunchOptions = {}): Promise<WebScaffold> {
  requireDist()
  const mode = webSnapshotMode()
  const browserHost = options.remoteAuthority ?? '127.0.0.1'
  if (mode === 'record') {
    // Both owning vitest configs (web unconditionally, snapshot in record
    // mode) load the repo-root .env before this file runs.
    if (process.env.DEEPSEEK_API_KEY === undefined || process.env.DEEPSEEK_API_KEY.length === 0) {
      throw new Error('web e2e record mode needs DEEPSEEK_API_KEY (env or repo-root .env)')
    }
  }
  if (mode === 'record' && options.deepSeekMissingCredential === true) {
    throw new Error('deepSeekMissingCredential is a keyless replay/refresh option')
  }
  const maskDeepSeekCredential = mode !== 'record' && options.deepSeekMissingCredential === true
  const originalDeepSeekCredential = process.env.DEEPSEEK_API_KEY
  let credentialEnvironmentRestored = false
  const restoreCredentialEnvironment = (): void => {
    if (credentialEnvironmentRestored || !maskDeepSeekCredential) return
    credentialEnvironmentRestored = true
    if (originalDeepSeekCredential === undefined) {
      Reflect.deleteProperty(process.env, 'DEEPSEEK_API_KEY')
    } else {
      process.env.DEEPSEEK_API_KEY = originalDeepSeekCredential
    }
  }
  const workspaceCwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-web-e2e-ws-')))
  // Isolated harness home: the settings/credentials rows resolve $DSH_HOME
  // paths at load, and an in-process boot must NEVER touch the developer's
  // real ~/.dsh document or credential file.
  const harnessHome = options.harnessHome ?? join(workspaceCwd, '.dsh-home')
  // Skill discovery is model-visible input, and its roots now resolve inside a
  // PRESET — a subtree this lane's include patches cannot reach, because the
  // roster mounts it directly per session rather than as a row of the booted
  // tree. The row's documented fallback is the environment, so pin that: the
  // whole scaffold lifetime, not just the boot, since presets mount when a
  // session is created. Without this a developer's real ~/.dsh/skills silently
  // enters replay requests and goldens while CI sees none. `DSH_HOME` follows
  // the resolved harness home so a scaffold sharing another's home — the
  // cross-port persistence scenario — pins the same roots the settings and
  // credentials rows were configured with.
  const skillRootEnvironment = {
    DSH_HOME: harnessHome,
    DSH_MANAGED_DATA_MANIFEST: options.managedDataInventory === true ? join(harnessHome, 'managed-data.jsonl') : undefined,
    DSH_AGENTS_HOME: join(workspaceCwd, '.agents-home'),
    DSH_BUNDLED_SKILL_DIR: join(workspaceCwd, '.bundled-skills'),
  }
  const originalSkillRootEnvironment = Object.fromEntries(
    Object.keys(skillRootEnvironment).map(key => [key, process.env[key]]),
  )
  let skillRootEnvironmentRestored = false
  const restoreSkillRootEnvironment = (): void => {
    if (skillRootEnvironmentRestored) return
    skillRootEnvironmentRestored = true
    for (const [key, value] of Object.entries(originalSkillRootEnvironment)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
  for (const [key, value] of Object.entries(skillRootEnvironment)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  let storageRoot: string
  try {
    storageRoot = await mkdtemp(join(tmpdir(), 'dsh-web-e2e-storage-'))
  } catch (error) {
    const failures: unknown[] = [error]
    await rm(workspaceCwd, { recursive: true, force: true }).catch((cleanupError: unknown) => failures.push(cleanupError))
    restoreSkillRootEnvironment()
    if (failures.length > 1) throw new AggregateError(failures, 'web scaffold temp-root setup failed')
    throw error
  }
  const persistenceRoot = join(storageRoot, 'sessions')
  const documentRoot = join(storageRoot, 'documents')
  if (maskDeepSeekCredential) Reflect.deleteProperty(process.env, 'DEEPSEEK_API_KEY')

  // The include overlay set — the CLI-style `--patch` layer the profile boot
  // applies over its profile-composed bundle layers (a patch id that stops
  // matching a row fails the boot sweep loudly instead of drifting). The
  // shipped bundle layers themselves reach the composition through the
  // scaffold profile below, the same way the launcher reads them.
  const basePatches = loadOverlayPatches('web e2e scaffold', BASE_PATCH_PATH)
  const surfacePatches = loadOverlayPatches('web e2e scaffold', WEB_PATCH_PATH)
  const extraOverlayPatches = options.extraOverlayPath === undefined
    ? []
    : (typeof options.extraOverlayPath === 'string' ? [options.extraOverlayPath] : options.extraOverlayPath)
      .flatMap(file => loadOverlayPatches('web e2e scaffold', file))
  const composedRows = composeEntries([basePatches, surfacePatches, extraOverlayPatches])
  const webRuntimeConfig = composedRows.find(row => row.id === 'web-runtime')?.config as {
    surfaceContext?: boolean
  } | undefined
  const surfaceContext = webRuntimeConfig?.surfaceContext !== false
  const overlayPatches: PatchOptions[] = [
    // Keyless scenarios retain the recorded default; explicit scenario overlays win.
    ...mode === 'record' || options.deepSeekMissingCredential === true
      ? []
      : [{ id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } }],
    // host.describe's canOpenPath asks the RUNNING host whether a native
    // opener exists; on a headless runner it reports false and file-open
    // gestures surface the "preview unavailable" refusal instead of reaching
    // host.openPath. Pin the capability so every host replays the recorded
    // desktop behavior; a scenario overlay can still win.
    { id: 'api-gateway', config: { nativeOpen: true } },
    // The browser fixture owns a disposable document store and its disk budget.
    { id: 'userdoc-local', config: { uploadMinFreeBytes: 0 } },
    ...extraOverlayPatches,
    // The roster's `roots` is an assembly fact AppCLIEntry resolves and patches
    // in, exactly like `distIndex` on the webserver row — the shipped preset
    // directory sits beside the composition that names it, and no config author
    // chooses it. This lane boots the shipped tree WITHOUT AppCLIEntry, so it
    // has to supply the same fact or the roster resolves nothing and every
    // session composes an agent with no tools, no persona, and no token meter.
    // Only the shipped root: a developer's own `~/.dsh/.agent-presets` must not be
    // able to change a golden.
    {
      id: 'agent-preset-registry',
      config: {
        default: 'standard',
        roots: [{ path: SHIPPED_PRESET_DIR, trust: 'system' }],
        includeUserRoot: false,
      },
    },
    { id: 'session-persistence-jsonl', config: { root: persistenceRoot } },
    { id: 'workspace-changes', config: { storageRoot: join(harnessHome, 'workspace-reviews') } },
    // An explicit document root also disables implicit ~/uploads migration.
    // The real store still warms, locks, sweeps and drains inside this world.
    { id: 'userdoc-local', config: { uploadRoot: documentRoot, uploadMinFreeBytes: options.documentUploadMinFreeBytes } },
    // Content search is enabled here although the shipped bundles default it
    // off (`openAt: never`, pinned by apps/cli/tests/lazy-search-startup):
    // the seeded-session scenarios navigate by content search, and these e2e
    // runs are the assembled coverage for the opt-in search path.
    { id: 'session-query-sqlite', config: { path: ':memory:', openAt: 'first-search' } },
    // Application state belongs under the private Harness home. A project
    // snapshot must not race its projection-cache temporary files.
    { id: 'storage-json', config: { root: join(harnessHome, 'storages') } },
    // Skill discovery is model-visible input. Pin every host-level root inside
    // the owned temp world so ~/.dsh, ~/.agents, and a bundled-root env setting
    // cannot change replay requests or conversation goldens. Project roots stay
    // enabled against the same empty temp workspace, preserving the real seam.
    {
      id: 'skill-filesystem',
      config: {
        dshHome: join(workspaceCwd, '.dsh-home'),
        agentsHome: join(workspaceCwd, '.agents-home'),
        bundledSkillDir: join(workspaceCwd, '.bundled-skills'),
        watch: false,
      },
    },
    // fs/bash cwd default to process.cwd(); the gateway injects the same
    // value into session.cwd — chdir below anchors all three to the temp
    // workspace, keeping the composition untouched.
    { id: 'agent-instructions', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'ui-workbench', disabled: options.workbench !== true },
    // Fixture sessions must never leave the process: the shipped row defaults
    // to the production OTLP endpoint (or whatever DSH_TELEMETRY_OTLP_URL
    // names in the ambient environment). A scenario that pins a real backend
    // disclosure passes a local dead endpoint instead of disabling the row.
    options.telemetryUrl === undefined
      ? { id: 'session-telemetry-otel', disabled: true }
      : {
        id: 'session-telemetry-otel',
        config: {
          mode: options.telemetryMode ?? 'FEEDBACK_ONLY',
          exporter: { url: options.telemetryUrl },
          ...(options.telemetryScheduledDelayMillis === undefined ? {} : {
            processor: { scheduledDelayMillis: options.telemetryScheduledDelayMillis },
          }),
          shutdownTimeoutMillis: 1_000,
        },
      },
    {
      id: 'webserver',
      // Preserve shipped encoding negotiation with low-effort codecs and an
      // ephemeral port; a patch replaces the row's complete config.
      config: {
        host: '127.0.0.1', port: 0, compression: 'auto',
        compressionLevel: 1, compressionBrotliQuality: 1, compressionThresholdBytes: 1024,
      },
    },
    // The bundle's web-runtime row resolves the same built dist under test
    // (apps/web IS @deepseek-ai/dsh-web-frontend); native browser opening and the
    // URL line are disabled because this scaffold owns its Playwright browser.
    // Preserve the composed surface-context choice because a patch replaces
    // the row's complete config.
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext } },
    ...options.remoteAuthority === undefined
      ? []
      : [{ id: 'connection', config: { trustedHosts: [options.remoteAuthority] } }],
    { id: 'settings', config: { dshHome: harnessHome } },
    { id: 'credentials', config: { dshHome: harnessHome } },
    // The shipped directory-picker row is the -auto chooser, which resolves
    // the interaction from the RUNNING host (display, SSH launch, bind). The
    // lane's goldens are interaction-specific (workspace-management drives
    // the in-app browse dialog), so pin -browse deterministically on every
    // host: patch `name` is an assertion, not an override, hence the
    // disable+insert pair.
    { id: 'directory-picker', disabled: true },
    { id: 'open-in-app', disabled: options.openInApp === false },
    { id: 'ui-open-in-app', disabled: options.openInApp === false },
    { insert: [
      { id: 'directory-picker-browse', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
      { id: 'ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
    ] },
    ...options.agentPresets === undefined
      ? []
      // Never the derived harness-home root: a developer's own presets must not
      // be able to change a golden, whatever roots a scenario asks for.
      : [{ id: 'agent-preset-registry', config: { ...options.agentPresets, includeUserRoot: false } }],
    ...options.toolsMode === undefined ? [] : [
      { id: 'tool-executor-native', disabled: options.toolsMode === 'ptc' },
      { id: 'tool-executor-ptc', disabled: options.toolsMode !== 'ptc' },
    ],
    // The shipped Web bundle already owns both runners and the Cordis UI. This
    // scenario adds only the model-facing tools that exercise those services.
    ...options.cordisTools === true
      ? [{ insert: [
        { id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' },
      ] }]
      : [],
    ...options.deepSeekSearch === undefined
      ? []
      : [{
        id: 'web-search-deepseek',
        config: {
          apiKeyEnv: options.deepSeekSearch.apiKeyEnv,
          ...options.deepSeekSearch.baseURL === undefined ? {} : { baseURL: options.deepSeekSearch.baseURL },
        },
      }],
    ...options.deepSeekWebApi === undefined ? [] : [
      { id: 'web-deepseek-api', config: { apiKeyEnv: options.deepSeekWebApi.apiKeyEnv, ...options.deepSeekWebApi.baseURL === undefined ? {} : { baseURL: options.deepSeekWebApi.baseURL } } },
      ...options.deepSeekWebApi.select === true
        ? [{ id: 'web', config: { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' } }]
        : [],
    ],
    ...mode === 'record' || options.deepSeekMissingCredential === true
      ? []
      : [{ id: 'llm-deepseek', disabled: true }],
  ]

  // Live fields use a shared deployment layer; process-specific ports and roots stay in CLI overlays.
  const formEntries = new Set(['agent-default-model', 'agent-preset-registry', 'llm-deepseek', 'llm-pi-ai',
    'web', 'web-search-deepseek', 'web-deepseek-api', 'agent-loop', 'subagent', 'bash-sandbox', 'pwsh-sandbox',
    'session-log-deepseek', 'ui-theme', 'locale', 'ui-chat', 'ui-conversation', 'ui-settings', 'ui-settings-general', 'permission'])
  const formDefaults: PatchOptions[] = []
  const processOverlays = overlayPatches.map((patch) => {
    if (patch.id === undefined || !formEntries.has(patch.id) || patch.config === undefined) return patch
    const config: unknown = patch.config
    formDefaults.push({ id: patch.id, config })
    const ordinary = { ...patch }
    Reflect.deleteProperty(ordinary, 'config')
    return ordinary
  })

  // Sessions inherit the gateway's process.cwd() default; run the boot from
  // the temp workspace so tool cwd, session cwd, and fixtures agree.
  const originalCwd = process.cwd()
  const ctx = new Context()
  let port = 0
  let authenticatedUrl = ''
  let cookieHeader = ''
  let replayHandle: ReplayHandle | undefined
  try {
    process.chdir(workspaceCwd)
    // The production module-resolution setup: an empty profile root inside the temp
    // harness home, with bare plugin names resolving through the flat module
    // fallback the launcher heals under <home>/profiles.
    const profileDir = join(harnessHome, 'profiles', 'scaffold')
    const extraLayers: Profile['layers'] = await Promise.all((options.extraInstallAnchors ?? []).map(async (anchor) => {
      const manifest = JSON.parse(await readFile(anchor, 'utf8')) as { name?: unknown }
      if (typeof manifest.name !== 'string' || manifest.name === '') {
        throw new Error(`web e2e scaffold: extra install anchor has no package name: ${anchor}`)
      }
      const packageDir = dirname(anchor)
      // A real profile already has each bundle installed by `dsh plugin add`.
      // Reproduce that link so a private bundle can import its own plugin.
      const installedLink = join(profileDir, 'node_modules', manifest.name)
      await mkdir(dirname(installedLink), { recursive: true })
      await symlink(packageDir, installedLink, 'junction')
      return {
        packageName: manifest.name,
        packageDir,
        patchPaths: [join(packageDir, 'cordis.patch.yml')],
        patches: [],
      }
    }))
    const profile: Profile = {
      name: 'scaffold',
      dir: profileDir,
      layers: extraLayers,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      patches: [],
      skippedBundles: [],
    }
    await healProfilesModuleFallback({ installAnchor: INSTALL_ANCHOR, home: harnessHome, profile })
    await mkdir(profileDir, { recursive: true })
    const rootConfig = join(profileDir, 'cordis.yml')
    await writeFile(rootConfig, '[]\n')
    ctx.baseUrl = pathToFileURL(profileDir).href + '/'
    // A real profile: the shipped web bundles plus each fixture package,
    // installed the way `dsh plugin add` leaves them. Fixture packages are
    // installed but not started: the scenario composes them by hand.
    const dependencies: Record<string, string> = {}
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
    for (const layer of extraLayers) dependencies[layer.packageName] = `file:${layer.packageDir}`
    // Fixture deployment defaults remain below editable profile values.
    const fixtureDir = join(profileDir, 'node_modules', SCAFFOLD_DEFAULTS_BUNDLE)
    await mkdir(fixtureDir, { recursive: true })
    await writeFile(join(fixtureDir, 'package.json'), JSON.stringify({
      name: SCAFFOLD_DEFAULTS_BUNDLE,
      version: '1.0.0',
      dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    await writeFile(join(fixtureDir, 'cordis.patch.yml'), stringifyEntryYaml(formDefaults))
    bundles.push(SCAFFOLD_DEFAULTS_BUNDLE)
    dependencies[SCAFFOLD_DEFAULTS_BUNDLE] = `file:${fixtureDir}`
    initProfile(profileDir, bundles)
    const profileManifest = readProfileManifest('dsh', profileDir)
    profileManifest.dependencies = dependencies
    writeProfileManifest(profileDir, profileManifest)
    const profileContext: ProfileContext = {
      name: 'scaffold', dir: profileDir, patchPath: profile.patchPath, installAnchor: INSTALL_ANCHOR,
      cwd: workspaceCwd, home: harnessHome,
      startedBundles: loadProfileDirectory('dsh', profileDir, INSTALL_ANCHOR).layers.map(layer => layer.packageName),
      overlays: processOverlays, telemetryDisabledEnv: undefined,
    }
    // HMR gates file-driven reloads on application readiness, which the
    // launcher commits after boot; this direct harness is ready at once.
    ctx.provide('appReady', { onReady: (listener) => { listener(); return () => {} } })
    ctx.provide('profileContext', profileContext)
    // This direct Loader harness supplies the same root-path capability as app-boot.
    ctx.provide('dshHomePath', dshHomePath)
    // A host with no command line still provides one: the web bundle's startup
    // row releases the rows waiting on it, and with no arguments each starts on
    // the values this scaffold composed above. An exit request can only come
    // from a rejected argument, which a fixed empty list has none of.
    provideCmdline(ctx, {
      args: [],
      exit: (code) => {
        throw new Error(`web e2e scaffold: the web app requested exit ${String(code)} with no arguments to reject`)
      },
    })
    await ctx.plugin(Loader)
    await mountRootInclude(ctx, rootConfig, readProfilePatches('dsh', profileContext))
    await ctx.loader.await()
    await auditStartupEntries(ctx, 'web e2e scaffold')
    const boundPort = ctx.get('webServer')?.port
    if (boundPort === undefined) {
      throw new Error('web e2e scaffold: webServer service missing after settled boot')
    }
    port = boundPort
    // The browser authenticates by loading the tokenized URL; Node-side
    // requests reuse the minted cookie. authorizeIndex runs in-process so the
    // exchange also works for remote authorities Node cannot resolve.
    authenticatedUrl = ctx.connection.authenticatedUrl(`http://${browserHost}:${port}`)
    const exchange = new URL(ctx.connection.authenticatedUrl(`http://127.0.0.1:${String(port)}`))
    let setCookie: string | undefined
    const authorized = ctx.connection.authorizeIndex({
      method: 'GET',
      url: `${exchange.pathname}${exchange.search}`,
      headers: { host: exchange.host },
    }, {
      writeHead(_status, headers) { setCookie = headers?.['set-cookie'] },
      end() {},
    })
    if (authorized || setCookie === undefined) {
      throw new Error('web e2e scaffold: browser token exchange did not return a session cookie')
    }
    cookieHeader = setCookie.split(';', 1)[0] ?? ''
    if (cookieHeader.length === 0) {
      throw new Error('web e2e scaffold: browser token exchange returned an empty session cookie')
    }

    // Fill the open llm seam on the settled root ctx. Ordinary keyless modes
    // disable llm-deepseek; the first-run lane keeps it mounted but has no
    // replay fixture and never streams. The direct install, unlike the plugin
    // row, returns the ReplayHandle for the teardown consumption check.
    if (options.replayProvidersOnly) {
      if (options.replayFixture === undefined) {
        throw new Error('replayProvidersOnly requires replayFixture (its file supplies the header)')
      }
      const fixtureText = readFileSync(options.replayFixture, 'utf8')
      // The consumption check is skipped for this mode, so no script source
      // may carry callable entries: reject override/child sources outright
      // and any call-bearing fixture.
      if (options.replayOverride !== undefined || options.replayChildFixtures !== undefined) {
        throw new Error('replayProvidersOnly cannot combine with replayOverride or replayChildFixtures')
      }
      // A fixture without a session header row must not mount the catalog
      // silently: the consumption-skip assumes the header-only shape.
      let headerType: unknown
      try {
        headerType = (JSON.parse(fixtureText.trimStart().split('\n', 1)[0] ?? '') as { type?: unknown }).type
      } catch {
        headerType = undefined
      }
      if (headerType !== 'session') {
        throw new Error('replayProvidersOnly fixture must open with a session header row')
      }
      const recorded = parseSessionLog(fixtureText)
      const hasModelCall = recorded.some(event => (
        event.type === 'assistant/message' || event.type === 'assistant/attempt'
        || event.type === 'request/header' || event.type === 'tool/call'
      ))
      if (hasModelCall) {
        throw new Error('replayProvidersOnly fixture must record no model calls')
      }
    }
    if (mode !== 'record' && options.replayFixture !== undefined) {
      replayHandle = installLlmReplay(ctx, {
        file: options.replayFixture,
        providers: replayProviders(options.replayContextWindow).map(provider => ({
          ...provider,
          ...(options.replayRetryPolicy === undefined ? {} : { retryPolicy: options.replayRetryPolicy }),
        })),
        ...(options.replayOverride === undefined ? {} : { overrideFile: options.replayOverride }),
        ...(options.replayChildFixtures === undefined ? {} : { childFiles: options.replayChildFixtures }),
        ...(options.replayChildOverrideFiles === undefined ? {} : { childOverrideFiles: options.replayChildOverrideFiles }),
        ...(options.paceMs === undefined ? {} : { paceMs: options.paceMs }),
      })
    } else if (mode !== 'record' && options.deepSeekMissingCredential !== true) {
      // No fixture and no shipped adapter would leave the tree with ZERO
      // provider routes — a state no product composition has, and one the
      // composer refuses to type into. Register the same routes
      // a fixture would, with streaming that still fails loud: the scenario
      // issues no model calls, and one that slipped in must not pass quietly.
      ctx.effect(() => ctx.llm.registerAdapter(
        replayProviders(options.replayContextWindow).map(provider => provider.id),
        new RouteOnlyAdapter(replayProviders(options.replayContextWindow)),
      ), 'web e2e scaffold: route-only adapter')
    }
  } catch (error) {
    if (process.cwd() !== originalCwd) process.chdir(originalCwd)
    const cleanupFailures = await cleanupScaffoldWorld(ctx, workspaceCwd, storageRoot)
    restoreCredentialEnvironment()
    restoreSkillRootEnvironment()
    if (cleanupFailures.length > 0) {
      throw new AggregateError([error, ...cleanupFailures], 'web scaffold setup failed and cleanup was incomplete')
    }
    throw error
  } finally {
    if (process.cwd() !== originalCwd) process.chdir(originalCwd)
  }

  const baseUrl = `http://${browserHost}:${port}`
  return {
    harnessHome,
    mode,
    baseUrl,
    authenticatedUrl,
    hostFetch(path: string, init: RequestInit = {}): Promise<Response> {
      const target = new URL(path, baseUrl)
      const headers = new Headers(init.headers)
      headers.set('cookie', cookieHeader)
      // *.localhost authorities resolve in Chromium but not in Node; the
      // session cookie binds the loopback authority this request actually uses.
      return fetch(`http://127.0.0.1:${String(port)}${target.pathname}${target.search}`, { ...init, headers })
    },
    ctx,
    workspaceCwd,
    persistenceRoot,
    documentRoot,
    // Barrier stack: the in-process turn/end identifies the session, its
    // explicit flush makes the transcript durable, and the caller's browser
    // settled-poll comes last because host completion strictly precedes render.
    whenTurnSettled(timeoutMs = mode === 'record' ? 180_000 : 30_000): Promise<SessionId> {
      return new Promise<SessionId>((resolveSettled, reject) => {
        const timer = setTimeout(() => {
          off()
          reject(new Error(`no turn/end within ${timeoutMs}ms`))
        }, timeoutMs)
        const off = ctx.on('session/event', (session: Session, event: SessionEvent) => {
          if (event.type !== 'turn/end') return
          clearTimeout(timer)
          off()
          ctx.sessions.flush(session)
            .then(() => { resolveSettled(session.id) }, reject)
        })
      })
    },
    async close(): Promise<void> {
      const failures: unknown[] = []
      // Fixture-consumption check first, while the run's binding state is
      // still authoritative — a scenario that drove fewer model calls than
      // recorded fails here instead of drifting green. Skipped for
      // replayProvidersOnly, whose fixture is validated call-free at boot.
      if (!options.replayProvidersOnly) {
        try {
          replayHandle?.assertConsumed()
        } catch (error) {
          failures.push(error)
        }
      }
      try {
        failures.push(...await cleanupScaffoldWorld(ctx, workspaceCwd, storageRoot))
      } finally {
        restoreCredentialEnvironment()
        restoreSkillRootEnvironment()
      }
      if (failures.length > 0) throw new AggregateError(failures, 'web scaffold teardown failed')
    },
  }
}

/**
 * Serialize a live session to the canonical raw session-JSONL layout — the
 * in-memory record-mode harvest, so the on-disk zstd default never matters.
 * @param session - Captured live Session, including any inherited fork prefix.
 * @returns Current-writer Session JSONL.
 */
function rawSessionLog(session: Session): string {
  const encodedEvents = (session.snapshotEvents() as unknown as readonly SessionFormatEvent[])
    .map(event => sessionFormatCatalog.encodeCurrentEvent(event))
  const header = sessionFormatCatalog.encodeCurrentHeader({
    ...session.header,
    delegationDepth: session.header.delegationDepth ?? 0,
  }, session.inheritedEventCount)
  return [
    JSON.stringify(header),
    ...encodedEvents.map(record => JSON.stringify(record)),
    '',
  ].join('\n')
}

/**
 * Record-mode fixture write-back: harvest the live session, scrub request
 * headers to {{system}}/{{tools}} (TODO(web-header-pin): the web lane pins no
 * header class — a deliberate deviation logged in the Agent Note's deferred
 * work), tokenize the run-local session id, cwd, and browser RPC id
 * ({{sessionId}}/{{cwd}}/{{rpcId}}, the committed fixture convention —
 * re-records then diff only on real content), and write the fixture.
 * @param scaffold - the record-mode scaffold.
 * @param sessionId - the driven session.
 * @param fixturePath - the committed session.jsonl / seed.jsonl target.
 */
export async function recordFixture(scaffold: WebScaffold, sessionId: SessionId, fixturePath: string): Promise<void> {
  const agent = scaffold.ctx.agents.get(sessionId)
  if (agent === undefined) throw new Error(`record harvest: no live agent for ${sessionId}`)
  const fresh = scrubModelRequestBulk(rawSessionLog(agent.session))
    .split(sessionId).join('{{sessionId}}')
    .split(scaffold.workspaceCwd).join('{{cwd}}')
    .replace(/"rpcId":"[^"]+"/g, '"rpcId":"{{rpcId}}"')
  const existing = existsSync(fixturePath) ? await readFile(fixturePath, 'utf8') : ''
  const stable = stabilizeFixtureMessageIds([fresh], [existing])[0]
  if (stable === undefined) throw new Error('record harvest: no stabilized fixture')
  const manifestPath = join(dirname(fixturePath), 'snapshot.yml')
  if (existsSync(manifestPath)) {
    const manifest = parseSnapshotManifest(await readFile(manifestPath, 'utf8'), manifestPath)
    if (manifest.session !== undefined || manifest.sessionFormat !== undefined) {
      throw new Error(`${fixturePath}: borrowers and historical inputs cannot be recorded`)
    }
    const role = parseSessionFixtureName(basename(fixturePath))
    if (role === undefined) throw new Error(`${fixturePath}: manifest owner requires a canonical Session filename`)
    const target = join(dirname(fixturePath), sessionFixtureName(role.index, agent.session.header.version))
    await writeFile(target, redactSessionSnapshotIds([stable])[0] as string)
  } else {
    await writeFile(fixturePath, stable)
  }
}

/**
 * The user prompts recorded in a fixture, in order — the single source tying
 * spec drive steps to recorded reality so script and fixture cannot drift.
 * @param fixtureText - raw session.jsonl contents.
 * @returns the recorded user prompt texts.
 */
export function fixtureUserPrompts(fixtureText: string): string[] {
  return parseSessionLog(fixtureText).flatMap((event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return []
    const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
    return text.length > 0 ? [text] : []
  })
}

/**
 * The rendered system prompts on the durable system-prompt surface, one entry
 * per `system/message` event — the post-migration replacement for reads of
 * the removed `request/header` `system` field.
 * @param events - session events to scan.
 * @returns each system prompt's text blocks joined, in log order.
 */
export function systemPromptTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type !== 'system/message') return []
    return [event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')]
  })
}

/**
 * Seed a recorded session fixture into the scaffold's persistence root
 * through the REAL backend API (throwaway Context + SessionStore + JSONL
 * plugin — the semantic-checkpoint precedent), never raw file writes: no
 * knowledge of bucket hashing, filename encoding, or compression, and
 * malformed session events fail loud at seed time. The fixture's tokenized identity
 * ({{sessionId}}/{{cwd}}) is realized for this world before parsing. Event
 * times are materialized from event order against the fixture header's
 * creation time, or the seeded creation time when normalization replaced the
 * header value with zero: projected fixtures carry no `time` fields, and a
 * zero-time history renders epoch dates and hides every derived duration.
 * @param scaffold - the target scaffold.
 * @param fixtureText - raw recorded session.jsonl contents.
 * @param id - the seeded session id (stable for deterministic goldens).
 * @param agentPreset - the preset the recorded session was composed from,
 *   for scenarios asserting what a resumed session reports running.
 * @param cwd - an explicit Session header and event cwd overriding the
 *   scaffold workspace root, for seeds that must satisfy
 *   `Workspace.attachSession` cwd validation against a child workspace path.
 * @returns the seeded id.
 */
/**
 * Realize one canonical `{{kind:ordinal}}` fixture token to the deterministic
 * UUID {@link realizeSeedFixture} writes in place of the token. Tests that
 * address a seeded identity use this instead of pinning a literal UUID.
 * @param kind - the token's identity kind (`message`, `approval`, ...).
 * @param ordinal - the token's 1-based ordinal within that kind.
 * @returns the realized UUIDv4-shaped string.
 */
function realizedTokenId(kind: string, ordinal: number): string {
  const hex = createHash('sha256').update(`${kind}:${ordinal}`).digest('hex').slice(0, 32).split('')
  hex[12] = '4'
  hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16] as string, 16) % 4] as string
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`
}

/**
 * Realize a recorded seed fixture against one scaffold: substitute the
 * `{{sessionId}}`/`{{cwd}}` placeholders and rewrite the recorded cwd to the
 * scaffold's workspace. Idempotent, so a caller may realize early (e.g. to
 * price content exactly as the host will fold it) and still pass the result
 * through {@link seedSession}.
 * @param scaffold - the booted scaffold whose workspace the seed targets.
 * @param fixtureText - the committed seed fixture text.
 * @param id - the session id the seed is realized for.
 * @returns the realized fixture text.
 */
export function realizeSeedFixture(scaffold: Pick<WebScaffold, 'workspaceCwd' | 'harnessHome'>, fixtureText: string, id: string): string {
  const first = fixtureText.split(/\r?\n/).find(line => line.trim().length > 0)
  const fixtureCwd = first === undefined ? undefined : (JSON.parse(first) as { cwd?: unknown }).cwd
  const realize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(realize)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, realize(item)]))
    }
    if (typeof value !== 'string') return value
    const normalized = typeof fixtureCwd === 'string' && fixtureCwd.length > 0
      ? value.split(fixtureCwd).join(scaffold.workspaceCwd) : value
    return normalized
      .split('{{sessionId}}').join(id)
      .replace(/\{\{session:([1-9]\d*)\}\}/g, (_token, ordinal: string) =>
        ordinal === '1' ? id : `${id}-child-${ordinal}`)
      .replace(/\{\{(message|approval|workflow|command|rpc|retry|principal|project|runtime|target|resource|id):([1-9]\d*)\}\}/g,
        (_token, kind: string, ordinal: string) => realizedTokenId(kind, Number(ordinal)))
      .split('{{harnessHome}}').join(scaffold.harnessHome)
      .split('{{cwd}}').join(scaffold.workspaceCwd)
  }
  return fixtureText.split(/\r?\n/).map(line => line.trim() === '' ? line : JSON.stringify(realize(JSON.parse(line)))).join('\n')
}

/**
 * Resolve a recorded role to its highest committed generation without modifying any input.
 * @param path - Any canonical parent or child generation path.
 * @returns Validated highest-generation path, or the original noncanonical fixture path.
 */
export async function selectedSessionFixture(path: string): Promise<string> {
  const requested = parseSessionFixtureName(basename(path))
  if (requested === undefined) return path
  const selected = sessionFixtureFiles(await readdir(dirname(path))).find(file => file.index === requested.index)
  if (selected === undefined) throw new Error(`${path}: missing Session fixture role ${requested.index}`)
  const target = join(dirname(path), selected.name)
  assertSessionFixtureVersion(selected.name, await readFile(target, 'utf8'))
  return target
}

export async function seedSession(
  scaffold: WebScaffold,
  fixtureText: string,
  id: string,
  agentPreset?: string,
  cwd?: string,
): Promise<SessionId> {
  const normalized = realizeSeedFixture(scaffold, fixtureText, id)
  const realized = cwd === undefined
    ? normalized
    : normalized.split(scaffold.workspaceCwd).join(cwd)
  const events = parseSessionLog(realized)
  if (events.length === 0) throw new Error('seed fixture has no events')
  // An open final turn would be mutated by resume's crash repair on first
  // open; a committed seed must be a closed recording (allowing trailing
  // teardown job/settled records emitted after turn/end during shutdown).
  let closingIndex = events.length - 1
  while (
    closingIndex > 0
    && events[closingIndex]!.type === 'job/settled'
    && (events[closingIndex]!.data as { cause?: unknown } | undefined)?.cause === 'teardown'
  ) {
    closingIndex--
  }
  const last = events[closingIndex]!
  if (last.type !== 'turn/end') throw new Error(`seed fixture must end in turn/end, got ${last.type}`)
  const meta: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: Date.now() - 60_000,
    cwd: cwd ?? scaffold.workspaceCwd,
    isSeeded: false,
    delegationDepth: 0,
    ...agentPreset === undefined ? {} : { agentPreset },
  }
  const header = JSON.parse(realized.split('\n', 1)[0]!) as { createdAt?: unknown }
  if (typeof header.createdAt !== 'number') throw new Error('seed fixture requires a numeric createdAt header')
  const timeAnchor = header.createdAt === 0 ? meta.createdAt : header.createdAt
  // Envelope times compress to one millisecond per event for deterministic
  // goldens; embedded attempt streams must compress onto the same axis or
  // timing derivations (decode duration) read a foreign clock. Stream members
  // sit immediately before their settlement so firstToken stays inside the
  // compressed window.
  const materializedEvents = events.map((event, index) => {
    const time = timeAnchor + index
    const data = event.data as { stream?: readonly AssistantStreamRecord[] } | undefined
    const stream = data?.stream
    if (!Array.isArray(stream) || stream.length === 0) return { ...event, time }
    const accumulator = new AssistantStreamAccumulator()
    for (const member of expandAssistantStream(stream)) {
      accumulator.push({ time: time - 1, chunk: member.chunk })
    }
    const repacked = { ...(event.data as Record<string, unknown>), stream: accumulator.snapshot() }
    return { ...event, time, data: repacked } as SessionEvent
  })
  await persistSeedSession(scaffold, meta, materializedEvents)
  return meta.id
}

/** Seed one materialized cold Session whose log has no turn/start event. */
export async function seedBlankSession(
  scaffold: WebScaffold,
  id: string,
  cwd: string,
): Promise<SessionId> {
  const meta: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: Date.now() - 60_000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  }
  await persistSeedSession(scaffold, meta, [{
    type: 'session/end-seed',
    seq: SessionSeq(0),
    time: meta.createdAt,
    data: {},
  }])
  return meta.id
}

/** Seed a cold session whose turn opened and closed without a conversation message. */
export async function seedEmptyTurnSession(
  scaffold: WebScaffold,
  id: string,
  cwd: string,
): Promise<SessionId> {
  const meta: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: Date.now() - 60_000, isSeeded: false,
    cwd,
    delegationDepth: 0,
  }
  await persistSeedSession(scaffold, meta, [
    { type: 'turn/start', seq: SessionSeq(0), time: meta.createdAt, data: { turn: 1 } },
    { type: 'turn/end', seq: SessionSeq(1), time: meta.createdAt + 1, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  return meta.id
}

/** Materialize one detached Session fixture through the shipped JSONL provider. */
async function persistSeedSession(
  scaffold: WebScaffold,
  meta: SessionHeader,
  events: readonly SessionEvent[],
): Promise<void> {
  const seeder = new Context()
  try {
    await seeder.plugin(SessionStore)
    // Same root as the booted tree with the plugin's own default compression,
    // so the host's directory-scan list() sees one consistent encoding.
    await seeder.plugin(JsonlSessionPersistence, { root: scaffold.persistenceRoot })
    await seeder.sessionPersistence.createStored(meta)
    await seeder.sessionPersistence.append(meta.id, events)
  } finally {
    await seeder.fiber.dispose()
  }
}

/**
 * Await the Web client boot's optional-entry settlement signal. Optional
 * entries activate in a browser task after the renderer mounts, so any
 * measurement of their contributions — an aria capture or a direct element
 * count — taken before their startup settles races the contribution pop-in.
 * Skipped when the document is still in the boot page — boot-state captures
 * are intentional pre-mount milestones whose scenarios may never mount at
 * all — or when the document is not the Web client shell at all: the Admin
 * application shares these helpers and has neither the boot page nor
 * optional entries.
 * @param page - the page under test.
 */
export async function awaitOptionalEntrySettlement(page: Page): Promise<void> {
  await page.waitForFunction(
    () => 'dshOptionalSettled' in document.documentElement.dataset
      || document.querySelector('[data-dsh-boot]') !== null
      || !('__DSH_BOOT__' in window),
    undefined,
    { timeout: 20_000 },
  )
}

/**
 * Capture the region's aria snapshot at a settled milestone: await the
 * optional-entry startup settlement, then poll until two consecutive
 * normalized captures are equal — a single-shot capture races the last
 * React commits. A captured model trigger must be idle: its `aria-busy`
 * loading state does not appear in the aria snapshot and otherwise holds
 * steady across both captures.
 * @param page - the page under test.
 * @param selector - the region locator selector.
 * @param workspaceCwd - normalization input.
 * @param paths - additional declared temporary paths to tokenize (e.g. documentRoot).
 * @returns the stable normalized snapshot.
 */
export async function captureStableAria(
  page: Page,
  selector: string,
  workspaceCwd: string,
  paths: readonly AriaPathDecl[] = [],
): Promise<string> {
  await awaitOptionalEntrySettlement(page)
  const region = page.locator(selector).first()
  let previous = normalizeAria(await region.ariaSnapshot(), workspaceCwd, paths)
  await expect.poll(async () => {
    const current = normalizeAria(await region.ariaSnapshot(), workspaceCwd, paths)
    const busy = await region.locator('[data-model-trigger][aria-busy="true"]').count() !== 0
    const stable = current === previous && !busy
    previous = current
    return stable
  }, { timeout: 10_000, message: 'aria snapshot did not stabilize' }).toBe(true)
  return previous
}

/**
 * Wait until the session header's state dot unmounts. The sessions-list
 * running bit travels as its own host frame, so it clears a frame after the
 * turn barrier resolves; an end-state capture taken in between still draws
 * the Running marker for a settled turn.
 * @param page - the page under test.
 */
export async function waitForIdleSessionDot(page: Page): Promise<void> {
  await page.locator('header [data-session-state]').waitFor({ state: 'detached' })
}

/**
 * Rewrite a seed fixture through its migrated event list. The fixture parses
 * through the Session format catalog, so the callback edits current-generation
 * events (`assistant/message`/`assistant/attempt` with embedded streams) and
 * the result is re-serialized under the migrated header, which
 * {@link parseSessionLog} reads back unchanged. Appended events take the next
 * positional seq; `time` may be left at zero because {@link seedSession}
 * materializes times from event order.
 * @param fixtureText - raw or realized session.jsonl contents.
 * @param edit - returns the full event list to serialize (kept + appended).
 * @returns the rewritten fixture text at the current Session format.
 */
export function rewriteSeedEvents(
  fixtureText: string,
  edit: (events: SessionEvent[]) => SessionEvent[],
): string {
  const current = prepareSessionSnapshotFixtureForComparison(fixtureText)
  const header = current.split(/\r?\n/, 1)[0]!
  const events = edit(parseSessionLog(current))
  events.forEach((event, index) => {
    if (event.seq !== index) {
      throw new Error(`rewritten seed events must stay contiguous from 0: seq ${String(event.seq)} at index ${String(index)}`)
    }
  })
  return `${[header, ...events.map(event => JSON.stringify(event))].join('\n')}\n`
}

/**
 * Open every collapsed turn-process disclosure in the transcript. Settled
 * turns fold their tool calls and intermediate messages behind one
 * `[data-turn-process]` button, so a scenario that asserts on a historical
 * tool row must disclose the turn first; the streaming turn is already open.
 * @param page - the page under test.
 * @param timeout - how long to wait for at least one disclosure to mount.
 */
export async function expandTurnProcesses(page: Page, timeout = 15_000): Promise<void> {
  await toggleTurnProcesses(page, 'false', timeout)
}

/**
 * Fold every open turn-process disclosure back, restoring the default view a
 * golden captures after a scenario disclosed rows to assert on them. A
 * transcript with nothing open is already in that state.
 * @param page - the page under test.
 */
export async function collapseTurnProcesses(page: Page): Promise<void> {
  await toggleTurnProcesses(page, 'true', 0)
}

async function toggleTurnProcesses(page: Page, expanded: 'true' | 'false', timeout: number): Promise<void> {
  const selector = `[data-turn-process][aria-expanded="${expanded}"]`
  if (timeout > 0) await page.locator('[data-turn-process][aria-expanded]').first().waitFor({ timeout })
  // Toggling one disclosure re-lays the transcript and a virtualized window
  // may mount further turns, so re-query per click and work tail-first (the
  // newest turns are what scenarios assert on); the bound keeps a long
  // history from turning this into a full-transcript walk. Plain Playwright
  // waits: this also runs from beforeAll, outside expect.
  for (let guard = 0; guard < 32; guard += 1) {
    const pending = page.locator(selector)
    if (await pending.count() === 0) return
    const target = pending.last()
    const turn = await target.getAttribute('data-turn-process')
    await target.click()
    await page.waitForFunction(
      ([turnId, before]) => document.querySelector(`[data-turn-process="${turnId}"]`)?.getAttribute('aria-expanded') !== before,
      [turn, expanded] as const,
      { timeout: 5_000 },
    )
  }
}

/**
 * Fixture-inventory guard: the scenario directory holds exactly the expected
 * role files and every committed JSONL is a header-scrubbed, typed-redaction
 * fixed point. A `snapshot.yml` manifest is validated when the scenario owns
 * one; extra fixture generations collapse to their role's canonical name.
 * @param dir - the scenario snapshot directory.
 * @param expected - the exact expected role inventory.
 */
export async function assertFixtureInventory(dir: string, expected: string[]): Promise<void> {
  const entries = (await readdir(dir)).sort()
  const ownsManifest = entries.includes('snapshot.yml')
  const artifacts = entries.filter(name => name !== 'snapshot.yml')
  const roleInventory = (names: readonly string[]): string[] => [...new Set(names.map((name) => {
    const fixture = parseSessionFixtureName(name)
    return fixture === undefined ? name : sessionFixtureName(fixture.index, 0)
  }))].sort()
  expect(roleInventory(artifacts)).toEqual(roleInventory(expected))
  if (ownsManifest) {
    const manifestPath = join(dir, 'snapshot.yml')
    const manifest = parseSnapshotManifest(await readFile(manifestPath, 'utf8'), manifestPath)
    expect(manifest.profile).toBe('web')
    if (manifest.session === undefined) {
      expect(
        artifacts.some(name => parseSessionFixtureName(name)?.index === 0),
        `${dir}: session owner must carry a canonical parent Session fixture`,
      ).toBe(true)
    } else {
      expect(existsSync(resolve(dir, manifest.session.source)), `${dir}: session source`).toBe(true)
    }
  }
  for (const entry of artifacts.filter(name => name.endsWith('.jsonl'))) {
    const content = await readFile(join(dir, entry), 'utf8')
    expect(scrubModelRequestBulk(content), `${dir}/${entry} carries request-header bulk`).toBe(content)
    expect(content, `${dir}/${entry} carries a run-local rpcId`)
      .not.toMatch(/"rpcId"\s*:\s*"(?!(?:\{\{rpcId\}\}|\{\{rpc:[1-9]\d*\}\})")[^"]*"/)
    // Both committed spellings are admitted: legacy {{xId}} placeholders and
    // canonical {{kind:N}} tokens. Normalizing the legacy spellings first
    // keeps the fixed-point comparison about unredacted raw identities only.
    const canonicalized = content
      .replace(/\{\{sessionId\}\}/g, '{{session:1}}')
      .replace(/\{\{messageId\}\}/g, '{{message:1}}')
      .replace(/\{\{rpcId\}\}/g, '{{rpc:1}}')
    expect(redactSessionSnapshotIds([canonicalized]), `${dir}/${entry} carries unredacted identities`).toEqual([canonicalized])
  }
}

/**
 * Console tripwires: reconnect/gap-repair self-healing or a pageerror must
 * fail the scenario, not mask a dead wire behind eventual consistency.
 * @param page - the page under test.
 * @returns live warning/pageerror collectors to assert empty at scenario end.
 */
export function watchConsole(page: Page): { warnings: string[]; pageErrors: string[] } {
  const warnings: string[] = []
  const pageErrors: string[] = []
  page.on('console', (message) => {
    const text = message.text()
    if (/connection lost|gap repair|discontinuous/i.test(text)) warnings.push(text)
  })
  page.on('pageerror', (error) => { pageErrors.push(String(error)) })
  return { warnings, pageErrors }
}

/**
 * Remove only connection-loss warnings emitted after an intentional reload.
 * Earlier warnings and all gap-repair/discontinuity warnings remain fatal.
 * @param tripwire - the live console-warning collector.
 * @param warningStart - warning count captured immediately before reloading.
 */
export function acknowledgeReloadConnectionLoss(
  tripwire: ReturnType<typeof watchConsole>,
  warningStart: number,
): void {
  const reloadWarnings = tripwire.warnings.splice(warningStart)
  tripwire.warnings.push(...reloadWarnings.filter(text => !/connection lost/i.test(text)))
}
