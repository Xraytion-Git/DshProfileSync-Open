import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')
const imp = (f) => import(pathToFileURL(path.join(lib, f)).href)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-incr-'))
const home = path.join(root, 'home'); const work = path.join(root, 'work'); const bare = path.join(root, 'remote.git'); const prof = path.join(home, 'profiles', 'test')
fs.mkdirSync(prof, { recursive: true }); fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'test'
const patch = (m) => '- id: demo\n  name: demo\n  config:\n    greeting: ' + m + '\n'
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('v1'))
fs.writeFileSync(path.join(prof, 'cordis.yml'), '[]\n')
fs.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-test', private: true, version: '0.0.1', dependencies: {} }, null, 2))
fs.writeFileSync(path.join(prof, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
fs.writeFileSync(path.join(home, '.credentials.yaml'), 'SECRET_INCREMENTAL_MARKER: dummy-not-a-real-key\n')
const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
g(work, ['init', '--initial-branch=main']); g(work, ['config', 'user.name', 'Tester']); g(work, ['config', 'user.email', 'tester@example.invalid'])
fs.writeFileSync(path.join(work, 'sync-blacklist.json'), '{}\n'); g(work, ['add', '-A']); g(work, ['commit', '-m', 'init'])
g(root, ['init', '--bare', '--initial-branch=main', bare]); g(work, ['remote', 'add', 'origin', bare]); g(work, ['push', '-u', 'origin', 'main'])
const { createSyncService } = await imp('service.js'); const { resolveConfig } = await imp('config.js'); const { importProfile } = await imp('import.js')
const config = resolveConfig({ repoDir: work, remote: bare, branch: 'main', pullOnStart: false, syncCredentials: true })
const service = createSyncService({}, config, work)

// 1. Genuine first connection = one full scan, then the same state is reused.
let st = await service.status()
assert.equal(st.incremental.mode, 'full'); assert.equal(st.incremental.baseline, true); assert.equal(st.incremental.reused, false)
assert.equal(st.sync.state, 'local-changed'); assert.ok(st.sync.changes.length > 0)
assert.equal(st.update.scope, 'local'); assert.equal(st.update.files, st.sync.changes.length)
let st2 = await service.status(); assert.equal(st2.incremental.mode, 'incremental'); assert.equal(st2.incremental.reused, true); assert.deepEqual(st2.sync.changes, st.sync.changes)
const serviceAfterRestart = createSyncService({}, config, work)
let st3 = await serviceAfterRestart.status(); assert.equal(st3.incremental.reused, true, 'checkpoint survives a new service instance / DSH restart')
const statePath = path.join(home, 'profile-sync-state.json'); const stateText = fs.readFileSync(statePath, 'utf8')
assert.ok(!stateText.includes('SECRET_INCREMENTAL_MARKER'), 'checkpoint stores only digests, never credential text')
console.log('PASS first full baseline; later opens reuse checkpoint across service instances; state is credential-free')

// 2. First full save pushes the baseline; only content-changing files are written.
const payloadDir = path.join(work, 'payload')
let saved = await serviceAfterRestart.save(); assert.equal(saved.ok, true); assert.equal(saved.step, 'pushed')
assert.equal(saved.delta.scope, 'saved'); assert.ok(saved.delta.files >= 5); assert.equal(saved.delta.written.length, saved.delta.files)
assert.ok(fs.existsSync(path.join(payloadDir, '.credentials.yaml')))
let st4 = await serviceAfterRestart.status(); assert.equal(st4.incremental.reused, false); assert.equal(st4.incremental.baseline, false); assert.equal(st4.sync.inSync, true)
let st5 = await serviceAfterRestart.status(); assert.equal(st5.incremental.reused, true); assert.equal(st5.sync.inSync, true); assert.equal(st5.update.scope, 'none')
console.log('PASS initial save, then cached in-sync check')
// Same repo supplied with the other Windows slash spelling must hit the same checkpoint.
const altRepo = work.split(path.sep).join('/')
const altService = createSyncService({}, { ...config, repoDir: altRepo }, altRepo)
let stAlt = await altService.status(); assert.equal(stAlt.incremental.reused, true, 'slash style must not invalidate checkpoint'); assert.equal(stAlt.sync.inSync, true)
console.log('PASS repository path slash spelling canonicalized for checkpoint')

// 3. One live edit invalidates only the comparison cache and saves one payload file.
const pkgPayload = path.join(payloadDir, 'profiles', 'test', 'package.json'); const pkgMtime = fs.statSync(pkgPayload).mtimeMs
const beforeFiles = fs.readdirSync(payloadDir).sort()
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('v2'))
let st6 = await service.status(); assert.equal(st6.incremental.mode, 'full'); assert.equal(st6.sync.state, 'local-changed')
assert.deepEqual(st6.sync.changes, ['profiles/test/cordis.patch.yml']); assert.equal(st6.update.files, 1); assert.equal(st6.update.kinds.modified, 1)
let st7 = await service.status(); assert.equal(st7.incremental.reused, true); assert.equal(st7.sync.state, 'local-changed')
const savedEdit = await service.save(); assert.equal(savedEdit.ok, true); assert.equal(savedEdit.delta.files, 1)
assert.deepEqual(savedEdit.delta.written, ['payload/profiles/test/cordis.patch.yml']); assert.equal(fs.statSync(pkgPayload).mtimeMs, pkgMtime, 'untouched payload file not rewritten')
assert.deepEqual(fs.readdirSync(payloadDir).sort(), beforeFiles)
console.log('PASS local edit extent = 1 file; save writes only that file')

// 4. Pull after a local drift changes only the drifted live file and takes exactly one lazy backup.
let pulled = await service.pull(); assert.equal(pulled.step, 'in-sync'); assert.equal(pulled.imported, null)
const beforeDirect = fs.statSync(path.join(prof, 'package.json')).mtimeMs
const direct = await importProfile(work, 'test', true, { plugins: true, dshSettings: true })
assert.equal(direct.changed.length, 0); assert.equal(direct.backup, ''); assert.ok(direct.skipped.length > 0)
assert.equal(fs.statSync(path.join(prof, 'package.json')).mtimeMs, beforeDirect)
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('drifted'))
const restored = await service.pull(); assert.equal(restored.ok, true); assert.equal(restored.step, 'applied')
assert.deepEqual(restored.imported.changed, ['profiles/test/cordis.patch.yml']); assert.equal(restored.delta.files, 1); assert.ok(restored.imported.backup)
assert.ok(fs.readFileSync(path.join(prof, 'cordis.patch.yml'), 'utf8').includes('v2')); assert.equal(fs.statSync(path.join(prof, 'package.json')).mtimeMs, beforeDirect)
console.log('PASS aligned import is read-only; drifted pull changes one live file, untouched files keep mtime')

// 5. Cloud advance: update check reports commit/file/line extent, pull applies only the changed payload unit.
const other = path.join(root, 'other'); g(root, ['clone', bare, other]); g(other, ['config', 'user.name', 'Other']); g(other, ['config', 'user.email', 'other@example.invalid'])
fs.writeFileSync(path.join(other, 'payload', 'profiles', 'test', 'cordis.patch.yml'), patch('cloud-v3'))
g(other, ['add', '-A']); g(other, ['commit', '-m', 'cloud single-file change']); g(other, ['push', 'origin', 'main'])
const stBehind = await service.status(); assert.equal(stBehind.sync.state, 'behind'); assert.equal(stBehind.update.scope, 'cloud'); assert.equal(stBehind.update.files, 1); assert.equal(stBehind.update.commits, 1)
assert.ok(stBehind.update.addedLines >= 1 && stBehind.update.deletedLines >= 1)
const cloudPull = await service.pull(); assert.equal(cloudPull.ok, true); assert.equal(cloudPull.step, 'applied'); assert.deepEqual(cloudPull.imported.changed, ['profiles/test/cordis.patch.yml']); assert.equal(cloudPull.delta.files, 1)
assert.ok(fs.readFileSync(path.join(prof, 'cordis.patch.yml'), 'utf8').includes('cloud-v3')); assert.equal(fs.statSync(path.join(prof, 'package.json')).mtimeMs, beforeDirect)
let finalSt = await service.status(); assert.equal(finalSt.sync.inSync, true); assert.equal(finalSt.incremental.mode, 'full')
let finalSt2 = await service.status(); assert.equal(finalSt2.sync.inSync, true); assert.equal(finalSt2.incremental.reused, true)
console.log('PASS cloud extent checked (1 commit / 1 file / +lines/-lines); only that file applied')
// 6. Manual refresh bypasses cache once (read-only), records reason=manual, then cache works again.
const { buildRoutes } = await imp('routes.js'); const statusRoute = buildRoutes(Promise.resolve(service), config).find((r) => r.path.endsWith('/status'))
const forced = await statusRoute.handler({ url: '/plugins/dsh-profile-sync-open/status?refresh=1' })
assert.equal(forced.sync.inSync, true); assert.equal(forced.incremental.mode, 'full'); assert.equal(forced.incremental.reused, false); assert.equal(forced.incremental.baseline, false); assert.equal(forced.incremental.reason, 'manual')
const afterManual = await service.status(); assert.equal(afterManual.incremental.reused, true); assert.equal(afterManual.incremental.updatedAt, forced.incremental.updatedAt)
const headBefore = g(work, ['rev-parse', 'HEAD']).trim(); const normalGet = await statusRoute.handler({ url: '/plugins/dsh-profile-sync-open/status' }); assert.equal(normalGet.incremental.reused, true); assert.equal(g(work, ['rev-parse', 'HEAD']).trim(), headBefore)
console.log('PASS manual refresh forces full read-only recheck; next normal check reuses refreshed cache; HEAD untouched')
// Client contract: snapshot lives outside component, hydrates on mount, TTL avoids quick-tab fetch, refresh button wired to manual mode.
const clientSrc = fs.readFileSync(path.join(lib, 'client.js'), 'utf8')
assert.match(clientSrc, /let PANEL_CACHE = null/); assert.match(clientSrc, /const saved = PANEL_CACHE/); assert.match(clientSrc, /PANEL_CACHE_TTL_MS = 30000/); assert.match(clientSrc, /if \(cached && Date\.now\(\) - cached\.fetchedAt < PANEL_CACHE_TTL_MS\) return/); assert.match(clientSrc, /refresh: '刷新状态'/); assert.match(clientSrc, /onClick: refreshStatus/); assert.match(clientSrc, /call\('\/status\?refresh=1'\)|statusPath = mode === 'manual' \? '\/status\?refresh=1'/); assert.match(clientSrc, /PANEL_CACHE = \{ \.\.\.\(prior \|\| \{\}\), state: st/)
console.log('PASS client keeps snapshot across unmount, fresh tab switches make no request, explicit refresh button present')
console.log('ALL INCREMENTAL 2.1.1 TESTS PASSED. sandbox:', root)
