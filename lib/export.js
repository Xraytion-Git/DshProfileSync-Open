/**
 * DSH Profile Sync — exportProfile: build the portable payload from the live profile and the linked package mirror.
 */

import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import { CREDENTIALS_FILE, HOME_DIRS, PROFILE_FILES, SELF_PACKAGE, placeholderTokens } from './config.js'
import { assertPlainText, assertTreePlain } from './git.js'
import { excludedCredentialRefs as credentialRefsToExclude, filterCredentialsText, readProvidersFromProfile } from './credentials.js'
import { applyPlaceholders, placeholderTable, washPatch } from './patch.js'
import { detectWorkspace, resolvePaths } from './paths.js'

/**
 * Copy one override source tree into `_linked/<dep>`.
 *
 * Always skipped: `node_modules` and `.git` — never portable. Additional
 * `exclude` entries are relative paths: an entry with no `/` matches a basename
 * anywhere (`*.d.ts`), an entry with `/` matches the whole relative path
 * (`native/target`). `*` is the only wildcard, and it never crosses a path
 * separator.
 */
async function mirrorTree(from, to, exclude = []) {
  const toRegExp = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`)
  const byPath = []
  const byName = []
  for (const entry of exclude) {
    if (entry.includes('/')) byPath.push(toRegExp(entry))
    else byName.push(toRegExp(entry))
  }
  const blocked = (rel, name) =>
    byPath.some((re) => re.test(rel)) || byName.some((re) => re.test(name))
  const walk = async (srcDir, destDir, prefix) => {
    for (const entry of await fs.readdir(srcDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (blocked(rel, entry.name)) continue
      const srcPath = path.join(srcDir, entry.name)
      const destPath = path.join(destDir, entry.name)
      if (entry.isDirectory()) {
        await fs.mkdir(destPath, { recursive: true })
        await walk(srcPath, destPath, rel)
      } else if (entry.isFile()) {
        await fs.copyFile(srcPath, destPath)
      }
    }
  }
  await walk(from, to, '')
}

/**
 * Write the portable slice of a profile into the repository working tree.
 * @param repoDir - git checkout root
 * @param profile - profile name
 * @param excludes - excluded dependency ids
 * @returns a summary of what was written
 */
async function exportProfile(repoDir, profile, excludes, syncCredentials = false, excludePatchRows = [], linkOverrides = {}, options = {}) {
  const { home, profileDir } = resolvePaths(profile)
  const { plugins = true, dshSettings = true, excludePresets = [], excludeCredentialProviders = [], excludeCredentialRefs = [] } = options ?? {}
  const workspace = await detectWorkspace()
  const table = placeholderTable(workspace)
  // Plugin bans remove the row too (a banned plugin's config must not leak);
  // patch-row bans drop config that is not a plugin (presets, providers, ...).
  const washExcludes = [...excludes, ...excludePatchRows]

  // Where this plugin's own source lives inside the checkout, so the synced
  // manifest can point back at it instead of shipping a copy.
  const repoPluginDir = path.join(repoDir, 'plugin')

  const payload = path.join(repoDir, 'payload')
  const profOut = path.join(payload, 'profiles', profile)

  // ── validate every source BEFORE touching the working tree ──
  // `fs.rm(payload)` below is destructive. Validating afterwards would mean a
  // corrupt source leaves the checkout with the whole payload deleted — the
  // save aborts before `git add`, so nothing is committed, but the tree is left
  // dirty with dozens of "deleted" entries. Reading and checking first makes a
  // guard failure a no-op.
  const staged = []
  for (const file of PROFILE_FILES) {
    const src = path.join(profileDir, file)
    let text
    try {
      // Validate the bytes before decoding; corrupt input must not reach the payload.
      // Plain UTF-8 only: binary or damaged input is rejected, never repaired.
      text = assertPlainText(await fs.readFile(src), `profiles/${profile}/${file}`)
    } catch (err) {
      // A corrupt source is fatal — exporting it would publish the corruption.
      if (err instanceof Error && /含 NUL|U\+FFFD|UTF-16/.test(err.message)) throw err
      continue
    }
    staged.push({ file, text })
  }

  // ── resolve + validate linked packages BEFORE the destructive rm ──
  // fs.cp/copyFile never decode, so the per-file guard cannot see _linked
  // trees; they need their own walk. Doing it here (not after the rm) keeps a
  // guard failure from wiping the checkout's payload.
  let linkSources = {}
  let linkedPlan = []
  let overrideFallbacks = []
  let pkg = null
  const pkgPath = path.join(profileDir, 'package.json')
  try {
    // Guarded like the YAML files: an invalid manifest would otherwise make
    // JSON.parse throw into the catch below and publish an incomplete payload.
    pkg = JSON.parse(assertPlainText(await fs.readFile(pkgPath), `profiles/${profile}/package.json`))

    // `dsh.profile.bundles` is consumed by the Host at startup, and it is a
    // separate list from `dependencies`: a package can be removed from the
    // manifest and still be named as a bundle, in which case the target fails
    // to resolve it ("cannot resolve profile bundle ..."). Filtering only
    // `dependencies` therefore published a payload that still referenced the
    // excluded package. Drop excluded names here as well so an exclusion
    // really removes the plugin from the synced profile.
    const excludedName = (name) =>
      excludes.some((ex) => name === ex || name.endsWith(ex) || ex.endsWith(name))
    if (Array.isArray(pkg?.dsh?.profile?.bundles)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => !excludedName(String(b)))
    }

    if (pkg.dependencies && typeof pkg.dependencies === 'object') {
      for (const dep of Object.keys(pkg.dependencies)) {
        const spec = String(pkg.dependencies[dep])
        if (!/^(link:|file:)/.test(spec)) continue

        if (excludes.some((ex) => dep === ex || dep.endsWith(ex) || ex.endsWith(dep))) {
          delete pkg.dependencies[dep]
          continue
        }

        const raw = spec.replace(/^(link:|file:)/, '')
        const srcPath = path.isAbsolute(raw) ? raw : path.join(profileDir, raw)

        // This plugin's own entry: keep it so the target still installs the
        // plugin, but do not copy the source into _linked — the repository's
        // plugin/ directory is the single source of truth.
        //
        // The import step rewrites this spec to the local checkout path, so the
        // emitted value only has to be recognisable, not directly installable.
        //
        // Do NOT record it in linkSources. The source path is local and the
        // import resolves this dependency from `__REPO__` alone; recording it
        // would put an otherwise unneeded machine path into the payload.
        if (dep === SELF_PACKAGE) {
          pkg.dependencies[dep] = 'file:__REPO__/plugin'
          continue
        }

        let st
        const sourceMissing = await fs.stat(srcPath).then(() => false, () => true)
        if (!sourceMissing) st = await fs.stat(srcPath)

        // linkOverrides: when a source directory is declared for this package,
        // mirror it into the profile's `_linked/<dep>` first, then export from
        // there. This keeps _linked current with the package's real source;
        // otherwise an edited-but-not-rebuilt copy would export stale code.
        // The override applies even when `_linked/<dep>` is absent (a fresh
        // checkout), and never for a single-file dependency.
        const overrideSrc = linkOverrides[dep]
        if (overrideSrc) {
          const override = typeof overrideSrc === 'string'
            ? { source: overrideSrc, exclude: [] }
            : overrideSrc
          const resolved = path.isAbsolute(override.source)
            ? override.source
            : path.resolve(workspace, override.source)
          if (!sourceMissing && st.isFile()) {
            // A single-file dependency has nothing to mirror.
            await assertTreePlain(srcPath, `_linked/${dep}`)
            linkedPlan.push({ dep, srcPath, isFile: true })
            continue
          }
          let overrideSt = null
          try {
            overrideSt = await fs.stat(resolved)
          } catch { /* declared on another machine: fall back below */ }
          if (overrideSt !== null && !overrideSt.isDirectory()) {
            throw new Error(`linkOverrides["${dep}"] 必须指向目录：${resolved}`)
          }
          if (overrideSt === null) {
            // linkOverrides lives in the shared sync-blacklist.json, so a source
            // path that only exists on the machine that declared it must not
            // fail the save elsewhere. Fall through to the local `_linked`
            // copy, which the import step keeps current.
            overrideFallbacks.push(dep)
          } else {
            await assertTreePlain(resolved, `linkOverrides/${dep}`)
            const linkedDest = path.join(profileDir, '_linked', dep)
            await fs.rm(linkedDest, { recursive: true, force: true })
            await fs.mkdir(linkedDest, { recursive: true })
            await mirrorTree(resolved, linkedDest, override.exclude)
            await assertTreePlain(linkedDest, `_linked/${dep}`)
            linkedPlan.push({ dep, srcPath: linkedDest, isFile: false })
            continue
          }
        }

        if (sourceMissing) {
          delete pkg.dependencies[dep]
          continue
        }

        // Validate now so malformed text cannot be committed into _linked.
        await assertTreePlain(srcPath, `_linked/${dep}`)
        linkedPlan.push({ dep, srcPath, isFile: st.isFile() })
      }
    }
  } catch (err) {
    if (err instanceof Error && /含 NUL|U\+FFFD|UTF-16/.test(err.message)) throw err
    /* no package.json: nothing to rewrite */
  }

  await fs.rm(payload, { recursive: true, force: true })
  await fs.mkdir(profOut, { recursive: true })

  const written = []

  // ── profile files (already validated, written from memory) ──
  // `payloadTexts` collects everything written, so dsh-sync.json can declare
  // only the placeholders this payload really contains (see below).
  const payloadTexts = []
  for (const { file, text: original } of staged) {
    // Disabled sync scopes are simply not published. Settings = cordis.patch.yml
    // and cordis.yml; plugins = package.json + _linked (see below).
    if (file === 'package.json' && !plugins) continue
    if ((file === 'cordis.patch.yml' || file === 'cordis.yml') && !dshSettings) continue
    let text = original

    if (file === 'cordis.patch.yml') {
      const washed = washPatch(text.split(/\r?\n/), washExcludes)
      // Collapse runs of blank lines and strip the trailing ones, then add
      // exactly one newline.
      //
      // This must match the import side byte for byte. Import applies the same
      // collapse before writing, so an export that kept a double blank line
      // (typically left behind where a block was removed) produced a payload
      // that differed from the file the target wrote back: the two profiles
      // drifted by a few bytes on every round trip even though nothing changed.
      const collapsed = washed.lines.filter((line, idx, arr) => {
        if (line.trim() !== '') return true
        return !(idx > 0 && arr[idx - 1].trim() === '')
      })
      while (collapsed.length && collapsed[collapsed.length - 1].trim() === '') {
        collapsed.pop()
      }
      text = collapsed.join('\n') + '\n'
    }

    text = applyPlaceholders(text, table)
    await fs.writeFile(path.join(profOut, file), text, 'utf8')
    written.push(`profiles/${profile}/${file}`)
    // `package.json` is rewritten further down (dependency specs, bundles), so
    // the text here is NOT what ends up on disk. Collecting it made
    // dsh-sync.json declare `{{DSH_WORKSPACE}}` for a path that the manifest
    // rewrite had already replaced with `__REPO__`. Only record files whose
    // written content is final.
    if (file !== 'package.json') payloadTexts.push(text)
  }

  // ── linked packages: copy from the plan validated above ──
  if (pkg && plugins) {
    for (const { dep, srcPath, isFile } of linkedPlan) {
      const destDir = path.join(payload, '_linked', dep)
      await fs.mkdir(destDir, { recursive: true })

      if (isFile) {
        const leaf = path.basename(srcPath)
        await fs.copyFile(srcPath, path.join(destDir, leaf))
        pkg.dependencies[dep] = `file:./_linked/${dep}/${leaf}`
      } else {
        // Copy package contents, never its own node_modules.
        for (const entry of await fs.readdir(srcPath)) {
          if (entry === 'node_modules') continue
          await fs.cp(path.join(srcPath, entry), path.join(destDir, entry), { recursive: true })
        }
        // The source's own `.gitignore` describes that repository's intent, not
        // the payload's. Keeping it makes `git add` drop the package's build
        // output (`/lib/` and friends), so the target machine receives source
        // without a built bundle — the "why do I have to build after pulling?"
        // failure. The payload's .gitignore must not inherit it.
        await fs.rm(path.join(destDir, '.gitignore'), { force: true })
        pkg.dependencies[dep] = `file:./_linked/${dep}`
      }
      linkSources[dep] = applyPlaceholders(srcPath, table)
    }

    // Re-apply placeholders to the serialized manifest (nested paths, scripts).
    const serialized = applyPlaceholders(JSON.stringify(pkg, null, 2), table)
    // No trailing newline: the script writer emits the same shape, and a
    // mismatch would make every alternating export show as a change.
    await fs.writeFile(path.join(profOut, 'package.json'), serialized, 'utf8')
    payloadTexts.push(serialized)
    if (!written.includes(`profiles/${profile}/package.json`)) written.push(`profiles/${profile}/package.json`)
  }

  if (plugins && Object.keys(linkSources).length) {
    // `payload` was just wiped by the rm above, and `_linked` is only created
    // per linked package inside the loop. When every linked package is
    // excluded (or the profile simply has none), the loop never runs and this
    // write failed with ENOENT — the export aborted after already rewriting
    // the profile files. Create the directory unconditionally.
    await fs.mkdir(path.join(payload, '_linked'), { recursive: true })
    // Mask before serializing: JSON escapes backslashes, so a later text
    // replacement would not match the raw path.
    const linkSourcesText = JSON.stringify(linkSources, null, 2)
    await fs.writeFile(path.join(payload, '_linked', 'link-sources.json'),
      linkSourcesText, 'utf8')
    payloadTexts.push(linkSourcesText)
  }

  // ── harness-home directories ──
  for (const dir of HOME_DIRS) {
    const src = path.join(home, dir)
    let entries
    try {
      entries = await fs.readdir(src)
    } catch {
      continue
    }
    // Presets sync by directory name; excludePresets keeps chosen ones local.
    if (dir === '.agent-presets') entries = entries.filter((entry) => !excludePresets.includes(entry) && !entry.includes('.pre-sync-'))
    if (!entries.length) continue

    const dest = path.join(payload, dir)
    await fs.mkdir(dest, { recursive: true })
    for (const entry of entries) {
      await fs.cp(path.join(src, entry), path.join(dest, entry), { recursive: true })
    }
    written.push(dir)
  }

  // ── credentials (opt-in) ──
  // Lives at the harness home root, not under the profile, so it needs its own
  // step. Only copied when `syncCredentials` is on; UTF-8 validation still
  // runs first so invalid bytes are never published.
  if (syncCredentials) {
    const credSrc = path.join(home, CREDENTIALS_FILE)
    try {
      let credText = assertPlainText(await fs.readFile(credSrc), CREDENTIALS_FILE)
      if (excludeCredentialProviders.length > 0 || excludeCredentialRefs.length > 0) {
        // Provider ids are resolved against THIS machine's live llm-pi-ai config,
        // so only the excluded providers' API-key refs are dropped from payload.
        const providers = await readProvidersFromProfile(profileDir)
        if (excludeCredentialProviders.length > 0 && providers.length === 0) {
          throw new Error('凭据同步范围：无法从本机 cordis.patch.yml 的 llm-pi-ai 识别任何 API 供应商，已停止保存凭据，避免把未勾选的 Key 写入仓库')
        }
        const excludedRefs = credentialRefsToExclude(providers, excludeCredentialProviders, excludeCredentialRefs)
        if (excludedRefs.size > 0) credText = filterCredentialsText(credText, [...excludedRefs])
      }
      await fs.writeFile(path.join(payload, CREDENTIALS_FILE), credText, 'utf8')
      written.push(CREDENTIALS_FILE)
    } catch (err) {
      if (err instanceof Error && /含 NUL|U\+FFFD|UTF-16/.test(err.message)) throw err
      /* no credentials file: nothing to publish */
    }
  }

  // ── metadata ──
  // Deliberately omits exportedAt / sourceMachine: those change on every run,
  // so two machines taking turns saving would always produce a meaningless
  // commit. Git history already records who and when.
  // Field names and order are part of the on-disk payload contract; keep them stable.
  await fs.writeFile(path.join(payload, 'dsh-sync.json'), JSON.stringify({
    schemaVersion: 1,
    profile,
    excludes,
    // Declare only placeholders this payload actually uses. A token in the
    // manifest means some file needs it expanded; listing unused tokens made
    // the receiving machine warn about features absent from the payload.
    placeholders: placeholderTokens.filter((t) => payloadTexts.some((s) => s.includes(t))),
    notes: [
      'exportedAt / sourceMachine 故意不记录：每次导出的该值都不同，会产生无意义差异',
      '字段与顺序须与插件 lib/index.js 的 exportProfile 保持一致',
    ],
  }, null, 2) + '\n', 'utf8')

  return {
    written,
    workspace,
    links: Object.keys(linkSources),
    overridesFallback: overrideFallbacks,
  }
}

export { mirrorTree, exportProfile }
