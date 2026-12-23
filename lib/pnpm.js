/**
 * DSH Profile Sync — pnpm helpers: locate the binary and re-install packed (file:) dependencies after an import.
 */

import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { run } from './git.js'

/**
 * Locate a pnpm entry point this machine can run.
 *
 * The harness ships its own pnpm inside `dsh-runtimes`; a system-wide `pnpm`
 * may also exist. Probed in order, first hit wins.
 * @returns absolute path to `pnpm.mjs` (run with node) or `pnpm` on PATH
 */
async function resolvePnpm() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const candidates = []
  const runtimes = path.join(home, 'dsh-runtimes')
  try {
    for (const entry of await fs.readdir(runtimes)) {
      candidates.push(path.join(runtimes, entry, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'))
    }
  } catch { /* no bundled runtime */ }
  if (process.env.DSH_PNPM) candidates.unshift(process.env.DSH_PNPM)
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate)
      if (stat.isFile()) return candidate
    } catch { /* next */ }
  }
  return 'pnpm'
}

/** Integrity pnpm records for a packed dependency, or '' when this lockfile has none. */
function lockIntegrity(lockText, name) {
  const prefix = name + '@file:'
  let current = false
  for (const line of String(lockText || '').split(/\r?\n/)) {
    if (/^\S/.test(line)) { current = false; continue }
    if (/^ {2}\S/.test(line)) {
      let key = line.trim()
      if (key.endsWith(':')) key = key.slice(0, -1)
      if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) key = key.slice(1, -1).replace(/''/g, "'")
      current = key.startsWith(prefix)
      continue
    }
    if (!current) continue
    const m = /integrity:\s*([^,}\s]+)/.exec(line)
    if (m) return m[1]
  }
  return ''
}

/** Content integrity of the tarball bytes pnpm is asked to install. */
async function tarballIntegrity(tarPath) {
  const data = await fs.readFile(tarPath)
  return 'sha512-' + crypto.createHash('sha512').update(data).digest('base64')
}

/**
 * Re-resolve tarball dependencies whose installed copy is stale.
 *
 * pnpm keeps the resolution it already has for a dependency: after a profile
 * switches from a linked directory to a packed tarball, `pnpm install` (even
 * `--force`) leaves `node_modules/<name>` pointing at the old directory. It also
 * treats the same path and version as unchanged even when the tarball behind it
 * was rebuilt. Only `pnpm remove` followed by `pnpm add <spec>` makes it re-read
 * the archive. The tarball's SHA-512 is compared with the integrity pnpm wrote
 * to pnpm-lock.yaml after the last successful install; a missing lock entry is
 * treated as stale once so an older profile gets the content check applied.
 *
 * Ordinary linked development plugins never enter this tarball-only path.
 *
 * @param profileDir - live profile directory
 * @returns names of the dependencies that were reinstalled
 */
async function reinstallPackedDependencies(profileDir) {
  let pkg
  try {
    pkg = JSON.parse(fsSync.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
  } catch {
    return { reinstalled: [], failures: [] }
  }
  const dependencies = pkg?.dependencies ?? {}
  const packed = Object.entries(dependencies)
    .filter(([, spec]) => typeof spec === 'string' && /^file:/.test(spec) && /\.tgz$/i.test(spec))
  if (packed.length === 0) return { reinstalled: [], failures: [] }

  // Compare what the tarball carries with what is installed. A stale symlink and a
  // version that never changed are both "not the tarball we pulled": pnpm treats an
  // identical spec as unchanged and would otherwise keep the old build forever.
  const versionOf = (raw) => {
    try { return JSON.parse(raw)?.version ?? '' } catch { return '' }
  }
  let lockText = ''
  try { lockText = await fs.readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8') } catch { /* first install */ }
  const needsFix = []
  for (const [name, spec] of packed) {
    const raw = spec.replace(/^file:/, '')
    const tarPath = path.isAbsolute(raw) ? raw : path.join(profileDir, raw)
    const installedDir = path.join(profileDir, 'node_modules', name)

    let stat = null
    try {
      stat = await fs.lstat(installedDir)
    } catch { stat = null }
    if (stat === null || stat.isSymbolicLink()) {
      needsFix.push([name, spec])
      continue
    }

    let installedVersion = ''
    try {
      installedVersion = versionOf(await fs.readFile(path.join(installedDir, 'package.json'), 'utf8'))
    } catch { installedVersion = '' }

    // `tar -xOf` prints one member to stdout; the Windows bsdtar supports it.
    const member = await run('tar', ['-xOf', tarPath, 'package/package.json'])
    const tarballVersion = member.ok ? versionOf(member.stdout) : ''
    let currentIntegrity = ''
    try { currentIntegrity = await tarballIntegrity(tarPath) } catch { currentIntegrity = '' }
    const recordedIntegrity = lockIntegrity(lockText, name)
    // Version equality is not content equality: a rebuilt same-version tarball
    // has a different integrity from the one recorded by the last pnpm install.
    // An absent/unreadable archive or lock fingerprint is stale (bootstrap or
    // retry); pnpm will report the real error if the archive cannot be used.
    if (tarballVersion !== installedVersion || !currentIntegrity || recordedIntegrity !== currentIntegrity) {
      needsFix.push([name, spec])
    }
  }
  if (needsFix.length === 0) return { reinstalled: [], failures: [] }

  const pnpm = await resolvePnpm()
  const invoke = async (args) => {
    const result = pnpm.endsWith('.mjs')
      ? await run(process.execPath, [pnpm, ...args], { cwd: profileDir })
      : await run(pnpm, args, { cwd: profileDir })
    return result
  }

  const reinstalled = []
  const failures = []
  for (const [name, spec] of needsFix) {
    const remove = await invoke(['remove', name])
    if (!remove.ok) {
      failures.push(`${name}: pnpm remove 失败 ${(remove.stderr || remove.stdout || '').trim().slice(0, 200)}`)
      continue
    }
    const add = await invoke(['add', '--prefer-offline', spec])
    if (!add.ok) {
      failures.push(`${name}: pnpm add 失败 ${(add.stderr || add.stdout || '').trim().slice(0, 200)}`)
      continue
    }
    let stat = null
    try {
      stat = await fs.lstat(path.join(profileDir, 'node_modules', name))
    } catch { stat = null }
    let afterIntegrity = ''
    try {
      const lockAfter = await fs.readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')
      afterIntegrity = lockIntegrity(lockAfter, name)
    } catch { afterIntegrity = '' }
    const rawSpec = spec.replace(/^file:/, '')
    const tarPath = path.isAbsolute(rawSpec) ? rawSpec : path.join(profileDir, rawSpec)
    const wantedIntegrity = await tarballIntegrity(tarPath).catch(() => '')
    if (!stat || stat.isSymbolicLink()) failures.push(`${name}: 重装后仍是链接`)
    else if (!wantedIntegrity || afterIntegrity !== wantedIntegrity) failures.push(`${name}: 重装后摘要未更新`)
    else reinstalled.push(name)
  }
  return { reinstalled, failures }
}

// ─────────────────────────────────────────────────────── placeholder mapping ──

export { resolvePnpm, reinstallPackedDependencies, lockIntegrity }
