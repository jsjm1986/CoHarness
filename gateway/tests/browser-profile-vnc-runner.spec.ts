import { describe, expect, it } from 'vitest'
import {
  buildCamoucatLaunchPayload,
  buildFingerprintChromiumArgs,
  fingerprintEnforcementLevel,
  generateUniqueFingerprint,
} from '../src/browser-profile-fingerprint.ts'
import { buildDockerVncRunArgs, resolveVncBackend } from '../src/browser-profile-vnc-runner.ts'

describe('browser-profile-vnc-runner & C++ engine builders', () => {
  it('resolves VNC display backend priority across Linux, macOS/Windows Docker, and native VNC', () => {
    expect(resolveVncBackend('auto', { hasXvfb: true, dockerImageReady: true, hasNativeVnc: true })).toBe('xvfb_native')
    expect(resolveVncBackend('auto', { hasXvfb: false, dockerImageReady: true, hasNativeVnc: true })).toBe('docker_xvfb')
    expect(resolveVncBackend('auto', { hasXvfb: false, dockerImageReady: false, hasNativeVnc: true })).toBe('native_headed')
    expect(resolveVncBackend('auto', { hasXvfb: false, dockerImageReady: false, hasNativeVnc: false })).toBeNull()
    expect(resolveVncBackend('docker_xvfb', { hasXvfb: true, dockerImageReady: true, hasNativeVnc: false })).toBe('docker_xvfb')
    expect(resolveVncBackend('xvfb_native', { hasXvfb: false, dockerImageReady: true, hasNativeVnc: false })).toBeNull()
  })

  it('reports honest fingerprint enforcement tiers per engine kind', () => {
    expect(fingerprintEnforcementLevel('camoucat_vnc')).toBe('cpp_kernel')
    expect(fingerprintEnforcementLevel('fingerprint_chromium_vnc')).toBe('cpp_kernel')
    expect(fingerprintEnforcementLevel('chromium_headed_vnc')).toBe('native_headed')
    expect(fingerprintEnforcementLevel('chromium_lite')).toBe('basic_flags')
  })

  it('builds deterministic Camoucat C++ payloads with graceful storage flush, deterministic canvas, and loopback proxy rewrite', () => {
    const fp = generateUniqueFingerprint({
      hostPlatform: 'Windows',
      hostArch: 'x86',
      overrides: {
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        proxyServer: 'http://127.0.0.1:7897',
      },
    })
    const payload = buildCamoucatLaunchPayload(fp, { rewriteLoopbackProxyHost: 'host.docker.internal' })
    expect(payload.fontOs).toBe('windows')
    expect(payload.camouConfig['navigator.platform']).toBe('Win32')
    expect(payload.camouConfig['timezone']).toBe('Europe/Berlin')
    expect(payload.camouConfig['webGl:renderer']).toBeTruthy()
    expect(payload.camouPrefs['toolkit.shutdown.fastShutdownStage']).toBe(0)
    expect(payload.camouPrefs['privacy.baselineFingerprintingProtection']).toBe(false)
    expect(payload.camouPrefs['javascript.options.use_ucrt_math']).toBe(true)
    expect(payload.camouPrefs['network.proxy.http']).toBe('host.docker.internal')
    expect(payload.camouPrefs['network.proxy.http_port']).toBe(7897)
  })

  it('builds Fingerprint-Chromium C++ CLI flags and Docker VNC container args without attaching CDP', () => {
    const fp = generateUniqueFingerprint({
      hostPlatform: 'macOS',
      hostArch: 'arm',
      overrides: { proxyServer: 'socks5://127.0.0.1:7901', timezoneId: 'America/Los_Angeles', locale: 'en-US' },
    })
    const cli = buildFingerprintChromiumArgs({
      userDataDir: '/profile',
      fingerprint: fp,
      rewriteLoopbackProxyHost: 'host.docker.internal',
    })
    expect(cli.some(a => a.startsWith('--fingerprint='))).toBe(true)
    expect(cli).toContain('--fingerprint-platform=macos')
    expect(cli).toContain('--fingerprint-brand=Chrome')
    expect(cli).toContain('--proxy-server=socks5://host.docker.internal:7901')
    expect(cli.some(a => a.startsWith('--remote-debugging-port'))).toBe(false)

    const dockerArgs = buildDockerVncRunArgs({
      containerName: 'dsh-bp-test123',
      image: 'coharness-browser-xvfb:poc',
      engineKind: 'camoucat_vnc',
      vncHostPort: 15999,
      vncPassword: 'secret',
      profileDir: '/tmp/p1',
      fingerprint: fp,
      camoucatDockerDir: '/opt/camoucat-host',
    })
    expect(dockerArgs).toContain('--add-host=host.docker.internal:host-gateway')
    expect(dockerArgs).toContain('127.0.0.1:15999:5900')
    expect(dockerArgs).toContain('/opt/camoucat-host:/opt/camoucat:ro')
    expect(dockerArgs.some(a => a.startsWith('CAMOU_CONFIG_1='))).toBe(true)
    expect(dockerArgs.some(a => a.startsWith('CAMOU_PREFS_1='))).toBe(true)
  })
})
