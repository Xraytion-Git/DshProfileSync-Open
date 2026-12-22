/**
 * DSH Profile Sync — dynamic local plugin discovery.
 *
 * The panel's plugin list must never be hard-coded: it is read from the live
 * profile's manifest (`dependencies` + third-party `dsh.profile.bundles`) every
 * time the request arrives. `included` is the inverse of the shared blacklist:
 * a ticked checkbox means the plugin is synced.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DEFAULT_EXCLUDES } from './config.js'
import { resolvePaths } from './paths.js'
import { readSyncScope } from './scope.js'

function readJson(file) {
  return fs.readFile(file, 'utf8').then((text) => JSON.parse(text)).catch(() => null)
}

/** Same fuzzy match exportProfile uses when it drops a plugin from the payload. */
export function nameMatchesExclude(name, excludes) {
  return excludes.some((ex) => name === ex || name.endsWith(ex) || ex.endsWith(name))
}

/**
 * Plugins installed in this profile, each with whether it is currently synced.
 * @param repoDir - the sync checkout (where sync-blacklist.json lives)
 * @param config - resolved YAML row config (only used for legacy extraExcludes)
 * @param profile - profile name (defaults to DSH_PROFILE / desktop)
 * @returns [{ id, name, description, version, included }]
 */
export async function listLocalPlugins(repoDir, config = {}, profile = process.env.DSH_PROFILE || 'desktop') {
  const { profileDir } = resolvePaths(profile)
  const pkg = await readJson(path.join(profileDir, 'package.json'))
  if (!pkg || typeof pkg !== 'object') return []

  // Everything the profile manifest says this machine loads: direct dependencies
  // plus any third-party bundle (the official @deepseek-ai/* bundles are the
  // harness itself, not user plugins).
  const ids = new Set(Object.keys(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}))
  for (const b of Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []) {
    const id = String(b)
    if (id === '' || id.startsWith('@deepseek-ai/')) continue
    ids.add(id)
  }

  const scope = await readSyncScope(repoDir)
  // extraExcludes only still counts while the shared scope file is absent.
  const legacy = scope.present ? [] : (Array.isArray(config.extraExcludes) ? config.extraExcludes : [])
  const excluded = [...DEFAULT_EXCLUDES, ...legacy, ...scope.excludePlugins]

  const rows = []
  for (const id of ids) {
    const meta = await readJson(path.join(profileDir, 'node_modules', id, 'package.json'))
    rows.push({
      id,
      name: id,
      description: typeof meta?.description === 'string' ? meta.description : '',
      version: typeof meta?.version === 'string' ? meta.version : '',
      included: !nameMatchesExclude(id, excluded),
    })
  }
  rows.sort((a, b) => a.name.localeCompare(b.name))
  return rows
}