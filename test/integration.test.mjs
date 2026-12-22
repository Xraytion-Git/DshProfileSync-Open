
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')
const imp = (f) => import(pathToFileURL(path.join(lib, f)).href)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-it-'))
const home = path.join(root, 'home')
const work = path.join(root, 'work')
const bare = path.join(root, 'remote.git')
const prof = path.join(home, 'profiles', 'test')
fs.mkdirSync(prof, { recursive: true })
fs.mkdirSync(path.join(home, '.agent-presets', 'keepme'), { recursive: true })
fs.mkdirSync(path.join(home, '.agent-presets', 'other'), { recursive: true })
fs.mkdirSync(path.join(home, '.agent-presets', 'old.pre-sync-123'), { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'test'

const patch = (marker) => '- id: demo-settings\n  name: demo-settings\n  config:\n    greeting: ' + marker + '\n    count: 1\n'
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('hello-v1'))
fs.writeFileSync(path.join(prof, 'cordis.yml'), '[]\n')
fs.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-test', private: true, version: '0.0.1', dependencies: {} }, null, 2))
fs.writeFileSync(path.join(prof, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
fs.writeFileSync(path.join(home, '.agent-presets', 'keepme', 'preset.yml'), 'name: keepme\n')
fs.writeFileSync(path.join(home, '.agent-presets', 'other', 'preset.yml'), 'name: other\n')
fs.writeFileSync(path.join(home, '.agent-presets', 'old.pre-sync-123', 'preset.yml'), 'name: old\n')

const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
g(work, ['init', '--initial-branch=main'])
g(work, ['config', 'user.name', 'Tester'])
g(work, ['config', 'user.email', 'tester@example.invalid'])
fs.writeFileSync(path.join(work, 'sync-blacklist.json'), '{\n  "excludePlugins": [],\n  "excludePatchRows": []\n}\n')
g(work, ['add', '-A'])
g(work, ['commit', '-m', 'init'])
g(root, ['init', '--bare', '--initial-branch=main', bare])
g(work, ['remote', 'add', 'origin', bare])
g(work, ['push', '-u', 'origin', 'main'])

const { createSyncService } = await imp('service.js')
const { resolveConfig } = await imp('config.js')
const { readSyncScope, writeSyncScope } = await imp('scope.js')
const config = resolveConfig({ repoDir: work, remote: bare, branch: 'main', pullOnStart: false })
const service = createSyncService({}, config, work)
const P = (...a) => console.log(...a)

let st = await service.status()
assert.equal(st.repo.initialised, true)
assert.equal(st.repo.remote, bare)
assert.equal(st.repo.branch, 'main')
assert.equal(st.scopeItems.length, 3)
assert.deepEqual(st.scopeItems.map((x) => x.id), ['plugins', 'dshSettings', 'credentials'])
assert.equal(st.scopeItems.find((x) => x.id === 'credentials').enabled, false)
P('status scopeItems:', st.scopeItems.map((x) => x.id + '=' + x.enabled).join(' '))

let s1 = await service.save()
P('save1', s1.ok, s1.step, s1.message)
assert.equal(s1.ok, true); assert.equal(s1.step, 'pushed')
const payloadDir = path.join(work, 'payload')
assert.ok(fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'package.json')))
assert.ok(fs.existsSync(path.join(payloadDir, '.agent-presets', 'keepme')))
assert.ok(fs.existsSync(path.join(payloadDir, '.agent-presets', 'other')))
assert.ok(!fs.readdirSync(path.join(payloadDir, '.agent-presets')).some((n) => n.includes('.pre-sync-')))
assert.ok(!fs.existsSync(path.join(work, '.git', 'dsh-sync-no-hooks')), 'public edition uses ordinary git push without hook overrides')
P('payload after save1 ok; presets:', fs.readdirSync(path.join(payloadDir, '.agent-presets')).join(', '))

let s2 = await service.save()
P('save2', s2.ok, s2.step)
assert.equal(s2.ok, true)

// scope: plugins off + excludePresets keepme
let sc = await readSyncScope(work)
await writeSyncScope(work, { ...sc, excludePresets: ['keepme'], scopes: { ...sc.scopes, plugins: false } })
let s3 = await service.save()
P('save3 (plugins off, excludePresets)', s3.ok, s3.step)
assert.equal(s3.ok, true)
assert.ok(!fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'package.json')))
assert.ok(fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'cordis.patch.yml')))
assert.ok(!fs.existsSync(path.join(payloadDir, '.agent-presets', 'keepme')))
assert.ok(fs.existsSync(path.join(payloadDir, '.agent-presets', 'other')))
P('plugins off + excludePresets respected')

// dshSettings off too
sc = await readSyncScope(work)
await writeSyncScope(work, { ...sc, scopes: { ...sc.scopes, plugins: false, dshSettings: false } })
let s4 = await service.save()
assert.equal(s4.ok, true)
assert.ok(!fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'cordis.patch.yml')))
assert.ok(!fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'cordis.yml')))
P('dshSettings off respected; save4', s4.step)

// restore defaults
sc = await readSyncScope(work)
await writeSyncScope(work, { ...sc, excludePresets: [], scopes: { plugins: true, dshSettings: true, credentials: false } })
let s5 = await service.save()
assert.equal(s5.ok, true)
assert.ok(fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'package.json')))
assert.ok(fs.existsSync(path.join(payloadDir, 'profiles', 'test', 'cordis.patch.yml')))
P('scope restored; save5', s5.step)

// helper: other machine commit
const other = path.join(root, 'other')
g(root, ['clone', bare, other])
g(other, ['config', 'user.name', 'Other'])
g(other, ['config', 'user.email', 'other@example.invalid'])
function otherCommit(file, content, msg) {
  fs.writeFileSync(path.join(other, file), content)
  g(other, ['add', '-A']); g(other, ['commit', '-m', msg]); g(other, ['push', 'origin', 'main'])
}
otherCommit('payload/profiles/test/cordis.patch.yml', patch('remote-marker-2'), 'remote change')
let s6 = await service.pull()
P('pull1', s6.ok, s6.step, s6.message)
assert.equal(s6.ok, true)
assert.ok(s6.imported)
const livePatch = () => fs.readFileSync(path.join(prof, 'cordis.patch.yml'), 'utf8')
assert.ok(livePatch().includes('remote-marker-2'), 'pull should import remote payload into live profile')
P('pull imported into fake live profile; backup:', !!s6.imported.backup)

// local edit, remote edit -> save conflict -> cloud wins
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('local-marker-3'))
otherCommit('payload/profiles/test/cordis.patch.yml', patch('remote-marker-3'), 'remote change 2')
let s7 = await service.save()
P('save conflict:', s7.ok, s7.step, 'resolvable=', s7.resolvable)
assert.equal(s7.ok, false); assert.equal(s7.conflict, true); assert.equal(s7.resolvable, true)
let r1 = await service.resolveConflict('cloud')
P('resolve cloud:', r1.ok, r1.step, r1.message)
assert.equal(r1.ok, true); assert.equal(r1.resolved, 'cloud')
assert.ok(livePatch().includes('remote-marker-3'), 'cloud should overwrite live profile')
assert.ok(!livePatch().includes('local-marker-3'))
let stAfterCloud = await service.status()
assert.equal(stAfterCloud.repo.ahead, 0); assert.equal(stAfterCloud.repo.behind, 0); assert.equal(stAfterCloud.repo.diverged, false)

// local wins
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('local-marker-4'))
otherCommit('payload/profiles/test/cordis.patch.yml', patch('remote-marker-4'), 'remote change 3')
let s8 = await service.save()
assert.equal(s8.ok, false); assert.equal(s8.resolvable, true)
let r2 = await service.resolveConflict('local')
P('resolve local:', r2.ok, r2.step, r2.resolved, r2.message)
assert.equal(r2.ok, true); assert.equal(r2.resolved, 'local')
g(other, ['fetch', 'origin'])
g(other, ['merge', '--ff-only', 'origin/main'])
const remotePatch = g(other, ['show', 'origin/main:payload/profiles/test/cordis.patch.yml'])
P('remote payload now:', remotePatch.split('\n').filter((l) => l.includes('greeting')).join(' '))
assert.ok(remotePatch.includes('local-marker-4'), 'local wins should push live profile to cloud')
let r3 = await service.pull()
assert.equal(r3.ok, true)

// diverged status: local empty commit ahead + remote commit
g(work, ['commit', '--allow-empty', '-m', 'local diverge'])
otherCommit('payload/.keep-me', 'diverged\n', 'remote change 4')
g(work, ['fetch', 'origin', 'main'])
let stDiv = await service.status()
P('diverged status:', stDiv.repo.ahead, stDiv.repo.behind, stDiv.repo.diverged, 'shortSha=', stDiv.repo.shortSha)
assert.equal(stDiv.repo.diverged, true)
assert.ok(stDiv.repo.ahead >= 1 && stDiv.repo.behind >= 1)
let r4 = await service.resolveConflict('cloud')
assert.equal(r4.ok, true)
let stEnd = await service.status()
assert.equal(stEnd.repo.diverged, false)

// regression (2026-12-22 incident): a conflict resolution arriving while a
// save is still in flight must be rejected, not reset the branch under it.
const inflightSave = service.save('sync: exclusive lock probe')
const blockedCloud = await service.resolveConflict('cloud')
assert.equal(blockedCloud.ok, false); assert.equal(blockedCloud.step, 'busy'); assert.equal(blockedCloud.busy, true)
const blockedPull = await service.pull()
assert.equal(blockedPull.ok, false); assert.equal(blockedPull.step, 'busy')
const blockedSave = await service.save()
assert.equal(blockedSave.ok, false); assert.equal(blockedSave.step, 'busy')
const inflightResult = await inflightSave
assert.equal(inflightResult.ok, true, 'first save must still complete normally')
assert.ok(!String(inflightResult.error || '').includes('busy'))
const afterLock = await service.save()
assert.equal(afterLock.ok, true, 'lock must be released when the first operation finishes')
const stLock = await service.status()
assert.equal(stLock.repo.diverged, false); assert.equal(stLock.repo.behind, 0)
P('exclusive lock: concurrent resolve/pull/save blocked with step=busy; after completion next save ok =', afterLock.ok)

// ── already-in-sync detection ──────────────────────────────────────────────
let stSynced = await service.status()
P('sync state after save:', JSON.stringify(stSynced.sync))
assert.equal(stSynced.sync.inSync, true, 'clean repo + matching live profile + matching cloud tip must be in-sync')
assert.equal(stSynced.sync.state, 'in-sync')
assert.equal(stSynced.sync.local, 'same')
assert.equal(stSynced.sync.remoteChecked, true)
assert.equal(stSynced.repo.dirty, false); assert.equal(stSynced.repo.ahead, 0); assert.equal(stSynced.repo.behind, 0)

// already in sync: save is a no-op and pull does not rewrite/backup the live profile
let noopSave = await service.save()
assert.equal(noopSave.ok, true); assert.equal(noopSave.step, 'noop')
let noopPull = await service.pull()
assert.equal(noopPull.ok, true); assert.equal(noopPull.step, 'in-sync'); assert.equal(noopPull.imported, null)
let stStill = await service.status(); assert.equal(stStill.sync.inSync, true)
P('in-sync no-ops: save =', noopSave.step, '| pull =', noopPull.step, '| imported =', noopPull.imported)

// local-only edit is detected even though git checkout is clean and up to date
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('local-unsaved-marker'))
let stLocal = await service.status()
P('local edit detected:', JSON.stringify({ state: stLocal.sync.state, inSync: stLocal.sync.inSync, changes: stLocal.sync.changes }))
assert.equal(stLocal.repo.dirty, false); assert.equal(stLocal.repo.ahead, 0); assert.equal(stLocal.repo.behind, 0)
assert.equal(stLocal.sync.inSync, false); assert.equal(stLocal.sync.state, 'local-changed'); assert.equal(stLocal.sync.local, 'different')
assert.ok(stLocal.sync.changes.includes('profiles/test/cordis.patch.yml'))

// pull still restores a drifted live profile from cloud (not locked out by the detector)
let restorePull = await service.pull()
assert.equal(restorePull.ok, true); assert.equal(restorePull.step, 'applied'); assert.ok(restorePull.imported)
let stRestored = await service.status(); assert.equal(stRestored.sync.inSync, true)
P('drifted profile restored by pull; state =', stRestored.sync.state)

// saving a local-only edit pushes it and flips back to in-sync
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), patch('local-save-marker'))
let stLocal2 = await service.status(); assert.equal(stLocal2.sync.state, 'local-changed'); assert.equal(stLocal2.sync.inSync, false)
let saveLocal = await service.save(); assert.equal(saveLocal.ok, true); assert.equal(saveLocal.step, 'pushed')
let stSaved = await service.status(); assert.equal(stSaved.sync.inSync, true); assert.equal(stSaved.sync.state, 'in-sync')
assert.ok(livePatch().includes('local-save-marker'))
P('local edit saved -> state =', stSaved.sync.state, '| sha =', stSaved.repo.shortSha)

// a new cloud commit is detected by status WITHOUT a manual fetch first...
g(other, ['fetch', 'origin']); g(other, ['merge', '--ff-only', 'origin/main'])
otherCommit('payload/profiles/test/cordis.patch.yml', patch('remote-marker-6'), 'remote change 6')
let stBehind = await service.status()
P('remote edit detected:', JSON.stringify({ state: stBehind.sync.state, inSync: stBehind.sync.inSync, ahead: stBehind.repo.ahead, behind: stBehind.repo.behind, remoteChecked: stBehind.sync.remoteChecked }))
assert.equal(stBehind.sync.remoteChecked, true); assert.ok(stBehind.repo.behind >= 1); assert.equal(stBehind.repo.ahead, 0)
assert.equal(stBehind.sync.inSync, false); assert.equal(stBehind.sync.state, 'behind')
// pressing Save now is the real conflict: it stops and hands back a resolvable conflict result (which is what makes the card appear)
let saveBehind = await service.save()
assert.equal(saveBehind.ok, false); assert.equal(saveBehind.step, 'behind'); assert.equal(saveBehind.conflict, true); assert.equal(saveBehind.resolvable, true)
assert.ok(saveBehind.error.includes('冲突卡片'))
P('save while behind -> conflict/resolvable:', saveBehind.conflict, saveBehind.resolvable, 'step=', saveBehind.step)
let pullRemote = await service.pull(); assert.equal(pullRemote.ok, true); assert.ok(pullRemote.imported)
let stAfterRemote = await service.status(); assert.equal(stAfterRemote.sync.inSync, true); assert.ok(livePatch().includes('remote-marker-6'))
P('remote edit pulled -> state =', stAfterRemote.sync.state, '| sha =', stAfterRemote.repo.shortSha)
P('--- SYNC STATE DETECTION TESTS PASSED ---')

// ── conflict gating ────────────────────────────────────────────────────────
// a dirty checkout alone is not a conflict: it is reported as repo-dirty and
// stays out of in-sync; pull is the action that returns a resolvable conflict.
const scratch = path.join(work, 'local-scratch.txt')
fs.writeFileSync(scratch, 'uncommitted\n')
let stDirty = await service.status()
P('dirty only:', JSON.stringify({ state: stDirty.sync.state, inSync: stDirty.sync.inSync, dirty: stDirty.repo.dirty }))
assert.equal(stDirty.repo.dirty, true); assert.equal(stDirty.sync.inSync, false); assert.equal(stDirty.sync.state, 'repo-dirty')
let pullDirty = await service.pull()
assert.equal(pullDirty.ok, false); assert.equal(pullDirty.step, 'dirty'); assert.equal(pullDirty.conflict, true); assert.equal(pullDirty.resolvable, true)
// saving a dirty checkout is allowed and simply commits it (not a conflict when cloud did not move)
let saveDirty = await service.save()
P('save dirty checkout ->', saveDirty.ok, saveDirty.step)
assert.equal(saveDirty.ok, true); assert.equal(saveDirty.step, 'pushed')
let stCleanAgain = await service.status()
assert.equal(stCleanAgain.repo.dirty, false); assert.equal(stCleanAgain.sync.inSync, true)

// static guard for the card trigger: must NOT depend on repo.dirty, must hide when in sync, and must lock main buttons while a real conflict is pending
const clientSrc = fs.readFileSync(path.join(lib, 'client.js'), 'utf8')
assert.ok(clientSrc.includes('const showConflict = !inSync && (Boolean(conflictResult) || Boolean(repo && repo.diverged))'))
assert.ok(!clientSrc.includes('Boolean(repo && repo.dirty)'), 'plain dirty must not open the conflict card')
assert.ok(clientSrc.includes('const syncLocked = locked || inSync || showConflict'))
P('--- CONFLICT GATING TESTS PASSED ---')
P('ALL INTEGRATION TESTS PASSED. sandbox:', root)
