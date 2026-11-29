/** Apply one filesystem mutation per IPC request and acknowledge the completed write. */
import { appendFile, mkdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getEachMessage, sendMessage } from 'execa'

for await (const change of getEachMessage()) {
  const { operation, path, data, mtime } = change
  const bytes = Buffer.from(data, 'base64')
  if (operation === 'remove') {
    await rm(path, { recursive: true })
  } else if (operation === 'replace') {
    const staged = path + '.new'
    await writeFile(staged, bytes, { flag: 'wx' })
    await utimes(staged, mtime, mtime)
    await rename(staged, path)
  } else {
    if (operation === 'create') {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes, { flag: 'wx' })
    } else if (operation === 'append') {
      await appendFile(path, bytes)
    } else if (operation === 'overwrite') {
      if ((await stat(path)).size !== bytes.length) throw new Error('An in-place edit must preserve the artifact size')
      await writeFile(path, bytes, { flag: 'r+' })
    } else {
      throw new Error(`Unknown catalog fixture operation: ${operation}`)
    }
    await utimes(path, mtime, mtime)
  }
  await sendMessage(operation)
}
