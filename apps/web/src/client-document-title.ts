/** HTML title projection for the browser build. */

/**
 * Substitute a literal brand in the web shell without interpreting replacement tokens.
 * @param html - Web shell template.
 * @param title - Plain text from the same profile as the install manifest.
 * @returns The shell with an HTML-escaped title.
 */
export function withClientTitle(html: string, title: string): string {
  const escaped = title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return html.replace('<title>CoHarness</title>', () => `<title>${escaped}</title>`)
}
