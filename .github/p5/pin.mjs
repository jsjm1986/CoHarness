// Pin both archives to reviewed source trees. Only VERSION differs between them.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const slots = {
  reserve: ['9fb1aae3cb569cbc8f46f9699ccbad74b3565a97', '9bff7716a7bbc00c645bbf7c2ae860fce958d8f6', '0.4.0-rc.17601'],
  primary: ['fd29b473efc9965aaf9b61b9e34ed140f389fadd', 'd9f3914c9f2abceef7272e51167e0a894087d6a2', '0.4.0-rc.17602'],
}
const env = process.env
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const rev = ref => git('rev-parse', '--verify', ref)
assert.equal(env.GITHUB_REPOSITORY, 'jsjm1986/CoHarness')
assert.equal(env.GITHUB_REF, 'refs/heads/ci/isolate-176-p5-o0uzddys')
assert.equal(env.GITHUB_EVENT_NAME, 'push')
assert.equal(env.HGW_RELEASE_AUTHORITY, undefined)
assert.equal(env.GITHUB_SHA, rev('HEAD'))
assert.equal(rev(slots.reserve[0] + '^'), 'b85cc69809adb7b4ea42d2b32b6617e37ad0af8c')
git('merge-base', '--is-ancestor', '19141e20a52f60c145c6d6477af3cf02d327cfb3', slots.reserve[0])
assert.equal(rev(slots.primary[0] + '^'), slots.reserve[0])
git('merge-base', '--is-ancestor', slots.primary[0], 'HEAD')
assert.equal(git('diff', '--name-only', slots.reserve[0], slots.primary[0]), 'VERSION')
for (const [commit, tree, version] of Object.values(slots)) {
  assert.equal(rev(commit + '^{tree}'), tree)
  assert.equal(git('show', commit + ':VERSION'), version)
}
const [slot, mode] = process.argv.slice(2)
assert.ok(Object.hasOwn(slots, slot))
assert.ok(['gate', 'pack', 'assemble'].includes(mode))
const [commit, , version] = slots[slot]
if (mode !== 'gate') git('checkout', '--detach', commit)
else assert.ok(git('diff', '--name-only', commit, 'HEAD').split('\n').every(p => p.startsWith('.github/p5/') || p === '.github/workflows/p5-176.yml'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
assert.equal(readFileSync('VERSION', 'utf8').trim(), version)
const tag = 'coharness-v' + version
const lib = await import(pathToFileURL(resolve('gateway/src/release-migrations.ts')).href)
const proof = lib.verifyReleaseMigrations(lib.readReleaseInputs(process.cwd()))
assert.equal(proof.versions.postgres, 176)
assert.equal(proof.versions['node-content'], 20)
assert.equal(proof.inputsSha256, '9c96f21d585820be9110c3d1e2079965c535ceaadeb2fc043566a3ac62f76328')
console.log(slot, commit, version, proof.versions, proof.inputsSha256)
if (mode !== 'gate') {
  assert.equal(rev('HEAD'), commit)
  if (mode === 'pack') {
    assert.equal(process.platform + '-' + process.arch, env.COHARNESS_TARGET)
    git('-c', 'user.name=Isolated CI', '-c', 'user.email=ci@example.invalid', 'tag', '-a', tag, commit, '-m', 'Runner-local rehearsal only')
  }
  appendFileSync(env.GITHUB_ENV, 'COHARNESS_TAG=' + tag + '\nCOHARNESS_COMMIT=' + commit + '\nCOHARNESS_INPUTS=' + proof.inputsSha256 + '\n')
}
