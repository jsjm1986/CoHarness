// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import {
  IconApiOutline14, IconArchiveOutline20, IconFolderClose16, IconGoalOutline16, IconSendOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'

afterEach(cleanup)

// Icon components all share the IconProps signature; the barrel also exports
// non-icon atoms (different props shapes), so filter by prefix BEFORE typing.
const icons = Object.fromEntries(
  Object.entries(primitives).filter(([name]) => name.startsWith('Icon')),
) as Record<string, (p: primitives.IconProps) => React.JSX.Element>
const iconNames = Object.keys(icons)

describe('ic_ds_ icon set', () => {
  it('exports the full icon set (the ic_ds_* catalog plus the glyphs local packages moved here)', () => {
    expect(iconNames.length).toBe(114)
  })

  it.each(iconNames)('%s renders an svg with currentColor fills and no hardcoded palette', (name) => {
    const Icon = icons[name]!
    const { container } = render(<Icon />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    const markup = container.innerHTML
    expect(markup).not.toMatch(/#[0-9a-fA-F]{3,8}"/)
    expect(markup).toContain('currentColor')
  })

  it('size and className props land on the root svg', () => {
    const { container } = render(<IconSendOutline16 size={20} className="x" />)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('width')).toBe('20')
    expect(svg.getAttribute('height')).toBe('20')
    expect(svg.classList.contains('x')).toBe(true)
  })

  it('each glyph defaults to its own drawn size, not one set-wide default', () => {
    const api = render(<IconApiOutline14 />)
    expect(api.container.querySelector('svg')!.getAttribute('width')).toBe('14')
    const folder = render(<IconFolderClose16 />)
    expect(folder.container.querySelector('svg')!.getAttribute('width')).toBe('16')
    const archive = render(<IconArchiveOutline20 />)
    expect(archive.container.querySelector('svg')!.getAttribute('width')).toBe('20')
  })

  it('renders reusable goal glyphs without document-global ids', () => {
    const { container } = render(<><IconGoalOutline16 /><IconGoalOutline16 /></>)
    expect(container.querySelector('[id]')).toBeNull()
    expect(container.querySelector('[clip-path]')).toBeNull()
  })
})

describe('FishLogo', () => {
  it('renders the fish path in currentColor at the native ratio', () => {
    const { container } = render(<primitives.FishLogo />)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('width')).toBe('24')
    expect(Number(svg.getAttribute('height'))).toBeCloseTo(17.66, 1)
    expect(svg.getAttribute('viewBox')).toBe('0 0 23.16 17.04')
    expect(container.querySelectorAll('path')).toHaveLength(1)
    expect(container.innerHTML).toContain('currentColor')
    expect(container.innerHTML).not.toContain('M0 0L23.16')
  })
})

describe('CoHarnessMascot', () => {
  it('renders the firefly mark with a single accent-colored abdomen', () => {
    const { container } = render(<primitives.CoHarnessMascot size={40} className="hero" />)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('width')).toBe('40')
    expect(svg.getAttribute('height')).toBe('40')
    expect(svg.getAttribute('data-brand')).toBe('coharness-mascot')
    expect(svg.classList.contains('hero')).toBe(true)
    expect(container.innerHTML).toContain('currentColor')
    expect(container.innerHTML).toContain('coh-mascot-accent')
    expect(container.querySelector('style')!.innerHTML).toContain('#2563eb')
    expect(container.querySelector('style')!.innerHTML).toContain('#6b93ff')
  })

  it('gives the busy variant flapping wings, a breathing lamp, and reduced-motion off', () => {
    const { container } = render(<primitives.CoHarnessMascot busy />)
    const svg = container.querySelector('svg')!
    expect(svg.classList.contains('coh-mascot-busy')).toBe(true)
    expect(container.querySelector('.coh-mascot-wing-l')).not.toBeNull()
    expect(container.querySelector('.coh-mascot-wing-r')).not.toBeNull()
    expect(container.querySelector('.coh-mascot-lamp')).not.toBeNull()
    const style = container.querySelector('style')!.innerHTML
    expect(style).toContain('coh-mascot-flap-l')
    expect(style).toContain('@media (prefers-reduced-motion:no-preference){.coh-mascot-busy .coh-mascot-wing-l')
    expect(style).toContain('coh-mascot-ambient{animation:coh-mascot-bob 1.6s ease-in-out infinite}}')
  })

  it('gives the ambient variant the same wing/lamp rig at the slower tempo', () => {
    const { container } = render(<primitives.CoHarnessMascot ambient />)
    const svg = container.querySelector('svg')!
    expect(svg.classList.contains('coh-mascot-ambient')).toBe(true)
    expect(svg.classList.contains('coh-mascot-busy')).toBe(false)
    expect(container.querySelector('.coh-mascot-wing-l')).not.toBeNull()
    expect(container.querySelector('.coh-mascot-lamp')).not.toBeNull()
    expect(container.querySelector('style')!.innerHTML).toContain('.coh-mascot-ambient{--flap')
  })
})

describe('BrandWordmark', () => {
  it('keeps each wordmark clipping path local to its own SVG', () => {
    const view = render(<><primitives.BrandWordmark /><primitives.BrandWordmark /></>)
    const ids = [...view.container.querySelectorAll('clipPath')].map(clip => clip.id)
    expect(new Set(ids).size).toBe(4)
    for (const svg of view.container.querySelectorAll('svg')) {
      const local = [...svg.querySelectorAll('clipPath')].map(clip => `url(#${clip.id})`)
      expect([...svg.querySelectorAll('[clip-path]')].map(group => group.getAttribute('clip-path'))).toEqual(local)
    }
  })

  it('can render the name artwork with or without its leading mark', () => {
    const view = render(<primitives.BrandWordmark />)
    const svg = view.container.querySelector('svg')!
    expect(svg.getAttribute('width')).toBe('182')
    expect(svg.getAttribute('viewBox')).toBe('0 0 182 24')

    view.rerender(<primitives.BrandWordmark includeMark={false} />)
    expect(svg.getAttribute('width')).toBe('156')
    expect(svg.getAttribute('viewBox')).toBe('26 0 156 24')
  })
})
