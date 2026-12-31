/**
 * Explicit, plaintext, persistent per-account browser fingerprint management.
 *
 * Each managed browser profile stores its complete environment fingerprint in
 * PostgreSQL and in a profile-local `fingerprint.json` manifest. Newly created
 * profiles automatically receive an OS-coherent fingerprint that avoids
 * colliding with other profiles on the same node, and the fingerprint remains
 * pinned across restarts unless explicitly edited by an owner or administrator.
 * @module
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

/** Supported host operating system families for OS-coherent browser fingerprints. */
export type FingerprintPlatform = 'macOS' | 'Windows' | 'Linux'

/** Browser engine tier selected for a managed profile. */
export type BrowserEngineKind = 'chromium_lite' | 'chromium_headed_vnc' | 'camoucat_vnc' | 'fingerprint_chromium_vnc'

/** Honest fingerprint enforcement level reported in UI and manifests. */
export type FingerprintEnforcementLevel = 'basic_flags' | 'native_headed' | 'cpp_kernel'

/** WebRTC network exposure mode for a managed browser profile. */
export type FingerprintWebRtcPolicy = 'default' | 'disable_non_proxied_udp'

/** CPU vendor/manufacturer value aligned with Camoucat C++ Skia math parity. */
export type FingerprintCpuManufacturer = 'Apple' | 'Intel' | 'AMD'

/** Viewport geometry applied to the profile window and CDP device metrics. */
export interface FingerprintViewport {
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor: number
}

/** Screen geometry kept coherent with the profile viewport. */
export interface FingerprintScreen {
  readonly width: number
  readonly height: number
  readonly colorDepth: number
}

/** Complete plaintext, persistent browser fingerprint for one managed profile. */
export interface BrowserFingerprintConfig {
  readonly version: 1
  /** Fixed 32-character hex seed generated once at creation; never mutated across restarts. */
  readonly seed: string
  /** OS family matching the host browser binary so UA, fonts, and rendering never contradict. */
  readonly platform: FingerprintPlatform
  /** `navigator.platform` string coherent with `platform`. */
  readonly platformString: string
  /** Exact Chrome major version string embedded in UA and Client Hints. */
  readonly chromeMajorVersion: string
  /** Exact full Chrome version string embedded in `Sec-CH-UA-Full-Version`. */
  readonly chromeFullVersion: string
  /** Explicit plaintext `User-Agent` header and `navigator.userAgent` value. */
  readonly userAgent: string
  /** Explicit `Sec-CH-UA` brand header. */
  readonly secChUa: string
  /** Explicit `Sec-CH-UA-Platform` header value. */
  readonly secChUaPlatform: string
  /** Explicit `Sec-CH-UA-Arch` value (`arm` or `x86`). */
  readonly secChUaArch: 'arm' | 'x86'
  /** Primary UI/browser locale (BCP 47, e.g. `zh-CN`, `en-US`). */
  readonly locale: string
  /** Explicit HTTP `Accept-Language` header value. */
  readonly acceptLanguage: string
  /** Explicit IANA timezone identifier (e.g. `Asia/Shanghai`, `America/Los_Angeles`). */
  readonly timezoneId: string
  /** Explicit window/viewport dimensions and DPR. */
  readonly viewport: FingerprintViewport
  /** Explicit screen dimensions coherent with `viewport`. */
  readonly screen: FingerprintScreen
  /** Explicit `navigator.hardwareConcurrency` value. */
  readonly hardwareConcurrency: number
  /** Explicit `navigator.deviceMemory` value in GiB. */
  readonly deviceMemory: 2 | 4 | 8 | 16 | 32
  /** WebRTC UDP exposure policy (use `disable_non_proxied_udp` when proxying). */
  readonly webrtcPolicy: FingerprintWebRtcPolicy
  /** Optional per-profile proxy endpoint (`http://`, `https://`, or `socks5://`). */
  readonly proxyServer?: string
  /** Deterministic 32-bit unsigned seed for C++ fingerprint engines (e.g., fingerprint-chromium `--fingerprint=`). */
  readonly fingerprintSeed?: number
  /** Explicit C++ WebGL vendor string (enforced in Camoucat / fingerprint-chromium). */
  readonly webglVendor?: string
  /** Explicit C++ WebGL renderer string (enforced in Camoucat / fingerprint-chromium). */
  readonly webglRenderer?: string
  /** Explicit CPU manufacturer for C++ math/Skia parity (enforced in Camoucat). */
  readonly cpuManufacturer?: FingerprintCpuManufacturer
  /** Explicit AudioContext sample rate (enforced in Camoucat). */
  readonly audioSampleRate?: 44100 | 48000
  /** Explicit AudioContext destination maxChannelCount (enforced in Camoucat). */
  readonly audioMaxChannelCount?: 2 | 6
  /** ISO-8601 timestamp recording when this fingerprint was created or explicitly revised. */
  readonly lockedAt: string
}

/** Partial caller-supplied overrides when creating or explicitly revising a fingerprint. */
export interface BrowserFingerprintInput {
  readonly platform?: FingerprintPlatform
  readonly chromeMajorVersion?: string
  readonly chromeFullVersion?: string
  readonly userAgent?: string
  readonly locale?: string
  readonly acceptLanguage?: string
  readonly timezoneId?: string
  readonly viewport?: FingerprintViewport
  readonly screen?: FingerprintScreen
  readonly hardwareConcurrency?: number
  readonly deviceMemory?: 2 | 4 | 8 | 16 | 32
  readonly webrtcPolicy?: FingerprintWebRtcPolicy
  readonly proxyServer?: string | null
  readonly fingerprintSeed?: number
  readonly webglVendor?: string
  readonly webglRenderer?: string
  readonly cpuManufacturer?: FingerprintCpuManufacturer
  readonly audioSampleRate?: 44100 | 48000
  readonly audioMaxChannelCount?: 2 | 6
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function isValidProxyUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return false
    if (!parsed.hostname) return false
    return true
  } catch {
    return false
  }
}

const viewportSchema = z.object({
  width: z.number().int().min(800).max(3840),
  height: z.number().int().min(600).max(2160),
  deviceScaleFactor: z.number().min(1).max(3),
}).strict()

const screenSchema = z.object({
  width: z.number().int().min(800).max(5120),
  height: z.number().int().min(600).max(2880),
  colorDepth: z.number().int().refine(v => v === 24 || v === 30 || v === 32, 'colorDepth must be 24, 30, or 32'),
}).strict()

/** Strict validator for durable plaintext browser fingerprints. */
export const browserFingerprintSchema: z.ZodType<BrowserFingerprintConfig> = z.object({
  version: z.literal(1),
  seed: z.string().regex(/^[a-f0-9]{32}$/u, 'seed must be 32 lowercase hex characters'),
  platform: z.enum(['macOS', 'Windows', 'Linux']),
  platformString: z.string().min(1).max(64),
  chromeMajorVersion: z.string().regex(/^\d{2,3}$/u),
  chromeFullVersion: z.string().regex(/^\d{2,3}\.\d+\.\d+\.\d+$/u),
  userAgent: z.string().min(20).max(512),
  secChUa: z.string().min(10).max(256),
  secChUaPlatform: z.string().min(3).max(32),
  secChUaArch: z.enum(['arm', 'x86']),
  locale: z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u),
  acceptLanguage: z.string().min(2).max(128),
  timezoneId: z.string().min(1).max(64).refine(isValidTimezone, 'Invalid IANA timezone'),
  viewport: viewportSchema,
  screen: screenSchema,
  hardwareConcurrency: z.number().int().min(2).max(32),
  deviceMemory: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(32)]),
  webrtcPolicy: z.enum(['default', 'disable_non_proxied_udp']),
  proxyServer: z.string().min(8).max(512).refine(isValidProxyUrl, 'proxyServer must be a valid http(s) or socks5 URL').optional(),
  fingerprintSeed: z.number().int().min(1).max(2_147_483_647).optional(),
  webglVendor: z.string().min(1).max(160).optional(),
  webglRenderer: z.string().min(1).max(256).optional(),
  cpuManufacturer: z.enum(['Apple', 'Intel', 'AMD']).optional(),
  audioSampleRate: z.union([z.literal(44100), z.literal(48000)]).optional(),
  audioMaxChannelCount: z.union([z.literal(2), z.literal(6)]).optional(),
  lockedAt: z.iso.datetime(),
}).strict()

/** Partial input validator for user/admin fingerprint overrides. */
export const browserFingerprintInputSchema = z.object({
  platform: z.enum(['macOS', 'Windows', 'Linux']).optional(),
  chromeMajorVersion: z.string().regex(/^\d{2,3}$/u).optional(),
  chromeFullVersion: z.string().regex(/^\d{2,3}\.\d+\.\d+\.\d+$/u).optional(),
  userAgent: z.string().min(20).max(512).optional(),
  locale: z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u).optional(),
  acceptLanguage: z.string().min(2).max(128).optional(),
  timezoneId: z.string().min(1).max(64).refine(isValidTimezone, 'Invalid IANA timezone').optional(),
  viewport: viewportSchema.optional(),
  screen: screenSchema.optional(),
  hardwareConcurrency: z.number().int().min(2).max(32).optional(),
  deviceMemory: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(32)]).optional(),
  webrtcPolicy: z.enum(['default', 'disable_non_proxied_udp']).optional(),
  proxyServer: z.union([
    z.string().min(8).max(512).refine(isValidProxyUrl, 'proxyServer must be a valid http(s) or socks5 URL'),
    z.null(),
  ]).optional(),
  fingerprintSeed: z.number().int().min(1).max(2_147_483_647).optional(),
  webglVendor: z.string().min(1).max(160).optional(),
  webglRenderer: z.string().min(1).max(256).optional(),
  cpuManufacturer: z.enum(['Apple', 'Intel', 'AMD']).optional(),
  audioSampleRate: z.union([z.literal(44100), z.literal(48000)]).optional(),
  audioMaxChannelCount: z.union([z.literal(2), z.literal(6)]).optional(),
}).strict()

interface GeometryPreset {
  readonly viewport: FingerprintViewport
  readonly screen: FingerprintScreen
}

const MACOS_GEOMETRIES: readonly GeometryPreset[] = [
  { viewport: { width: 1440, height: 820, deviceScaleFactor: 2 }, screen: { width: 1440, height: 900, colorDepth: 30 } },
  { viewport: { width: 1512, height: 900, deviceScaleFactor: 2 }, screen: { width: 1512, height: 982, colorDepth: 30 } },
  { viewport: { width: 1680, height: 960, deviceScaleFactor: 2 }, screen: { width: 1680, height: 1050, colorDepth: 30 } },
  { viewport: { width: 1728, height: 1020, deviceScaleFactor: 2 }, screen: { width: 1728, height: 1117, colorDepth: 30 } },
  { viewport: { width: 1280, height: 740, deviceScaleFactor: 2 }, screen: { width: 1280, height: 800, colorDepth: 24 } },
  { viewport: { width: 1920, height: 1000, deviceScaleFactor: 2 }, screen: { width: 1920, height: 1080, colorDepth: 30 } },
]

const DESKTOP_GEOMETRIES: readonly GeometryPreset[] = [
  { viewport: { width: 1366, height: 700, deviceScaleFactor: 1 }, screen: { width: 1366, height: 768, colorDepth: 24 } },
  { viewport: { width: 1440, height: 820, deviceScaleFactor: 1 }, screen: { width: 1440, height: 900, colorDepth: 24 } },
  { viewport: { width: 1536, height: 800, deviceScaleFactor: 1.25 }, screen: { width: 1536, height: 864, colorDepth: 24 } },
  { viewport: { width: 1600, height: 840, deviceScaleFactor: 1 }, screen: { width: 1600, height: 900, colorDepth: 24 } },
  { viewport: { width: 1920, height: 1000, deviceScaleFactor: 1 }, screen: { width: 1920, height: 1080, colorDepth: 24 } },
  { viewport: { width: 1280, height: 740, deviceScaleFactor: 1.5 }, screen: { width: 1280, height: 800, colorDepth: 24 } },
]

const HARDWARE_POOL: readonly { readonly cores: number; readonly memory: 4 | 8 | 16 }[] = [
  { cores: 8, memory: 8 },
  { cores: 8, memory: 16 },
  { cores: 10, memory: 16 },
  { cores: 12, memory: 16 },
  { cores: 6, memory: 8 },
  { cores: 4, memory: 8 },
  { cores: 16, memory: 16 },
]

const LOCALE_POOL: readonly { readonly locale: string; readonly acceptLanguage: string; readonly timezoneId: string }[] = [
  { locale: 'zh-CN', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8', timezoneId: 'Asia/Shanghai' },
  { locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9', timezoneId: 'America/Los_Angeles' },
  { locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9,zh-CN;q=0.8', timezoneId: 'Asia/Singapore' },
  { locale: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9', timezoneId: 'Europe/London' },
  { locale: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8', timezoneId: 'Asia/Tokyo' },
]

const CHROME_VERSIONS: readonly { readonly major: string; readonly full: string }[] = [
  { major: '136', full: '136.0.7103.93' },
  { major: '135', full: '135.0.7049.115' },
  { major: '134', full: '134.0.6998.166' },
]

interface GpuPreset {
  readonly vendor: string
  readonly renderer: string
  readonly cpu: FingerprintCpuManufacturer
  readonly audioRate: 44100 | 48000
  readonly audioChannels: 2 | 6
}

const MACOS_GPUS: readonly GpuPreset[] = [
  { vendor: 'Apple', renderer: 'Apple M3 Pro', cpu: 'Apple', audioRate: 48000, audioChannels: 2 },
  { vendor: 'Apple', renderer: 'Apple M2', cpu: 'Apple', audioRate: 48000, audioChannels: 2 },
  { vendor: 'Apple', renderer: 'Apple M3', cpu: 'Apple', audioRate: 44100, audioChannels: 2 },
  { vendor: 'Apple', renderer: 'Apple M4', cpu: 'Apple', audioRate: 48000, audioChannels: 2 },
  { vendor: 'Apple', renderer: 'Apple M1 Pro', cpu: 'Apple', audioRate: 44100, audioChannels: 2 },
]

const WINDOWS_GPUS: readonly GpuPreset[] = [
  { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu: 'Intel', audioRate: 48000, audioChannels: 2 },
  { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu: 'AMD', audioRate: 44100, audioChannels: 6 },
  { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu: 'Intel', audioRate: 48000, audioChannels: 2 },
  { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu: 'AMD', audioRate: 44100, audioChannels: 2 },
  { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)', cpu: 'Intel', audioRate: 48000, audioChannels: 6 },
]

const LINUX_GPUS: readonly GpuPreset[] = [
  { vendor: 'Intel', renderer: 'Mesa Intel(R) Xe Graphics (TGL GT2)', cpu: 'Intel', audioRate: 48000, audioChannels: 2 },
  { vendor: 'AMD', renderer: 'AMD Radeon RX 6600 (radeonsi, navi23, LLVM 18.1.3)', cpu: 'AMD', audioRate: 48000, audioChannels: 2 },
  { vendor: 'NVIDIA Corporation', renderer: 'NVIDIA GeForce RTX 3060/PCIe/SSE2', cpu: 'Intel', audioRate: 44100, audioChannels: 2 },
]

function deriveNumericSeed(hexSeed: string): number {
  const raw = Number.parseInt(hexSeed.slice(0, 8), 16)
  return Math.max(1, raw % 2_147_483_647)
}

/** Return honest enforcement tier describing how strongly the active engine isolates deep fingerprints. */
export function fingerprintEnforcementLevel(engineKind: BrowserEngineKind): FingerprintEnforcementLevel {
  if (engineKind === 'camoucat_vnc' || engineKind === 'fingerprint_chromium_vnc') return 'cpp_kernel'
  if (engineKind === 'chromium_headed_vnc') return 'native_headed'
  return 'basic_flags'
}

/** Map Node `process.platform` to an OS-coherent fingerprint platform family. */
export function hostFingerprintPlatform(nodePlatform: NodeJS.Platform = process.platform): FingerprintPlatform {
  if (nodePlatform === 'darwin') return 'macOS'
  if (nodePlatform === 'win32') return 'Windows'
  return 'Linux'
}

/** Build an OS-coherent Chrome User-Agent and matching Client Hints headers. */
export function buildChromeUserAgent(
  platform: FingerprintPlatform,
  majorVersion: string,
  arch: 'arm' | 'x86',
): { userAgent: string; platformString: string; secChUa: string; secChUaPlatform: string; secChUaArch: 'arm' | 'x86' } {
  const secChUa = `"Chromium";v="${majorVersion}", "Google Chrome";v="${majorVersion}", "Not.A/Brand";v="99"`
  if (platform === 'macOS') {
    return {
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
      platformString: 'MacIntel',
      secChUa,
      secChUaPlatform: '"macOS"',
      secChUaArch: arch,
    }
  }
  if (platform === 'Windows') {
    return {
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
      platformString: 'Win32',
      secChUa,
      secChUaPlatform: '"Windows"',
      secChUaArch: 'x86',
    }
  }
  return {
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
    platformString: 'Linux x86_64',
    secChUa,
    secChUaPlatform: '"Linux"',
    secChUaArch: arch,
  }
}

/**
 * Compute a deterministic collision key for one profile's visible browser
 * fingerprint so multiple accounts on the same node stay distinct.
 * @param fp - validated browser fingerprint configuration.
 * @returns canonical collision key string.
 */
export function fingerprintCollisionKey(fp: Pick<BrowserFingerprintConfig,
  'platform' | 'chromeMajorVersion' | 'viewport' | 'screen' | 'hardwareConcurrency' | 'deviceMemory' | 'locale' | 'timezoneId' | 'proxyServer'>): string {
  return [
    fp.platform,
    fp.chromeMajorVersion,
    `${fp.viewport.width}x${fp.viewport.height}@${fp.viewport.deviceScaleFactor}`,
    `${fp.screen.width}x${fp.screen.height}x${fp.screen.colorDepth}`,
    `cpu${fp.hardwareConcurrency}`,
    `mem${fp.deviceMemory}`,
    fp.locale,
    fp.timezoneId,
    fp.proxyServer ? sanitizeProxyForDisplay(fp.proxyServer) : 'direct',
  ].join('|')
}

/**
 * Strip any embedded username/password from a proxy URL before UI/audit display.
 * @param proxyServer - configured proxy URL.
 * @returns scheme://host[:port] without credentials.
 */
export function sanitizeProxyForDisplay(proxyServer: string): string {
  try {
    const parsed = new URL(proxyServer)
    const port = parsed.port ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${parsed.hostname}${port}`
  } catch {
    return 'invalid-proxy'
  }
}

/**
 * Return a plaintext fingerprint view safe for Admin/User UI display (retains
 * every fingerprint field verbatim while masking any embedded proxy password).
 * @param fp - stored browser fingerprint configuration.
 * @returns plaintext display fingerprint with sanitized proxy URL if present.
 */
export function toPlaintextFingerprintView(
  fp: BrowserFingerprintConfig,
  engineKind: BrowserEngineKind = 'chromium_lite',
): BrowserFingerprintConfig & { readonly collisionKey: string; readonly enforcementLevel: FingerprintEnforcementLevel } {
  return {
    ...fp,
    ...(fp.proxyServer === undefined ? {} : { proxyServer: sanitizeProxyForDisplay(fp.proxyServer) }),
    collisionKey: fingerprintCollisionKey(fp),
    enforcementLevel: fingerprintEnforcementLevel(engineKind),
  }
}

/**
 * Generate a fresh OS-coherent, plaintext browser fingerprint that avoids
 * colliding with existing profiles on the same node.
 * @param options - host platform/arch, existing fingerprints on the node, and optional explicit overrides.
 * @returns validated persistent fingerprint configuration.
 */
export function generateUniqueFingerprint(options: {
  readonly hostPlatform?: FingerprintPlatform
  readonly hostArch?: 'arm' | 'x86'
  readonly hostChromeVersion?: { readonly major: string; readonly full: string }
  readonly existing?: readonly BrowserFingerprintConfig[]
  readonly overrides?: BrowserFingerprintInput
  readonly now?: Date
}): BrowserFingerprintConfig {
  const platform = options.overrides?.platform ?? options.hostPlatform ?? hostFingerprintPlatform()
  const arch = options.hostArch ?? (process.arch === 'arm64' ? 'arm' : 'x86')
  const existingKeys = new Set((options.existing ?? []).map(fingerprintCollisionKey))
  const geometries = platform === 'macOS' ? MACOS_GEOMETRIES : DESKTOP_GEOMETRIES
  const defaultLocale = LOCALE_POOL[0]!
  const nowIso = (options.now ?? new Date()).toISOString()

  let chosen: BrowserFingerprintConfig | undefined
  // Try distinct combinations of geometry, hardware, and Chrome minor version before falling back to locale variation.
  outer:
  for (let locIdx = 0; locIdx < LOCALE_POOL.length; locIdx++) {
    const locPreset = locIdx === 0 ? defaultLocale : LOCALE_POOL[locIdx]!
    for (let gIdx = 0; gIdx < geometries.length; gIdx++) {
      for (let hIdx = 0; hIdx < HARDWARE_POOL.length; hIdx++) {
        const g = geometries[(gIdx + (options.existing?.length ?? 0)) % geometries.length]!
        const h = HARDWARE_POOL[(hIdx + gIdx + (options.existing?.length ?? 0)) % HARDWARE_POOL.length]!
        const ver = options.hostChromeVersion ?? CHROME_VERSIONS[(gIdx + hIdx) % CHROME_VERSIONS.length]!
        const major = options.overrides?.chromeMajorVersion ?? ver.major
        const full = options.overrides?.chromeFullVersion ?? (major === ver.major ? ver.full : `${major}.0.0.0`)
        const ua = buildChromeUserAgent(platform, major, arch)
        const proxyServer = options.overrides?.proxyServer ?? undefined
        const gpuPool = platform === 'macOS' ? MACOS_GPUS : platform === 'Windows' ? WINDOWS_GPUS : LINUX_GPUS
        const gpu = gpuPool[(gIdx + hIdx + (options.existing?.length ?? 0)) % gpuPool.length]!
        const hexSeed = randomBytes(16).toString('hex')
        const candidate: BrowserFingerprintConfig = {
          version: 1,
          seed: hexSeed,
          platform,
          platformString: ua.platformString,
          chromeMajorVersion: major,
          chromeFullVersion: full,
          userAgent: options.overrides?.userAgent ?? ua.userAgent,
          secChUa: ua.secChUa,
          secChUaPlatform: ua.secChUaPlatform,
          secChUaArch: ua.secChUaArch,
          locale: options.overrides?.locale ?? locPreset.locale,
          acceptLanguage: options.overrides?.acceptLanguage ?? locPreset.acceptLanguage,
          timezoneId: options.overrides?.timezoneId ?? locPreset.timezoneId,
          viewport: options.overrides?.viewport ?? g.viewport,
          screen: options.overrides?.screen ?? g.screen,
          hardwareConcurrency: options.overrides?.hardwareConcurrency ?? h.cores,
          deviceMemory: options.overrides?.deviceMemory ?? h.memory,
          webrtcPolicy: options.overrides?.webrtcPolicy ?? (proxyServer ? 'disable_non_proxied_udp' : 'default'),
          ...(proxyServer === undefined ? {} : { proxyServer }),
          fingerprintSeed: options.overrides?.fingerprintSeed ?? deriveNumericSeed(hexSeed),
          webglVendor: options.overrides?.webglVendor ?? gpu.vendor,
          webglRenderer: options.overrides?.webglRenderer ?? gpu.renderer,
          cpuManufacturer: options.overrides?.cpuManufacturer ?? gpu.cpu,
          audioSampleRate: options.overrides?.audioSampleRate ?? gpu.audioRate,
          audioMaxChannelCount: options.overrides?.audioMaxChannelCount ?? gpu.audioChannels,
          lockedAt: nowIso,
        }
        if (!existingKeys.has(fingerprintCollisionKey(candidate))) {
          chosen = candidate
          break outer
        }
        if (chosen === undefined) chosen = candidate
      }
    }
  }
  return browserFingerprintSchema.parse(chosen!)
}

/**
 * Apply explicit user/admin edits to an existing persistent fingerprint without
 * re-randomizing untouched fields or altering the profile seed.
 * @param current - existing persisted fingerprint.
 * @param patch - validated explicit field updates.
 * @param now - revision timestamp.
 * @returns updated persistent fingerprint.
 */
export function mergeFingerprintUpdate(
  current: BrowserFingerprintConfig,
  patch: BrowserFingerprintInput,
  now: Date = new Date(),
): BrowserFingerprintConfig {
  const platform = patch.platform ?? current.platform
  const major = patch.chromeMajorVersion ?? current.chromeMajorVersion
  const uaBundle = buildChromeUserAgent(platform, major, current.secChUaArch)
  const nextProxy = patch.proxyServer === undefined
    ? current.proxyServer
    : patch.proxyServer === null
      ? undefined
      : patch.proxyServer
  const merged: BrowserFingerprintConfig = {
    version: 1,
    seed: current.seed,
    platform,
    platformString: uaBundle.platformString,
    chromeMajorVersion: major,
    chromeFullVersion: patch.chromeFullVersion ?? (major === current.chromeMajorVersion ? current.chromeFullVersion : `${major}.0.0.0`),
    userAgent: patch.userAgent ?? (platform !== current.platform || major !== current.chromeMajorVersion ? uaBundle.userAgent : current.userAgent),
    secChUa: uaBundle.secChUa,
    secChUaPlatform: uaBundle.secChUaPlatform,
    secChUaArch: uaBundle.secChUaArch,
    locale: patch.locale ?? current.locale,
    acceptLanguage: patch.acceptLanguage ?? current.acceptLanguage,
    timezoneId: patch.timezoneId ?? current.timezoneId,
    viewport: patch.viewport ?? current.viewport,
    screen: patch.screen ?? current.screen,
    hardwareConcurrency: patch.hardwareConcurrency ?? current.hardwareConcurrency,
    deviceMemory: patch.deviceMemory ?? current.deviceMemory,
    webrtcPolicy: patch.webrtcPolicy ?? current.webrtcPolicy,
    ...(nextProxy === undefined ? {} : { proxyServer: nextProxy }),
    ...(patch.fingerprintSeed ?? current.fingerprintSeed ? { fingerprintSeed: patch.fingerprintSeed ?? current.fingerprintSeed } : {}),
    ...(patch.webglVendor ?? current.webglVendor ? { webglVendor: patch.webglVendor ?? current.webglVendor } : {}),
    ...(patch.webglRenderer ?? current.webglRenderer ? { webglRenderer: patch.webglRenderer ?? current.webglRenderer } : {}),
    ...(patch.cpuManufacturer ?? current.cpuManufacturer ? { cpuManufacturer: patch.cpuManufacturer ?? current.cpuManufacturer } : {}),
    ...(patch.audioSampleRate ?? current.audioSampleRate ? { audioSampleRate: patch.audioSampleRate ?? current.audioSampleRate } : {}),
    ...(patch.audioMaxChannelCount ?? current.audioMaxChannelCount ? { audioMaxChannelCount: patch.audioMaxChannelCount ?? current.audioMaxChannelCount } : {}),
    lockedAt: now.toISOString(),
  }
  return browserFingerprintSchema.parse(merged)
}

/**
 * Translate a persisted plaintext fingerprint into exact Camoucat C++ kernel
 * environment payloads (`CAMOU_CONFIG_1`, `CAMOU_PREFS_1`, and bundled OS fontconfig target).
 * @param fp - validated profile fingerprint.
 * @param options - container/host proxy rewriting options.
 * @returns deterministic Camoucat launch payload.
 */
export function buildCamoucatLaunchPayload(
  fp: BrowserFingerprintConfig,
  options: { readonly rewriteLoopbackProxyHost?: string; readonly firefoxMajorVersion?: string } = {},
): {
  readonly fontOs: 'macos' | 'windows' | 'linux'
  readonly camouConfig: Record<string, unknown>
  readonly camouPrefs: Record<string, string | number | boolean>
} {
  const ffMajor = options.firefoxMajorVersion ?? '146'
  const fontOs: 'macos' | 'windows' | 'linux' = fp.platform === 'macOS' ? 'macos' : fp.platform === 'Windows' ? 'windows' : 'linux'
  const firefoxUa = fp.platform === 'macOS'
    ? `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${ffMajor}.0) Gecko/20100101 Firefox/${ffMajor}.0`
    : fp.platform === 'Windows'
      ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${ffMajor}.0) Gecko/20100101 Firefox/${ffMajor}.0`
      : `Mozilla/5.0 (X11; Linux x86_64; rv:${ffMajor}.0) Gecko/20100101 Firefox/${ffMajor}.0`
  const appVersion = fp.platform === 'macOS' ? '5.0 (Macintosh)' : fp.platform === 'Windows' ? '5.0 (Windows)' : '5.0 (X11)'
  const oscpu = fp.platform === 'macOS' ? 'Intel Mac OS X 10.15' : fp.platform === 'Windows' ? 'Windows NT 10.0; Win64; x64' : 'Linux x86_64'
  const [langPart, regionPart] = fp.locale.split('-')
  const availOffset = fp.platform === 'macOS' ? 38 : 40
  const gpuFallback = fp.platform === 'macOS' ? MACOS_GPUS[0]! : fp.platform === 'Windows' ? WINDOWS_GPUS[0]! : LINUX_GPUS[0]!

  const camouConfig: Record<string, unknown> = {
    'navigator.userAgent': firefoxUa,
    'navigator.appVersion': appVersion,
    'navigator.oscpu': oscpu,
    'navigator.platform': fp.platformString,
    'navigator.hardwareConcurrency': fp.hardwareConcurrency,
    'navigator.maxTouchPoints': 0,
    'headers.User-Agent': firefoxUa,
    'headers.Accept-Language': fp.acceptLanguage,
    'locale:language': langPart || 'en',
    ...(regionPart ? { 'locale:region': regionPart.toUpperCase() } : {}),
    'locale:all': fp.locale,
    'timezone': fp.timezoneId,
    'screen.width': fp.screen.width,
    'screen.height': fp.screen.height,
    'screen.availWidth': fp.screen.width,
    'screen.availHeight': Math.max(480, fp.screen.height - availOffset),
    'screen.colorDepth': fp.screen.colorDepth,
    'screen.pixelDepth': fp.screen.colorDepth,
    'window.devicePixelRatio': fp.viewport.deviceScaleFactor,
    'webGl:vendor': fp.webglVendor ?? gpuFallback.vendor,
    'webGl:renderer': fp.webglRenderer ?? gpuFallback.renderer,
    'cpu:arch': fp.secChUaArch === 'arm' ? 'arm64' : 'x86_64',
    'cpu:manufacturer': fp.cpuManufacturer ?? gpuFallback.cpu,
    'AudioContext:sampleRate': fp.audioSampleRate ?? gpuFallback.audioRate,
    'AudioContext:maxChannelCount': fp.audioMaxChannelCount ?? gpuFallback.audioChannels,
    'mediaDevices:enabled': true,
    'mediaDevices:micros': 1,
    'mediaDevices:webcams': 1,
    'mediaDevices:speakers': 2,
  }

  const camouPrefs: Record<string, string | number | boolean> = {
    // Ensure graceful shutdown flushes Cookies + LSNG localStorage + IndexedDB cleanly.
    'toolkit.shutdown.fastShutdownStage': 0,
    'intl.locale.requested': fp.locale,
    // Keep Canvas bit-deterministic across restarts for long-lived logged-in accounts.
    'privacy.fingerprintingProtection': false,
    'privacy.fingerprintingProtection.pbmode': false,
    'privacy.baselineFingerprintingProtection': false,
    'privacy.trackingprotection.fingerprinting.enabled': false,
    // Avoid Speech Dispatcher warning banner in minimal headless Xvfb containers.
    'media.webspeech.synth.enabled': false,
    ...(fp.platform === 'Windows' ? { 'javascript.options.use_ucrt_math': true } : {}),
  }

  if (fp.proxyServer) {
    try {
      const parsed = new URL(fp.proxyServer)
      const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
      const host = isLoopback && options.rewriteLoopbackProxyHost ? options.rewriteLoopbackProxyHost : parsed.hostname
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : parsed.protocol.startsWith('socks') ? 1080 : 80))
      if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
        camouPrefs['network.proxy.type'] = 1
        camouPrefs['network.proxy.socks'] = host
        camouPrefs['network.proxy.socks_port'] = port
        camouPrefs['network.proxy.socks_version'] = 5
        camouPrefs['network.proxy.socks_remote_dns'] = true
      } else {
        camouPrefs['network.proxy.type'] = 1
        camouPrefs['network.proxy.http'] = host
        camouPrefs['network.proxy.http_port'] = port
        camouPrefs['network.proxy.ssl'] = host
        camouPrefs['network.proxy.ssl_port'] = port
        camouPrefs['network.proxy.share_proxy_settings'] = true
      }
    } catch {
      camouPrefs['network.proxy.type'] = 0
    }
  } else {
    camouPrefs['network.proxy.type'] = 0
  }

  return { fontOs, camouConfig, camouPrefs }
}

/**
 * Build C++ kernel-level launch flags for `adryfish/fingerprint-chromium`.
 * Uses native C++ `--fingerprint*` flags instead of fragile CDP Emulation overrides.
 */
export function buildFingerprintChromiumArgs(options: {
  readonly userDataDir: string
  readonly profileDirectory?: string
  readonly fingerprint: BrowserFingerprintConfig
  readonly remoteDebuggingPort?: number
  readonly startUrl?: string
  readonly rewriteLoopbackProxyHost?: string
}): string[] {
  const { userDataDir, profileDirectory, fingerprint, remoteDebuggingPort, startUrl = 'about:blank', rewriteLoopbackProxyHost } = options
  const seedInt = fingerprint.fingerprintSeed ?? deriveNumericSeed(fingerprint.seed)
  const fpPlatform = fingerprint.platform === 'macOS' ? 'macos' : fingerprint.platform === 'Windows' ? 'windows' : 'linux'
  let proxyArg: string | undefined
  if (fingerprint.proxyServer) {
    if (rewriteLoopbackProxyHost) {
      try {
        const parsed = new URL(fingerprint.proxyServer)
        if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
          parsed.hostname = rewriteLoopbackProxyHost
        }
        proxyArg = parsed.toString().replace(/\/$/u, '')
      } catch {
        proxyArg = fingerprint.proxyServer
      }
    } else {
      proxyArg = fingerprint.proxyServer
    }
  }
  return [
    `--user-data-dir=${userDataDir}`,
    ...(profileDirectory ? [`--profile-directory=${profileDirectory}`] : []),
    ...(remoteDebuggingPort !== undefined ? ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${remoteDebuggingPort}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync-preferences',
    `--fingerprint=${seedInt}`,
    `--fingerprint-platform=${fpPlatform}`,
    '--fingerprint-brand=Chrome',
    `--fingerprint-brand-version=${fingerprint.chromeFullVersion}`,
    `--fingerprint-hardware-concurrency=${fingerprint.hardwareConcurrency}`,
    `--timezone=${fingerprint.timezoneId}`,
    `--lang=${fingerprint.locale}`,
    `--window-size=${fingerprint.viewport.width},${fingerprint.viewport.height}`,
    ...(fingerprint.webrtcPolicy === 'disable_non_proxied_udp'
      ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
      : []),
    ...(proxyArg ? [`--proxy-server=${proxyArg}`] : []),
    startUrl,
  ]
}

const FINGERPRINT_MANIFEST_NAME = 'fingerprint.json'

/**
 * Atomically persist the plaintext fingerprint manifest into a managed profile directory.
 * @param profileDir - absolute path to the profile's durable storage directory.
 * @param fingerprint - validated persistent fingerprint configuration.
 */
export function writeFingerprintManifest(profileDir: string, fingerprint: BrowserFingerprintConfig): void {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const target = join(profileDir, FINGERPRINT_MANIFEST_NAME)
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, `${JSON.stringify(fingerprint, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, target)
}

/**
 * Read a profile's persisted plaintext fingerprint manifest from disk, if present.
 * @param profileDir - absolute path to the profile's durable storage directory.
 * @returns validated fingerprint configuration, or undefined if no manifest exists yet.
 */
export function readFingerprintManifest(profileDir: string): BrowserFingerprintConfig | undefined {
  const target = join(profileDir, FINGERPRINT_MANIFEST_NAME)
  if (!existsSync(target)) return undefined
  return browserFingerprintSchema.parse(JSON.parse(readFileSync(target, 'utf8')))
}
