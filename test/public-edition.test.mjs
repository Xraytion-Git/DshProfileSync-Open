/** Public-edition guarantees: no decryption helper, strict UTF-8 validation, separate identity. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (name) => import(pathToFileURL(path.join(root, 'lib', name)).href)
const pass = (text) => console.log('PASS', text)
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

// ── published package surface ──
assert.equal(pkg.name, 'dsh-profile-sync-open')
assert.equal(pkg.version, '2.1.2')
assert.equal(pkg.license, 'MIT')
assert.equal(pkg.private, undefined)
assert.equal(pkg.bin, undefined)
for (const dir of pkg.files) assert.ok(!/^bin(?:\/|$)/i.test(dir), 'no binary directory shipped')
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]) }
const shipped = [path.join(root, 'package.json'), ...pkg.files.flatMap((entry) => { const p = path.join(root, entry); return fs.statSync(p).isDirectory() ? walk(p) : [p] })]
assert.ok(shipped.length >= 24)
assert.ok(shipped.every((p) => !/\.(?:exe|dll|so|dylib)$/i.test(p)), 'no executable or native binary is distributed')
const forbiddenCode = /resolveDecryptExe|tryDecryptInPlace|readPlainOrDecrypt|GIT_BINARY_MAGIC|looksEncryptedObject|repairEncryptedObjects|pushWithDecryptRetry|repairEncryptedWorkingTree|repairWorktree|repairedWorktree|dsh-sync-no-hooks/
for (const libFile of walk(path.join(root, 'lib')).filter((p) => p.endsWith('.js'))) {
  const src = fs.readFileSync(libFile, 'utf8')
  assert.ok(!forbiddenCode.test(src), 'removed decryption implementation absent from ' + path.basename(libFile))
}
const git = await imp('git.js')
for (const fn of ['resolveDecryptExe', 'tryDecryptInPlace', 'readPlainOrDecrypt', 'repairEncryptedObjects', 'pushWithDecryptRetry', 'repairEncryptedWorkingTree']) {
  assert.equal(git[fn], undefined, fn + ' must not be exported')
}
const childProcess = fs.readFileSync(path.join(root, 'lib', 'git.js'), 'utf8')
assert.equal((childProcess.match(/execFile\(cmd, args/g) || []).length, 1, 'single subprocess helper is only used by git()')
assert.ok(!childProcess.includes("'.exe'") && !childProcess.includes('process.argv'), 'no bundled executable lookup')
pass('shipped files: no .exe/.dll, no decryption exports or hook-override helpers; package is separately named and MIT licensed')

// ── distinct identity and DSH manifest ──
const index = await imp('index.js')
const config = await imp('config.js')
assert.equal(index.name, 'dsh-profile-sync-open')
assert.equal(config.SELF_PACKAGE, 'dsh-profile-sync-open')
assert.equal(config.ROUTE_BASE, '/plugins/dsh-profile-sync-open')
const manifest = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
assert.match(manifest, /- id: profile-sync-open/)
assert.match(manifest, /name: dsh-profile-sync-open/)
assert.match(manifest, /repoDir: ''/)
assert.match(manifest, /remote: ''/)
const clientSrc = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
assert.match(clientSrc, /id: 'dsh-profile-sync-open'/)
assert.match(clientSrc, /const BASE = '\/plugins\/dsh-profile-sync-open'/)
assert.match(clientSrc, /const PANEL_ID = 'profile-sync-open'/)
assert.ok(clientSrc.includes("pluginTitle: '插件同步范围'"), 'plugin selection is labelled sync scope, not blacklist')
assert.ok(!clientSrc.includes('插件黑名单'), 'user-facing plugin heading no longer says blacklist')
assert.match(clientSrc, /let PANEL_CACHE = null/)
assert.match(clientSrc, /onClick: refreshStatus/)
assert.ok(/call\('\/status\?refresh=1'\)|statusPath = mode === 'manual' \? '\/status\?refresh=1'/.test(clientSrc))
pass('public package, panel id, route namespace, self-exclusion name, and default-empty config agree')

// ── read-only plain-text validation ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-open-plain-'))
try {
  const binary = 'profiles/demo/cordis.patch.yml'
  const file = path.join(tmp, 'cordis.patch.yml')
  const cipherLike = Buffer.concat([Buffer.alloc(4096, 0), Buffer.from('looks like plaintext after a header', 'utf8')])
  fs.writeFileSync(file, cipherLike)
  assert.throws(() => git.assertPlainText(cipherLike, binary), (err) => err instanceof Error && /含 NUL/.test(err.message))
  await assert.rejects(() => git.assertTreePlain(file, binary), (err) => err instanceof Error && /含 NUL/.test(err.message))
  assert.deepEqual(fs.readFileSync(file), cipherLike, 'rejected input must remain byte-for-byte untouched; no repair')
  const valid = Buffer.from('name: demo\nportable: true\n', 'utf8')
  assert.equal(git.assertPlainText(valid, binary), valid.toString('utf8'))
  const tree = path.join(tmp, 'tree')
  fs.mkdirSync(tree)
  fs.writeFileSync(path.join(tree, 'good.js'), 'export default 1\n')
  fs.writeFileSync(path.join(tree, 'opaque.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  await git.assertTreePlain(tree, '_linked/demo')
  const badJs = path.join(tree, 'bad.js')
  const badBytes = Buffer.concat([Buffer.alloc(64, 0), Buffer.from('ciphertext')])
  fs.writeFileSync(badJs, badBytes)
  await assert.rejects(() => git.assertTreePlain(tree, '_linked/demo'), /bad\.js.*含 NUL/)
  assert.deepEqual(fs.readFileSync(badJs), badBytes, 'tree validation does not rewrite files')
  assert.throws(() => git.assertPlainText(Buffer.from('a\ufffd\ufffd\ufffd\ufffd'), 'x.yml'), /U\+FFFD/)
  assert.throws(() => git.assertPlainText(Buffer.from('a\0b' + 'c', 'utf8'), 'x.yml'), /含 NUL/)
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
pass('binary/cipher-like bytes and malformed UTF-8 are rejected without modifying the file; clean text and binaries stay intact')

// ── repository discovery keeps private data away from the public checkout ──
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-open-paths-'))
const savedHome = process.env.DSH_HOME; const savedProfile = process.env.DSH_PROFILE
const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
try {
  const paths = await imp('paths.js')
  const dshHome = path.join(sandbox, 'dsh-home')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  fs.mkdirSync(profileDir, { recursive: true })
  process.env.DSH_HOME = dshHome; process.env.DSH_PROFILE = 'desktop'
  const publicClone = path.join(sandbox, 'public-clone')
  fs.mkdirSync(publicClone)
  g(publicClone, ['init', '-b', 'main'])
  g(publicClone, ['remote', 'add', 'origin', 'https://github.com/Xraytion-Git/DshProfileSync-Open.git'])
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies: { 'dsh-profile-sync-open': 'file:' + publicClone } }))
  const fallback = await paths.defaultRepoDir()
  assert.equal(path.resolve(fallback), path.join(os.homedir(), '.dsh', 'profile-sync-repo'), 'public upstream checkout is ignored')
  const privateRepo = path.join(sandbox, 'my-private-sync')
  fs.mkdirSync(privateRepo)
  g(privateRepo, ['init', '-b', 'main'])
  g(privateRepo, ['remote', 'add', 'origin', 'https://github.com/some-netizen/my-private-profile-sync.git'])
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies: { 'dsh-profile-sync-open': 'file:' + privateRepo } }))
  assert.equal(path.resolve(await paths.defaultRepoDir()), path.resolve(privateRepo), 'user-owned root-package repo is detected via file: dependency')
} finally {
  if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome
  if (savedProfile === undefined) delete process.env.DSH_PROFILE; else process.env.DSH_PROFILE = savedProfile
  fs.rmSync(sandbox, { recursive: true, force: true })
}
pass('public source checkout is never auto-selected; a user-owned private local checkout is resolved')
console.log('ALL PUBLIC-EDITION TESTS PASSED')
