// @vitest-environment jsdom
import { expect, it } from 'vitest'
import * as React from 'react'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import { getStaticModules } from '../src/seed.ts'

it('uses all four shell React modules together and leaves subsequent Web boots unchanged', () => {
  const defaults = getStaticModules()
  const runtime = {
    react: { ...React },
    'react-dom': { ...ReactDom },
    'react-dom/client': { ...ReactDomClient },
    'react/jsx-runtime': { ...ReactJsxRuntime },
  }
  const supplied = getStaticModules(runtime)
  for (const [id, value] of Object.entries(runtime)) {
    expect(supplied[id]).toBe(value)
    expect(getStaticModules()[id]).toBe(defaults[id])
    expect(defaults[id]).not.toBe(value)
  }
  expect(supplied['@deepseek-ai/cordis']).toBe(defaults['@deepseek-ai/cordis'])
  expect(supplied['@tanstack/react-virtual']).toBe(defaults['@tanstack/react-virtual'])
})
