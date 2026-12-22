/**
 * DSH Profile Sync — runtime-aware migration of a pulled patch.
 *
 * A profile's `cordis.patch.yml` (and the presets beside it) name the modules
 * the Host loads. Those names belong to the Harness release that wrote them,
 * and a payload is written by whichever machine pressed Save last — so a pull
 * can drop last month's package names onto today's Host.
 *
 * The failure is nasty because it is deferred: the Host skips the unknown row
 * ("never started"), and only later does a preset that references it get
 * rejected, so New Session fails with no mention of the pull that caused it.
 *
 * This module rewrites the names the running installation has actually moved
 * on from. It deliberately asks the installation for its package catalog
 * rather than comparing version numbers: the catalog answers the real
 * question — "does this module exist here?" — and stays correct when a rename
 * lands in a patch release or is later reverted. A version number can only
 * answer "which era is this", and needs a table entry per release.
 *
 * Nothing here throws: an unreadable catalog degrades to "no rewrite", which
 * is the pre-existing behaviour rather than a failed pull.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * Modules DSH renamed, as { from, to }.
 *
 * Add an entry only when the old name is gone for good: the rewrite fires when
 * the catalog proves the old name absent and the new one present.
 */
export const RENAMED_MODULES = [
  { from: '@deepseek-ai/dsh-tool-office', to: '@deepseek-ai/dsh-tool-document' },
]

/** Built-ins the Host provides itself; they never appear in the catalog. */
const BUILTIN_PREFIXES = ['cordis:', 'node:']

let manifestCache

/**
 * Read the running installation's version and official package catalog.
 *
 * `DSH_INSTALL_DIR` points at `<install>/.../node_modules/@deepseek-ai/dsh`,
 * so its parent directory lists every official package this build ships. The
 * Harness reads that path through asar-aware fs, and the path is usually
 * inside `app.asar`; a plain Node process cannot read it, which is why every
 * step degrades instead of throwing.
 *
 * @returns {{ version: string, packages: Set<string>|null, source: string }}
 *          `packages` is null when the catalog could not be read — callers must
 *          then leave the payload untouched.
 */
export async function runtimeManifest() {
  if (manifestCache !== undefined) return manifestCache

  const manifest = { version: '', packages: null, source: '' }
  const installDir = typeof process.env.DSH_INSTALL_DIR === 'string' ? process.env.DSH_INSTALL_DIR : ''

  if (installDir) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(installDir, 'package.json'), 'utf8'))
      if (typeof pkg.version === 'string') {
        manifest.version = pkg.version
        manifest.source = 'DSH_INSTALL_DIR'
      }
    } catch { /* not a directory install, or unreadable */ }

    if (manifest.source) {
      try {
        const scopeDir = path.dirname(installDir)
        const scope = path.basename(scopeDir)
        const names = await fs.readdir(scopeDir)
        const packages = new Set()
        for (const name of names) packages.add(`${scope}/${name}`)
        if (packages.size > 0) manifest.packages = packages
      } catch { /* inside app.asar, seen from a process without asar support */ }
    }
  }

  // Version-only fallback: the desktop build ships its own descriptor, and a
  // version is still worth reporting even when the catalog is out of reach.
  if (!manifest.version) {
    const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
    if (resources) {
      try {
        const file = path.join(resources, 'runtime', 'primary-runtime', 'runtime.json')
        const runtime = JSON.parse(await fs.readFile(file, 'utf8'))
        if (typeof runtime.desktopVersion === 'string') {
          manifest.version = runtime.desktopVersion
          manifest.source = 'runtime.json'
        }
      } catch { /* not the desktop build */ }
    }
  }

  manifestCache = manifest
  return manifest
}

/**
 * Packages installed into this profile (where profile plugins live).
 *
 * @param profileDir - live profile directory
 * @returns the package names, or an empty set when nothing is installed yet
 */
export async function installedProfilePackages(profileDir) {
  const packages = new Set()
  const root = path.join(profileDir, 'node_modules')
  try {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.bin') continue
      if (!entry.name.startsWith('@')) {
        packages.add(entry.name)
        continue
      }
      for (const child of await fs.readdir(path.join(root, entry.name))) {
        packages.add(`${entry.name}/${child}`)
      }
    }
  } catch { /* not installed yet */ }
  return packages
}

/** Strip a subpath export (`pkg/sub`) down to its package name. */
function packageOf(specifier) {
  return specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0]
}

/**
 * Rewrite renamed module names, and report names this Host cannot load.
 *
 * @param text - the patch (or preset) about to be written
 * @param manifest - result of runtimeManifest()
 * @param profilePackages - result of installedProfilePackages()
 * @returns {{ text, applied: {from,to}[], unknown: string[] }}
 *          `unknown` holds `line:specifier` entries, empty when the catalog is
 *          unavailable (without it, "unknown" would just mean "not checked").
 */
export function migratePatchText(text, manifest, profilePackages) {
  const applied = []
  const packages = manifest.packages
  let out = text

  if (packages) {
    for (const { from, to } of RENAMED_MODULES) {
      if (!out.includes(from)) continue
      // Only rewrite when the running install proves the target exists and the
      // old name does not: on an older Host the payload is already correct.
      if (!packages.has(to) || packages.has(from)) continue
      out = out.split(from).join(to)
      applied.push({ from, to })
    }
  }

  return { text: out, applied, unknown: unknownModules(out, packages, profilePackages) }
}

/**
 * Module-shaped `name:` values that neither the installation nor the profile
 * provides. Model ids are skipped: they sit under `providers.*.models`, are
 * never loaded as plugins, and would drown the signal.
 */
function unknownModules(text, packages, profilePackages) {
  if (!packages) return []
  const unknown = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,6}-?\s*name:\s*(['"]?)([^'"\s#]+)\1\s*(?:#.*)?$/.exec(lines[i])
    if (!m) continue
    const specifier = m[2]
    if (specifier.startsWith('.') || specifier.startsWith('/')) continue
    if (!specifier.startsWith('@') && !specifier.includes('/')) continue
    if (BUILTIN_PREFIXES.some((prefix) => specifier.startsWith(prefix))) continue
    const pkg = packageOf(specifier)
    if (packages.has(pkg) || profilePackages.has(pkg)) continue
    unknown.push(`${i + 1}:${specifier}`)
  }
  return unknown
}

/**
 * Same migration for every `.yml`/`.yaml` under a directory that was just
 * copied. Agent presets ship their own module lists, so a renamed package
 * fails there too — the preset is rejected as invalid when a Session starts.
 *
 * @param root - directory to walk in place
 * @param report - { applied, unknown } collector, unknown entries prefixed
 *                 with the file path relative to `root`
 */
export async function migrateYamlTree(root, manifest, profilePackages, report) {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      await migrateYamlTree(full, manifest, profilePackages, report)
      continue
    }
    if (!/\.(?:ya?ml)$/i.test(entry.name)) continue
    let text
    try {
      text = await fs.readFile(full, 'utf8')
    } catch {
      continue
    }
    const result = migratePatchText(text, manifest, profilePackages)
    if (result.text !== text) {
      try {
        await fs.writeFile(full, result.text, 'utf8')
      } catch {
        continue
      }
      report.applied.push(...result.applied)
    }
    const rel = path.relative(root, full).split(path.sep).join('/')
    report.unknown.push(...result.unknown.map((u) => `${rel}:${u}`))
  }
}

/** Test seam: drop the cached manifest so a probe sees fresh state. */
export function resetManifestCache() {
  manifestCache = undefined
}