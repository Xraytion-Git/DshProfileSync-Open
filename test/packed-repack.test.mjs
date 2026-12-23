/**
 * Regression: a rebuilt tarball with the SAME package version must be reinstalled.
 * Real `tar` builds two archives; a fake pnpm records remove/add and updates the
 * lockfile integrity like pnpm does. No real DSH profile or network is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { reinstallPackedDependencies, lockIntegrity } from '../lib/pnpm.js'

const FAKE_PNPM = `
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n')
const cwd = process.cwd()
const target = path.join(cwd, 'node_modules', 'lab-legacy-addon')
if (args[0] === 'remove') { fs.rmSync(target, { recursive: true, force: true }); process.exit(0) }
if (args[0] === 'add') {
  const raw = args[args.length - 1].replace(/^file:/, '')
  const tar = path.resolve(cwd, raw)
  const bytes = fs.readFileSync(tar)
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64')
  fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'lab-legacy-addon', version: '1.1.0' }))
  fs.writeFileSync(path.join(target, 'index.js'), execFileSync('tar', ['-xOf', tar, 'package/index.js']))
  const lock = path.join(cwd, 'pnpm-lock.yaml')
  let old = ''
  try { old = fs.readFileSync(lock, 'utf8') } catch {}
  if (old) fs.writeFileSync(lock, old.replace(/integrity: sha512-[^,}\\s]+/, 'integrity: ' + integrity))
  else fs.writeFileSync(lock, ["lockfileVersion: '9.0'", "packages:", "  lab-legacy-addon@file:./_linked/lab-legacy-addon-1.1.0.tgz:", "    resolution: {integrity: " + integrity + ", tarball: file:./_linked/lab-legacy-addon-1.1.0.tgz}", "    version: 1.1.0", ""].join(String.fromCharCode(10)))
  process.exit(0)
}
process.exit(0)
`

function useFakePnpm(t, fake, log) {
  const prior = { DSH_PNPM: process.env.DSH_PNPM, FAKE_LOG: process.env.FAKE_LOG }
  process.env.DSH_PNPM = fake
  process.env.FAKE_LOG = log
  t.after(() => {
    for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })
}

async function write(file, text) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text) }
async function makeTgz(stage, marker) {
  await fs.rm(stage, { recursive: true, force: true })
  await write(path.join(stage, 'package', 'package.json'), JSON.stringify({ name: 'lab-legacy-addon', version: '1.1.0', main: 'index.js' }))
  await write(path.join(stage, 'package', 'index.js'), `export const marker = ${JSON.stringify(marker)}\n`)
  const tgz = path.join(stage, 'lab-legacy-addon-1.1.0.tgz')
  const r = spawnSync('tar', ['-czf', tgz, '-C', stage, 'package'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return tgz
}

test('same-version repacked tgz is detected by integrity and reinstalled; unchanged archive is a no-op', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dps-packed-repack-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = path.join(root, 'profile'); const spec = 'file:./_linked/lab-legacy-addon-1.1.0.tgz'
  const installedTar = path.join(profileDir, '_linked', 'lab-legacy-addon-1.1.0.tgz')
  const installedDir = path.join(profileDir, 'node_modules', 'lab-legacy-addon')
  await write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'lab-profile', private: true, dependencies: { 'lab-legacy-addon': spec } }, null, 2))
  await write(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\n')
  const a = await makeTgz(path.join(root, 'stage-a'), 'A'); await fs.mkdir(path.dirname(installedTar), { recursive: true }); await fs.copyFile(a, installedTar)
  const bytesA = await fs.readFile(installedTar); const integrityA = 'sha512-' + crypto.createHash('sha512').update(bytesA).digest('base64')
  await write(path.join(profileDir, 'pnpm-lock.yaml'), ['lockfileVersion: \'9.0\'', 'packages:', '  lab-legacy-addon@file:./_linked/lab-legacy-addon-1.1.0.tgz:', '    resolution: {integrity: ' + integrityA + ', tarball: file:./_linked/lab-legacy-addon-1.1.0.tgz}', '    version: 1.1.0', ''].join('\n'))
  await write(path.join(installedDir, 'package.json'), JSON.stringify({ name: 'lab-legacy-addon', version: '1.1.0' }))
  await write(path.join(installedDir, 'index.js'), 'export const marker = "A"\n')
  const fake = path.join(root, 'fake-pnpm.mjs'); await write(fake, FAKE_PNPM)
  const log = path.join(root, 'calls.log')
  useFakePnpm(t, fake, log)
  const calls = async () => { try { return (await fs.readFile(log, 'utf8')).split(/\r?\n/).filter(Boolean).map(JSON.parse) } catch { return [] } }

  const unchanged = await reinstallPackedDependencies(profileDir)
  assert.deepEqual(unchanged, { reinstalled: [], failures: [] }); assert.deepEqual(await calls(), [], 'matching integrity must not churn node_modules')

  // Same path, same version 1.1.0, different content.
  const b = await makeTgz(path.join(root, 'stage-b'), 'B'); await fs.copyFile(b, installedTar)
  const updated = await reinstallPackedDependencies(profileDir)
  assert.deepEqual(updated.failures, []); assert.deepEqual(updated.reinstalled, ['lab-legacy-addon'])
  const logRows = await calls(); assert.deepEqual(logRows.map((x) => x[0]), ['remove', 'add']); assert.equal(logRows[1].at(-1), spec)
  assert.match(await fs.readFile(path.join(installedDir, 'index.js'), 'utf8'), /marker = "B"/)
  const lock = await fs.readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  const integrityB = 'sha512-' + crypto.createHash('sha512').update(await fs.readFile(installedTar)).digest('base64')
  assert.ok(lock.includes(integrityB))

  const again = await reinstallPackedDependencies(profileDir)
  assert.deepEqual(again, { reinstalled: [], failures: [] }); assert.equal((await calls()).length, 2, 'new integrity is a stable no-op')
})

test('missing lock fingerprint triggers one safe reinstall instead of trusting the equal version', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dps-packed-bootstrap-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = path.join(root, 'profile'); const spec = 'file:./_linked/lab-legacy-addon-1.1.0.tgz'
  const tar = path.join(profileDir, '_linked', 'lab-legacy-addon-1.1.0.tgz')
  await fs.mkdir(path.dirname(tar), { recursive: true }); await fs.copyFile(await makeTgz(path.join(root, 'stage'), 'A'), tar)
  await write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'lab-profile', private: true, dependencies: { 'lab-legacy-addon': spec } }, null, 2))
  await write(path.join(profileDir, 'node_modules', 'lab-legacy-addon', 'package.json'), JSON.stringify({ name: 'lab-legacy-addon', version: '1.1.0' }))
  await write(path.join(profileDir, 'node_modules', 'lab-legacy-addon', 'index.js'), 'export const marker = "stale"\n')
  const fake = path.join(root, 'fake-pnpm.mjs'); await write(fake, FAKE_PNPM); const log = path.join(root, 'calls.log')
  useFakePnpm(t, fake, log)
  const result = await reinstallPackedDependencies(profileDir)
  assert.deepEqual(result, { reinstalled: ['lab-legacy-addon'], failures: [] })
  const calls = (await fs.readFile(log, 'utf8')).split(/\r?\n/).filter(Boolean)
  assert.equal(calls.length, 2)
})

test('lock integrity lookup handles quoted scoped package keys', () => {
  const lock = [
    "lockfileVersion: '9.0'",
    "packages:",
    "  '@lab/legacy-addon@file:./_linked/addon.tgz':",
    "    resolution: {integrity: sha512-AbCd==, tarball: file:./_linked/addon.tgz}",
    "  other-pkg@file:./_linked/other.tgz:",
    "    resolution: {integrity: sha512-Other==, tarball: file:./_linked/other.tgz}",
    "",
  ].join("\n")
  assert.equal(lockIntegrity(lock, "@lab/legacy-addon"), "sha512-AbCd==")
  assert.equal(lockIntegrity(lock, "other-pkg"), "sha512-Other==")
  assert.equal(lockIntegrity(lock, "missing"), "")
})
