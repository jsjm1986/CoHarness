/** Brand substitutions in the web shell. */
import { expect, it } from 'vitest'
import { withClientTitle } from '../src/client-document-title.ts'

it('escapes HTML and preserves dollar sequences in the configured browser title', () => {
  const html = '<head><title>CoHarness</title></head>'
  expect(withClientTitle(html, "Studio $$ $& $` $' <beta>"))
    .toBe("<head><title>Studio $$ $&amp; $` $' &lt;beta&gt;</title></head>")
})
