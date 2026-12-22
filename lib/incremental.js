/**
 * DSH Profile Sync — local incremental checkpoint and tree helpers.
 *
 * The checkpoint is machine-local (never exported): it records which payload
 * commit and which live-source fingerprint were last compared/applied. Status
 * can then reuse the last comparison while nothing changed, instead of writing
 * a throw-away full export on every panel entry. Save/import use the tree
 * helpers to touch only files whose bytes really differ.
 */
import fs, { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { CREDENTIALS_FILE, HOME_DIRS, PROFILE_FILES, SELF_PACKAGE } from './config.js'
import { detectWorkspace, resolvePaths } from './paths.js'
import { diffPayloadTrees, listFiles } from './sync-check.js'

const STATE_SCHEMA = 1
const FINGERPRINT_VERSION = 2
const STATE_FILE = 'profile-sync-state.json'

function stateFile(profile) { return path.join(resolvePaths(profile).home, STATE_FILE) }

/** One repo has one checkpoint identity regardless of slash style/case from the caller. */
function repoKey(repoDir) { const s = path.resolve(repoDir).replace(/\\/g, '/'); return process.platform === 'win32' ? s.toLowerCase() : s }

/** Read only this profile's checkpoint; corrupt/absent state means "first connect". */
async function readCheckpoint(profile, repoDir) {
  try {
    const doc = JSON.parse(await fsp.readFile(stateFile(profile), 'utf8'))
    const e = doc && doc.schemaVersion === STATE_SCHEMA && doc.profiles && doc.profiles[profile]
    if (!e || e.fingerprintVersion !== FINGERPRINT_VERSION || typeof e.repoDir !== 'string' || repoKey(e.repoDir) !== repoKey(repoDir)) return null
    return e
  } catch { return null }
}

/** Atomic local write. Contains paths, digests and counts only — no credential text. */
async function writeCheckpoint(profile, repoDir, patch) {
  const file = stateFile(profile)
  let doc
  try { doc = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { doc = null }
  if (!doc || doc.schemaVersion !== STATE_SCHEMA || !doc.profiles) doc = { schemaVersion: STATE_SCHEMA, profiles: {} }
  // A caller that already computed the comparison timestamp owns it; writing the
  // checkpoint a millisecond later must not silently give the same result a new time.
  const updatedAt = typeof patch.updatedAt === 'string' && patch.updatedAt ? patch.updatedAt : new Date().toISOString()
  doc.profiles[profile] = { ...patch, fingerprintVersion: FINGERPRINT_VERSION, repoDir: repoKey(repoDir), updatedAt }
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  await fsp.writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  try { await fsp.rename(tmp, file) } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e }
  return doc.profiles[profile]
}

async function dropCheckpoint(profile) {
  const file = stateFile(profile)
  let doc
  try { doc = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { return }
  if (doc && doc.profiles && doc.profiles[profile]) {
    delete doc.profiles[profile]
    await fsp.writeFile(file, JSON.stringify(doc, null, 2) + '\n', 'utf8').catch(() => {})
  }
}

/** Hash raw bytes with path/type framing. Content is read, never persisted. */
async function hashFile(h, file, rel) {
  const st = await fsp.lstat(file)
  if (st.isSymbolicLink()) { h.update('L\0' + rel + '\0' + await fsp.readlink(file) + '\0'); return }
  if (!st.isFile()) return
  const buf = await fsp.readFile(file)
  h.update('F\0' + rel + '\0' + buf.length + '\0'); h.update(buf); h.update('\0')
}

async function hashTree(h, root, prefix = '', skipRuntime = false) {
  const entries = (await fsp.readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  for (const e of entries) {
    if (skipRuntime && (e.name === 'node_modules' || e.name === '.git')) continue
    const full = path.join(root, e.name); const rel = prefix ? prefix + '/' + e.name : e.name
    if (e.isDirectory()) { h.update('D\0' + rel + '\0'); await hashTree(h, full, rel, skipRuntime) }
    else await hashFile(h, full, rel)
  }
}

/** Digest of one file/directory; null when absent. Used to skip identical imports. */
async function treeDigest(target) {
  let st
  try { st = await fsp.lstat(target) } catch { return null }
  const h = crypto.createHash('sha256')
  if (st.isDirectory()) { h.update('D\0'); await hashTree(h, target) }
  else if (st.isFile() || st.isSymbolicLink()) await hashFile(h, target, path.basename(target))
  else return null
  return h.digest('hex')
}

/**
 * Cheap change detector for the live export inputs. The actual byte-for-byte
 * compare still uses exportProfile; this only decides whether its cached result
 * is still valid. Returns null for cases that genuinely need a fresh compare.
 */
async function fingerprintLive(profile, options) {
  if (options.linkOverrides && Object.keys(options.linkOverrides).length) return null
  const { home, profileDir } = resolvePaths(profile)
  const { excludes = [], excludePatchRows = [], plugins = true, dshSettings = true, excludePresets = [],
    syncCredentials = false, excludeCredentialProviders = [], excludeCredentialRefs = [] } = options
  const workspace = await detectWorkspace()
  const nodeExe = /^node(?:\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : ''
  const scopeKey = crypto.createHash('sha256').update(JSON.stringify({ v: FINGERPRINT_VERSION, excludes, excludePatchRows, plugins, dshSettings, excludePresets, syncCredentials, excludeCredentialProviders, excludeCredentialRefs, workspace, nodeExe, home })).digest('hex')
  const h = crypto.createHash('sha256'); h.update('DFS-INCR-' + FINGERPRINT_VERSION + '\0' + scopeKey + '\0')
  try {
    for (const file of PROFILE_FILES) {
      if (file === 'package.json' && !plugins) continue
      if ((file === 'cordis.patch.yml' || file === 'cordis.yml') && !dshSettings) continue
      try { await hashFile(h, path.join(profileDir, file), 'profiles/' + profile + '/' + file) } catch (e) { if (!e || e.code !== 'ENOENT') return null }
    }
    if (plugins) {
      let pkg = null
      try { pkg = JSON.parse(await fsp.readFile(path.join(profileDir, 'package.json'), 'utf8')) } catch { pkg = null }
      const excludedName = (name) => excludes.some((ex) => name === ex || name.endsWith(ex) || ex.endsWith(name))
      for (const dep of Object.keys((pkg && pkg.dependencies) || {})) {
        const spec = String(pkg.dependencies[dep])
        if (!/^(link:|file:)/.test(spec) || excludedName(dep) || dep === SELF_PACKAGE) continue
        const raw = spec.replace(/^(link:|file:)/, '')
        const src = path.isAbsolute(raw) ? raw : path.join(profileDir, raw)
        let st; try { st = await fsp.stat(src) } catch { continue }
        h.update('LINK\0' + dep + '\0' + src + '\0')
        if (st.isDirectory()) await hashTree(h, src, '', true)
        else await hashFile(h, src, path.basename(src))
      }
    }
    for (const dir of HOME_DIRS) {
      let entries
      try { entries = await fsp.readdir(path.join(home, dir)) } catch { continue }
      if (dir === '.agent-presets') entries = entries.filter((name) => !excludePresets.includes(name) && !name.includes('.pre-sync-'))
      for (const name of entries.sort()) {
        const full = path.join(home, dir, name); h.update('HOME\0' + dir + '/' + name + '\0')
        let st; try { st = await fsp.stat(full) } catch { continue }
        if (st.isDirectory()) await hashTree(h, full) ; else await hashFile(h, full, name)
      }
    }
    if (syncCredentials) {
      try { await hashFile(h, path.join(home, CREDENTIALS_FILE), CREDENTIALS_FILE) } catch (e) { if (!e || e.code !== 'ENOENT') return null }
    }
  } catch { return null }
  return { scopeKey, fingerprint: h.digest('hex') }
}

/** Copy only changed files from a staged export into the real payload; remove extras. */
async function applyStagedPayload(stageRoot, repoDir) {
  const staged = path.join(stageRoot, 'payload')
  const repoPayload = path.join(repoDir, 'payload')
  await fsp.mkdir(repoPayload, { recursive: true })
  const changes = await diffPayloadTrees(repoPayload, staged)
  const total = (await listFiles(staged)).size
  const written = []; const deleted = []
  for (const change of changes) {
    const id = 'payload/' + change.path
    if (change.kind === 'repo-only') {
      const target = path.resolve(repoPayload, ...change.path.split('/'))
      if (!target.startsWith(path.resolve(repoPayload) + path.sep)) throw new Error('payload 路径越界：' + change.path)
      await fsp.rm(target, { force: true }); deleted.push(id)
    } else {
      const src = path.join(staged, ...change.path.split('/'))
      const target = path.join(repoPayload, ...change.path.split('/'))
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.copyFile(src, target); written.push(id)
    }
  }
  if (deleted.length) {
    async function prune(dir) {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await prune(path.join(dir, e.name))
      }
      if (dir !== repoPayload && (await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir)
    }
    await prune(repoPayload)
  }
  return { changes, written, deleted, unchanged: total - written.length, total }
}

export { STATE_SCHEMA, FINGERPRINT_VERSION, STATE_FILE, readCheckpoint, writeCheckpoint, dropCheckpoint, treeDigest, fingerprintLive, applyStagedPayload }
