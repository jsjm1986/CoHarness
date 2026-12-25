/** Shared package-asset media types, revisions, emitted paths, and browser references. */
import { describe, expect, it } from 'vitest'
import {
  PACKAGE_ASSET_EXPORT,
  PACKAGE_ASSET_EXPORT_TARGET,
  PACKAGE_ASSET_FILES_ENTRY,
  PACKAGE_ASSET_MEDIA_TYPES,
  PACKAGE_ASSET_SEGMENT,
  packageAssetMediaType,
  packageAssetReference,
  packageAssetRevision,
  packageAssetRevisionedPath,
} from '../src/assets.ts'

describe('package assets', () => {
  it('resolves supported media types case-insensitively and rejects unknown or dotless names', () => {
    expect(PACKAGE_ASSET_SEGMENT).toBe('assets')
    expect(PACKAGE_ASSET_EXPORT).toBe('./assets/*')
    expect(PACKAGE_ASSET_EXPORT_TARGET).toBe('./lib/assets/*')
    expect(PACKAGE_ASSET_FILES_ENTRY).toBe('lib/assets')
    expect(PACKAGE_ASSET_MEDIA_TYPES.get('.svg')).toBe('image/svg+xml')
    expect(packageAssetMediaType('icons/logo.SVG')).toBe('image/svg+xml')
    expect(packageAssetMediaType('C:\\assets\\font.woff2')).toBe('font/woff2')
    expect(packageAssetMediaType('README')).toBeUndefined()
    expect(packageAssetMediaType('.hidden')).toBeUndefined()
    expect(packageAssetMediaType('file.txt')).toBeUndefined()
  })

  it('computes 12-hex content revisions, revisioned paths, and CSS-safe browser references', () => {
    const rev = packageAssetRevision(new Uint8Array([1, 2, 3]))
    expect(rev).toMatch(/^[a-f0-9]{12}$/u)
    expect(packageAssetRevisionedPath('icons/whale@2x.png', rev)).toBe(`icons/whale@2x-${rev}.png`)
    expect(packageAssetRevisionedPath('icons/noext', rev)).toBe(`icons/noext-${rev}`)
    expect(packageAssetRevisionedPath('icons/.dot', rev)).toBe(`icons/.dot-${rev}`)
    expect(packageAssetReference('@deepseek-ai/demo', `icons/my (icon)!'*-${rev}.svg`))
      .toBe(`plugins/@deepseek-ai/demo/assets/icons/my%20%28icon%29%21%27%2A-${rev}.svg`)
  })
})
