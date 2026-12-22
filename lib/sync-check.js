/**
 * DSH Profile Sync — read-only comparison between the live profile and the
 * payload currently checked out from the repository.
 *
 * "Already in sync" cannot be judged from git cleanliness alone: the payload is
 * a transformed view of the live profile (washed rows, placeholders, linked
 * packages, selected presets). Re-running exportProfile into a throw-away
 * directory and comparing the result with payload/ applies exactly the same
 * transformations as save, without touching the checkout.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exportProfile } from './export.js'
import { DEFAULT_EXCLUDES } from './config.js'
import { legacyExtraExcludes, scopeFlags } from './scope.js'

/** Collect regular files below root as relative-path -> absolute-path. */
async function listFiles(rootDir) {
  const files = new Map()
  async function walk(dir) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (err && err.code === 'ENOENT') return
      throw err
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) files.set(path.relative(rootDir, full).split(path.sep).join('/'), full)
      else if (entry.isSymbolicLink()) throw new Error(`不支持比较符号链接：${path.relative(rootDir, full)}`)
    }
  }
  await walk(rootDir)
  return files
}

/**
 * Byte-compare two payload trees. Returns a sorted list of differences:
 * { path, kind: 'modified' | 'repo-only' | 'local-only' }.
 */
/**
 * Git checkout may convert LF to CRLF on Windows (core.autocrlf), while import
 * and export deliberately write LF. Compare text payload files with CRLF
 * normalised so a line-ending conversion is not mistaken for a content diff;
 * binary files (NUL byte or invalid UTF-8) stay byte-for-byte.
 */
function comparable(buffer) {
  if (buffer.indexOf(0) !== -1) return buffer
  if (buffer.indexOf(13) === -1) return buffer
  const text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) return buffer
  return Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')
}

async function diffPayloadTrees(repoPayload, localPayload) {
  const [repoFiles, localFiles] = await Promise.all([listFiles(repoPayload), listFiles(localPayload)])
  const changes = []
  for (const [rel, repoPath] of repoFiles) {
    const localPath = localFiles.get(rel)
    if (!localPath) { changes.push({ path: rel, kind: 'repo-only' }); continue }
    const [a, b] = await Promise.all([fs.readFile(repoPath), fs.readFile(localPath)])
    if (!a.equals(b) && !comparable(a).equals(comparable(b))) changes.push({ path: rel, kind: 'modified' })
  }
  for (const rel of localFiles.keys()) {
    if (!repoFiles.has(rel)) changes.push({ path: rel, kind: 'local-only' })
  }
  changes.sort((a, b) => a.path.localeCompare(b.path))
  return changes
}

/**
 * Compare the live syncable state with <repoDir>/payload using the same scope
 * flags, exclusions and presets as exportProfile. Never writes to repoDir or
 * the live profile (linkOverrides is the one feature that mutates live _linked
 * during export, so that configuration is reported as unknown rather than
 * silently touching it from a status request).
 *
 * @returns {{ same: boolean|null, changes?: string[], detail?: object[], reason?: string, error?: string }}
 */
async function compareLiveToPayload(repoDir, profile, scope, config) {
  if (scope.linkOverrides && Object.keys(scope.linkOverrides).length) {
    return { same: null, reason: 'linkOverrides' }
  }
  const flags = scopeFlags(scope, config)
  const excludes = [...DEFAULT_EXCLUDES, ...legacyExtraExcludes(scope, config), ...scope.excludePlugins]
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-profile-sync-check-'))
  try {
    await exportProfile(tempRoot, profile, excludes, flags.credentials === true,
      scope.excludePatchRows || [], {},
      { plugins: flags.plugins, dshSettings: flags.dshSettings, excludePresets: scope.excludePresets,
        excludeCredentialProviders: scope.excludeCredentialProviders ?? [], excludeCredentialRefs: scope.excludeCredentialRefs ?? [] })
    const changes = await diffPayloadTrees(path.join(repoDir, 'payload'), path.join(tempRoot, 'payload'))
    return { same: changes.length === 0, changes: changes.map((c) => c.path), detail: changes.slice(0, 12) }
  } catch (err) {
    return { same: null, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  }
}

export { compareLiveToPayload, diffPayloadTrees, listFiles }
