#!/usr/bin/env node
/**
 * Assemble downloaded release artifacts into the platform packages and
 * verify the result. The Release workflow's build legs upload one
 * `prebuild-<package>` artifact per platform package (its `bin/` payload);
 * this script copies each into `packages/<package>/bin/` and then checks
 * every declared binary for presence and native architecture.
 *
 * Usage: `node scripts/assemble-prebuilds.mjs <artifact-root>`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { platformDirs, root, verifyPlatformBinaries } from './repo.mjs';

const artifactRoot = path.resolve(process.argv[2] || '.release/prebuild-artifacts');

if (!fs.existsSync(artifactRoot)) {
  throw new Error(`prebuild artifact directory does not exist: ${artifactRoot}`);
}

const packages = new Map(platformDirs().map(dir => [`prebuild-${path.basename(dir)}`, dir]));
const artifacts = fs.readdirSync(artifactRoot).filter(name => fs.statSync(path.join(artifactRoot, name)).isDirectory());
for (const name of artifacts) {
  if (!packages.has(name)) throw new Error(`cannot map artifact to a platform package: ${name}`);
}
for (const name of packages.keys()) {
  if (!artifacts.includes(name)) throw new Error(`missing platform artifact: ${name}`);
}

// Stage on the destination filesystem so each replacement and its inverse are renames.
const stage = fs.mkdtempSync(path.join(root, '.prebuild-stage-'));
const undo = [];
let retainStage = false;
function move(source, destination) {
  fs.renameSync(source, destination);
  undo.push(() => fs.renameSync(destination, source));
}

try {
  for (const [artifact, dir] of packages) {
    const candidate = path.join(stage, dir);
    fs.mkdirSync(candidate, { recursive: true });
    for (const file of ['package.json', 'prebuilds.json']) {
      fs.copyFileSync(path.join(root, dir, file), path.join(candidate, file));
    }
    fs.cpSync(path.join(artifactRoot, artifact), path.join(candidate, 'bin'), { recursive: true, preserveTimestamps: true });
    const metadata = JSON.parse(fs.readFileSync(path.join(candidate, 'prebuilds.json'), 'utf8'));
    for (const binary of metadata.binaries) {
      if (binary.kind === 'static-musl') fs.chmodSync(path.join(candidate, binary.path), 0o755);
    }
    const { name, count } = verifyPlatformBinaries(candidate);
    console.log(`Verified ${name}: ${count} binaries`);
  }

  for (const dir of packages.values()) {
    const installed = path.join(root, dir, 'bin');
    if (fs.existsSync(installed)) move(installed, path.join(stage, dir, 'previous'));
    move(path.join(stage, dir, 'bin'), installed);
  }
} catch (error) {
  const failures = [error];
  for (const restore of undo.reverse()) {
    try { restore(); } catch (cause) { failures.push(cause); }
  }
  if (failures.length > 1) {
    retainStage = true;
    throw new AggregateError(failures, `prebuild restoration incomplete, retained ${stage}`);
  }
  throw error;
} finally {
  if (!retainStage) fs.rmSync(stage, { recursive: true, force: true });
}
