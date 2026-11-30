/**
 * @param {'src' | 'lib'} mode Source replay or compiled replay through the published writer entry.
 * @returns {(path: string) => URL} Resolver for package paths relative to the workspace's packages directory.
 */
export function fixtureEntries(mode) {
  const index = mode === 'src' ? 'src/index.ts' : 'lib/index.js'
  return path => {
    if (mode === 'lib' && path === 'interaction/project-questions-gateway') {
      return new URL(import.meta.resolve('@deepseek-ai/dsh-project-questions-gateway'))
    }
    return new URL(`../../../../${path}/${index}`, import.meta.url)
  }
}
