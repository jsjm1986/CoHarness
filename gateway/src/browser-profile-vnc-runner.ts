/**
 * Isolated virtual-display VNC browser runner supporting L2 (`chromium_headed_vnc`)
 * and L3 (`camoucat_vnc`, `fingerprint_chromium_vnc`) engines across Linux,
 * macOS, and Windows without attaching CDP during human login.
 * @module
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect as netConnect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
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
const execute = promisify(execFile)

async function docker(args: string[], timeout = 15_000): Promise<void> {
  try {
    await execute('docker', args, { timeout, killSignal: 'SIGKILL' })
  } catch {
    // Command arguments may contain a private password or proxy address.
    throw new BrowserProfileError(503, 'docker-failed', 'Browser container operation failed')
  }
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child?.pid) return
  const exited = () => child.exitCode !== null || child.signalCode !== null
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (exited()) return
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(2_000) })
    child.kill(signal)
    await exit.catch(error => { if (error.name !== 'AbortError') throw error })
  }
  if (!exited()) throw new BrowserProfileError(503, 'display-stop-timeout', 'Browser display process is still running')
}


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
export async function probeDockerAvailable(): Promise<boolean> {
  return docker(['info', '--format', '{{.ServerVersion}}'], 3_000).then(() => true, () => false)
}

/** Check whether a specific local Docker image exists on this host. */
export async function probeDockerImage(image: string): Promise<boolean> {
  return docker(['image', 'inspect', image], 3_000).then(() => true, () => false)
}

/**
 * Check the same search path used when starting the private Linux desktop.
 * @returns Whether the display server, window manager and VNC server are executable.
 */
export function probeNativeXvfbVnc(): boolean {
  if (process.platform !== 'linux') return false
  const dirs = (process.env.PATH ?? '/usr/bin:/bin').split(':')
  return ['Xvfb', 'openbox', 'x11vnc'].every(program => dirs.some(dir => {
    const file = join(dir, program)
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      // Missing or inaccessible candidates do not prevent searching later PATH entries.
      return false
    }
  }))
}

/** Choose the effective VNC display backend given host capabilities and explicit config. */
export function resolveVncBackend(
  preference: 'auto' | VncDisplayBackend,
  caps: { readonly hasXvfb: boolean; readonly dockerImageReady: boolean; readonly hasNativeVnc: boolean },
): VncDisplayBackend | null {
  if (preference !== 'auto') {
    if (preference === 'xvfb_native') return caps.hasXvfb ? 'xvfb_native' : null
    if (preference === 'docker_xvfb') return caps.dockerImageReady ? 'docker_xvfb' : null
    return null // A machine-wide desktop cannot provide per-profile isolation.
  }
  if (caps.hasXvfb) return 'xvfb_native'
  if (caps.dockerImageReady) return 'docker_xvfb'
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
  readonly profileDirectory?: string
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
          ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
          fingerprint,
          startUrl,
          rewriteLoopbackProxyHost: 'host.docker.internal',
        })
      : [
          '--user-data-dir=/profile',
          ...(options.profileDirectory ? [`--profile-directory=${options.profileDirectory}`] : []),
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
export async function probeHostBrowserEngines(
  chromeExe: string | undefined,
  config: VncBrowserRunnerConfig,
): Promise<HostBrowserEngineProbe> {
  const hasXvfb = probeNativeXvfbVnc()
  const hasDocker = await probeDockerAvailable()
  const dockerImageReady = hasDocker && await probeDockerImage(config.vncDockerImage)
  const hasNativeVnc = Boolean(config.nativeVncHost && config.nativeVncPort)
  const resolvedVncBackend = resolveVncBackend(config.vncDisplayBackend, { hasXvfb, dockerImageReady, hasNativeVnc })
  const camoucatPath = detectCamoucatExecutable(config.camoucatExecutablePath) ?? null
  const camoucatDockerDir = detectCamoucatDockerDir(config.camoucatDockerDir) ?? null
  const fingerprintChromiumPath = detectFingerprintChromiumExecutable(config.fingerprintChromiumExecutablePath) ?? null

  const l1Available = chromeExe !== undefined
  const camoucatAvailable = (resolvedVncBackend === 'docker_xvfb' && camoucatDockerDir !== null)
    || (resolvedVncBackend === 'xvfb_native' && camoucatPath !== null)
  const fpChromiumAvailable = (resolvedVncBackend === 'xvfb_native' && fingerprintChromiumPath !== null)
    || (resolvedVncBackend === 'docker_xvfb' && fingerprintChromiumPath !== null && process.platform === 'linux')
  const headedChromeAvailable = (resolvedVncBackend === 'xvfb_native' && chromeExe !== undefined)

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
          : 'Requires Chrome, Xvfb, openbox and x11vnc on Linux',
      },
      camoucat_vnc: {
        available: camoucatAvailable,
        detail: camoucatAvailable
          ? `Camoucat C++ anti-detect kernel via ${resolvedVncBackend}`
          : `Requires Camoucat binary (${process.platform === 'linux' ? 'HGW_BROWSER_CAMOUCAT_PATH + Xvfb/openbox/x11vnc' : `Docker image ${config.vncDockerImage} + HGW_BROWSER_CAMOUCAT_DOCKER_DIR`})`,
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

  const probe = await probeHostBrowserEngines(chromeExecutablePath, config)
  const backend = probe.resolvedVncBackend
  if (backend === null || !probe.engines[engineKind].available) {
    throw new BrowserProfileError(503, 'engine-unavailable', `Engine ${engineKind} is unavailable on this node: ${probe.engines[engineKind].detail}`)
  }

  const vncPassword = randomBytes(12).toString('base64url')
  const timeoutMs = config.startupTimeoutMs ?? DEFAULT_VNC_STARTUP_TIMEOUT_MS

  if (backend === 'docker_xvfb') {
    const vncHostPort = await findFreeLoopbackPort()
    const containerName = `dsh-bp-${profile.id}-${randomBytes(6).toString('hex')}`
    const dockerArgs = buildDockerVncRunArgs({
      containerName,
      image: config.vncDockerImage,
      engineKind,
      vncHostPort,
      vncPassword,
      profileDir: userDataDir,
      ...(profile.hostProfileDirectory ? { profileDirectory: profile.hostProfileDirectory } : {}),
      fingerprint,
      ...(probe.camoucatDockerDir ? { camoucatDockerDir: probe.camoucatDockerDir } : {}),
      ...(probe.fingerprintChromiumPath ? { chromiumDockerDir: dirname(probe.fingerprintChromiumPath) } : {}),
      startUrl,
    })
    try {
      await docker(dockerArgs)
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
          await docker(['stop', '-t', '12', containerName], 20_000)
          await docker(['rm', containerName])
        },
      }
    } catch (error) {
      await docker(['rm', '-f', containerName]).catch(() => console.warn('[browser-profiles] failed container cleanup', containerName))
      throw error
    }
  }

  if (backend === 'xvfb_native') {
    const vncPort = await findFreeLoopbackPort()
    const privateDir = mkdtempSync(join(tmpdir(), 'dsh-browser-display-'))
    const passFile = join(privateDir, 'vnc-pass')
    const authority = join(privateDir, 'Xauthority')
    let xvfb: ChildProcess | undefined
    let openbox: ChildProcess | undefined
    let x11vnc: ChildProcess | undefined
    let browser: ChildProcess | undefined
    let display = ''
    const displayEnv = () => ({ ...process.env, DISPLAY: display, XAUTHORITY: authority })
    const cleanupChildren = async (): Promise<void> => {
      if (display && browser?.pid && browser.exitCode === null && browser.signalCode === null && xvfb?.exitCode === null && xvfb.signalCode === null) {
        await execute('xdotool', ['key', '--clearmodifiers', 'ctrl+q'], { env: displayEnv(), timeout: 2_000 })
          .catch(() => undefined) // The process exit below also covers desktops without xdotool.
        if (browser.exitCode === null && browser.signalCode === null) {
          await once(browser, 'exit', { signal: AbortSignal.timeout(2_000) }).catch(() => undefined)
        }
      }
      const results = await Promise.allSettled([browser, x11vnc, openbox, xvfb].map(stopChild))
      rmSync(privateDir, { recursive: true, force: true })
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    }
    try {
      await execute('x11vnc', ['-storepasswd', vncPassword, passFile], { timeout: timeoutMs })
        .catch(() => { throw new BrowserProfileError(503, 'display-auth-failed', 'Failed to prepare display authentication') })
      // Xvfb allocates its display atomically. An empty display number in Xauthority
      // matches the server-selected number; this cookie belongs only to this launch.
      const cookie = randomBytes(16)
      const name = Buffer.from('MIT-MAGIC-COOKIE-1')
      writeFileSync(authority, Buffer.concat([Buffer.from([255, 255, 0, 0, 0, 0, 0, name.length]), name, Buffer.from([0, cookie.length]), cookie]), { mode: 0o600 })
      xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', `${fingerprint.screen.width}x${fingerprint.screen.height}x24`,
        '-auth', authority, '-nolisten', 'tcp', '+extension', 'GLX', '+render', '-noreset'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
      const pipe = xvfb.stdio[3]!
      const readySignal = AbortSignal.timeout(timeoutMs)
      const [buffer] = await Promise.race([
        once(pipe, 'data', { signal: readySignal }),
        once(xvfb, 'exit', { signal: readySignal }).then(() => { throw new Error('Display server exited during startup') }),
      ])
      const number = String(buffer).trim()
      if (!/^\d+$/u.test(number) || xvfb.exitCode !== null || xvfb.signalCode !== null) throw new Error('No private display allocated')
      display = ':' + number
      openbox = spawn('openbox', [], { env: displayEnv(), stdio: 'ignore' })
      await once(openbox, 'spawn')
      x11vnc = spawn('x11vnc', ['-display', display, '-localhost', '-rfbport', String(vncPort), '-forever', '-shared', '-noxdamage', '-rfbauth', passFile, '-quiet'], { env: displayEnv(), stdio: 'ignore' })
      await once(x11vnc, 'spawn')
      if (engineKind === 'camoucat_vnc') {
        const bin = probe.camoucatPath!
        const rootDir = dirname(bin)
        const payload = buildCamoucatLaunchPayload(fingerprint)
        browser = spawn(bin, ['-no-remote', '-profile', userDataDir, startUrl], {
          cwd: rootDir,
          env: {
            ...displayEnv(),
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
        browser = spawn(bin, args, { env: { ...displayEnv(), TZ: fingerprint.timezoneId }, stdio: 'ignore' })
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
        browser = spawn(bin, args, { env: { ...displayEnv(), TZ: fingerprint.timezoneId }, stdio: 'ignore' })
      }
      await once(browser, 'spawn')
      const ready = await waitRfbBanner('127.0.0.1', vncPort, timeoutMs)
      if (!ready || [xvfb, openbox, x11vnc, browser].some(child => child.exitCode !== null || child.signalCode !== null)) throw new BrowserProfileError(504, 'vnc-startup-timeout', `x11vnc did not become ready on port ${vncPort}`)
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

  throw new BrowserProfileError(503, 'display-not-isolated', 'Shared machine desktops do not isolate browser profiles')
}
