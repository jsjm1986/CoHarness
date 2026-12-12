/** Real descriptor-relative directory behavior through the packaged JavaScript entry. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fstatSync, readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, statfs, symlink, utimes, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { DirectoryHandle, readDirectoryFileMetadata } from '../packages/entry/lib/directory.js';

const posix = process.platform === 'darwin' || process.platform === 'linux';
const options = { timeout: 20000, skip: posix ? false : 'POSIX directory descriptors require Linux or macOS' };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'node-addon-system-directory-')));
  const handles = [];
  t.after(async () => {
    const closed = await Promise.allSettled(handles.map(handle => handle.close()));
    const failures = closed.filter(result => result.status === 'rejected').map(result => result.reason);
    try { await rm(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length > 0) throw new AggregateError(failures, 'Directory fixture cleanup failed');
  });
  return { root, keep(handle) { handles.push(handle); return handle; } };
}

async function metadataDirectory(t) {
  const { root } = await fixture(t);
  await (await DirectoryHandle.open(root)).close();
  return root;
}

test('importing the directory entry does not load an addon', { timeout: 20000 }, async () => {
  const url = new URL('../packages/entry/lib/directory.js', import.meta.url).href;
  await promisify(execFile)(process.execPath, ['--no-addons', '--input-type=module', '-e', `await import(${JSON.stringify(url)});`]);
});

for (const operation of ['flock', 'directory']) {
  test(`cold scans stay in JavaScript until ${operation} loads the shared native addon`, options, async () => {
    const driver = fileURLToPath(new URL('./fixtures/directory-metadata-load.mjs', import.meta.url));
    await promisify(execFile)(process.execPath, [driver, operation]);
  });
}

test('returns every name in readdir order and exact Node stat fields across external changes', options, async (t) => {
  const root = await metadataDirectory(t), dir = join(root, 'directory'), alias = join(root, 'alias'), file = join(dir, 'selected');
  await mkdir(dir); await symlink(dir, alias);
  await Promise.all(['é', 'Z', 'selected', '旧', '😀', '.extra'].map(name => writeFile(join(dir, name), 'first')));
  async function observe() {
    const expected = await stat(file, { bigint: true });
    const { dev, ino, size, mtimeNs, ctimeNs } = expected;
    assert.deepEqual(await readDirectoryFileMetadata(alias, 'selected'), {
      names: await readdir(dir), file: { dev, ino, size, mtimeNs, ctimeNs },
    });
  }
  await observe();
  await writeFile(file, 'changed in place');
  const beforeEpoch = new Date('1965-06-01T23:00:00.125Z');
  await utimes(file, beforeEpoch, beforeEpoch);
  await observe();
  await rename(join(dir, 'Z'), file);
  await mkdir(join(dir, 'new'));
  await observe();
  await rm(file);
  assert.deepEqual(await readDirectoryFileMetadata(dir, 'selected'), { names: await readdir(dir) });
  await symlink(join(dir, 'é'), file);
  assert.deepEqual(await readDirectoryFileMetadata(dir, 'selected'), { names: await readdir(dir) });
  assert.deepEqual(await readDirectoryFileMetadata(dir, 'new'), { names: await readdir(dir) });
});

test('rejects directory lookup failures and invalid child names', options, async (t) => {
  const root = await metadataDirectory(t), file = join(root, 'file');
  await writeFile(file, '');
  async function compareDirectoryError(path, code) {
    const expected = await readdir(path).then(() => assert.fail('directory read succeeded'), error => error);
    assert.equal(expected.code, code);
    const { errno, message, syscall } = expected;
    await assert.rejects(readDirectoryFileMetadata(path, 'child'), { code, errno, message, path, syscall });
  }
  await compareDirectoryError(file, 'ENOTDIR');
  await compareDirectoryError(join(root, 'missing'), 'ENOENT');
  for (const name of ['', '.', '..', 'two/names', 'bad\0name']) await assert.rejects(readDirectoryFileMetadata(root, name));
  await assert.rejects(readDirectoryFileMetadata('relative', 'child'));
  if (process.getuid() !== 0) {
    await chmod(root, 0);
    try { await compareDirectoryError(root, 'EACCES'); }
    finally { await chmod(root, 0o700); }
  }
});

test('preserves names when the selected macOS file denies stat access', {
  timeout: 20000, skip: process.platform !== 'darwin' || process.getuid() === 0,
}, async (t) => {
  const root = await metadataDirectory(t), file = join(root, 'selected');
  await writeFile(file, 'private');
  await promisify(execFile)('chmod', ['+a', 'everyone deny readattr', file]);
  try {
    await assert.rejects(stat(file), { code: 'EACCES' });
    assert.deepEqual(await readDirectoryFileMetadata(root, 'selected'), { names: ['selected'] });
  } finally { await promisify(execFile)('chmod', ['-N', file]); }
});

test('optional scanning reports absence under Node permissions, with disabled addons and with an older loaded binary', { timeout: 20000 }, async (t) => {
  const { root } = await fixture(t);
  const url = new URL('../packages/entry/lib/directory.js', import.meta.url).href;
  const setup = `import assert from 'node:assert/strict'; import { DirectoryHandle, readDirectoryFileMetadata } from ${JSON.stringify(url)};`;
  const check = `assert.equal(readDirectoryFileMetadata(process.cwd(), 'sample'), undefined);`;
  const open = `await (await DirectoryHandle.open(process.cwd())).close();`;
  await promisify(execFile)(process.execPath, ['--no-addons', '--input-type=module', '-e',
    setup + check + 'await assert.rejects(DirectoryHandle.open(process.cwd()));' + check], { cwd: root });
  const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  const addonFlags = process.allowedNodeEnvironmentFlags.has('--allow-addons') ? ['--allow-addons'] : [];
  await promisify(execFile)(process.execPath, [permission, ...addonFlags, '--allow-fs-read=*', '--input-type=module', '-e',
    setup + check + (posix && addonFlags.length ? open + check : '')], { cwd: root });
  if (posix) {
    const binding = new URL('./fixtures/flock-binding.js', import.meta.url).href;
    const older = `import { loadFlockBinding } from ${JSON.stringify(binding)}; delete loadFlockBinding().directoryFileMetadata;`;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', older + setup + open + check], { cwd: root });
  }
});

test('retains the opened directory after its path is replaced by a foreign link', options, async (t) => {
  const scope = await fixture(t), owned = join(scope.root, 'owned'), foreign = join(scope.root, 'foreign');
  await mkdir(owned); await mkdir(foreign);
  await mkdir(join(owned, 'permitted')); await mkdir(join(foreign, 'private'));
  const handle = scope.keep(await DirectoryHandle.open(owned));
  const info = await stat(owned, { bigint: true });
  assert.deepEqual(handle.identity, { device: info.dev, inode: info.ino });
  const retained = join(scope.root, 'retained');
  await rename(owned, retained); await symlink(foreign, owned);
  assert.deepEqual((await handle.read(10)).map(entry => entry.name), ['permitted']);
  await handle.createDirectory('created');
  assert.equal((await stat(join(retained, 'created'))).isDirectory(), true);
  await assert.rejects(stat(join(foreign, 'created')), { code: 'ENOENT' });
  await assert.rejects(DirectoryHandle.open(owned), error => ['ELOOP', 'ENOTDIR'].includes(error.code));
});

test('opens real children and refuses link, traversal, NUL and multi-segment children', options, async (t) => {
  const scope = await fixture(t);
  await mkdir(join(scope.root, 'child')); await symlink(join(scope.root, 'child'), join(scope.root, 'link'));
  const parent = scope.keep(await DirectoryHandle.open(scope.root));
  const child = scope.keep(await parent.openChild('child'));
  await child.createDirectory('nested');
  assert.equal((await stat(join(scope.root, 'child/nested'))).isDirectory(), true);
  await assert.rejects(parent.openChild('link'), error => ['ELOOP', 'ENOTDIR'].includes(error.code));
  for (const name of ['', '.', '..', 'child/nested', 'child\0suffix']) {
    await assert.rejects(parent.openChild(name));
    await assert.rejects(parent.createDirectory(name));
  }
  await assert.rejects(parent.createDirectory('child'), { code: 'EEXIST', errno: -constants.errno.EEXIST });
  await assert.rejects(parent.openChild('missing'), { code: 'ENOENT', errno: -constants.errno.ENOENT });
});

test('reads a retained filesystem identity without changing directory identity or permitting work after close', options, async (t) => {
  const scope = await fixture(t), original = join(scope.root, 'original'), moved = join(scope.root, 'moved');
  await mkdir(original);
  const handle = scope.keep(await DirectoryHandle.open(original)), before = handle.identity;
  const volume = await handle.volumeIdentity();
  if (process.platform === 'darwin' || volume !== undefined) {
    assert.match(volume, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  }
  if (process.platform === 'linux' && (await statfs(original)).type !== 0x9123683e) assert.equal(volume, undefined);
  await rename(original, moved);
  await mkdir(original);
  assert.equal(await handle.volumeIdentity(), volume);
  assert.deepEqual(handle.identity, before);
  const pending = handle.volumeIdentity(), closing = handle.close();
  assert.equal(await pending, volume);
  await closing;
  await assert.rejects(handle.volumeIdentity(), { code: 'EBADF' });
});

test('streams bounded batches with entry types and stable EOF', options, async (t) => {
  const scope = await fixture(t);
  await mkdir(join(scope.root, 'directory'));
  await writeFile(join(scope.root, 'file'), 'contents');
  await symlink(join(scope.root, 'directory'), join(scope.root, 'link'));
  const parent = scope.keep(await DirectoryHandle.open(scope.root));
  const entries = [];
  for (;;) {
    const batch = await parent.read(1);
    assert.ok(batch.length <= 1);
    if (batch.length === 0) break;
    entries.push(...batch);
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  assert.deepEqual(entries, [
    { name: 'directory', isDirectory: true, isSymbolicLink: false },
    { name: 'file', isDirectory: false, isSymbolicLink: false },
    { name: 'link', isDirectory: false, isSymbolicLink: true },
  ]);
  assert.deepEqual(await parent.read(2), []);
});

test('queues close after pending operations and rejects new work after close begins', options, async (t) => {
  const scope = await fixture(t), handle = scope.keep(await DirectoryHandle.open(scope.root));
  const creating = handle.createDirectory('queued');
  const reading = handle.read(10);
  const closing = handle.close();
  assert.equal(handle.close(), closing);
  await creating;
  assert.deepEqual((await reading).map(entry => entry.name), ['queued']);
  await closing;
  await assert.rejects(handle.read(1), { code: 'EBADF' });
  await assert.rejects(handle.createDirectory('late'), { code: 'EBADF' });
  await assert.rejects(stat(join(scope.root, 'late')), { code: 'ENOENT' });
});

test('rejects invalid read bounds and retains the handle for later valid work', options, async (t) => {
  const scope = await fixture(t), handle = scope.keep(await DirectoryHandle.open(scope.root));
  for (const count of [0, -1, 1.5, NaN, Infinity, 65537]) await assert.rejects(handle.read(count));
  assert.deepEqual(await handle.read(1), []);
  await assert.rejects(DirectoryHandle.open('relative'));
  await assert.rejects(DirectoryHandle.open(`${scope.root}\0suffix`));
});

function openedReferences(identity) {
  const directory = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  return readdirSync(directory).filter(name => /^\d+$/.test(name)).filter(name => {
    try {
      const info = fstatSync(Number(name), { bigint: true });
      return info.dev === identity.dev && info.ino === identity.ino;
    } catch (error) {
      if (error.code === 'EBADF') return false;
      throw error;
    }
  });
}

for (const phase of ['queued', 'callback', 'metadata']) {
  test(`worker termination during ${phase} releases every directory descriptor it owns`, options, async (t) => {
    const scope = await fixture(t), identity = await stat(scope.root, { bigint: true });
    assert.deepEqual(openedReferences(identity), []);
    const worker = new Worker(new URL('./fixtures/directory-worker.js', import.meta.url), {
      workerData: { path: scope.root, phase }, execArgv: [],
    });
    t.after(() => worker.terminate());
    const exited = once(worker, 'exit'), waiting = new AbortController();
    try {
      const [message] = await Promise.race([
        once(worker, 'message', { signal: AbortSignal.any([t.signal, waiting.signal]) }),
        exited.then(([code]) => { throw new Error(`Directory worker exited before ${phase}: ${code}`); }),
      ]);
      assert.deepEqual(message, { type: phase, nativeWork: 1 });
      if (phase === 'callback') assert.equal(openedReferences(identity).length, 1);
    } finally { waiting.abort(); }
    assert.equal(await worker.terminate(), 1);
    await exited;
    assert.deepEqual(openedReferences(identity), []);
  });
}
