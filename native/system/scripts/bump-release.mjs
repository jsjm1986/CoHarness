#!/usr/bin/env node
/**
 * Bump the launcher workspace root and packages/* to one version, refresh the
 * repository lockfile, and verify. Usage: `pnpm release:bump <major|minor|patch|x.y.z>`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import semver from 'semver';
import { packageDirs, readJson, root } from './repo.mjs';

const bump = process.argv[2];
const releaseTypes = new Set(['major', 'minor', 'patch']);
const repositoryRoot = path.resolve(root, '../..');

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, CI: 'true' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw Object.assign(new Error(`${command} failed with ${result.signal ?? result.status}`), {
      exitCode: result.status ?? 1,
    });
  }
}

function packageFiles() {
  return ['package.json', ...packageDirs().map((dir) => path.join(dir, 'package.json'))];
}

/** Published versions omit the Git tag prefix and may include prerelease and build identifiers. */
function nextVersion(current, release) {
  if (!releaseTypes.has(release)) {
    if (/^\d/.test(release) && release === release.trim() && semver.valid(release)) return release;
    throw new Error('Usage: pnpm release:bump <major|minor|patch|x.y.z>');
  }
  if (!/^\d+\.\d+\.\d+$/.test(current) || !semver.valid(current)) {
    throw new Error(`increment types need a plain x.y.z current version (current: ${current}) — pass an explicit target version instead`);
  }
  const next = semver.inc(current, release);
  if (!next || !semver.valid(next)) throw new Error(`cannot increment ${current} by ${release}`);
  return next;
}

function currentPublishedVersion(files) {
  const versions = new Set(
    files
      .filter((file) => path.dirname(file) !== '.')
      .map((file) => readJson(path.join(root, file)).version),
  );
  if (versions.size !== 1) {
    throw new Error(`published package versions differ: ${[...versions].join(', ')}`);
  }
  return [...versions][0];
}

if (!bump) {
  console.error('Usage: pnpm release:bump <major|minor|patch|x.y.z>');
  process.exit(1);
}

const files = packageFiles();
const targetVersion = nextVersion(currentPublishedVersion(files), bump);
const lockfile = path.join(repositoryRoot, 'pnpm-lock.yaml');
const originals = new Map(files.map(file => {
  const fullPath = path.join(root, file);
  return [fullPath, fs.readFileSync(fullPath)];
}));
const lock = fs.existsSync(lockfile) ? fs.readFileSync(lockfile) : undefined;
const changed = new Map();

try {
  for (const [fullPath, content] of originals) {
    const json = JSON.parse(content.toString('utf8'));
    json.version = targetVersion;
    changed.set(fullPath, content);
    writeJson(fullPath, json);
  }

  changed.set(lockfile, lock);
  run('pnpm', ['install', '--ignore-scripts', '--lockfile-only'], repositoryRoot);
  run('node', ['./scripts/verify-release.mjs']);
} catch (error) {
  const failures = [error];
  for (const [file, content] of changed) {
    try {
      if (content === undefined) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, content);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length > 1) throw new AggregateError(failures, 'release version restoration incomplete');
  if (error.exitCode === undefined) throw error;
  console.error(error.message);
  process.exit(error.exitCode);
}

console.log(`Release version bumped to ${targetVersion}`);
