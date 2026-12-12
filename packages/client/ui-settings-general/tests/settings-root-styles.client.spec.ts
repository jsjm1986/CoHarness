// @vitest-environment jsdom
/** Inspect each settings declaration in its own selector and media query. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(import.meta.dirname, '../src/client/SettingsRoot.module.css'), 'utf8')

function rulesFor(source: string): CSSRule[] {
  const style = document.createElement('style')
  style.textContent = source
  document.head.append(style)
  try {
    if (!style.sheet) throw new Error('Could not parse settings styles')
    return Array.from(style.sheet.cssRules)
  } finally { style.remove() }
}

const rules = rulesFor(css)
function media(query: string): CSSRule[] {
  const group = rules.find((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText === query)
  if (!group) throw new Error('Missing media query ' + query)
  return Array.from(group.cssRules)
}

function declarations(scope: CSSRule[], selector: string): CSSStyleDeclaration {
  const rule = scope.find((item): item is CSSStyleRule => item instanceof CSSStyleRule && item.selectorText === selector)
  if (!rule) throw new Error('Missing selector ' + selector)
  return rule.style
}

describe('SettingsRoot.module.css compact overlay', () => {
  const compact = media('(max-width: 767px)')
  const touch = 'var(--dsw-touch-target)'

  it('distinguishes a missing declaration from prefixes and neighboring rules', () => {
    const decoy = rulesFor('.close { min-width: 44px } .other { width: 44px }')
    expect(declarations(decoy, '.close').getPropertyValue('width')).toBe('')
  })

  it('uses the shared compact footer row and exposes a keyboard focus ring', () => {
    const trigger = declarations(rules, '.trigger')
    expect(trigger.getPropertyValue('height')).toBe('var(--dsh-sidebar-footer-row-height, 36px)')
    expect(trigger.getPropertyValue('margin')).toBe('0px -2px')
    expect(declarations(rules, '.trigger:focus-visible').getPropertyValue('outline')).toMatch(/^var\(--dsw-focus-ring-width\) solid /)
  })

  it('lets the options column shrink so overflow-y can scroll', () => {
    expect(declarations(rules, '.content').getPropertyValue('min-height')).toBe('0px')
    const options = declarations(rules, '.options')
    expect(options.getPropertyValue('min-height')).toBe('0px')
    expect(options.getPropertyValue('overflow-y')).toBe('auto')
  })

  it('sizes the portaled overlay from the visual-viewport variable with a legacy fallback', () => {
    const overlay = declarations(compact, '.overlay')
    for (const key of ['height', 'max-height']) {
      expect(overlay.getPropertyValue(key)).toBe('var(--dsw-viewport-height, 100vh)')
    }
  })

  it('keeps the settings title visible and gives nav cells the touch target', () => {
    expect(declarations(compact, '.navTitle').getPropertyValue('display')).not.toBe('none')
    expect(declarations(compact, '.navCell').getPropertyValue('height')).toBe(touch)
  })

  it('keeps the tab strip from becoming a second vertical scroller', () => {
    expect(declarations(compact, '.navList').getPropertyValue('overflow-y')).toBe('hidden')
    expect(declarations(compact, '.options').getPropertyValue('overscroll-behavior')).toBe('contain')
  })

  it('lets the clipped tab label signal horizontal scroll without a gradient fade', () => {
    const list = declarations(compact, '.navList')
    expect(list.getPropertyValue('overscroll-behavior-x')).toBe('contain')
    expect(list.getPropertyValue('overflow-x')).toBe('auto')
    for (const rule of compact) {
      expect(rule.cssText).not.toContain('.navList::after')
      expect(rule.cssText).not.toContain('linear-gradient')
    }
  })

  it('gives the close control the touch target on coarse pointers', () => {
    const coarse = media('(pointer: coarse)')
    expect(declarations(coarse, '.trigger').getPropertyValue('min-height')).toBe(touch)
    const close = declarations(coarse, '.close')
    expect(close.getPropertyValue('width')).toBe(touch)
    expect(close.getPropertyValue('height')).toBe(touch)
  })
})
