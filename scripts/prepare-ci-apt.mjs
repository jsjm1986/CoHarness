/** Canonical Ubuntu repositories with mirror failover and bounded APT networking for ephemeral CI images. */
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Canonical HTTP archive: Canonical does not serve reliable TLS on archive/security hosts; APT verifies Signed-By GPG keys. */
const CANONICAL_ARCHIVE = 'http://archive.ubuntu.com/ubuntu/'
/** Azure mirror supports HTTPS and stays as a secondary failover when archive.ubuntu.com stalls. */
const AZURE_ARCHIVE_HTTPS = 'https://azure.archive.ubuntu.com/ubuntu/'

/** Network, repository-validation, and lock limits shared by hosted APT consumers. */
export const NETWORK_POLICY = `Acquire::http::Timeout "20";
Acquire::https::Timeout "20";
Acquire::Retries "0";
Acquire::Languages "none";
APT::Update::Error-Mode "any";
DPkg::Lock::Timeout "30";
`

function sourceExists(filename) {
  try {
    lstatSync(filename)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function writeChanged(filename, text) {
  if (sourceExists(filename) && readFileSync(filename, 'utf8') === text) return false
  const temporary = `${filename}.dsh-ci-${process.pid}.tmp`
  writeFileSync(temporary, text, { flag: 'wx', mode: 0o644 })
  renameSync(temporary, filename)
  return true
}

function normalizeSourceUris(previous) {
  return previous
    .replace(/\bhttps?:\/\/azure\.archive\.ubuntu\.com\/ubuntu\/?(?=\s|$)/g, CANONICAL_ARCHIVE)
    .replace(/\bhttps:\/\/(archive|security)\.ubuntu\.com\/ubuntu(\/?)(?=\s|$)/g, 'http://$1.ubuntu.com/ubuntu$2')
    .replace(/\bhttp:\/\/ports\.ubuntu\.com\/ubuntu-ports(\/?)(?=\s|$)/g, 'https://ports.ubuntu.com/ubuntu-ports$1')
}

function rewriteMirrorList(previous) {
  const trailingNewline = previous.endsWith('\n')
  const rawLines = (trailingNewline ? previous.slice(0, -1) : previous).split('\n')
  let sawAzure = false
  const entries = []
  for (const line of rawLines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      entries.push({ kind: 'verbatim', line })
      continue
    }
    const parts = trimmed.split(/\s+/)
    let uri = parts[0] ?? ''
    const metadata = parts.slice(1)
    if (/^https?:\/\/azure\.archive\.ubuntu\.com\/ubuntu\/?$/.test(uri)) {
      sawAzure = true
      uri = AZURE_ARCHIVE_HTTPS
    } else if (/^https?:\/\/archive\.ubuntu\.com\/ubuntu\/?$/.test(uri)) {
      uri = CANONICAL_ARCHIVE
    } else if (/^https?:\/\/security\.ubuntu\.com\/ubuntu\/?$/.test(uri)) {
      uri = 'http://security.ubuntu.com/ubuntu/'
    } else if (/^http:\/\/ports\.ubuntu\.com\/ubuntu-ports\/?$/.test(uri)) {
      uri = 'https://ports.ubuntu.com/ubuntu-ports/'
    }
    entries.push({ kind: 'mirror', uri, metadata })
  }
  const mirrors = entries.filter(entry => entry.kind === 'mirror')
  const hasPriority = mirrors.some(entry => entry.metadata.some(token => /^priority:\d+$/.test(token)))
  const metadataByUri = new Map()
  for (const entry of mirrors) {
    if (!metadataByUri.has(entry.uri)) {
      metadataByUri.set(entry.uri, entry.metadata.filter(token => !/^priority:\d+$/.test(token)))
    }
  }
  const ordered = []
  const seen = new Set()
  const pushMirror = (uri, metadata) => {
    if (seen.has(uri)) return
    seen.add(uri)
    ordered.push({ uri, metadata })
  }
  if (sawAzure) {
    pushMirror(CANONICAL_ARCHIVE, metadataByUri.get(CANONICAL_ARCHIVE) ?? [])
    pushMirror(AZURE_ARCHIVE_HTTPS, metadataByUri.get(AZURE_ARCHIVE_HTTPS) ?? [])
  }
  for (const entry of mirrors) {
    pushMirror(entry.uri, entry.metadata.filter(token => !/^priority:\d+$/.test(token)))
  }
  let priority = 1
  const out = []
  let mirrorIndex = 0
  const formatMirror = (item) => {
    const tokens = hasPriority ? [...item.metadata, `priority:${priority++}`] : item.metadata
    return tokens.length > 0 ? `${item.uri}\t${tokens.join('\t')}` : item.uri
  }
  for (const entry of entries) {
    if (entry.kind === 'verbatim') {
      out.push(entry.line)
    } else if (mirrorIndex < ordered.length) {
      out.push(formatMirror(ordered[mirrorIndex++]))
    }
  }
  while (mirrorIndex < ordered.length) {
    out.push(formatMirror(ordered[mirrorIndex++]))
  }
  return out.join('\n') + (trailingNewline ? '\n' : '')
}

/** Configure an ephemeral Ubuntu image; retain repository suites and signing keys.
 * @param aptDirectory Ubuntu's existing APT directory, or a private fixture.
 * @returns Files whose contents change.
 * @throws On source I/O failures, including an existing dangling source link.
 */
export function prepareHostedApt(aptDirectory) {
  const candidates = [
    join(aptDirectory, 'sources.list'),
    join(aptDirectory, 'apt-mirrors.txt'),
  ]
  const sourcesDirectory = join(aptDirectory, 'sources.list.d')
  if (sourceExists(sourcesDirectory)) {
    for (const entry of readdirSync(sourcesDirectory)) {
      if (/\.(?:list|sources)$/.test(entry)) candidates.push(join(sourcesDirectory, entry))
    }
  }
  const changed = []
  for (const filename of candidates) {
    if (!sourceExists(filename)) continue
    const previous = readFileSync(filename, 'utf8')
    const next = basename(filename) === 'apt-mirrors.txt'
      ? rewriteMirrorList(previous)
      : normalizeSourceUris(previous)
    if (next !== previous && writeChanged(filename, next)) changed.push(filename)
  }
  const policy = join(aptDirectory, 'apt.conf.d', '98-dsh-ci-network')
  if (writeChanged(policy, NETWORK_POLICY)) changed.push(policy)
  return changed
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--apply') {
    throw new Error('Usage: node scripts/prepare-ci-apt.mjs --apply')
  }
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    throw new Error('prepare-ci-apt requires root on an ephemeral Ubuntu runner')
  }
  for (const filename of prepareHostedApt('/etc/apt')) console.log(`prepare-ci-apt: configured ${filename}`)
}
