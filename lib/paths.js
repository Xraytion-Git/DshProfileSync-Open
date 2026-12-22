/**
 * DSH Profile Sync — Filesystem path resolution for the DSH harness home, a profile, the workspace, and the default repo.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SELF_PACKAGE } from './config.js'
import { git } from './git.js'

/** This source repository is never a user's private payload repository. */
const PUBLIC_SOURCE_SLUG = 'xraytion-git/dshprofilesync-open'

/** Resolve the harness home and profile directory. */
function resolvePaths(profile) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return { home, profileDir: path.join(home, 'profiles', profile) }
}

/**
 * Resolve the workspace path for the {{DSH_WORKSPACE}} token from an explicit
 * setting only. A generic plugin must not guess from home-directory layout.
 * Home-relative paths still become portable through {{USERPROFILE}} when no
 * explicit workspace is supplied.
 * @returns absolute directory from DSH_WORKSPACE when it exists, else ''
 */
async function detectWorkspace() {
  const configured = (process.env.DSH_WORKSPACE || '').trim()
  if (!configured) return ''
  const resolved = path.resolve(configured)
  try {
    const st = await fs.stat(resolved)
    if (st.isDirectory()) return resolved
  } catch { /* missing or unreadable: treat as unset */ }
  return ''
}

/**
 * Pick the repository checkout when the row leaves `repoDir` empty.
 *
 * This public package never treats its own source checkout as the user's sync
 * repository. Installed from a local bundle, the profile package.json records
 * the original `file:` or `link:` path; resolve that path and use it when it is
 * a git checkout containing the user's own payload. Both root-package and
 * legacy nested `plugin/` layouts are accepted. Otherwise fall back to
 * `~/.dsh/profile-sync-repo`, the documented clone location for the private
 * payload repository.
 *
 * @returns an absolute directory path
 */
async function defaultRepoDir() {
  // Resolve an explicit local dependency spec. A registry-installed copy has
  // no source checkout association and uses the fallback below.
  try {
    const { profileDir } = resolvePaths(process.env.DSH_PROFILE || 'desktop')
    const pkg = JSON.parse(await fs.readFile(path.join(profileDir, 'package.json'), 'utf8'))
    const spec = pkg?.dependencies?.[SELF_PACKAGE]
    if (typeof spec === 'string' && /^(link:|file:)/.test(spec)) {
      // Strip the scheme. `link:` specs are relative to the profile dir;
      // `file:` specs are absolute (the import script expands `__REPO__`).
      const raw = spec.replace(/^(link:|file:)/, '')
      const depDir = raw.startsWith('.')
        ? path.resolve(profileDir, raw)
        : raw
      // The public package is at the repo root. Also accept the older nested
      // `<repo>/plugin` dependency layout.
      for (const candidate of [depDir, path.dirname(depDir)]) {
        const ok = await fs.stat(path.join(candidate, '.git')).then(
          () => true,
          () => false,
        )
        if (!ok) continue
        // Cloning this public source for reference must not make the plugin
        // commit personal settings or try to push them upstream.
        const origin = await git(candidate, ['remote', 'get-url', 'origin'])
        if (origin.ok && origin.stdout.toLowerCase().includes(PUBLIC_SOURCE_SLUG)) continue
        return candidate
      }
    }
  } catch {
    /* package.json missing or unreadable: fall through */
  }

  // No usable local dependency path: use the documented clone location.
  return path.join(os.homedir(), '.dsh', 'profile-sync-repo')
}

export { resolvePaths, detectWorkspace, defaultRepoDir }
