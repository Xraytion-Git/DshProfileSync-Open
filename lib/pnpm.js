/**
 * DSH Profile Sync — pnpm helpers: locate the binary and re-install packed (file:) dependencies after an import.
 */

import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

/**
 * Re-resolve tarball dependencies whose install is still a link.
 *
 * pnpm keeps the resolution it already has for a dependency: after a profile
 * switches from a linked directory to a packed tarball, `pnpm install` (even
 * `--force`) leaves `node_modules/<name>` pointing at the old directory. Only
 * `pnpm remove` followed by `pnpm add <spec>` makes it re-read the tarball.
 *
 * The check is deliberately narrow — tarball spec **and** a symlink on disk — so
 * an ordinary linked development plugin is never touched.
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
    if (tarballVersion !== '' && tarballVersion !== installedVersion) {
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
    if (stat && !stat.isSymbolicLink()) reinstalled.push(name)
    else failures.push(`${name}: 重装后仍是链接`)
  }
  return { reinstalled, failures }
}

// ─────────────────────────────────────────────────────── placeholder mapping ──

export { resolvePnpm, reinstallPackedDependencies }
