/** Verify that observing directory metadata reuses the addon loaded by either public POSIX operation. */
import assert from 'node:assert/strict';
import { mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await realpath(await mkdtemp(join(tmpdir(), 'node-addon-system-metadata-load-')));
const originalDlopen = process.dlopen;
let loads = 0;
try {
  process.dlopen = function (...args) {
    loads++;
    return Reflect.apply(originalDlopen, this, args);
  };
  const { DirectoryHandle, readDirectoryFileMetadata } = await import('@deepseek-ai/node-addon-system/directory');
  const { tryLockExclusive } = await import('@deepseek-ai/node-addon-system/flock');
  const initial = join(root, 'initial'), selected = join(root, 'selected');
  await writeFile(initial, 'first');
  assert.equal(readDirectoryFileMetadata(root, 'initial'), undefined);
  await rename(initial, selected);
  assert.equal(readDirectoryFileMetadata(root, 'selected'), undefined);
  assert.equal(loads, 0);

  const operation = process.argv[2];
  if (operation === 'flock') {
    const file = await open(selected, 'r+');
    try { await tryLockExclusive(file.fd); } finally { await file.close(); }
  } else {
    assert.equal(operation, 'directory');
    await (await DirectoryHandle.open(root)).close();
  }
  assert.equal(loads, 1);
  for (const content of ['updated', 'changed again']) {
    await writeFile(selected, content);
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(selected, { bigint: true });
    const listing = readDirectoryFileMetadata(root, 'selected');
    assert.ok(listing instanceof Promise);
    assert.deepEqual(await listing, {
      names: await readdir(root), file: { dev, ino, size, mtimeNs, ctimeNs },
    });
  }
  assert.equal(loads, 1);
  console.log(`Two cold scans, one addon load by ${operation}, two scans reusing its exports`);
} finally {
  process.dlopen = originalDlopen;
  await rm(root, { recursive: true, force: true });
}
