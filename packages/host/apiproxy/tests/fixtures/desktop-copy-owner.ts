/** Hand off a synthetic document and exit without running the Host teardown. */
import { stat, writeFile } from 'node:fs/promises'
import { DesktopDocumentCopies } from '../../src/desktop-document-copies.ts'

const [path, mode] = process.argv.slice(2)
const copies = new DesktopDocumentCopies(128, 1, mode === 'recent' ? 60_000 : 1)
await copies.open(path!, await stat(path!, { bigint: true }), new AbortController().signal,
  async () => {}, async (copy) => {
    if (mode === 'edited') await writeFile(copy, 'user edit')
    process.stdout.write(JSON.stringify(copy))
  })
