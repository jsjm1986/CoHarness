import { describe, expect, it } from 'vitest'
import {
  CLASH_MULTIPORT_GUIDE,
  classifyProxyExitRisk,
  findExitIpCollisions,
  lookupExitIpAsn,
  parseCloudflareTrace,
  probeProxyExit,
} from '../src/browser-profile-proxy-check.ts'

describe('browser-profile-proxy-check', () => {
  it('parses Cloudflare trace output and rejects missing exit IP', () => {
    const parsed = parseCloudflareTrace('fl=933f15\nip=51.68.172.127\ncolo=FRA\nloc=DE\n')
    expect(parsed).toEqual({ ip: '51.68.172.127', countryCode: 'DE', colo: 'FRA' })
    expect(() => parseCloudflareTrace('fl=1\ncolo=SJC\n')).toThrow(/exit IP/u)
  })

  it('classifies datacenter ASNs (OVH/AWS/Hetzner) as high risk and ISP ASNs as low risk', () => {
    expect(classifyProxyExitRisk('AS16276', 'OVH - OVH SAS, FR')).toMatchObject({
      risk: 'high_datacenter',
      signals: ['ovh'],
    })
    expect(classifyProxyExitRisk('AS7922', 'COMCAST-7922, US')).toEqual({
      risk: 'low_isp_or_residential',
      signals: [],
    })
    expect(classifyProxyExitRisk(null, null)).toEqual({
      risk: 'unknown',
      signals: [],
    })
  })

  it('looks up ASN & org via Team Cymru DNS TXT records and handles IPv6/missing records cleanly', async () => {
    const resolveTxt = async (host: string): Promise<string[][]> => {
      if (host === '127.172.68.51.origin.asn.cymru.com') return [['16276 | 51.68.0.0/16 | FR | ripencc | 1993-09-01']]
      if (host === 'AS16276.asn.cymru.com') return [['16276 | FR | ripencc | 2001-02-15 | OVH - OVH SAS, FR']]
      throw new Error('NXDOMAIN')
    }
    expect(await lookupExitIpAsn('51.68.172.127', resolveTxt)).toEqual({
      asn: 'AS16276',
      org: 'OVH - OVH SAS, FR',
    })
    expect(await lookupExitIpAsn('2001:db8::1', resolveTxt)).toEqual({ asn: null, org: null })
  })

  it('removes proxy credentials from both probe results and diagnostics', async () => {
    const proxy = 'http://fixture:placeholder@localhost:5555'
    const result = await probeProxyExit(proxy, {
      fetchTrace: async () => 'ip=192.0.2.1\nloc=US\n',
      resolveTxtRecords: async () => [],
    })
    expect(result.proxyServer).toBe('http://localhost:5555')
    await expect(probeProxyExit(proxy, { fetchTrace: async () => { throw new Error(proxy) } }))
      .rejects.not.toThrow('placeholder')
  })

  it('probes exit IP with fallback URLs, recommends geo timezone/locale, and detects peer IP collisions', async () => {
    let calls = 0
    const res = await probeProxyExit('http://127.0.0.1:7897', {
      fetchTrace: async () => {
        calls++
        if (calls === 1) throw new Error('primary failed')
        return 'ip=51.68.172.127\nloc=DE\ncolo=FRA\n'
      },
      resolveTxtRecords: async (host) => host.includes('origin')
        ? [['16276 | 51.68.0.0/16 | FR | ripencc | 1993-09-01']]
        : [['16276 | FR | ripencc | 2001-02-15 | OVH - OVH SAS, FR']],
      now: () => new Date('2026-12-26T00:00:00.000Z'),
    })
    expect(res).toMatchObject({
      proxyServer: 'http://127.0.0.1:7897',
      exitIp: '51.68.172.127',
      countryCode: 'DE',
      asn: 'AS16276',
      org: 'OVH - OVH SAS, FR',
      risk: 'high_datacenter',
      suggestedTimezone: 'Europe/Berlin',
      suggestedLocale: 'de-DE',
      checkedAt: '2026-12-26T00:00:00.000Z',
    })

    const collisions = findExitIpCollisions(
      { id: 'p1', lastExitIp: '51.68.172.127', siteTags: ['github.com', 'google.com'] },
      [
        { id: 'p1', displayName: 'Self', lastExitIp: '51.68.172.127', siteTags: ['github.com'] },
        { id: 'p2', displayName: 'Peer Same IP', lastExitIp: '51.68.172.127', siteTags: ['GitHub.com', 'x.com'] },
        { id: 'p3', displayName: 'Peer Other IP', lastExitIp: '1.2.3.4', siteTags: ['github.com'] },
      ],
    )
    expect(collisions).toEqual([{ profileId: 'p2', displayName: 'Peer Same IP', sharedSiteTags: ['GitHub.com'] }])
    expect(CLASH_MULTIPORT_GUIDE).toContain('listeners:')
  })
})
