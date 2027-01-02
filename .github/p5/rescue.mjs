// Run only on a fresh hosted runner after the candidate passes stage-ci.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const env = process.env
assert.equal(env.GITHUB_ACTIONS, 'true')
assert.equal(env.HGW_RELEASE_AUTHORITY, undefined)
assert.equal(env.COHARNESS_TARGET, process.platform + '-' + process.arch)
assert.equal(env.COHARNESS_TAG, 'coharness-v0.4.0-rc.17602')
const root = realpathSync(process.cwd())
const temp = realpathSync(env.RUNNER_TEMP)
const source = name => import(pathToFileURL(join(root, name)).href)
const tar = createRequire(join(root, 'package.json'))('tar')
const { deployLockedPackage, pnpmInvocation } = await source('scripts/executable-packaging.ts')
const { verifyInstalledRuntimeClosure } = await source('scripts/verify-runtime-closure.ts')
const { validateStewardRescueDeployment } = await source('gateway/src/steward-rescue-files.ts')
const [record] = readdirSync(join(temp, 'coharness-package')).filter(name => name.endsWith('.json'))
const { build } = JSON.parse(readFileSync(join(temp, 'coharness-package', record), 'utf8'))
assert.equal(build.commit, env.COHARNESS_COMMIT)
assert.equal(build.migrations.governance.latest, 176)
assert.equal(build.migrations.nodeContent.latest, 20)
const stage = join(temp, 'sr')
const staging = join(stage, 'apps', 'cli')
const out = join(temp, 'rescue-out')
const fresh = join(temp, 'sv')
for (const path of [stage, out, fresh]) mkdirSync(path, { mode: 0o700 })
const run = args => {
  const [bin, params] = pnpmInvocation(args)
  execFileSync(bin, params, { cwd: root, stdio: 'inherit' })
}
await deployLockedPackage({ root, project: join(root, 'apps/cli'), staging, run })
const node = process.platform === 'win32' ? 'node.exe' : 'node'
mkdirSync(join(stage, 'tools'))
copyFileSync(process.execPath, join(stage, 'tools', node))
const nodeLicense = resolve(process.execPath, process.platform === 'win32' ? '../LICENSE' : '../../LICENSE')
copyFileSync(nodeLicense, join(stage, 'tools', 'LICENSE'))
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(join(root, name), join(stage, name))
cpSync(join(root, 'apps/web/dist'), join(stage, 'apps/web/dist'), { recursive: true })
const digest = data => createHash('sha256').update(data).digest('hex')
const blocked = /^(?:\.env(?:\..*)?|\.git|\.npmrc|\.pnpmfile\.cjs|secrets|postgres_password|id_rsa|id_ed25519|.*\.(?:key|p12|pfx))$/iu
function inventory(base) {
  const records = []
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name)
      const path = relative(base, file).split(sep).join('/')
      const stat = lstatSync(file)
      assert.ok(!blocked.test(name), 'Private path in rescue installation: ' + path)
      assert.ok(!stat.isSymbolicLink(), 'Unexpected link: ' + path)
      if (stat.isDirectory()) walk(file)
      else {
        assert.ok(stat.isFile(), path)
        const data = readFileSync(file)
        assert.ok(!data.includes('PRIVATE KEY-----'), 'Private key material in ' + path)
        if (path.includes('/.bin/')) {
          for (const dir of [root, stage, temp]) assert.ok(!data.includes(dir) && !data.includes(dir.split(sep).join('/')), 'External shim: ' + path)
        }
        records.push([path, stat.size, process.platform === 'win32' ? 0 : stat.mode & 0o111, digest(data)])
      }
    }
  }
  walk(base)
  return records
}
const files = inventory(stage)
assert.ok(files.length > 0)
const name = build.releaseId + '-rescue.tar.gz'
const archive = join(out, name)
await tar.create({ cwd: stage, file: archive, gzip: { level: 2 }, portable: true, noMtime: true, strict: true }, readdirSync(stage).sort())
await tar.extract({ file: archive, cwd: fresh, strict: true })
const contents = digest(JSON.stringify(files))
assert.equal(digest(JSON.stringify(inventory(fresh))), contents)
const cli = join(fresh, 'apps/cli')
await verifyInstalledRuntimeClosure(cli)
const resolver = createRequire(join(cli, 'package.json'))
const web = createRequire(resolver.resolve('@deepseek-ai/dsh-web-app'))
const dist = join(web.resolve('@deepseek-ai/dsh-web-frontend/package.json'), '../dist/index.html')
assert.ok(realpathSync(dist).startsWith(fresh + sep))
assert.deepEqual(readFileSync(dist), readFileSync(join(fresh, 'apps/web/dist/index.html')))
const stateRoot = join(temp, 'p5-state')
const operatorHome = join(temp, 'p5-operator')
const config = {
  nodeKey: 'p5-ci', platform: process.platform, installationRoot: fresh, managedRoots: [join(temp, 'coharness-stage')],
  nodeBinary: join(fresh, 'tools', node), stateRoot, operatorHome, serviceUser: userInfo().username,
  toolPath: join(fresh, 'tools'), publicUrl: 'https://rescue.example.test/', port: 19099,
  ...process.platform === 'win32' ? { windowsSystemRoot: env.SystemRoot } : {},
}
const { command } = await validateStewardRescueDeployment(config)
assert.equal(command.env.HGW_RELEASE_AUTHORITY, undefined)
for (const path of [command.cwd, operatorHome, command.env.DSH_HOME, command.env.TMPDIR]) mkdirSync(path, { recursive: true, mode: 0o700 })
const patch = readFileSync(command.args[4], 'utf8')
assert.equal(patch, readFileSync(join(root, relative(fresh, command.args[4])), 'utf8'))
const dump = execFileSync(command.executable, [...command.args.slice(0, 5), '--dump-config'], {
  cwd: command.cwd, env: command.env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60000,
})
for (const key of ['independentSteward', 'nativeDarwinTerminalQueries', 'durablePromptIds']) {
  assert.ok(patch.includes(key + ': true') && dump.includes(key + ': true'), key)
}
const hash = createHash('sha256')
for await (const chunk of createReadStream(archive)) hash.update(chunk)
const receipt = { build, contents, count: files.length, node: process.version, archive: { file: name, bytes: lstatSync(archive).size, sha256: hash.digest('hex') } }
writeFileSync(join(out, 'rescue.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
console.log('Verified relocated independent rescue installation', receipt)
