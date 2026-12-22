/**
 * DSH Profile Sync — Persistent sync scope.
 *
 * `sync-blacklist.json` lives at the repository root (shared by every machine
 * that syncs this repo) and holds everything about WHAT is synced:
 *   excludePlugins   — dependency ids dropped from package.json, bundles, _linked
 *                      and their cordis.patch.yml rows (whole-plugin exclusion).
 *   excludePatchRows — cordis.patch.yml top-level row ids kept off this machine.
 *   excludePresets   — names under ~/.dsh/.agent-presets that stay local.
 *   excludeCredentialProviders — llm-pi-ai provider ids whose API-key refs stay local
 *                      (only consulted while the credentials scope is enabled).
 *   excludeCredentialRefs — API-key ref names not bound to a provider that stay local.
 *   linkOverrides    — source directory mirrors for link:/file: dependencies.
 *   scopes           — enabled sync-scope ids (see SYNC_SCOPES).
 *   credentials      — legacy top-level alias for scopes.credentials.
 * An absent file means: sync everything with default scope toggles.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { BLACKLIST_FILE } from './config.js'

/**
 * The sync-scope registry driving the three checkboxes in the panel.
 *
 * To add a new scope: add one entry here, teach exportProfile/importProfile
 * what `enabled.<id>` means (see `scopeFlags`), and the panel lists the new
 * checkbox automatically from `/status` (`state.scopeItems`). Nothing in the
 * client is hard-coded to these three ids.
 */
export const SYNC_SCOPES = [
  { id: 'plugins', label: '插件', description: '插件本体以及插件设置', defaultEnabled: true },
  { id: 'dshSettings', label: 'DSH 设置', description: '配置、模型路由与界面设置', defaultEnabled: true },
  { id: 'credentials', label: '凭据', description: 'API Key 等凭据，仅建议在私有仓库开启', defaultEnabled: false },
]

export const DEFAULT_SCOPE_FLAGS = Object.fromEntries(SYNC_SCOPES.map((s) => [s.id, s.defaultEnabled]))

const cleanNames = (v) => [...new Set((Array.isArray(v) ? v : [])
  .filter((x) => typeof x === 'string' && x.trim() !== '')
  .map((x) => x.trim()))]

/**
 * Read the shared scope. Never throws: absent/malformed file = defaults.
 * `present` tells callers whether the file exists (legacy config keys are only
 * honoured when it does not, so the shared file is the single source of truth).
 */
export async function readSyncScope(repoDir) {
  const scope = {
    present: false,
    excludePlugins: [], excludePatchRows: [], excludePresets: [],
    excludeCredentialProviders: [], excludeCredentialRefs: [],
    linkOverrides: {},
    // Explicit flags only: absent keys keep their default / YAML fallback.
    scopes: {},
    credentials: undefined,
  }
  let parsed
  try {
    parsed = JSON.parse(await fs.readFile(path.join(repoDir, BLACKLIST_FILE), 'utf8'))
    scope.present = true
  } catch { return scope }

  scope.excludePlugins = cleanNames(parsed?.excludePlugins)
  scope.excludePatchRows = cleanNames(parsed?.excludePatchRows)
  scope.excludePresets = cleanNames(parsed?.excludePresets)
  scope.excludeCredentialProviders = cleanNames(parsed?.excludeCredentialProviders)
  scope.excludeCredentialRefs = cleanNames(parsed?.excludeCredentialRefs)
  if (parsed?.linkOverrides && typeof parsed.linkOverrides === 'object' && !Array.isArray(parsed.linkOverrides)) {
    for (const [dep, value] of Object.entries(parsed.linkOverrides)) {
      const normalized = normalizeOverride(value)
      if (typeof dep === 'string' && dep.trim() !== '' && normalized !== undefined) {
        scope.linkOverrides[dep.trim()] = normalized
      }
    }
  }

  for (const def of SYNC_SCOPES) {
    if (typeof parsed?.scopes?.[def.id] === 'boolean') scope.scopes[def.id] = parsed.scopes[def.id]
  }
  if (typeof parsed?.credentials === 'boolean') {
    scope.credentials = parsed.credentials
    // A legacy top-level boolean is the old home of the credentials switch.
    if (typeof parsed?.scopes?.credentials !== 'boolean') scope.scopes.credentials = parsed.credentials
  } else if (typeof parsed?.scopes?.credentials === 'boolean') {
    scope.credentials = parsed.scopes.credentials
  }
  return scope
}

/**
 * Effective scope flags for one save/pull: stored scope first, then the legacy
 * YAML config keys (syncCredentials / extraExcludes) as fallback.
 */
export function scopeFlags(scope, config = {}) {
  const flags = { ...DEFAULT_SCOPE_FLAGS }
  if (scope?.scopes && typeof scope.scopes === 'object') {
    for (const def of SYNC_SCOPES) if (typeof scope.scopes[def.id] === 'boolean') flags[def.id] = scope.scopes[def.id]
  }
  if (typeof scope?.credentials === 'boolean') flags.credentials = scope.credentials
  else flags.credentials = config.syncCredentials === true
  return flags
}

/** Panel-facing scope list: registry entries plus their effective enabled state. */
export function scopeItems(scope, config = {}) {
  const flags = scopeFlags(scope, config)
  return SYNC_SCOPES.map((def) => ({ ...def, enabled: flags[def.id] === true }))
}

/**
 * Legacy `extraExcludes` from the YAML row only counts while there is no
 * sync-blacklist.json. Once the shared file exists it is the single source of
 * truth, so stale machine-specific names in a profile row cannot silently
 * override a checkbox the user ticked.
 */
export function legacyExtraExcludes(scope, config = {}) {
  return scope?.present ? [] : (Array.isArray(config.extraExcludes) ? config.extraExcludes : [])
}

/**
 * One `linkOverrides` entry: a source-directory string, or an object carrying
 * `source` plus `exclude` subpaths to leave out of the mirror (build caches such
 * as `native/target` would otherwise be copied on every save).
 */
export function normalizeOverride(value) {
  if (typeof value === 'string') {
    const source = value.trim()
    return source === '' ? undefined : { source, exclude: [] }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const source = typeof value.source === 'string' ? value.source.trim() : ''
  if (source === '') return undefined
  const exclude = (Array.isArray(value.exclude) ? value.exclude : [])
    .filter((x) => typeof x === 'string' && x.trim() !== '')
    .map((x) => x.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
  return { source, exclude }
}

/** Merge a partial HTTP body into the current scope without losing unknown keys. */
export function mergeScopeUpdate(current, body) {
  const b = body && typeof body === 'object' ? body : {}
  const next = {
    ...current,
    excludePlugins: Array.isArray(b.excludePlugins) ? cleanNames(b.excludePlugins) : current.excludePlugins,
    excludePatchRows: Array.isArray(b.excludePatchRows) ? cleanNames(b.excludePatchRows) : current.excludePatchRows,
    excludePresets: Array.isArray(b.excludePresets) ? cleanNames(b.excludePresets) : (current.excludePresets ?? []),
    excludeCredentialProviders: Array.isArray(b.excludeCredentialProviders)
      ? cleanNames(b.excludeCredentialProviders) : (current.excludeCredentialProviders ?? []),
    excludeCredentialRefs: Array.isArray(b.excludeCredentialRefs)
      ? cleanNames(b.excludeCredentialRefs) : (current.excludeCredentialRefs ?? []),
    linkOverrides: b.linkOverrides && typeof b.linkOverrides === 'object' && !Array.isArray(b.linkOverrides)
      ? b.linkOverrides : (current.linkOverrides ?? {}),
    // Only EXPLICIT flags are kept. A missing key must stay missing so it falls
    // back to its default (or the YAML syncCredentials key) instead of being
    // frozen to a default value by an unrelated checkbox edit.
    scopes: { ...(current.scopes ?? {}) },
  }
  if (b.scopes && typeof b.scopes === 'object') {
    for (const def of SYNC_SCOPES) if (typeof b.scopes[def.id] === 'boolean') next.scopes[def.id] = b.scopes[def.id]
  }
  if (typeof b.credentials === 'boolean') {
    next.scopes.credentials = b.credentials
    next.credentials = b.credentials
  } else if (typeof b.scopes?.credentials === 'boolean') {
    next.credentials = b.scopes.credentials
  }
  return next
}

export async function writeSyncScope(repoDir, scope) {
  const flags = { ...DEFAULT_SCOPE_FLAGS }
  for (const def of SYNC_SCOPES) if (typeof scope?.scopes?.[def.id] === 'boolean') flags[def.id] = scope.scopes[def.id]
  // credentials may arrive via the legacy top-level key or the scopes map.
  const credExplicit = typeof scope?.credentials === 'boolean' ? scope.credentials
    : (typeof scope?.scopes?.credentials === 'boolean' ? scope.scopes.credentials : undefined)
  if (credExplicit !== undefined) flags.credentials = credExplicit
  const body = {
    excludePlugins: cleanNames(scope.excludePlugins),
    excludePatchRows: cleanNames(scope.excludePatchRows),
  }
  const presets = cleanNames(scope.excludePresets)
  if (presets.length) body.excludePresets = presets
  const excludedCredentialProviders = cleanNames(scope.excludeCredentialProviders)
  if (excludedCredentialProviders.length) body.excludeCredentialProviders = excludedCredentialProviders
  const excludedCredentialRefs = cleanNames(scope.excludeCredentialRefs)
  if (excludedCredentialRefs.length) body.excludeCredentialRefs = excludedCredentialRefs
  if (scope.linkOverrides && typeof scope.linkOverrides === 'object') {
    const overrides = {}
    for (const [dep, value] of Object.entries(scope.linkOverrides)) {
      const normalized = normalizeOverride(value)
      if (typeof dep === 'string' && dep.trim() !== '' && normalized !== undefined) {
        overrides[dep.trim()] = normalized.exclude.length
          ? { source: normalized.source, exclude: normalized.exclude }
          : normalized.source
      }
    }
    if (Object.keys(overrides).length) body.linkOverrides = overrides
  }
  // Write a flag only when it was set explicitly. An absent credentials key is
  // what lets the YAML syncCredentials value keep acting as the fallback.
  if (credExplicit !== undefined) body.credentials = credExplicit === true
  const scopes = {}
  for (const def of SYNC_SCOPES) {
    if (def.id === 'credentials') continue // stored as the legacy top-level boolean
    if (typeof scope?.scopes?.[def.id] === 'boolean' && scope.scopes[def.id] !== def.defaultEnabled) {
      scopes[def.id] = scope.scopes[def.id]
    }
  }
  if (Object.keys(scopes).length) body.scopes = scopes
  await fs.writeFile(path.join(repoDir, BLACKLIST_FILE), JSON.stringify(body, null, 2) + '\n', 'utf8')
  return { ...body, scopes: flags }
}
