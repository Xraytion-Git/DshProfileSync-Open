/**
 * DSH Profile Sync — importProfile: apply a payload back onto this machine, with backup, migration and guards.
 */

import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CREDENTIALS_FILE, HOME_DIRS } from './config.js'
import { installedProfilePackages, migratePatchText, migrateYamlTree, runtimeManifest } from './migrate.js'
import { assertPlainText, assertTreePlain } from './git.js'
import { excludedCredentialRefs as credentialRefsToExclude, mergeCredentialFiles, readProvidersFromProfile } from './credentials.js'
import { dropOrphans, dropUnresolvedBlocks, expandJsonValues, expandPlaceholders, mergeLocalPackageJson, preserveLocalRows, preserveRuntimeState, splitPatchBlocks, tokensIn } from './patch.js'
import { detectWorkspace, resolvePaths } from './paths.js'
import { reinstallPackedDependencies } from './pnpm.js'
import { treeDigest } from './incremental.js'

/**
 * Copy a repository payload back onto this machine.
 * @param repoDir - git checkout root
 * @param profile - profile name
 * @returns a summary plus any missing placeholders
 */
async function importProfile(repoDir, profile, syncCredentials = false, options = {}) {
  const { home, profileDir } = resolvePaths(profile)
  // Sync-scope toggles: a disabled scope leaves this machine's files untouched.
  const { plugins = true, dshSettings = true, excludePresets = [], excludeCredentialProviders = [], excludeCredentialRefs = [] } = options ?? {}
  const filterCredentials = syncCredentials && (excludeCredentialProviders.length > 0 || excludeCredentialRefs.length > 0)
  // Capture THIS machine's provider map BEFORE the profile files below are
  // overwritten by the cloud config. Import-side exclusions need both maps: the
  // cloud one tells us which refs its payload may carry, the local one which
  // refs our already-excluded providers use right now.
  const localCredentialProviders = filterCredentials && excludeCredentialProviders.length > 0
    ? await readProvidersFromProfile(profileDir) : []
  const payload = path.join(repoDir, 'payload')
  try {
    await fs.stat(payload)
  } catch {
    throw new Error('仓库里没有 payload 目录，请先在一台机器上执行保存')
  }

  const workspace = await detectWorkspace()
  const values = {
    '{{USERPROFILE}}': os.homedir(),
    '{{DSH_WORKSPACE}}': workspace,
    // The sync plugin itself is installed from this checkout's plugin/ dir,
    // so the manifest's placeholder resolves to wherever the repo now lives.
    '__REPO__': repoDir,
    '{{NODE_EXE}}': /^node(?:\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : '',
  }

  // __REPO__ always resolves, so it must not be reported as missing.
  const missing = Object.entries(values).filter(([k, v]) => !v && k !== '__REPO__').map(([k]) => k)
  // A token may only warn (or drop patch blocks) when the payload actually
  // uses it. The manifest declares exactly the tokens its files contain, so
  // an import on a machine that resolves nothing stays silent about tokens
  // no file mentions.
  const usedTokens = new Set()

  // What this Host can actually load, read once for the whole import. The
  // payload carries the exporting machine's package names; the catalog is how
  // this side finds out which of them no longer exist here.
  const installed = await runtimeManifest()
  const profilePackages = await installedProfilePackages(profileDir)
  const migrated = []
  const unknownModules = []

  const backup = path.join(home, 'profiles', `.backup-${profile}-${Date.now()}`)
  let backedUp = false
  let backupAttempted = false
  const changed = []
  const skipped = []
  // Lazy: an aligned/no-op pull only reads and compares; it must not copy the
  // whole profile into a new backup directory. The first real mutation takes
  // the one backup this import needs, before that file is touched.
  async function ensureBackup() {
    if (backupAttempted) return
    backupAttempted = true
    try {
      const st = await fs.stat(profileDir)
      if (st.isDirectory()) {
        await fs.cp(profileDir, backup, { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules`) })
        backedUp = true
      }
    } catch { /* nothing to back up */ }
  }
  async function writeTextIfChanged(dest, text, label) {
    const next = Buffer.from(text, 'utf8')
    let prev = null
    try { prev = await fs.readFile(dest) } catch (err) { if (!err || err.code !== 'ENOENT') throw err }
    if (prev && prev.equals(next)) { skipped.push(label); return false }
    await ensureBackup()
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, text, 'utf8')
    changed.push(label)
    return true
  }

  await fs.mkdir(profileDir, { recursive: true })

  const profSrc = path.join(payload, 'profiles', profile)
  const restored = []
  const keptLocalRows = []
  const refreshedInstalls = []
  const reinstalledPacked = []
  const packedFailures = []
  const droppedEntries = []
  let entries = []
  try {
    entries = await fs.readdir(profSrc)
  } catch {
    throw new Error(`仓库里没有 profile ${profile} 的内容`)
  }
  for (const entry of entries) {
    // Scope toggles: plugins off → keep local package.json; DSH settings off →
    // keep local cordis.patch.yml / cordis.yml untouched.
    if (!plugins && entry === 'package.json') continue
    if (!dshSettings && (entry === 'cordis.patch.yml' || entry === 'cordis.yml')) continue
    // Bytes first: a payload corrupted upstream must be rejected *before* it
    // overwrites a working profile. Written into the live profile it makes the
    // Host fail at startup, so the guard has to fire here, not after the fact.
    // Validate plain UTF-8 before parsing; invalid input is rejected, never repaired.
    const text = assertPlainText(await fs.readFile(path.join(profSrc, entry)), `payload/profiles/${profile}/${entry}`)

    if (entry.endsWith('.json')) {
      // Expand placeholders inside the parsed values, then re-serialize.
      // Replacing text directly would inject raw Windows backslashes into the
      // JSON string literals and produce an unparseable file.
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        // Not JSON after all: fall back to plain text expansion.
        for (const t of tokensIn(text, missing)) usedTokens.add(t)
        if (await writeTextIfChanged(path.join(profileDir, entry), expandPlaceholders(text, values), `profiles/${profile}/${entry}`)) restored.push(entry)
        continue
      }
      for (const t of tokensIn(text, missing)) usedTokens.add(t)
      const expanded = expandJsonValues(parsed, values)
      let incoming = JSON.stringify(expanded, null, 2)
      // Sync is additive: payload wins for the rows it carries, local-only
      // dependencies/bundles survive (same rule as preserveLocalRows).
      if (entry === 'package.json' && plugins) {
        const merged = mergeLocalPackageJson(profileDir, incoming)
        incoming = merged.text
        if (merged.kept.length > 0) keptLocalRows.push(...merged.kept.map((k) => `package.json:${k}`))
      }
      if (await writeTextIfChanged(path.join(profileDir, entry), incoming, `profiles/${profile}/${entry}`)) restored.push(entry)
      continue
    }

    // cordis.patch.yml: drop whole entries that point at this machine's
    // workspace or locally installed tools. Those paths cannot be transplanted;
    // shipping a half-resolved row makes the target Host fail to spawn the
    // process and logs an unresolved-placeholder warning.
    if (entry === 'cordis.patch.yml') {
      // Only tokens this file actually mentions may drop blocks here. An
      // unresolved-but-unused token describes nothing in the payload and must
      // stay silent.
      const unresolvedTokens = tokensIn(text, missing)
      for (const t of unresolvedTokens) usedTokens.add(t)
      const blocks = splitPatchBlocks(text.split(/\r?\n/))
      const { blocks: filtered, dropped, droppedIds } = dropUnresolvedBlocks(blocks, unresolvedTokens)
      droppedEntries.push(...dropped)
      const keptBlocks = dropOrphans(filtered, droppedIds)

      let out = keptBlocks.flatMap((b) => b.lines)
      // Strip blank lines left behind by removed blocks, then normalise the tail.
      out = out.filter((line, idx, arr) => {
        if (line.trim() !== '') return true
        return !(idx > 0 && arr[idx - 1].trim() === '')
      })
      while (out.length && out[out.length - 1].trim() === '') out.pop()

      // Expand the placeholders that DID resolve. Every other profile file goes
      // through `expandPlaceholders`; this branch used to skip it, so a machine
      // whose workspace/tool paths were found got the raw `{{...}}` tokens baked
      // into its live profile. Host then reported them as unresolved and the
      // MCP servers could not spawn.
      let expanded = expandPlaceholders(out.join('\n') + '\n', values)

      // Adapt the payload's module names to THIS Harness before anything is
      // written. Without this a renamed package arrives intact and the Host
      // skips the row ("never started"), which later rejects a preset that
      // references it — a deferred failure blamed on anything but the pull.
      const migration = migratePatchText(expanded, installed, profilePackages)
      expanded = migration.text
      migrated.push(...migration.applied)
      unknownModules.push(...migration.unknown)

      // Re-inject this machine's own runtime-only values.
      //
      // Export strips field values that describe the machine that saved, so
      // the payload never carries them. Writing the payload verbatim would
      // therefore erase them locally. Read the current file before it is
      // overwritten and merge those per-machine values back in.
      expanded = preserveRuntimeState(profileDir, entry, expanded)

      // Sync is additive: the payload wins for the rows it carries, and every
      // local-only row survives. Replacing the file wholesale used to delete
      // rows the payload omits — an `excludePatchRows` row is omitted by design,
      // so it was wiped on every single pull.
      if (entry === 'cordis.patch.yml') {
        const merged = preserveLocalRows(profileDir, entry, expanded)
        expanded = merged.text
        if (merged.kept.length > 0) keptLocalRows.push(...merged.kept)
      }

      if (await writeTextIfChanged(path.join(profileDir, entry), expanded, `profiles/${profile}/${entry}`)) restored.push(entry)
      continue
    }

    for (const t of tokensIn(text, missing)) usedTokens.add(t)
    if (await writeTextIfChanged(path.join(profileDir, entry), expandPlaceholders(text, values), `profiles/${profile}/${entry}`)) restored.push(entry)
  }

  // _linked lives beside package.json because the spec is file:./_linked/...
  const linkedSrc = path.join(payload, '_linked')
  if (plugins) try {
    const items = await fs.readdir(linkedSrc)
    // Validate before copying anything: fs.cp is byte-for-byte, so invalid text
    // would otherwise be installed as-is.
    for (const item of items) {
      if (item === 'link-sources.json') continue
      assertTreePlain(path.join(linkedSrc, item), `payload/_linked/${item}`)
    }
    const dest = path.join(profileDir, '_linked')
    await fs.mkdir(dest, { recursive: true })
    for (const item of items) {
      if (item === 'link-sources.json') continue
      // Replace rather than merge: a directory left over from an earlier import
      // keeps files the payload no longer carries (excluded build caches, test
      // trees). The next export copies the local directory, so those strays come
      // straight back into the payload — a save/pull ping-pong between machines.
      const target = path.join(dest, item)
      const srcItem = path.join(linkedSrc, item)
      const srcDigest = await treeDigest(srcItem)
      if (srcDigest !== null && srcDigest === await treeDigest(target)) {
        skipped.push(`_linked/${item}`)
      } else {
        await ensureBackup()
        await fs.rm(target, { recursive: true, force: true })
        await fs.cp(srcItem, target, { recursive: true, force: true })
        changed.push(`_linked/${item}`)
      }

      // A `file:` dependency is INSTALLED, not linked: pnpm materialises it as a
      // real directory under the profile's node_modules. Refreshing only
      // `_linked` would leave that installed copy on the previous build, so the
      // Host would keep serving stale code after a pull. Mirror the same tree
      // into an installed copy when one exists; a symlink already points at
      // `_linked` and needs nothing.
      const installed = path.join(profileDir, 'node_modules', item)
      let installedStat
      try {
        installedStat = await fs.lstat(installed)
      } catch { installedStat = null }
      if (installedStat && !installedStat.isSymbolicLink() && srcDigest !== null && await treeDigest(installed) !== srcDigest) {
        await ensureBackup()
        await fs.rm(installed, { recursive: true, force: true })
        await fs.cp(target, installed, { recursive: true, force: true })
        refreshedInstalls.push(item)
        changed.push(`installed/${item}`)
      }
    }
  } catch (err) {
    // A corrupt payload must abort the import, not be silently skipped: the
    // profile files are already written by this point, so continuing would
    // leave a half-applied profile behind.
    if (err instanceof Error && /含 NUL|U\+FFFD|UTF-16/.test(err.message)) throw err
    /* no linked packages */
  }

  for (const dir of HOME_DIRS) {
    const src = path.join(payload, dir)
    let items
    try {
      items = await fs.readdir(src)
    } catch {
      continue
    }
    // Preset exclusion by directory name, mirroring the export side.
    if (dir === '.agent-presets') items = items.filter((item) => !excludePresets.includes(item) && !item.includes('.pre-sync-'))
    if (!items.length) continue
    // Same reasoning as _linked: agent presets are copied raw.
    for (const item of items) {
      assertTreePlain(path.join(src, item), `payload/${dir}/${item}`)
    }
    const destRoot = path.join(home, dir)
    await fs.mkdir(destRoot, { recursive: true })
    for (const item of items) {
      // Render (including module migrations) in a tiny temp copy first. Only a
      // preset whose final bytes differ from this machine's current copy is
      // replaced; an unchanged preset is neither rewritten nor remigrated.
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-profile-sync-preset-'))
      const want = path.join(tmp, 'item')
      const destItem = path.join(destRoot, item)
      try {
        await fs.cp(path.join(src, item), want, { recursive: true, force: true })
        await migrateYamlTree(want, installed, profilePackages, { applied: migrated, unknown: unknownModules })
        const wantDigest = await treeDigest(want)
        if (wantDigest !== null && wantDigest === await treeDigest(destItem)) {
          skipped.push(`${dir}/${item}`)
        } else {
          await ensureBackup()
          await fs.rm(destItem, { recursive: true, force: true })
          await fs.cp(want, destItem, { recursive: true, force: true })
          changed.push(`${dir}/${item}`)
        }
      } finally {
        await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  // ── credentials (opt-in) ──
  // Same contract as export: only touched when the row explicitly asks for it,
  // so a stale payload copy cannot silently overwrite a machine's keys.
  if (syncCredentials) {
    const credSrc = path.join(payload, CREDENTIALS_FILE)
    try {
      const credDest = path.join(home, CREDENTIALS_FILE)
      let credText = assertPlainText(await fs.readFile(credSrc), `payload/${CREDENTIALS_FILE}`)
      if (filterCredentials) {
        // Resolve provider ids against the payload's config (what its refs were
        // written for) and the local config captured before import. The union
        // protects a local-only key even if the two sides name its env var
        // differently; records and every other ref still follow the cloud.
        const cloudProviders = await readProvidersFromProfile(profSrc)
        if (excludeCredentialProviders.length > 0 && cloudProviders.length === 0) {
          throw new Error('凭据同步范围：云端 payload 的 cordis.patch.yml 中找不到 API 供应商，已停止导入凭据，避免覆盖本机未同步的 Key')
        }
        const excludedRefs = credentialRefsToExclude(cloudProviders, excludeCredentialProviders, excludeCredentialRefs)
        for (const ref of credentialRefsToExclude(localCredentialProviders, excludeCredentialProviders, excludeCredentialRefs)) excludedRefs.add(ref)
        if (excludedRefs.size > 0) {
          let localText = null
          try {
            localText = assertPlainText(await fs.readFile(credDest), CREDENTIALS_FILE)
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw new Error('凭据同步范围：无法读取本机现有 .credentials.yaml，已停止导入以避免丢失未同步的 Key（' + (err instanceof Error ? err.message : String(err)) + '）')
            }
          }
          credText = mergeCredentialFiles(credText, localText, [...excludedRefs])
        }
      }
      let prevCred = null
      try { prevCred = await fs.readFile(credDest) } catch (err) { if (!err || err.code !== 'ENOENT') throw err }
      if (prevCred && prevCred.equals(Buffer.from(credText, 'utf8'))) {
        skipped.push(CREDENTIALS_FILE)
      } else {
        // Back up the live file first: the payload copy may belong to another
        // machine, and losing a working key set is worse than a stale backup.
        try {
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          await fs.copyFile(credDest, `${credDest}.bak-${stamp}`)
        } catch { /* nothing to back up */ }
        await fs.writeFile(credDest, credText, 'utf8')
        restored.push(CREDENTIALS_FILE)
        changed.push(CREDENTIALS_FILE)
      }
    } catch (err) {
      if (err instanceof Error && /含 NUL|U\+FFFD|UTF-16/.test(err.message)) throw err
      /* no credentials in the payload */
    }
  }

  // A profile that switched from a linked directory to a packed tarball keeps the
  // old symlink until pnpm is told to remove and re-add the dependency; without
  // this the target machine would pull the new tarball and still load the stale
  // copy (the "client.js loaded without registering" failure).
  const packedFixes = plugins ? await reinstallPackedDependencies(profileDir, options.ctx ?? null) : { reinstalled: [], failures: [] }
  reinstalledPacked.push(...packedFixes.reinstalled)
  if (packedFixes.failures.length > 0) packedFailures.push(...packedFixes.failures)

  // Only tokens that some payload file actually mentioned qualify for the
  // "未能解析" warning. `missing` alone answers "what can't this machine
  // resolve", which fired for features the user excluded from sync.
  return {
    restored,
    changed,
    skipped,
    deleted: [],
    keptLocalRows,
    refreshedInstalls,
    reinstalledPacked,
    packedFailures,
    missing: [...usedTokens],
    backup: backedUp ? backup : '',
    profileDir,
    dropped: droppedEntries,
    // `harness` is reported even when the catalog was unreadable: it tells the
    // user which build the rewrite was (or was not) based on.
    harness: installed.version,
    migrated,
    unknownModules,
  }
}

export { importProfile }