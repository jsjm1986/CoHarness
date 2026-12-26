/**
 * Isolated virtual-display VNC browser runner supporting L2 (`chromium_headed_vnc`)
 * and L3 (`camoucat_vnc`, `fingerprint_chromium_vnc`) engines across Linux,
 * macOS, and Windows without attaching CDP during human login.
 * @module
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect, createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  buildCamoucatLaunchPayload,
  buildFingerprintChromiumArgs,
  writeFingerprintManifest,
  type BrowserEngineKind,
  type BrowserFingerprintConfig,
} from './browser-profile-fingerprint.ts'
import { BrowserProfileError, type BrowserProfileView } from './browser-profiles.ts'

/** Selected display backend executing headed VNC browsers on this compute node. */
export type VncDisplayBackend = 'xvfb_native' | 'docker_xvfb' | 'native_headed'

/** Configuration for the multi-engine VNC virtual display runner. */
export interface VncBrowserRunnerConfig {
  readonly camoucatExecutablePath?: string
  readonly camoucatDockerDir?: string
  readonly fingerprintChromiumExecutablePath?: string
  readonly chromeExecutablePath?: string
  readonly vncDisplayBackend: 'auto' | VncDisplayBackend
  readonly vncDockerImage: string
  readonly nativeVncHost?: string
  readonly nativeVncPort?: number
  readonly nativeVncPassword?: string
  readonly startupTimeoutMs?: number
}

/** Availability summary per browser engine tier reported to Admin & Client UIs. */
export interface HostBrowserEngineProbe {
  readonly available: boolean
  readonly executablePath: string | null
  readonly hasXvfb: boolean
  readonly hasDocker: boolean
  readonly dockerImageReady: boolean
  readonly resolvedVncBackend: VncDisplayBackend | null
  readonly camoucatPath: string | null
  readonly camoucatDockerDir: string | null
  readonly fingerprintChromiumPath: string | null
  readonly engines: Readonly<Record<BrowserEngineKind, { readonly available: boolean; readonly detail: string }>>
}

/** Running VNC browser session backing one exclusive profile lease. */
export interface RunningVncBrowserSession {
  readonly profileId: string
  readonly engineKind: Exclude<BrowserEngineKind, 'chromium_lite'>
  readonly backend: VncDisplayBackend
  readonly vncHost: string
  readonly vncPort: number
  readonly vncPassword: string
  readonly cdpPort?: number
  readonly containerName?: string
  readonly stop: () => Promise<void>
}

const DEFAULT_VNC_STARTUP_TIMEOUT_MS = 25_000

/** Locate a native Camoucat executable on macOS, Linux, or Windows. */
export function detectCamoucatExecutable(configured?: string): string | undefined {
  if (configured?.trim()) {
    const p = resolve(configured.trim())
    return existsSync(p) ? p : undefined
  }
  const cacheRoot = join(homedir(), '.cache', 'coharness-browsers')
  const candidates: string[] = []
  if (existsSync(cacheRoot)) {
    const osTag = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'lin'
    try {
      for (const entry of readdirSync(cacheRoot).sort().reverse()) {
        if (!entry.toLowerCase().includes('camou') || !entry.toLowerCase().includes(osTag)) continue
        const base = join(cacheRoot, entry)
        if (process.platform === 'darwin') {
          candidates.push(join(base, 'Camoucat.app/Contents/MacOS/camoucat'), join(base, 'Camoufox.app/Contents/MacOS/camoufox'), join(base, 'camoucat-bin'), join(base, 'camoucat'))
        } else if (process.platform === 'win32') {
          candidates.push(join(base, 'camoucat.exe'), join(base, 'camoufox.exe'))
        } else {
          candidates.push(join(base, 'camoucat-bin'), join(base, 'camoucat'), join(base, 'camoufox-bin'))
        }
      }
    } catch {}
  }
  return candidates.find(existsSync)
}

/** Locate a Linux Camoucat directory suitable for bind-mounting into Docker on macOS/Windows/Linux. */
export function detectCamoucatDockerDir(configured?: string): string | undefined {
  if (configured?.trim()) {
    const p = resolve(configured.trim())
    return existsSync(join(p, 'camoucat-bin')) || existsSync(join(p, 'camoucat')) ? p : undefined
  }
  const cacheRoot = join(homedir(), '.cache', 'coharness-browsers')
  if (!existsSync(cacheRoot)) return undefined
  const archTag = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  try {
    for (const entry of readdirSync(cacheRoot).sort().reverse()) {
      const lower = entry.toLowerCase()
      if (!lower.includes('camou') || !lower.includes('lin') || !lower.includes(archTag)) continue
      const dir = join(cacheRoot, entry)
      if (existsSync(join(dir, 'camoucat-bin')) || existsSync(join(dir, 'camoucat'))) return dir
    }
  } catch {}
  return undefined
}

/** Locate an installed `adryfish/fingerprint-chromium` binary on the node host. */
export function detectFingerprintChromiumExecutable(configured?: string): string | undefined {
  if (configured?.trim()) {
    const p = resolve(configured.trim())
    return existsSync(p) ? p : undefined
  }
  const cacheRoot = join(homedir(), '.cache', 'coharness-browsers')
  if (!existsSync(cacheRoot)) return undefined
  try {
    for (const entry of readdirSync(cacheRoot).sort().reverse()) {
      if (!entry.toLowerCase().includes('fingerprint') && !entry.toLowerCase().includes('ungoogled')) continue
      const base = join(cacheRoot, entry)
      const cands = process.platform === 'darwin'
        ? [join(base, 'Chromium.app/Contents/MacOS/Chromium'), join(base, 'chrome')]
        : process.platform === 'win32'
          ? [join(base, 'chrome.exe')]
          : [join(base, 'chrome'), join(base, 'chromium')]
      const found = cands.find(existsSync)
      if (found) return found
    }
  } catch {}
  return undefined
}

/** Check whether Docker CLI & daemon are responsive on this host. */
export function probeDockerAvailable(): boolean {
  const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 3_000, stdio: 'ignore' })
  return res.status === 0
}

/** Check whether a specific local Docker image exists on this host. */
export function probeDockerImage(image: string): boolean {
  const res = spawnSync('docker', ['image', 'inspect', image], { timeout: 3_000, stdio: 'ignore' })
  return res.status === 0
}

/** Check whether native Linux Xvfb + x11vnc binaries are installed. */
export function probeNativeXvfbVnc(): boolean {
  if (process.platform !== 'linux') return false
  const hasXvfb = existsSync('/usr/bin/Xvfb') || existsSync('/usr/local/bin/Xvfb')
  const hasX11Vnc = existsSync('/usr/bin/x11vnc') || existsSync('/usr/local/bin/x11vnc')
  return hasXvfb && hasX11Vnc
}

/** Choose the effective VNC display backend given host capabilities and explicit config. */
export function resolveVncBackend(
  preference: 'auto' | VncDisplayBackend,
  caps: { readonly hasXvfb: boolean; readonly dockerImageReady: boolean; readonly hasNativeVnc: boolean },
): VncDisplayBackend | null {
  if (preference !== 'auto') {
    if (preference === 'xvfb_native') return caps.hasXvfb ? 'xvfb_native' : null
    if (preference === 'docker_xvfb') return caps.dockerImageReady ? 'docker_xvfb' : null
    return caps.hasNativeVnc ? 'native_headed' : null
  }
  if (caps.hasXvfb) return 'xvfb_native'
  if (caps.dockerImageReady) return 'docker_xvfb'
  if (caps.hasNativeVnc) return 'native_headed'
  return null
}

/** Reserve an ephemeral free TCP port on `127.0.0.1` for x11vnc/Docker port mapping. */
export async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => {
        if (addr === null || typeof addr === 'string') rejectPort(new Error('Could not reserve loopback port'))
        else resolvePort(addr.port)
      })
    })
  })
}

/** Wait until a VNC server actually emits an `RFB ` protocol banner (guards against Docker Desktop early TCP accept). */
export async function waitRfbBanner(host: string, port: number, timeoutMs = DEFAULT_VNC_STARTUP_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolveTry) => {
      const sock = netConnect(port, host)
      let settled = false
      const done = (v: boolean) => {
        if (settled) return
        settled = true
        try { sock.destroy() } catch {}
        resolveTry(v)
      }
      sock.once('data', (chunk: Buffer) => done(chunk.toString('ascii').startsWith('RFB ')))
      sock.once('error', () => done(false))
      sock.once('close', () => done(false))
      sock.setTimeout(1_000, () => done(false))
    })
    if (ok) return true
    await new Promise(r => setTimeout(r, 250))
  }
  return false
}

/** Build deterministic `docker run` arguments for an isolated Xvfb+x11vnc browser container. */
export function buildDockerVncRunArgs(options: {
  readonly containerName: string
  readonly image: string
  readonly engineKind: Exclude<BrowserEngineKind, 'chromium_lite'>
  readonly vncHostPort: number
  readonly vncPassword: string
  readonly profileDir: string
  readonly fingerprint: BrowserFingerprintConfig
  readonly camoucatDockerDir?: string
  readonly chromiumDockerDir?: string
  readonly startUrl?: string
}): string[] {
  const {
    containerName, image, engineKind, vncHostPort, vncPassword,
    profileDir, fingerprint, camoucatDockerDir, chromiumDockerDir,
    startUrl = 'about:blank',
  } = options
  const args = [
    'run', '-d',
    '--name', containerName,
    '--shm-size=1g',
    '--add-host=host.docker.internal:host-gateway',
    '-p', `127.0.0.1:${vncHostPort}:5900`,
    '-v', `${profileDir}:/profile`,
    '-e', `ENGINE_KIND=${engineKind}`,
    '-e', `SCREEN_W=${fingerprint.screen.width}`,
    '-e', `SCREEN_H=${fingerprint.screen.height}`,
    '-e', `VNC_PASSWORD=${vncPassword}`,
    '-e', `START_URL=${startUrl}`,
  ]

  if (engineKind === 'camoucat_vnc') {
    if (!camoucatDockerDir) throw new BrowserProfileError(503, 'camoucat-not-installed', 'Camoucat Linux binary directory is not configured')
    const payload = buildCamoucatLaunchPayload(fingerprint, { rewriteLoopbackProxyHost: 'host.docker.internal' })
    args.push(
      '-v', `${camoucatDockerDir}:/opt/camoucat:ro`,
      '-e', `CAMOU_CONFIG_1=${JSON.stringify(payload.camouConfig)}`,
      '-e', `CAMOU_PREFS_1=${JSON.stringify(payload.camouPrefs)}`,
      '-e', `FONTCONFIG_PATH=/opt/camoucat/fontconfig/${payload.fontOs}`,
      '-e', `FONTCONFIG_FILE=/opt/camoucat/fontconfig/${payload.fontOs}/fonts.conf`,
    )
  } else {
    if (chromiumDockerDir) args.push('-v', `${chromiumDockerDir}:/opt/chromium:ro`)
    const chromiumArgs = engineKind === 'fingerprint_chromium_vnc'
      ? buildFingerprintChromiumArgs({
          userDataDir: '/profile',
          fingerprint,
          startUrl,
          rewriteLoopbackProxyHost: 'host.docker.internal',
        })
      : [
          '--user-data-dir=/profile',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-default-apps',
          `--lang=${fingerprint.locale}`,
          `--window-size=${fingerprint.viewport.width},${fingerprint.viewport.height}`,
          ...(fingerprint.proxyServer ? [`--proxy-server=${fingerprint.proxyServer.replace(/127\.0\.0\.1|localhost/gu, 'host.docker.internal')}`] : []),
          startUrl,
        ]
    args.push('-e', `TZ=${fingerprint.timezoneId}`, '-e', `CHROMIUM_ARGS_JSON=${chromiumArgs.join('\x1f')}`)
  }

  args.push(image)
  return args
}

/** Probe all L1/L2/L3 engine capabilities on the current node host. */
export function probeHostBrowserEngines(
  chromeExe: string | undefined,
  config: VncBrowserRunnerConfig,
): HostBrowserEngineProbe {
  const hasXvfb = probeNativeXvfbVnc()
  const hasDocker = probeDockerAvailable()
  const dockerImageReady = hasDocker && probeDockerImage(config.vncDockerImage)
  const hasNativeVnc = Boolean(config.nativeVncHost && config.nativeVncPort)
  const resolvedVncBackend = resolveVncBackend(config.vncDisplayBackend, { hasXvfb, dockerImageReady, hasNativeVnc })
  const camoucatPath = detectCamoucatExecutable(config.camoucatExecutablePath) ?? null
  const camoucatDockerDir = detectCamoucatDockerDir(config.camoucatDockerDir) ?? null
  const fingerprintChromiumPath = detectFingerprintChromiumExecutable(config.fingerprintChromiumExecutablePath) ?? null

  const l1Available = chromeExe !== undefined
  const camoucatAvailable = (resolvedVncBackend === 'docker_xvfb' && camoucatDockerDir !== null)
    || (resolvedVncBackend === 'xvfb_native' && camoucatPath !== null)
    || (resolvedVncBackend === 'native_headed' && camoucatPath !== null)
  const fpChromiumAvailable = (resolvedVncBackend === 'xvfb_native' && fingerprintChromiumPath !== null)
    || (resolvedVncBackend === 'native_headed' && fingerprintChromiumPath !== null)
    || (resolvedVncBackend === 'docker_xvfb' && fingerprintChromiumPath !== null && process.platform === 'linux')
  const headedChromeAvailable = (resolvedVncBackend === 'xvfb_native' && chromeExe !== undefined)
    || (resolvedVncBackend === 'native_headed' && chromeExe !== undefined)

  return {
    available: l1Available || camoucatAvailable || fpChromiumAvailable || headedChromeAvailable,
    executablePath: chromeExe ?? null,
    hasXvfb,
    hasDocker,
    dockerImageReady,
    resolvedVncBackend,
    camoucatPath,
    camoucatDockerDir,
    fingerprintChromiumPath,
    engines: {
      chromium_lite: {
        available: l1Available,
        detail: l1Available ? `Chrome/Chromium ready (${chromeExe})` : 'Install Chrome/Chromium or set HGW_BROWSER_CHROME_PATH',
      },
      chromium_headed_vnc: {
        available: headedChromeAvailable,
        detail: headedChromeAvailable
          ? `Zero-CDP headed Chrome via ${resolvedVncBackend}`
          : 'Requires Chrome + native Xvfb/x11vnc (Linux) or configured host VNC (HGW_BROWSER_NATIVE_VNC_*)',
      },
      camoucat_vnc: {
        available: camoucatAvailable,
        detail: camoucatAvailable
          ? `Camoucat C++ anti-detect kernel via ${resolvedVncBackend}`
          : `Requires Camoucat binary (${process.platform === 'linux' ? 'HGW_BROWSER_CAMOUCAT_PATH + Xvfb/x11vnc' : `Docker image ${config.vncDockerImage} + HGW_BROWSER_CAMOUCAT_DOCKER_DIR`})`,
      },
      fingerprint_chromium_vnc: {
        available: fpChromiumAvailable,
        detail: fpChromiumAvailable
          ? `Fingerprint-Chromium C++ kernel via ${resolvedVncBackend}`
          : 'Requires adryfish/fingerprint-chromium binary (HGW_BROWSER_FINGERPRINT_CHROMIUM_PATH) + VNC backend',
      },
    },
  }
}

/**
 * Launch one L2/L3 zero-CDP headed browser session inside an isolated VNC
 * display and wait until its RFB endpoint is ready for `@novnc/novnc`.
 */
export async function launchVncBrowserSession(options: {
  readonly profile: BrowserProfileView
  readonly userDataDir: string
  readonly fingerprint: BrowserFingerprintConfig
  readonly config: VncBrowserRunnerConfig
  readonly chromeExecutablePath?: string
  readonly startUrl?: string
}): Promise<RunningVncBrowserSession> {
  const { profile, userDataDir, fingerprint, config, chromeExecutablePath, startUrl = 'about:blank' } = options
  if (profile.engineKind === 'chromium_lite') {
    throw new BrowserProfileError(400, 'engine-mismatch', 'chromium_lite does not use VNC runner')
  }
  const engineKind = profile.engineKind
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
  if (profile.sourceKind === 'managed') {
    writeFingerprintManifest(userDataDir, fingerprint)
  }

  const probe = probeHostBrowserEngines(chromeExecutablePath, config)
  const backend = probe.resolvedVncBackend
  if (backend === null || !probe.engines[engineKind].available) {
    throw new BrowserProfileError(503, 'engine-unavailable', `Engine ${engineKind} is unavailable on this node: ${probe.engines[engineKind].detail}`)
  }

  const vncPassword = randomBytes(12).toString('base64url')
  const timeoutMs = config.startupTimeoutMs ?? DEFAULT_VNC_STARTUP_TIMEOUT_MS

  if (backend === 'docker_xvfb') {
    const vncHostPort = await findFreeLoopbackPort()
    const containerName = `dsh-bp-${profile.id.slice(0, 12)}`
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
    const dockerArgs = buildDockerVncRunArgs({
      containerName,
      image: config.vncDockerImage,
      engineKind,
      vncHostPort,
      vncPassword,
      profileDir: userDataDir,
      fingerprint,
      ...(probe.camoucatDockerDir ? { camoucatDockerDir: probe.camoucatDockerDir } : {}),
      ...(probe.fingerprintChromiumPath ? { chromiumDockerDir: dirname(probe.fingerprintChromiumPath) } : {}),
      startUrl,
    })
    try {
      execFileSync('docker', dockerArgs, { stdio: 'pipe', timeout: 15_000 })
      const ready = await waitRfbBanner('127.0.0.1', vncHostPort, timeoutMs)
      if (!ready) {
        throw new BrowserProfileError(504, 'vnc-startup-timeout', `VNC container ${containerName} did not expose RFB within ${timeoutMs}ms`)
      }
      return {
        profileId: profile.id,
        engineKind,
        backend,
        vncHost: '127.0.0.1',
        vncPort: vncHostPort,
        vncPassword,
        containerName,
        stop: async () => {
          spawnSync('docker', ['stop', '-t', '12', containerName], { stdio: 'ignore' })
          spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
        },
      }
    } catch (error) {
      spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
      throw error
    }
  }

  if (backend === 'xvfb_native') {
    const vncPort = await findFreeLoopbackPort()
    const displayNum = 100 + (vncPort % 90)
    const display = `:${displayNum}`
    const passFile = join(userDataDir, '.dsh-vncpass')
    execFileSync('x11vnc', ['-storepasswd', vncPassword, passFile], { stdio: 'ignore' })
    const xvfb = spawn('Xvfb', [display, '-screen', '0', `${fingerprint.screen.width}x${fingerprint.screen.height}x24`, '-ac', '+extension', 'GLX', '+render', '-noreset'], { stdio: 'ignore' })
    let openbox: ChildProcess | undefined
    let x11vnc: ChildProcess | undefined
    let browser: ChildProcess | undefined
    const cleanupChildren = async (): Promise<void> => {
      if (browser && browser.exitCode === null) {
        spawnSync('xdotool', ['key', '--clearmodifiers', 'ctrl+q'], { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' })
        await new Promise(r => setTimeout(r, 2_000))
        if (browser.exitCode === null) { try { browser.kill('SIGTERM') } catch {} }
        await new Promise(r => setTimeout(r, 1_500))
        if (browser.exitCode === null) { try { browser.kill('SIGKILL') } catch {} }
      }
      for (const proc of [x11vnc, openbox, xvfb]) {
        if (proc && proc.exitCode === null) { try { proc.kill('SIGTERM') } catch {} }
      }
      try { rmSync(passFile, { force: true }) } catch {}
    }
    try {
      await new Promise(r => setTimeout(r, 400))
      openbox = spawn('openbox', [], { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' })
      x11vnc = spawn('x11vnc', ['-display', display, '-localhost', '-rfbport', String(vncPort), '-forever', '-shared', '-noxdamage', '-rfbauth', passFile, '-quiet'], { stdio: 'ignore' })
      if (engineKind === 'camoucat_vnc') {
        const bin = probe.camoucatPath!
        const rootDir = dirname(bin)
        const payload = buildCamoucatLaunchPayload(fingerprint)
        browser = spawn(bin, ['-no-remote', '-profile', userDataDir, startUrl], {
          cwd: rootDir,
          env: {
            ...process.env,
            DISPLAY: display,
            CAMOU_CONFIG_1: JSON.stringify(payload.camouConfig),
            CAMOU_PREFS_1: JSON.stringify(payload.camouPrefs),
            FONTCONFIG_PATH: join(rootDir, 'fontconfig', payload.fontOs),
            FONTCONFIG_FILE: join(rootDir, 'fontconfig', payload.fontOs, 'fonts.conf'),
          },
          stdio: 'ignore',
        })
      } else if (engineKind === 'fingerprint_chromium_vnc') {
        const bin = probe.fingerprintChromiumPath!
        const args = buildFingerprintChromiumArgs({
          userDataDir,
          ...(profile.hostProfileDirectory ? { profileDirectory: profile.hostProfileDirectory } : {}),
          fingerprint,
          startUrl,
        })
        browser = spawn(bin, args, { env: { ...process.env, DISPLAY: display, TZ: fingerprint.timezoneId }, stdio: 'ignore' })
      } else {
        const bin = chromeExecutablePath!
        const args = [
          `--user-data-dir=${userDataDir}`,
          ...(profile.hostProfileDirectory ? [`--profile-directory=${profile.hostProfileDirectory}`] : []),
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-default-apps',
          `--lang=${fingerprint.locale}`,
          `--window-size=${fingerprint.viewport.width},${fingerprint.viewport.height}`,
          ...(fingerprint.proxyServer ? [`--proxy-server=${fingerprint.proxyServer}`] : []),
          startUrl,
        ]
        browser = spawn(bin, args, { env: { ...process.env, DISPLAY: display, TZ: fingerprint.timezoneId }, stdio: 'ignore' })
      }
      const ready = await waitRfbBanner('127.0.0.1', vncPort, timeoutMs)
      if (!ready) throw new BrowserProfileError(504, 'vnc-startup-timeout', `x11vnc did not become ready on port ${vncPort}`)
      return {
        profileId: profile.id,
        engineKind,
        backend,
        vncHost: '127.0.0.1',
        vncPort,
        vncPassword,
        stop: cleanupChildren,
      }
    } catch (error) {
      await cleanupChildren()
      throw error
    }
  }

  // Native headed fallback (e.g., dedicated Windows VPS with TightVNC/UltraVNC or macOS Screen Sharing).
  if (!config.nativeVncHost || !config.nativeVncPort) {
    throw new BrowserProfileError(503, 'native-vnc-unconfigured', 'Configure HGW_BROWSER_NATIVE_VNC_HOST and HGW_BROWSER_NATIVE_VNC_PORT for native_headed mode')
  }
  let browser: ChildProcess
  if (engineKind === 'camoucat_vnc') {
    const bin = probe.camoucatPath!
    const rootDir = dirname(bin)
    const payload = buildCamoucatLaunchPayload(fingerprint)
    browser = spawn(bin, ['-no-remote', '-profile', userDataDir, startUrl], {
      cwd: rootDir,
      env: {
        ...process.env,
        CAMOU_CONFIG_1: JSON.stringify(payload.camouConfig),
        CAMOU_PREFS_1: JSON.stringify(payload.camouPrefs),
      },
      stdio: 'ignore',
    })
  } else if (engineKind === 'fingerprint_chromium_vnc') {
    const bin = probe.fingerprintChromiumPath!
    browser = spawn(bin, buildFingerprintChromiumArgs({ userDataDir, fingerprint, startUrl }), {
      env: { ...process.env, TZ: fingerprint.timezoneId },
      stdio: 'ignore',
    })
  } else {
    browser = spawn(chromeExecutablePath!, [
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      `--lang=${fingerprint.locale}`,
      ...(fingerprint.proxyServer ? [`--proxy-server=${fingerprint.proxyServer}`] : []),
      startUrl,
    ], { env: { ...process.env, TZ: fingerprint.timezoneId }, stdio: 'ignore' })
  }
  return {
    profileId: profile.id,
    engineKind,
    backend,
    vncHost: config.nativeVncHost,
    vncPort: config.nativeVncPort,
    vncPassword: config.nativeVncPassword ?? '',
    stop: async () => {
      if (browser.exitCode === null) { try { browser.kill('SIGTERM') } catch {} }
      await new Promise(r => setTimeout(r, 2_000))
      if (browser.exitCode === null) { try { browser.kill('SIGKILL') } catch {} }
    },
  }
}
