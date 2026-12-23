/** First-run acceptance for a release-shaped copy of the public package. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-open-first-run-'))
const home = path.join(root, 'home')
const repo = path.join(home, '.dsh', 'profile-sync-repo')
const bare = path.join(root, 'my-private-remote.git')
const prof = path.join(home, 'profiles', 'desktop')
fs.mkdirSync(prof, { recursive: true })
fs.mkdirSync(repo, { recursive: true })
try {
  assert.equal(pkg.version, '2.1.4')
  assert.ok(!pkg.files.includes('bin') && !pkg.files.includes('test'), 'only runtime files belong in the release-shaped copy')
  for (const entry of pkg.files) fs.cpSync(path.join(source, entry), path.join(repo, entry), { recursive: true })
  fs.copyFileSync(path.join(source, 'package.json'), path.join(repo, 'package.json'))
  assert.ok(fs.existsSync(path.join(repo, 'lib', 'incremental.js')))
  assert.ok(!fs.existsSync(path.join(repo, 'bin')) && !fs.existsSync(path.join(repo, 'test')), 'no decrypt helper or tests in release copy')
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'desktop'

  const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { cwd: root })
  g(repo, ['init', '-b', 'main'])
  g(repo, ['config', 'user.name', 'Netizen'])
  g(repo, ['config', 'user.email', 'netizen@example.invalid'])
  g(repo, ['remote', 'add', 'origin', bare])
  g(repo, ['add', '-A'])
  g(repo, ['commit', '-m', 'init: DshProfileSync-Open 2.1.4 private baseline'])
  g(repo, ['push', '-u', 'origin', 'main'])

  const patch = [
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    '      local-model:',
    '        displayName: Local Model',
    '        apiKeyEnv: LOCAL_MODEL_API_KEY',
    '        models:',
    '          - id: local-model-a',
    '  port: 4317',
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch)
  fs.writeFileSync(path.join(prof, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(prof, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  fs.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true, version: '1.0.0', dependencies: { 'dsh-profile-sync-open': 'file:' + repo, 'example-agent-plugin': '^1.0.0' } }, null, 2))
  const SENTINEL = 'FAKE_LIVE_SECRET_MUST_NOT_ENTER_DEFAULT_PAYLOAD'
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'version: 1\nrecords:\n  demo:\n    secret: ' + SENTINEL + '\nrefs:\n  LOCAL_MODEL_API_KEY: ' + SENTINEL + '\n')

  const imp = async (name) => import(pathToFileURL(path.join(repo, 'lib', name)).href)
  const paths = await imp('paths.js')
  const { createSyncService } = await imp('service.js')
  const { resolveConfig } = await imp('config.js')
  const detected = await paths.defaultRepoDir()
  assert.equal(path.resolve(detected), path.resolve(repo), 'installed local package resolves the user-owned git repo')
  const config = resolveConfig({})
  assert.equal(config.repoDir, '')
  assert.equal(config.remote, '')
  assert.equal(config.syncCredentials, false, 'credentials must be opt-in by default')
  const service = createSyncService({}, config, detected)
  const st = await service.status()
  assert.equal(st.ok, true)
  assert.equal(st.repo.initialised, true)
  assert.equal(st.repo.dirty, false)
  assert.equal(st.sync.inSync, false)
  assert.equal(st.incremental.mode, 'full'); assert.equal(st.incremental.baseline, true)
  assert.deepEqual(st.scopeItems.map((x) => [x.id, x.enabled]), [['plugins', true], ['dshSettings', true], ['credentials', false]])
  pass('first status: fresh repo recognized, full baseline scheduled, credentials off by default')

  const first = await service.save('netizen first public-edition save')
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.step, 'pushed')
  assert.match(first.message, /已保存并推送/)
  assert.ok(!/To https:|HEAD -> main|HEAD -> HEAD/.test(first.message), 'success notice is friendly text, never raw git progress from stderr')
  const payload = path.join(repo, 'payload')
  assert.ok(fs.existsSync(payload), 'first save builds payload')
  assert.ok(!fs.existsSync(path.join(payload, '.credentials.yaml')), 'credentials stay local while option is off')
  for (const f of walk(payload)) assert.ok(!fs.readFileSync(f).includes(SENTINEL), 'sentinel secret leaked to ' + f)
  assert.ok(fs.existsSync(path.join(payload, 'dsh-sync.json')))
  pass('first save pushed payload to the private remote without exporting opt-in credentials')

  const st2 = await service.status()
  assert.equal(st2.sync.inSync, true); assert.equal(st2.sync.state, 'in-sync')
  assert.equal(st2.incremental.mode, 'full'); assert.equal(st2.incremental.reused, false)
  const st3 = await service.status()
  assert.equal(st3.sync.inSync, true); assert.equal(st3.incremental.mode, 'incremental'); assert.equal(st3.incremental.reused, true); assert.equal(st3.update.scope, 'none')
  pass('subsequent status reuses the persistent checkpoint and reports no pending update')

  // Simulate a transport-encryption style header: valid plaintext behind a NUL header.
  // The public edition must not repair or decrypt it; it rejects the save and leaves
  // both the live bytes and the last pushed payload untouched.
  const live = path.join(prof, 'cordis.patch.yml')
  const goodBytes = fs.readFileSync(live)
  const headerBytes = Buffer.concat([Buffer.alloc(4096, 0), goodBytes])
  fs.writeFileSync(live, headerBytes)
  const headBefore = g(repo, ['rev-parse', 'HEAD']).trim()
  await assert.rejects(() => service.save('must reject non-plain input'), (err) => err instanceof Error && /含 NUL/.test(err.message))
  assert.deepEqual(fs.readFileSync(live), headerBytes, 'live input not repaired or overwritten')
  assert.equal(g(repo, ['rev-parse', 'HEAD']).trim(), headBefore, 'no commit was created for rejected bytes')
  const pushed = fs.readFileSync(path.join(payload, 'profiles', 'desktop', 'cordis.patch.yml'))
  assert.ok(!pushed.includes(0) && pushed.toString('utf8').includes('local-model'), 'previous clean payload remains intact')
  assert.equal(g(repo, ['status', '--porcelain']).trim(), '', 'rejected bytes are never staged into the private repo either')
  pass('header + plaintext bytes are rejected without decryption, repair, commit, or payload damage')
  console.log('ALL PUBLIC FIRST-RUN TESTS PASSED. sandbox:', root)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

function pass(text) { console.log('PASS', text) }
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]) }
