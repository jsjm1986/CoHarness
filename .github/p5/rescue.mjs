// Run only on a fresh hosted runner with the exact primary artifact previously accepted by stage-ci.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const env = process.env
assert.equal(env.GITHUB_ACTIONS, 'true')
assert.equal(env.HGW_RELEASE_AUTHORITY, undefined)
assert.equal(env.COHARNESS_TARGET, process.platform + '-' + process.arch)
assert.equal(env.COHARNESS_TAG, 'coharness-v0.4.0-rc.17602')
const checkout = realpathSync(process.cwd())
const temp = realpathSync(env.RUNNER_TEMP)
const source = name => import(pathToFileURL(join(checkout, name)).href)
const root = join(temp, 'p5-input')
const requireRoot = createRequire(join(checkout, 'package.json'))
const tar = requireRoot('tar')
const { deployLockedPackage, pnpmInvocation } = await source('scripts/executable-packaging.ts')
const { verifyRuntimeClosure, verifyInstalledRuntimeClosure } = await source('scripts/verify-runtime-closure.ts')
const { validateStewardRescueDeployment } = await source('gateway/src/steward-rescue-files.ts')
const { archiveCompilerEvidence, readVerifiedTar } = await source('scripts/release-compiler.ts')
const { coharnessPackageSchema, readCoHarnessRelease } = await source('gateway/src/coharness-release.ts')
const { readReleaseRuntimeDigest } = await source('gateway/src/runtime-dependency-fingerprint.ts')
const { ensureGatewayRuntimePackages } = await source('scripts/gateway-runtime-packages.ts')
const { verifyProductionPayload } = await source('scripts/build-production.ts')
const original = join(temp, 'coharness-package')
const records = readdirSync(original).filter(name => name.endsWith('.json'))
assert.equal(records.length, 1)
const raw = JSON.parse(readFileSync(join(original, records[0]), 'utf8'))
const { build, archive: payload } = coharnessPackageSchema.parse(raw)
assert.deepEqual(raw, { build, archive: payload })
assert.equal(build.workflowRun, '53258993664')
assert.equal(build.repository, env.GITHUB_REPOSITORY)
assert.equal(build.tag, env.COHARNESS_TAG)
assert.equal(build.platform + '-' + build.arch, env.COHARNESS_TARGET)
assert.equal(build.commit, env.COHARNESS_COMMIT)
assert.equal(build.migrations.governance.latest, 176)
assert.equal(build.migrations.nodeContent.latest, 20)
assert.equal(payload.file, build.releaseId + '.tar.gz')
assert.equal(payload.sha256, {
  darwin: '6a740243e3a010ced46adb7c20610175e303af6ea38d835d5425ca23a6ce86a5',
  linux: '197846b7f627be67f4fc0b0c13ca83823b1f512f6a89aad5656788604720488b',
  win32: '670276609bc299981aef524eaabb9be976b9d295f7458155b29e038f4c66f737',
}[build.platform])
assert.deepEqual(readdirSync(original).sort(), [build.releaseId + '.json', payload.file].sort())
const bundle = join(original, payload.file)
assert.ok(lstatSync(bundle).isFile() && lstatSync(bundle).nlink === 1 && lstatSync(bundle).size === payload.bytes && payload.bytes <= 2 * 1024 ** 3)
const proof = await archiveCompilerEvidence(bundle, payload.sha256, build)
assert.equal(proof.inputsSha256, env.COHARNESS_INPUTS)
mkdirSync(root, { mode: 0o700 })
const initial = lstatSync(root, { bigint: true })
function verifyPending() {
  const now = lstatSync(root, { bigint: true })
  assert.ok(now.isDirectory() && now.dev === initial.dev && now.ino === initial.ino && realpathSync(root) === root)
  const release = readCoHarnessRelease(root, build.releaseId)
  assert.deepEqual(release.build, build)
  assert.equal(release.installation, null)
  proof.verifyInputs(root, build)
}
await readVerifiedTar(bundle, payload.sha256, tar.extract({ cwd: root, strict: true }))
const run = args => {
  const [bin, params] = pnpmInvocation(args)
  const allowed = new Set([
    'path', 'home', 'userprofile', 'appdata', 'localappdata', 'systemroot', 'windir', 'comspec', 'pathext',
    'temp', 'tmp', 'tmpdir', 'lang', 'lc_all', 'pnpm_home', 'xdg_cache_home', 'xdg_data_home', 'ci',
  ])
  const isolated = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())))
  isolated.GIT_CEILING_DIRECTORIES = temp
  execFileSync(bin, params, { cwd: root, env: isolated, stdio: 'inherit' })
}
verifyPending()
run(['install', '--frozen-lockfile'])
verifyPending()
run(['--dir', 'gateway', 'install', '--frozen-lockfile'])
verifyPending()
ensureGatewayRuntimePackages(root)
proof.verifyOutputs(root, build)
verifyProductionPayload(root)
assert.equal(readReleaseRuntimeDigest(root), build.runtimeSha256)
const closure = await verifyRuntimeClosure(root)
assert.ok(closure.workspacePackageCount > 0 && closure.presetCount > 0)
assert.deepEqual(closure.failures, [])
const stage = join(temp, 'sr')
const staging = join(temp, 'carrier')
const out = join(temp, 'rescue-out')
const fresh = join(temp, 'sv')
for (const path of [stage, out, fresh]) mkdirSync(path, { mode: 0o700 })
// A hard link back to a compiler input would change the link count on the verified primary.
const runCopy = args => run([...args, '--config.package-import-method=copy'])
await deployLockedPackage({ root, project: join(root, 'python/sdk-runtime'), staging, run: runCopy })
verifyPending()
// The rescue service launches Node directly. Package manager command shims are installation-local.
function copyTree(from, to) {
  cpSync(from, to, { recursive: true, filter: file => !file.endsWith(sep + 'node_modules' + sep + '.bin') })
}
copyFileSync(join(staging, 'package.json'), join(stage, 'package.json'))
copyTree(join(staging, 'node_modules'), join(stage, 'node_modules'))
const deployedCli = join(stage, 'node_modules/@deepseek-ai/dsh')
assert.equal(JSON.parse(readFileSync(join(deployedCli, 'package.json'), 'utf8')).name, '@deepseek-ai/dsh')
copyTree(deployedCli, join(stage, 'apps/cli'))
assert.deepEqual(readFileSync(join(stage, 'apps/cli/lib/bin.js')), readFileSync(join(root, 'apps/cli/lib/bin.js')))
await verifyInstalledRuntimeClosure(stage)
const node = process.platform === 'win32' ? 'node.exe' : 'node'
mkdirSync(join(stage, 'tools'))
copyFileSync(process.execPath, join(stage, 'tools', node))
const nodeLicense = resolve(process.execPath, process.platform === 'win32' ? '../LICENSE' : '../../LICENSE')
const license = [nodeLicense, nodeLicense + '.txt', nodeLicense + '.md'].find(file => existsSync(file))
assert.ok(license)
copyFileSync(license, join(stage, 'tools', 'LICENSE'))
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(join(root, name), join(stage, name))
cpSync(join(root, 'apps/web/dist'), join(stage, 'apps/web/dist'), { recursive: true })
const digest = data => createHash('sha256').update(data).digest('hex')
const blocked = /^(?:\.env(?:\..*)?|\.git|\.npmrc|\.pnpmfile\.cjs|secrets|postgres_password|id_rsa|id_ed25519|.*\.(?:key|p12|pfx))$/iu
// Pin the public scanner and parser code to the original build and the exact production lock.
function approvedMatchers(base) {
  const script = 'dist/assets/seed-EqvfDiAV.js'
  const asset = 'apps/web/' + script
  const frontend = 'node_modules/@deepseek-ai/dsh-web-frontend'
  const webScript = frontend + '/' + script
  const jose = 'node_modules/jose'
  const fileHash = path => digest(readFileSync(join(root, path)))
  assert.equal(fileHash('packages/client/ui-primitives/src/credential-scanner.ts'), '1be70435f325617b25e7ab180374dba433e767c261885fda4f04a2f5330b78bb')
  assert.equal(fileHash('packages/client/ui-primitives/lib/index.js'), 'db01785b2c88c0abbea447276df40aa5e48f4e6ec075602bf8635f06c3d62e9c')
  const js = 'f0977857d7a65c20cad91ee818b64a73481d6f265fce44ef6b92b000a90f9be6'
  const map = build.platform === 'win32'
    ? '5315796b5d10348a010cefdc6542feac8f52310a69401a1867ccc46ef9d5289b'
    : 'd7a6688b7c887de2f9ce2da0e83d4726c3af60eecada2c1668b080c7c61c2b72'
  assert.equal(fileHash(asset), js)
  assert.equal(fileHash(asset + '.map'), map)
  for (const [dir, version] of [[frontend, '0.3.0-rc.4'], [jose, '6.2.12']]) {
    const pkg = JSON.parse(readFileSync(join(base, dir, 'package.json'), 'utf8'))
    assert.equal('node_modules/' + pkg.name, dir)
    assert.equal(pkg.version, version)
  }
  const lock = requireRoot('js-yaml').load(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'))
  assert.equal(lock.packages['jose@6.2.12'].resolution.integrity, 'sha512-9NiFmJEex0sy2Dk58j2UGBSHgUs2ypF9eZSu4L6vjOX3Dp96Sw1F3uL+H+D1sx02jZZdzUT0HgvCy59CuvXcWw==')
  const approved = new Map([
    [asset, js], [asset + '.map', map], [webScript, js],
    [jose + '/dist/webapi/lib/asn1.js', '4945afdb21c49efc7fa703a2e1cde94b8a1d28f13416aafd26128453472903c5'],
    [jose + '/dist/webapi/key/import.js', 'ab2f57a9db99e8d48451a8d0a8adf75379381f65b0e3e28ba6c02aa5bb3ee5fa'],
  ])
  const mapFile = webScript + '.map'
  if (existsSync(join(staging, mapFile))) {
    assert.equal(digest(readFileSync(join(staging, mapFile))), map)
    approved.set(mapFile, map)
  }
  return approved
}

function verifyMarker(pending, path, data) {
  if (!pending.has(path)) {
    assert.ok(!data.includes('PRIVATE KEY-----'), 'Private key material in ' + path)
    return
  }
  assert.equal(digest(data), pending.get(path), 'Public code mismatch in ' + path)
  pending.delete(path)
}

function inventory(base) {
  const pending = approvedMatchers(base)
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
        verifyMarker(pending, path, data)
        if (path.includes('/.bin/')) {
          for (const dir of [root, stage, temp, staging, checkout]) assert.ok(!data.includes(dir) && !data.includes(dir.split(sep).join('/')), 'External shim: ' + path)
        }
        records.push([path, stat.size, process.platform === 'win32' ? 0 : stat.mode & 0o111, digest(data)])
      }
    }
  }
  walk(base)
  assert.equal(pending.size, 0, 'Missing public scanner or parser code')
  return records
}
const samples = approvedMatchers(stage)
const samplePath = 'apps/web/dist/assets/seed-EqvfDiAV.js'
const sample = readFileSync(join(stage, samplePath))
assert.throws(() => verifyMarker(new Map(samples), samplePath + '.extra', sample), /Private key material/u)
assert.throws(() => verifyMarker(new Map(samples), samplePath, Buffer.concat([sample, Buffer.from('PRIVATE KEY-----')])), /Public code mismatch/u)
const files = inventory(stage)
assert.ok(files.length > 0)
const name = build.releaseId + '-rescue.tar.gz'
const archive = join(out, name)
await tar.create({ cwd: stage, file: archive, gzip: { level: 2 }, portable: true, noMtime: true, strict: true }, readdirSync(stage).sort())
await tar.extract({ file: archive, cwd: fresh, strict: true })
const contents = digest(JSON.stringify(files))
assert.equal(digest(JSON.stringify(inventory(fresh))), contents)
const cli = join(fresh, 'apps/cli')
await verifyInstalledRuntimeClosure(fresh)
const resolver = createRequire(join(cli, 'package.json'))
const web = createRequire(resolver.resolve('@deepseek-ai/dsh-web-app'))
const dist = join(web.resolve('@deepseek-ai/dsh-web-frontend/package.json'), '../dist/index.html')
assert.ok(realpathSync(dist).startsWith(fresh + sep))
assert.deepEqual(readFileSync(dist), readFileSync(join(fresh, 'apps/web/dist/index.html')))
const stateRoot = join(temp, 'p5-state')
const operatorHome = join(temp, 'p5-operator')
const config = {
  nodeKey: 'p5-ci', platform: process.platform, installationRoot: fresh, managedRoots: [root, checkout, staging, stage],
  nodeBinary: join(fresh, 'tools', node), stateRoot, operatorHome, serviceUser: userInfo().username,
  toolPath: join(fresh, 'tools'), publicUrl: 'https://rescue.example.test/', port: 19099,
  ...process.platform === 'win32' ? { windowsSystemRoot: env.SystemRoot } : {},
}
const { command } = await validateStewardRescueDeployment(config)
await assert.rejects(validateStewardRescueDeployment({ ...config, managedRoots: [fresh] }), /separate/u)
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
verifyPending()
proof.verifyOutputs(root, build)
assert.equal(digest(JSON.stringify(inventory(fresh))), contents)
const hash = createHash('sha256')
for await (const chunk of createReadStream(archive)) hash.update(chunk)
const receipt = { build, primaryArchive: payload, rescueRun: env.GITHUB_RUN_ID, rescueCommit: env.GITHUB_SHA, contents, count: files.length, node: process.version, archive: { file: name, bytes: lstatSync(archive).size, sha256: hash.digest('hex') } }
writeFileSync(join(out, 'rescue.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
console.log('Verified relocated independent rescue installation', receipt)
