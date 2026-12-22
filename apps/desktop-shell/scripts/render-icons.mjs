/**
 * Render the desktop icon family from the firefly artwork.
 * Desktop platforms prefer full-bleed artwork: unlike the Android adaptive
 * icon (which keeps a transparent margin for the launcher mask), the desktop
 * squircle is scaled to fill the canvas edge to edge, and the firefly glyph is
 * scaled up with it so no dead border survives on Dock, taskbar, or tile.
 * Outputs: build/icon.png (1024, linux+conversion source), build/icon.ico (win),
 * build/iconset pngs for iconutil (mac) assembled into build/icon.icns on macOS.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import pngToIco from 'png-to-ico'

const root = fileURLToPath(new URL('..', import.meta.url))
const buildDir = join(root, 'build')
mkdirSync(buildDir, { recursive: true })

const source = readFileSync(join(root, '..', 'apps', 'android-shell', 'branding', 'app-icon.svg'), 'utf8')

// Scale the squircle (32..992 in a 1024 canvas) to full bleed (0..1024) by
// wrapping both clipped background and glyph in one scale transform about the center.
const fullBleed = source.replace(
  '</svg>',
  '',
).replace(
  '<g clip-path="url(#squircle)">',
  '<g transform="translate(512 512) scale(1.066667) translate(-512 -512)"><g clip-path="url(#squircle)">',
).replace(
  /<g transform="translate\(205 233\) scale\(10\)">/u,
  '<g transform="translate(188 216) scale(10.8)">',
)
// Close the added wrapper group before </svg> is re-added: the original file
// has two top-level groups; we inserted one nesting level at the first group,
// so close it right before the glyph group's closing sequence. Simpler: rebuild below.
const svg = buildFullBleedSvg(source)

function buildFullBleedSvg(original) {
  // Extract the two sibling groups and re-wrap them inside a single scale transform.
  const match = original.match(/^(<svg[^>]*>)([\s\S]*)(<\/svg>)\s*$/u)
  if (match === null) throw new Error('unexpected icon svg shape')
  const [, open, body, close] = match
  // Background group scales 960->1024 about center (factor 16/15); the glyph keeps
  // its proportional size relative to the squircle, so it shares the same scale.
  const glyphScaled = body.replace(
    /<g transform="translate\(205 233\) scale\(10\)">/u,
    '<g transform="translate(196 224) scale(10.4)">',
  )
  return `${open}<g transform="translate(512 512) scale(1.0666667) translate(-512 -512)">${glyphScaled}</g>${close}`
}

function renderPng(size) {
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: size } })
  return resvg.render().asPng()
}

const png1024 = renderPng(1024)
writeFileSync(join(buildDir, 'icon.png'), png1024)
console.log('wrote build/icon.png (1024)')

// Windows .ico: embed the standard size ladder.
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const ico = await pngToIco(icoSizes.map(size => renderPng(size)))
writeFileSync(join(buildDir, 'icon.ico'), ico)
console.log('wrote build/icon.ico', icoSizes.join('/'))

// macOS .icns through iconutil when available (macOS build hosts).
if (process.platform === 'darwin') {
  const iconset = join(buildDir, 'icon.iconset')
  rmSync(iconset, { recursive: true, force: true })
  mkdirSync(iconset, { recursive: true })
  const entries = [
    ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
  ]
  for (const [name, size] of entries) writeFileSync(join(iconset, name), renderPng(size))
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(buildDir, 'icon.icns')])
  rmSync(iconset, { recursive: true, force: true })
  console.log('wrote build/icon.icns')
}
