import { describe, expect, it } from 'vitest'
import { requestedProfile } from '../src/selection.ts'

describe('explicit browser profile instructions', () => {
  it.each([
    '请用内置 Browser Use 插件的「Dispatch QA」身份打开订单',
    '请用浏览器身份“Dispatch QA”打开订单',
    '用浏览器身份「Dispatch QA」打开网址，测试自动选择身份的功能。',
    '请用内置浏览器「Dispatch QA」打开网页',
    'Use browser profile Dispatch QA. Open the order.',
    '用 Dispatch QA 这个浏览器身份查看订单',
    'Use the saved browser profile named Dispatch QA to check the order.',
    'Use the Dispatch QA browser profile for the public site.',
    'Open the order with browser profile "Dispatch QA".',
    'Browser profile: Dispatch QA\nOpen the order.',
    '使用「Dispatch QA」浏览器，继续用「Dispatch QA」浏览器',
  ])('recognizes the full profile in %s', (text) => {
    expect(requestedProfile(text)).toEqual({ requestedName: 'dispatch qa' })
  })

  it.each([
    '请用临时浏览器查看标题为「Dispatch QA」的网页',
    '不要使用浏览器身份「Dispatch QA」，只打开公开网页',
    'Do not use the “Dispatch QA” browser profile.',
    'Open https://example.org/profile/dispatch in a temporary browser.',
    'In the browser, use “Dispatch QA” as the page title. Do not select a profile.',
    'Open a public page.',
    '自动选择身份的功能怎么用？',
    'Please use identity verification.',
    '选择浏览器身份打开页面',
  ])('does not assign a login for %s', (text) => {
    expect(requestedProfile(text)).toBeUndefined()
  })

  it('does not pick the first of two profiles', () => {
    expect(requestedProfile('Use browser profile "Work" or "Work QA"')).toEqual({ requestedName: '' })
  })
})
