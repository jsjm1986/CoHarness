/** Shared source measurement and platform exclusions for Vitest and repository gates. */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { resolvePwshPath } from '../packages/shell/pwsh-local/src/resolve.ts'
import { coverageBaselineFiles } from './coverage-baseline.ts'
import { COVERAGE_LINT_PROBE, pureTypeCoverageSources, type CoverageSelection } from './coverage-selection.ts'

/** Coverage selection plus the platform's unit-test exclusions. */
export interface CoveragePolicy extends CoverageSelection {
  readonly excludedTests: readonly string[]
}

/**
 * Resolve the same source policy for full, partitioned and changed-source runs.
 * Importable runtime modules are eligible under any filename. The repository
 * scan excludes type-only sources by syntax and compiler output.
 * @param platform - operating system whose source is measured.
 * @param pwshAvailable - whether the real PowerShell probe succeeded.
 * @returns coverage and test exclusions for that environment.
 */
export function resolveCoveragePolicy(platform: NodeJS.Platform, pwshAvailable: boolean): CoveragePolicy {
  const windowsUnsupportedPackages = platform === 'win32'
    ? [
      // Bash-requiring suites (a real POSIX shell is unavailable on Windows).
      // The pwsh-requiring suites (pwsh-local, tool-pwsh) deliberately stay
      // INCLUDED: PowerShell ships with Windows, so they run natively here.
      // This explicit list (not a 'packages/shell/*' glob) keeps
      // packages/shell/shell — the Service Definition package — running on Windows.
      'packages/shell/bash-local',
      'packages/shell/bash-sandbox',
      'packages/shell/tool-bash',
      'packages/hooks/*',
      'packages/terminal/terminal-bash',
      'packages/experimental/ptc-runtime-python',
      'packages/sandbox/sandbox-local',
      // OpenSSH multiplexing and Unix-socket helper streams require POSIX endpoints.
      'packages/ssh/*',
    ]
    : []

  const windowsUnsupportedTests = platform === 'win32'
    ? [
      ...windowsUnsupportedPackages.map(path => `${path}/tests/**/*.spec.ts`),
      'packages/subprocess/subprocess/tests/**/*.spec.ts',
      'packages/subprocess/subprocess-local/tests/local.spec.ts',
      'packages/subprocess/subprocess-local/tests/process-inspector.spec.ts',
      'packages/subprocess/subprocess-local/tests/spawn.spec.ts',
      'packages/subprocess/subprocess-local/tests/terminal.spec.ts',
    ]
    : []

  const windowsUnsupportedCoveragePackages = platform === 'win32'
    ? [...windowsUnsupportedPackages, 'packages/subprocess/*']
    : []

  // Windows-only packages: their sources execute exclusively on win32 (koffi
  // loads Win32 libraries), so the Linux coverage lane can never cover them.
  // The Windows dev/CI lane exercises them through the probe/runner suites; the
  // per-file 100% gate must not fail on their Linux-uncovered paths.
  const windowsOnlyCoverageExclusions = platform !== 'win32'
    ? [
      'packages/sandbox/sandbox-windows-acl/src/**/*.ts',
      // The koffi-backed Win32 table (Toolhelp32/GetProcessTimes/taskkill)
      // executes only on win32; its decision logic is unit-pinned on every
      // host through the injected-internals suites.
      'packages/subprocess/subprocess-local/src/windows-inspector.ts',
    ]
    : []

  // The confinement runner entry executes exclusively as a spawned child
  // process (the sandbox seam's argv-prefix wrapper): its module-level main()
  // would run the confinement in-process if imported, and vitest's v8 coverage
  // never measures child processes. Its behavior is pinned end-to-end by
  // tests/runner.spec.ts, which spawns the real entry through tsx.
  const windowsRunnerCoverageExclusions = platform === 'win32'
    ? ['packages/sandbox/sandbox-windows-acl/src/runner.ts']
    : []

  // Linux-only sources: the libc execve binding is exercised through mocked
  // lazy-require suites that skip off Linux (linux-execve.spec.ts gates on
  // process.platform), so non-Linux coverage lanes can never cover them.
  const linuxOnlyCoverageExclusions = platform !== 'linux'
    ? ['packages/subprocess/subprocess-local/src/linux-execve.ts']
    : []

  // POSIX execution world: the remote-target recorder speaks POSIX shell on
  // the execution side, and its suites gate on process.platform, so the
  // Windows coverage lane can never cover the source.
  const posixCoverageExclusions = platform === 'win32'
    ? [
      'packages/deliverables/workspace-changes/src/execution.ts',
      // The POSIX pinned-directory impl keeps parent grants through fd
      // identity; its entire suite skips on win32, where the CreateFileW
      // twin in pinned-directory-win32.ts owns the same contract.
      'packages/host/directory-picker-browse/src/pinned-directory.ts',
      // Directory-handle fsync, symlink refusal, and read-failure paths are
      // POSIX semantics covered by suites that skip on win32; the residue
      // stays measured on Linux and macOS.
      'packages/deliverables/workspace-changes/src/recorder.ts',
      'packages/deliverables/workspace-changes/src/review-store.ts',
      'packages/subagent/subagent-codex/src/member.ts',
      'packages/subagent/subagent-codex/src/rollout.ts',
      'packages/util/managed-data/src/index.ts',
      // The gh runner's only suite (gh.spec.ts) skips entirely on win32; its
      // scripted stand-in requires a POSIX shell.
      'packages/experimental/forge-github/src/gh.ts',
      // The glab runner's suite (glab.spec.ts) skips on win32 for the same reason.
      'packages/experimental/forge-gitlab/src/glab.ts',
      // The shared screenshot process is reached through a Unix socket in an
      // owner-only /tmp directory; its suite (shared-native.spec.ts) skips on win32.
      'packages/experimental/cua-window/src/shared-native.ts',
    ]
    : []

  // Debt the POSIX lanes reported on sources the Windows lane already covers
  // at the bar: their only measured residue is the spill-failure and
  // spill-path render paths the win32 suites exercise. The platform-agnostic
  // baseline would hide their Windows measurement, so the debt is recorded
  // here — shrink by covering the paths on POSIX and deleting the line.
  const windowsCoveredDebtExclusions = platform !== 'win32'
    ? [
      'packages/shell/tool-bash/src/render.ts',
    ]
    : []

  // Debt the Windows lane reported on sources the POSIX lanes already cover
  // at the bar: the measured residue is POSIX permission, file-type, and
  // syscall-flag semantics the platform cannot execute, plus Windows-native
  // cleanup-injection paths whose suites only run on win32. The
  // platform-agnostic baseline would hide their POSIX measurement, so the
  // debt is recorded here - shrink by covering the paths on win32 through
  // platform-shimmed suites and deleting the line.
  const posixCoveredDebtExclusions = platform === 'win32'
    ? [
      'packages/attachment/userdoc-local/src/identity-storage.ts',
      'packages/credentials/credentials-local/src/index.ts',
      'packages/fs/fs-local/src/fsio.ts',
      'packages/host/apiproxy/src/desktop-file.ts',
      'packages/host/apiproxy/src/workspace-files.ts',
      'packages/sandbox/sandbox-windows-acl/src/grant.ts',
      'packages/sandbox/sandbox-windows-acl/src/index.ts',
      'packages/util/http-proxy/src/install.ts',
    ]
    : []

  // pwsh-local's run/start/lifecycle suites self-skip without a real pwsh
  // (executor.spec.ts hasPwsh), leaving this file
  // far below per-file 100% on pwsh-less hosts; the exemption keeps those hosts
  // green while CI runners ship pwsh and still enforce the full bar. The probe
  // runs the suites' own resolution (the dependency-free resolve.ts module),
  // so the exemption is active exactly when the suites skip — a mismatched
  // narrower probe could exempt the file on hosts whose suites actually run.
  const pwshCoverageExclusions = pwshAvailable
    ? []
    : [
      'packages/shell/pwsh-local/src/index.ts',
      'packages/shell/pwsh-sandbox/src/**/*.ts',
    ]

  return {
    include: ['packages/*/*/src/**/*.{ts,tsx}'],
    exclude: [
      // These entries boot a stdio application or a standalone server on import.
      // The stdio startup and mock-server CLI tests launch them in child processes.
      'packages/examples/acp-demo/src/bin.ts',
      'packages/examples/jsonrpc-demo/src/bin.ts',
      'packages/test-support/llm-mock-server/src/bin.ts',
      // The index parser and migration verifier read workerData at startup.
      'packages/boot/plugin-market/src/worker.ts',
      'packages/session/session-persistence-jsonl/src/worker.ts',
      // The recognizer starts a native model server in its dedicated child process.
      'packages/experimental/speech-to-text-sensevoice/src/worker.ts',
      // The built Node entry invokes the independently covered process bootstrap through fd 7.
      'packages/ptc-runtime/ptc-runtime-node/src/process-entry.ts',
      'packages/ptc-runtime/ptc-runtime-node/src/persistent-process-entry.ts',
      // Source probes left by interrupted older lint-contract runs are outside the product corpus.
      COVERAGE_LINT_PROBE,
      // Client/web UI files whose remaining branches need a browser-grade
      // harness the jsdom lane doesn't cover yet. TODO(gui): cover and
      // remove as the client test lane matures.
      'packages/client/ui-trajectory/src/*',
      // Trajectory's compact Markdown projection retains deferred branch coverage.
      'packages/client/ui-primitives/src/markdown/plain-text.ts',
      'packages/client/ui-user-questions/src/client/QuestionComposer.tsx',
      'packages/client/ui-primitives/src/Menu.tsx',
      'packages/client/ui-primitives/src/RiskConfirmation.tsx',
      'packages/client/ui-workspace/src/client/WorkspaceBrowser.tsx',
      'packages/client/ui-workspace/src/client/WorkspacePicker.tsx',
      'packages/client/ui-renderer/src/client/*',
      // Gate settings and private presentation ownership independently of GUI composition.
      'packages/client/runtime/src/**/!(settings-scope|session-persistence).ts',
      'packages/client/ui-conversation/src/client/!(stores).ts',
      'packages/client/ui-conversation/src/client/**/*.tsx',
      'packages/client/ui-primitives/src/DisclosureRow.tsx',
      // Activity requests and ownership are unit-gated; view components and store bindings retain GUI coverage debt.
      'packages/client/ui-project-activity/src/client/*.tsx',
      'packages/client/ui-project-activity/src/client/store.ts',
      // Memory tab's right-sidebar timeline view is browser GUI debt; the
      // tested client source stays under `src/client/` with the view files.
      // TODO(gui): cover and remove with the client test lane above.
      'packages/client/ui-memory/src/client/*',
      // Browser-only plugin; the host entry is an empty `apply` marker like
      // `ui-tool`'s exempted package shell.
      'packages/client/ui-memory/src/index.ts',
      'packages/client/ui-tool/src/*',
      'packages/client/ui-slots/src/*',
      'packages/client/ui-layout/src/*',
      'packages/client/web/src/*',
      'packages/host/webserver/src/*',
      'packages/client/modules/src/client/system.ts',
      'packages/client/hmr/src/client/index.ts',
      // Web config-tree boot round: the new host-side web-transport halves
      // whose remaining branches need real-composition/process harnesses.
      // TODO(gui): cover and remove with the client test lane above.
      'packages/client/modules/src/index.ts',
      'packages/client/modules/src/client/index.ts',
      'packages/client/modules/src/client/manifest.ts',
      'packages/client/hmr/src/index.ts',
      'packages/client/connection/src/index.ts',
      'packages/client/connection/src/http-bridge.ts',
      // Account/project HTTP decoders are covered by their transport suites
      // and the assembled Gateway API checks; their malformed-wire branch
      // matrix is kept out of the browser GUI per-file gate until the wire
      // fuzz harness owns those cases.
      'packages/client/connection/src/client/account-preferences.ts',
      'packages/client/connection/src/client/project-models.ts',
      // This assembly imports generated Host-for-Client code that exists
      // only in lib; the post-build built-bin smoke executes both entries.
      'packages/api/remotes/src/index.ts',
      'packages/api/remotes/src/client/index.ts',
      // Slash/command/input round: per-file gaps deferred with the same
      // client-lane debt. TODO(gui): cover and remove with the lane above.
      'packages/client/connection/src/client/fixture.ts',
      'packages/client/ui-commands/src/index.ts',
      'packages/client/ui-skill/src/index.ts',
      'packages/client/ui-input-trigger/src/index.ts',
      'packages/client/ui-subagent/src/index.ts',
      'packages/client/ui-commands/src/client/popup.ts',
      'packages/client/ui-commands/src/client/directory.ts',
      'packages/client/ui-commands/src/client/service.ts',
      'packages/client/ui-commands/src/client/PopupSelectView.tsx',
      'packages/client/ui-model-selection/src/index.ts',
      'packages/client/ui-permission-presets/src/index.ts',
      'packages/client/ui-model-selection/src/client/ModelSelect.tsx',
      'packages/client/ui-model-selection/src/client/directory.ts',
      'packages/client/ui-model-selection/src/client/index.ts',
      'packages/client/ui-model-selection/src/client/service.ts',
      'packages/client/ui-input-trigger/src/client/controller.ts',
      'packages/client/ui-input-trigger/src/client/service.ts',
      'packages/client/ui-input-trigger/src/core/menu.ts',
      'packages/client/ui-input-trigger/src/core/detect.ts',
      'packages/client/ui-sidebar/src/client/index.ts',
      'packages/client/ui-skill/src/client/index.ts',
      'packages/client/ui-workspace/src/client/index.ts',
      'packages/test-support/client-runtime/src/translate.ts',
      'packages/client/ui-primitives/src/JsonTree.tsx',
      'packages/client/ui-settings-models/src/client/DeepSeekOnboardingDialog.tsx',
      // The project bridge and management modal are exercised through the
      // focused project-store/component tests and the real Web flow. Their
      // transport-error and React event branches are intentionally outside
      // the per-file coverage gate, like the other browser-grade surfaces.
      'packages/client/ui-settings-models/src/client/project-store.ts',
      'packages/client/ui-collaboration/src/client/ProjectSettingsModal.tsx',
      'packages/extensions/*/src/**/*.ts',
      'packages/extensions/*/src/**/*.tsx',
      // Typert generator: correctness is pinned by its fixture suites and
      // the byte-for-byte catalog reproduction test; per-file coverage
      // would put whole-workspace compiler analysis under v8
      // instrumentation — the coverage lane's longest tail.
      'packages/typert/generator/src/*.ts',
      'packages/host/apiproxy/src/index.ts',
      'packages/host/apiproxy/src/api-proxy.ts',
      // Projection registry drive tails need the client test lane.
      // TODO(gui): cover and remove this entry with that lane.
      'packages/session/session-projection/src/index.ts',
      // Debt the first hosted-runner coverage run reported, carried as an
      // explicit shrink-only roster (scripts/coverage-baseline.ts).
      ...coverageBaselineFiles,
      ...windowsUnsupportedCoveragePackages.map(path => `${path}/src/**/*.ts`),
      ...windowsOnlyCoverageExclusions,
      ...windowsRunnerCoverageExclusions,
      ...linuxOnlyCoverageExclusions,
      ...posixCoverageExclusions,
      ...windowsCoveredDebtExclusions,
      ...posixCoveredDebtExclusions,
      ...pwshCoverageExclusions,
    ],
    excludedTests: windowsUnsupportedTests,
  }
}

/** Probe real PowerShell availability the same way the executor suites do.
 * @returns whether a real `pwsh` answered the trivial probe.
 */
export function probePwshAvailable(): boolean {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'] as const
  const timedOut = (probe: ReturnType<typeof spawnSync>): boolean => probe.error !== undefined && 'code' in probe.error && probe.error.code === 'ETIMEDOUT'
  const probe = spawnSync(resolvePwshPath(), [...args], { encoding: 'utf8', timeout: 15000 })
  // A cold runner can stall the first spawn; retry once with a wider window
  // before calling pwsh unavailable rather than dying on a transient.
  if (timedOut(probe)) {
    const retry = spawnSync(resolvePwshPath(), [...args], { encoding: 'utf8', timeout: 30000 })
    return !timedOut(retry) && retry.status === 0
  }
  return probe.status === 0
}

/** Platform test exclusions only — cheap enough for every plain test run.
 * @returns the current host's `excludedTests` glob list.
 */
export function repositoryTestExclusions(): readonly string[] {
  return resolveCoveragePolicy(process.platform, probePwshAvailable()).excludedTests
}

/** Resolve coverage using the same PowerShell availability as the executor suites.
 * @returns the current host's source policy.
 */
export function repositoryCoveragePolicy(): CoveragePolicy {
  const policy = resolveCoveragePolicy(process.platform, probePwshAvailable())
  return { ...policy, exclude: [...policy.exclude, ...pureTypeCoverageSources(resolve(import.meta.dirname, '..'), policy)] }
}
