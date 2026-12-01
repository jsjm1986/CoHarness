import { watch } from 'node:fs'
import { writeFile } from 'node:fs/promises'

export const name = 'watch-directory'

export async function apply(ctx, config) {
  ctx.effect(() => {
    const watcher = watch(config.directory, () => {})
    const closed = new Promise((resolve) => { watcher.once('close', resolve) })
    return async () => {
      watcher.close()
      await closed
      await writeFile(config.closed, 'closed')
    }
  })
  await writeFile(config.opened, 'opened')
}
