/** XLSX preview copies without DrawingML parts; worksheet XML and source bytes remain untouched. */
import { Unzip, UnzipInflate, unzipSync, zipSync } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import type { ExcelUnsupportedFeature } from './model.ts'
import { ExcelPreviewError } from './error.ts'

/** Verify the directory and count actual output before passing any XML to a workbook reader. */
function readParts(source: Uint8Array, maxExpandedBytes: number): Map<string, Uint8Array> {
  const sizes = new Map<string, number>()
  let total = 0
  unzipSync(source, { filter({ name, originalSize }) {
    total += originalSize
    if (total > maxExpandedBytes) throw new ExcelPreviewError('tooLarge')
    if (sizes.has(name)) throw new ExcelPreviewError('invalid')
    sizes.set(name, originalSize)
    return false
  } })
  const fileCount = sizes.size
  const files = new Map<string, Uint8Array>()
  const unzip = new Unzip((file) => {
    const size = sizes.get(file.name)
    if (size === undefined) throw new ExcelPreviewError('invalid')
    sizes.delete(file.name)
    const output = new Uint8Array(size)
    let written = 0
    file.ondata = (error, chunk, final) => {
      if (error) throw error
      if (chunk.byteLength > size - written) throw new ExcelPreviewError('invalid')
      output.set(chunk, written)
      written += chunk.byteLength
      if (final) {
        if (written !== size) throw new ExcelPreviewError('invalid')
        files.set(file.name, output)
      }
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  // Limit the inflater's transient output between byte-count checks.
  const chunkSize = 2048
  for (let offset = 0; offset < source.byteLength; offset += chunkSize) {
    const end = Math.min(source.byteLength, offset + chunkSize)
    unzip.push(source.subarray(offset, end), end === source.byteLength)
  }
  if (files.size !== fileCount) throw new ExcelPreviewError('invalid')
  return files
}

/** Owns the unpacked preview copy and its detected unsupported content. */
export class XlsxPreviewArchive {
  /** Detected workbook content that the preview does not display. */
  readonly unsupportedFeatures = new Set<ExcelUnsupportedFeature>()
  private readonly files: Map<string, Uint8Array>
  private readonly parts = new Map<string, Uint8Array>()

  /**
   * Read an archive without modifying the borrowed source buffer.
   * @param bytes - Complete XLSX source bytes.
   * @param maxExpandedBytes - Combined byte limit across all unpacked entries.
   * @throws When the archive exceeds the limit or its members are ambiguous or incomplete.
   */
  constructor(bytes: Uint8Array<ArrayBuffer>, maxExpandedBytes: number) {
    this.files = readParts(bytes, maxExpandedBytes)
    for (const [path, bytes] of this.files) {
      if (path.endsWith('/')) continue
      const key = partKey(path)
      if (this.parts.has(key)) throw new Error(`Ambiguous XLSX part: ${path}`)
      this.parts.set(key, bytes)
    }
  }

  /**
   * Omit DrawingML parts before ExcelJS parses them; callers must also ignore worksheet drawing references.
   * @returns A stored ZIP containing only the verified retained parts.
   */
  withoutDrawings(): Uint8Array<ArrayBuffer> {
    const omitted = new Set<string>()
    for (const [path, bytes] of this.files) {
      // ExcelJS also discovers unreferenced drawings in its conventional directory.
      if (/^xl\/drawings\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels)$/i.test(path)) omitted.add(partKey(path))
      const match = /^(.*\/)?_rels\/([^/]+)\.rels$/i.exec(path)
      if (match === null) continue
      const owner = `${match[1] ?? ''}${match[2]}`
      new XMLParser({
        removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '', parseAttributeValue: false,
        updateTag: (tag: string, _path, attributes: Record<string, unknown>) => {
          const type = typeof attributes.Type === 'string'
            ? attributes.Type.replace(/^http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships\//, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/') : undefined
          if (tag !== 'Relationship' || attributes.TargetMode === 'External') return tag
          const drawing = type === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing'
          if (!drawing && type !== 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet') return tag
          if (typeof attributes.Target !== 'string') throw new Error('Missing XLSX relationship target')
          const target = resolvePart(owner, attributes.Target)
          const content = this.parts.get(partKey(target))
          if (content === undefined) throw new Error(`Missing XLSX part: ${target}`)
          this.inspectContent(content)
          if (drawing) {
            omitted.add(partKey(target))
            const split = target.lastIndexOf('/')
            omitted.add(partKey(`${target.slice(0, split + 1)}_rels/${target.slice(split + 1)}.rels`))
          }
          return tag
        },
      }).parse(decodeXml(bytes))
    }
    const retained = [...this.files].filter(([path]) => !omitted.has(partKey(path)))
    return new Uint8Array(zipSync(Object.fromEntries(retained), { level: 0 }))
  }

  private inspectContent(bytes: Uint8Array): void {
    new XMLParser({
      removeNSPrefix: true,
      processEntities: false,
      parseTagValue: false,
      stopNodes: ['*.sheetData'],
      updateTag: (tag: string) => {
        if (tag === 'chart') this.unsupportedFeatures.add('charts')
        if (tag === 'pic' || tag === 'picture') this.unsupportedFeatures.add('images')
        if (tag === 'sp' || tag === 'grpSp' || tag === 'cxnSp') this.unsupportedFeatures.add('shapes')
        if (tag === 'conditionalFormatting') this.unsupportedFeatures.add('conditionalFormatting')
        if (tag === 'sheetData') return false
        return tag
      },
    }).parse(decodeXml(bytes))
  }
}

/** OPC compares part names using ASCII case equivalence, leaving ZIP names intact. */
function partKey(path: string): string {
  return path.replace(/[A-Z]/g, character => character.toLowerCase())
}

/** Decode the mandatory XML encodings without rewriting the archived bytes. */
function decodeXml(bytes: Uint8Array): string {
  const encoding = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0)
    ? 'utf-16le'
    : (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c)
      ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(bytes)
}

/** Resolve internal relationship targets without accepting traversal above the package root. */
function resolvePart(owner: string, target: string): string {
  const parts = target.startsWith('/') ? [] : owner.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) throw new Error('XLSX relationship escapes package')
      parts.pop()
    } else parts.push(segment)
  }
  return parts.join('/')
}
