/**
 * Regression: Save must not export or commit when the preflight fetch cannot
 * prove what is on the remote. Uses temp git repos only; no DSH profile or real remote.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createSyncService } from '../lib/service.js'

function git(args, cwd, env = process.env) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30000 })
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout || r.error))
  return (r.stdout || '').trim()
}
async function write(file, text) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text) }

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dps-save-preflight-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const gitconfig = path.join(root, 'gitconfig')
  await write(gitconfig, '[user]\n  name = Lab\n  email = lab@example.invalid\n[commit]\n  gpgsign = false\n[core]\n  autocrlf = false\n')
  const prior = { DSH_HOME: process.env.DSH_HOME, DSH_PROFILE: process.env.DSH_PROFILE, DSH_WORKSPACE: process.env.DSH_WORKSPACE, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace, { recursive: true })
  Object.assign(process.env, { DSH_PROFILE: 'lab', DSH_WORKSPACE: workspace, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' })
  t.after(() => { for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  const origin = path.join(root, 'origin.git')
  git(['init', '--bare', '--initial-branch=main', origin], root)
  async function machine(name) {
    const home = path.join(root, name, 'home'); const repoDir = path.join(root, name, 'sync-repo'); const profileDir = path.join(home, 'profiles', 'lab')
    await fs.mkdir(profileDir, { recursive: true }); await fs.mkdir(path.dirname(repoDir), { recursive: true }); git(['clone', origin, repoDir], root)
    await write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'lab-profile', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2) + '\n')
    await write(path.join(profileDir, 'cordis.patch.yml'), '- insert:\n    - id: lab-fixture\n      config:\n        marker: ' + name + '\n')
    await write(path.join(profileDir, 'cordis.yml'), '# isolated save-preflight fixture\n')
    await write(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\n')
    return { home, repoDir, profileDir }
  }
  return { root, origin, machine, gitconfig }
}

test('unreachable origin aborts Save before commit and avoids creating a divergence', async (t) => {
  const f = await setup(t)
  const a = await f.machine('A'); process.env.DSH_HOME = a.home
  const sa = createSyncService({ get() { return undefined } }, { repoDir: a.repoDir, branch: 'main' }, a.repoDir)
  const baseline = await sa.save('A baseline'); assert.equal(baseline.ok, true, JSON.stringify(baseline))
  const oldHead = git(['rev-parse', 'HEAD'], a.repoDir)
  const b = await f.machine('B'); process.env.DSH_HOME = b.home
  const sb = createSyncService({ get() { return undefined } }, { repoDir: b.repoDir, branch: 'main' }, b.repoDir)
  const baselineB = await sb.save('B baseline'); assert.equal(baselineB.ok, true, JSON.stringify(baselineB))
  const remoteTip = git(['rev-parse', 'HEAD'], b.repoDir); assert.notEqual(remoteTip, oldHead)
  await write(path.join(a.profileDir, 'cordis.patch.yml'), '- insert:\n    - id: lab-fixture\n      config:\n        marker: A offline edit\n')
  git(['remote', 'set-url', 'origin', path.join(f.root, 'unreachable-origin.git')], a.repoDir)
  process.env.DSH_HOME = a.home
  const failed = await sa.save('must not create this commit')
  assert.equal(failed.ok, false); assert.equal(failed.step, 'fetch'); assert.equal(failed.committed, false); assert.match(failed.error, /本次未提交任何更改/)
  assert.equal(git(['rev-parse', 'HEAD'], a.repoDir), oldHead, 'HEAD must not move when preflight cannot reach origin')
  // Restore the real origin: this is one commit behind, not diverged. The
  // offline edit is still an uncommitted worktree change, not a local commit.
  git(['remote', 'set-url', 'origin', f.origin], a.repoDir)
  const st = await sa.status()
  assert.equal(st.repo.ahead, 0); assert.equal(st.repo.behind, 1); assert.equal(st.repo.diverged, false); assert.equal(st.repo.dirty, false); assert.equal(st.sync.state, 'behind')
  assert.match(git(['show', 'HEAD:payload/profiles/lab/cordis.patch.yml'], a.repoDir), /marker: A$/m)
  assert.match(await fs.readFile(path.join(a.profileDir, 'cordis.patch.yml'), 'utf8'), /marker: A offline edit/)
})

test('first Save with an unreachable origin leaves the repo without a commit', async (t) => {
  const f = await setup(t)
  const a = await f.machine('A'); process.env.DSH_HOME = a.home
  git(['remote', 'set-url', 'origin', path.join(f.root, 'unreachable-origin.git')], a.repoDir)
  const service = createSyncService({ get() { return undefined } }, { repoDir: a.repoDir, branch: 'main' }, a.repoDir)
  const failed = await service.save('must not commit offline baseline')
  assert.equal(failed.ok, false); assert.equal(failed.step, 'fetch'); assert.equal(failed.committed, false)
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: a.repoDir, env: process.env, encoding: 'utf8' })
  assert.notEqual(head.status, 0, 'no commit should exist after the aborted preflight')
})
