/** Static child program for exclusive checkout-directory allocation inside the process sandbox. */

/** Allocate each component relative to the verified parent in this execution world. */
export const PREPARE_DIRECTORY = `
import fs from 'node:fs/promises';
import path from 'node:path';
async function main() {
  const [directory, destination, branch] = process.argv.slice(1);
  const root = await fs.realpath('.');
  const pool = path.resolve(root, directory);
  const leaf = path.relative(pool, destination);
  if (!leaf || leaf === '..' || leaf.startsWith('..' + path.sep) || path.isAbsolute(leaf)
      || (branch !== undefined && path.relative(path.resolve(pool, branch), destination) !== '')) {
    throw new Error('worktree path must be inside its configured pool without symbolic links');
  }
  let expected = root;
  for (const part of [...directory.split('/'), ...leaf.split(path.sep)]) {
    expected = path.join(expected, part);
    let created = false;
    try {
      await fs.mkdir(part, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST' || path.relative(expected, destination) === '') throw error;
    }
    const entry = await fs.lstat(part, { bigint: true });
    if (!entry.isDirectory()) throw new Error('worktree path contains a non-directory or symbolic link');
    process.chdir(part);
    const opened = await fs.stat('.', { bigint: true });
    if (entry.ino !== opened.ino || entry.dev !== opened.dev || path.relative(expected, await fs.realpath('.')) !== '') {
      throw new Error('worktree directory changed during allocation');
    }
    if (created && expected === pool) await fs.writeFile('.gitignore', '*\\n', { flag: 'wx' });
    if (path.relative(expected, destination) === '') {
      if (opened.ino === 0n) throw new Error('worktree filesystem cannot identify the allocated directory');
      process.stdout.write([opened.dev, opened.ino].join(':'));
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`

/** Verify the current checkout directory is the object claimed by the allocation child in the same execution world. */
export const CHECK_DIRECTORY = `
import { stat } from 'node:fs/promises';
const entry = await stat('.', { bigint: true });
if ([entry.dev, entry.ino].join(':') !== process.argv[1]) {
  throw new Error('worktree directory changed after allocation');
}
`
