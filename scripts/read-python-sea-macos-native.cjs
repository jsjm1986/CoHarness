/** Export the locked loader addons from a running Node SEA for the macOS wheel ABI check. */
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { getAsset, getRawAsset, isSea } = require('node:sea')

if (!isSea()) throw new Error('Expected the Python SDK single executable')
const directory = process.env.DSH_MACHO_OUTPUT
const arch = process.env.DSH_MACHO_ARCH
const manifest = JSON.parse(getAsset('__pkg_manifest__', 'utf8'))
if (manifest.compression) throw new Error('The Python runtime ABI check requires uncompressed SEA records')
const archive = Buffer.from(getRawAsset('__pkg_archive__'))
const addon = '/node_modules/node-addon-require-builtin-darwin-' + arch + '/prebuilt/darwin-' + arch + '-napi-v9.node'
const native = []
const magic = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca])
for (const [path, [offset, length]] of Object.entries(manifest.offsets)) {
  if (!path.endsWith('.node') && !path.endsWith('.dylib') && !/\.so(?:\.\d+)*$/.test(path)) continue
  if (length < 4 || !magic.has(archive.readUInt32BE(offset))) continue
  writeFileSync(join(directory, String(native.length)), archive.subarray(offset, offset + length))
  native.push(path)
}
if (!native.some(path => path.endsWith(addon))) throw new Error('Missing required embedded Node loader addon for ' + arch)
writeFileSync(join(directory, 'index.json'), JSON.stringify(native))
process.exit(0)
