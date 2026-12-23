/**
 * DSH Profile Sync — Pure text transforms for cordis.patch.yml (wash on export, merge/preserve on import) and placeholders.
 */

import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SELF_PACKAGE } from './config.js'

/**
 * Build the placeholder table for this machine, longest path first so a
 * specific path wins over a generic parent directory.
 * @param workspace - the detected DSH workspace, when one exists
 * @returns ordered [realPath, placeholder] pairs
 */
function placeholderTable(workspace) {
  const pairs = []
  if (workspace) pairs.push([workspace, '{{DSH_WORKSPACE}}'])
  // The running Node binary is discovered at runtime, never hard-coded to a
  // machine-specific install path. Only substitute a real node executable.
  if (/^node(?:\.exe)?$/i.test(path.basename(process.execPath))) {
    pairs.push([process.execPath, '{{NODE_EXE}}'])
  }
  if (os.homedir()) pairs.push([os.homedir(), '{{USERPROFILE}}'])
  return pairs.sort((a, b) => b[0].length - a[0].length)
}

function applyPlaceholders(text, pairs) {
  let out = text
  for (const [real, token] of pairs) {
    if (!real) continue
    out = out.split(real).join(token)
    out = out.split(real.split(path.sep).join('/')).join(token)
  }
  return out
}

function expandPlaceholders(text, values) {
  let out = text
  for (const [token, value] of Object.entries(values)) {
    if (!value) continue
    out = out.split(token).join(value)
    out = out.split(token).join(value.split(path.sep).join('/'))
  }
  return out
}

/**
 * Which of the given tokens appear in a text. Used to scope warnings and
 * patch-block drops to tokens the payload actually contains.
 * @param text - file content to scan
 * @param tokens - placeholder tokens, e.g. ['{{DSH_WORKSPACE}}']
 * @returns the tokens present in the text
 */
function tokensIn(text, tokens) {
  return tokens.filter((t) => text.includes(t))
}

// ──────────────────────────────────────────────────── binary / corruption guard ──

/**
 * Expand placeholders inside already-parsed JSON, so every backslash the
 * substitution introduces is escaped correctly by the serializer.
 *
 * Values are emitted with forward slashes: they need no escaping in JSON and
 * Node plus pnpm accept them on Windows.
 * @param value - parsed JSON value
 * @param values - token to replacement map
 * @returns the same shape with strings expanded
 */
function expandJsonValues(value, values) {
  if (typeof value === 'string') {
    let out = value
    for (const [token, replacement] of Object.entries(values)) {
      if (!replacement) continue
      out = out.split(token).join(replacement.split(path.sep).join('/'))
    }
    return out
  }
  if (Array.isArray(value)) return value.map((item) => expandJsonValues(item, values))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = expandJsonValues(v, values)
    return out
  }
  return value
}

// ────────────────────────────────────────────────────── cordis.patch.yml wash ──

/**
 * Split a patch file into top-level entries, keeping each entry's comment
 * header attached to it.
 *
 * A block starts at a line matching `- ` at column 0 and ends at the next such
 * line. `#` comment lines directly above a block are its header. A comment line
 * that appears *after* a block already has content starts a new pending group —
 * it describes whatever comes next, not the entry it follows. Blank lines are
 * padding and never split a block.
 *
 * @param lines - patch file split into lines
 * @returns array of { lines, header, trailing? }
 */
function splitPatchBlocks(lines) {
  const blocks = []
  let pending = [] // comments waiting to attach to the following block
  let current = null

  const flush = () => {
    if (current) {
      blocks.push(current)
      current = null
    }
  }

  for (const line of lines) {
    const isBlockStart = /^-\s/.test(line)
    const isComment = /^\s*#/.test(line)

    if (isBlockStart) {
      flush()
      current = { lines: [...pending, line], header: null }
      pending = []
      const idm = /^-\s*id:\s*(\S+)\s*$/.exec(line)
      if (idm) current.header = idm[1]
      continue
    }

    // A comment line at any indentation ends the current entry: it introduces
    // what follows. Treating it as part of the entry is what caused whole
    // sections to be swallowed and then dropped.
    if (isComment) {
      flush()
      pending.push(line)
      continue
    }

    if (current) {
      // Indented content (and blank padding) belongs to the open block.
      current.lines.push(line)
      continue
    }

    pending.push(line)
  }

  flush()
  if (pending.length) blocks.push({ lines: pending, header: null, trailing: true })
  return blocks
}

/**
 * Identify the id a block defines, for cleanup purposes.
 *
 * Two shapes matter:
 *   - `- id: x`                     → x
 *   - `- insert:` / `    - id: x`   → x (the inserted row)
 *
 * Nested ids deeper than that (agent-preset children under `tools:`,
 * `compaction:` and so on) belong to whatever object contains them and must NOT
 * be treated as standalone entries — removing their stubs would delete live
 * configuration.
 *
 * @param block - a block from splitPatchBlocks
 * @returns the id, or '' when the block defines none
 */
function definedId(block) {
  const lines = block.lines.filter((l) => l.trim() !== '')
  const first = lines.find((l) => l.trim() !== '' && !/^\s*#/.test(l))
  if (!first) return ''

  // `- id: x`
  const direct = /^-\s*id:\s*(\S+)\s*$/.exec(first)
  if (direct) return direct[1]

  // `- insert:` followed by one or more `  - id: x` rows.
  if (/^-\s*insert:\s*$/.test(first)) {
    const row = lines.find((l) => /^\s+-\s*id:\s*(\S+)\s*$/.test(l))
    if (row) return /^\s+-\s*id:\s*(\S+)\s*$/.exec(row)[1]
  }

  return ''
}

/**
 * Remove blocks whose body still references an unresolved placeholder.
 *
 * Some entries point into a local workspace or a runtime executable
 * (`{{DSH_WORKSPACE}}`, `{{NODE_EXE}}`). Those paths cannot be transplanted,
 * and leaving the placeholder in place makes the target Host fail to spawn
 * the process. Dropping the whole entry is cleaner than shipping a broken one.
 *
 * @param blocks - output of splitPatchBlocks
 * @param unresolved - placeholder tokens that failed to resolve
 * @returns kept blocks, dropped descriptions, and the top-level ids they defined
 */
function dropUnresolvedBlocks(blocks, unresolved) {
  if (!unresolved.length) return { blocks, dropped: [], droppedIds: [] }

  const kept = []
  const dropped = []
  const droppedIds = []

  for (const block of blocks) {
    const body = block.lines.join('\n')
    const hit = unresolved.find((token) => body.includes(token))
    if (hit && !block.trailing) {
      const id = definedId(block)
      dropped.push({ id: id || '(匿名 insert 块)', token: hit })
      if (id) droppedIds.push(id)
      continue
    }
    kept.push(block)
  }
  return { blocks: kept, dropped, droppedIds }
}

/**
 * Strip leftovers created by dropping entries.
 *
 * Two kinds survive `dropUnresolvedBlocks`:
 *   1. stubs — `- id: <dropped-id>` + `disabled: true`, whose real definition is gone
 *   2. banner comments and blank padding with nothing under them
 *
 * Only stubs whose id was defined by a dropped block are removed, so a
 * user-authored `- id: x` + `disabled: true` elsewhere is left alone.
 *
 * @param blocks - blocks after dropUnresolvedBlocks
 * @param droppedIds - ids that lived inside the dropped blocks
 * @returns blocks with leftovers removed
 */
function dropOrphans(blocks, droppedIds) {
  const orphanIds = new Set(droppedIds)

  // A banner END may legitimately form its own comment-only block: entries end
  // at every comment line, so `# === x END ===` lands in its own block whenever
  // the closing banner is separated from the entry above it. Dropping "pure
  // comment" blocks unconditionally removed it, which is why the import side
  // kept losing a legitimate END while the export side still had it.
  const bannerEndRe = BANNER_END_RE

  const kept = blocks.filter((block) => {
    const meaningful = block.lines.filter((l) => l.trim() !== '')
    if (!meaningful.length) return false

    // Pure comment block: keep it only when it carries a banner END.
    const nonComment = meaningful.filter((l) => !/^\s*#/.test(l))
    if (!nonComment.length) {
      return meaningful.some((l) => bannerEndRe.test(l))
    }

    // Stub block: `- id: <dropped>` plus only `disabled:` lines.
    const idLine = nonComment.find((l) => /^-\s*id:\s*(\S+)\s*$/.test(l))
    if (idLine) {
      const id = /^-\s*id:\s*(\S+)\s*$/.exec(idLine)[1]
      const rest = nonComment.filter((l) => l !== idLine)
      const onlyDisabled = rest.every((l) => /^\s*disabled:\s*\S+\s*$/.test(l))
      if (orphanIds.has(id) && onlyDisabled) return false
    }

    return true
  })

  // A `# === name END ===` banner whose matching BEGIN was removed is now a
  // dangling marker; drop it so the file reads cleanly. Both sides are trimmed:
  // the regex captures whatever sits between `===` and BEGIN/END, and a stray
  // space would otherwise make an existing pair look unpaired.
  const bannerEnd = bannerEndRe
  const beginNames = new Set()
  for (const b of kept) {
    for (const l of b.lines) {
      const m = BANNER_BEGIN_RE.exec(l)
      if (m) beginNames.add(m[1].trim())
    }
  }

  return kept
    .map((block) => {
      const remaining = block.lines.filter((l) => {
        const m = bannerEnd.exec(l)
        if (!m) return true
        return beginNames.has(m[1].trim())
      })
      return { ...block, lines: remaining }
    })
    // Keep a block when it still holds a real entry OR a surviving banner line.
    // A banner END can be the only content of its block (see above), so the old
    // "must have a non-comment line" filter erased it even though it was valid.
    .filter((b) => b.lines.some((l) => l.trim() !== '' && (!/^\s*#/.test(l) || bannerEnd.test(l))))
}

/**
 * Drop values that describe the exporting machine only, plus rows for
 * excluded dependencies (a missing row makes the target fail to load).
 *
 * Excluded ids are matched at any depth, not just top level: entries nested
 * inside `- insert:` lists are indented, so a top-level-only pattern would
 * silently ignore them and keep publishing machine-bound rows.
 *
 * @param lines - the patch file split into lines
 * @param excludes - dependency / row ids to remove
 * @returns the cleaned lines and a count of what was removed
 */
function washPatch(lines, excludes) {
  const out = []
  let runtimeStatus = 0
  let logTail = 0
  let activeSessionId = 0
  let rows = 0
  let i = 0

  const matchesExclude = (id) =>
    excludes.some((ex) => ex === id || id.endsWith(ex) || ex.endsWith(id))

  while (i < lines.length) {
    const line = lines[i]

    if (/^\s*runtimeStatus:\s*/.test(line)) {
      runtimeStatus++
      i++
      continue
    }

    // Some plugins persist a live session selection here. It identifies a
    // session that exists only on this machine and can change on every switch.
    // Syncing it would silently repoint another machine at a foreign id or
    // overwrite its live state, so drop the field from the payload. This is a
    // generic field-level rule, not an exception for a particular plugin; the
    // target keeps its own value via preserveRuntimeState.
    if (/^\s*activeSessionId:\s*/.test(line)) {
      activeSessionId++
      i++
      continue
    }

    const logMatch = /^(\s*)logTail:\s*[>|][+-]?\s*$/.exec(line)
    if (logMatch) {
      const keyIndent = logMatch[1].length
      logTail++
      i++
      while (i < lines.length) {
        const next = lines[i]
        if (next.trim() === '') { i++; continue }
        const lead = next.length - next.trimStart().length
        if (lead > keyIndent) { i++; continue }
        break
      }
      continue
    }

    // Matches `- id: x` at ANY indentation so entries nested inside
    // `- insert:` are reachable. The removal stops at the first line that is
    // not more deeply indented than the id line, so siblings survive.
    const idMatch = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(line)
    if (idMatch && matchesExclude(idMatch[2])) {
      const idIndent = idMatch[1].length
      i++
      while (i < lines.length) {
        const next = lines[i]
        if (next.trim() === '') {
          // A blank line ends the entry body at this depth; peek ahead to see
          // whether the next non-blank line is still part of it.
          let j = i
          while (j < lines.length && lines[j].trim() === '') j++
          if (j >= lines.length) { i = j; break }
          const lead = lines[j].length - lines[j].trimStart().length
          if (lead > idIndent) { i = j; continue }
          break
        }
        const lead = next.length - next.trimStart().length
        if (lead < idIndent) break
        if (lead === idIndent && /^-\s/.test(next)) break
        i++
      }
      rows++
      continue
    }

    out.push(line)
    i++
  }

  return { lines: pruneEmptyInsertShells(out), removed: { runtimeStatus, logTail, activeSessionId, rows } }
}

/**
 * Remove `- insert:` shells left with no children after entries were dropped.
 *
 * `washPatch` removes a matched id line and its body. When that id was the last
 * child of an `- insert:` list, the parent header remained behind as an empty
 * `- insert:` with nothing under it, plus the banner comments that described the
 * removed entry. Those leftovers still carried `{{DSH_WORKSPACE}}` in a comment,
 * so the payload appeared to reference a machine-bound path even though the
 * entry itself was gone.
 *
 * @param lines - washed patch lines
 * @returns lines with empty shells and their dangling comments removed
 */
function pruneEmptyInsertShells(lines) {
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)-\s*insert:\s*$/.exec(lines[i])
    if (!m) { out.push(lines[i]); continue }

    const baseIndent = m[1].length
    // Does this shell own any child entry? Walk forward until the block ends.
    // A sibling `- insert:` at the SAME indent is NOT a child, so the loop must
    // stop there rather than treat it as content — otherwise a run of empty
    // shells keeps masking the next one.
    let j = i + 1
    let hasChild = false
    while (j < lines.length) {
      const l = lines[j]
      if (l.trim() === '') { j++; continue }
      const lead = l.length - l.trimStart().length
      if (lead <= baseIndent) break          // sibling or parent: block ended
      if (/^\s*-\s*\S/.test(l)) { hasChild = true; break }
      j++
    }

    if (hasChild) { out.push(lines[i]); continue }

    // Empty shell: skip whatever (comment-only) body follows, without eating
    // the next sibling entry.
    let k = i + 1
    while (k < lines.length) {
      const l = lines[k]
      if (l.trim() === '') { k++; continue }
      const lead = l.length - l.trimStart().length
      if (lead <= baseIndent) break
      k++
    }
    i = k - 1

    // Drop trailing comment lines that belonged to the removed entry, but only
    // when they are the ones directly above the shell and mention a placeholder
    // or the shell's own banner — user prose elsewhere is left alone.
    while (out.length) {
      const last = out[out.length - 1]
      const isComment = /^\s*#/.test(last)
      const isBannerEnd = BANNER_END_RE.test(last)
      if (isComment && !isBannerEnd) out.pop()
      else break
    }
  }
  // The shell removal above can leave a `# === x END ===` banner whose BEGIN
  // lived inside the dropped block. Those used
  // to survive into the payload as dangling markers, which reads as "someone
  // hand-edited this and left half of it behind". dropOrphans already prunes
  // such pairs, but it runs on the *import* side and on a copy that does not
  // see these; prune them here so the exported payload is self-consistent.
  return dropDanglingBanners(out)
}

/**
 * Banner regexes.
 *
 * The name is everything between `===` and the trailing `BEGIN`/`END` word. It
 * must NOT require whitespace before that word: real banners are written as
 * `# === 人格配置（绑定 standard preset）END ===`, where a full-width `）`
 * touches `END` directly. A `\s+END` pattern silently failed to match those,
 * which made valid banners look unpaired and got them deleted.
 */
const BANNER_BEGIN_RE = /^\s*#\s*===\s*(.*?)\s*BEGIN\s*===\s*$/
const BANNER_END_RE = /^\s*#\s*===\s*(.*?)\s*END\s*===\s*$/

/**
 * Remove `# === x END ===` lines with no matching BEGIN.
 *
 * A missing BEGIN is meaningful: it means the block a banner closed has been
 * removed, so the END is a dangling marker. A missing END is NOT equivalent —
 * the banner can simply have lost its closing line over time while the block
 * itself is still there. Deleting the BEGIN in that case would silently drop
 * an explanatory header from live
 * config, so only ENDs are pruned here.
 *
 * @param lines - patch lines
 * @returns lines with unpaired END banners stripped
 */
function dropDanglingBanners(lines) {
  const begins = new Set()
  for (const l of lines) {
    const m = BANNER_BEGIN_RE.exec(l)
    if (m) begins.add(m[1].trim())
  }
  return lines.filter((l) => {
    const m = BANNER_END_RE.exec(l)
    if (m) return begins.has(m[1].trim())
    return true
  })
}

// ──────────────────────────────────────────────────────────────── sync core ──

/**
 * Keep this machine's runtime-only values when a payload overwrites the patch.
 *
 * `washPatch` removes fields that describe the exporting machine
 * (`runtimeStatus`, `logTail`, `activeSessionId`). That is right for the payload
 * — they describe transient per-machine state, not portable settings — but the
 * import side must not let their absence erase the local values. This field-level
 * preservation applies uniformly to every config row, regardless of its plugin.
 *
 * Reads the current file from disk BEFORE the caller overwrites it and appends
 * any preserved key back into the block it belongs to. A key the payload does
 * carry is left alone, so a payload from a future version still wins.
 *
 * @param profileDir - live profile directory
 * @param file - file name being written
 * @param next - the text about to be written
 * @returns text with local runtime values restored
 */
function preserveRuntimeState(profileDir, file, next) {
  const PRESERVED = ['activeSessionId']
  let current = ''
  try {
    current = fsSync.readFileSync(path.join(profileDir, file), 'utf8')
  } catch {
    return next // first import on this machine: nothing to preserve
  }
  if (!current) return next

  const nextLines = next.split('\n')
  for (const key of PRESERVED) {
    // Already present in the payload? Leave the payload's value in place.
    if (new RegExp(`^\\s*${key}:`, 'm').test(next)) continue

    // Find the value (and its indentation) in the current file.
    const m = new RegExp(`^(\\s*)${key}:\\s*\\S+\\s*$`, 'm').exec(current)
    if (!m) continue
    const line = m[0].trimEnd()

    // Anchor it under the row that owned it: locate the same top-level entry by
    // scanning for the nearest preceding `- id:` at a shallower indent.
    const keyIndent = m[1].length
    const curLines = current.split(/\r?\n/)
    const curIdx = curLines.findIndex((l) => l.trimEnd() === line)
    let anchorRow = null
    for (let i = curIdx; i >= 0; i--) {
      const idm = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(curLines[i])
      if (idm && idm[1].length < keyIndent) {
        anchorRow = { id: idm[2], indent: idm[1].length, index: i }
        break
      }
    }
    if (!anchorRow) continue

    // Find that row in the payload and append the key at the end of its body.
    const rowIdx = nextLines.findIndex((l) => {
      const idm = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(l)
      return idm && idm[2] === anchorRow.id && idm[1].length === anchorRow.indent
    })
    if (rowIdx < 0) continue

    let end = rowIdx + 1
    while (end < nextLines.length) {
      const l = nextLines[end]
      if (l.trim() === '') { end++; continue }
      const lead = l.length - l.trimStart().length
      if (lead <= anchorRow.indent) break
      end++
    }
    // Insert before any trailing blank lines we walked over.
    let insertAt = end
    while (insertAt > rowIdx + 1 && nextLines[insertAt - 1].trim() === '') insertAt--
    nextLines.splice(insertAt, 0, line)
  }
  return nextLines.join('\n')
}

/**
 * Keep local top-level rows the incoming payload does not carry.
 *
 * The import replaces `cordis.patch.yml` wholesale, so "absent from the payload"
 * used to mean "deleted here". That is destructive for two kinds of row:
 *
 *   1. rows configured in `excludePatchRows` — dropped on export by design, so
 *      they are always absent and were wiped on every pull (the machine's
 *      llm-pi-ai provider set disappeared this way);
 *   2. anything this machine configured itself since the last export.
 *
 * Sync is meant to be additive: the payload wins for rows it carries, and every
 * other local row survives. A row genuinely removed upstream therefore has to be
 * removed here by hand — the safe side of the trade, and the reason this returns
 * the kept ids so the caller can report them.
 *
 * @param profileDir - live profile directory
 * @param file - file name being written
 * @param next - the text about to be written
 * @returns { text, kept } — text with local-only rows re-appended, and their ids
 */
function preserveLocalRows(profileDir, file, next) {
  if (file !== 'cordis.patch.yml') return { text: next, kept: [] }

  let current = ''
  try {
    current = fsSync.readFileSync(path.join(profileDir, file), 'utf8')
  } catch {
    return { text: next, kept: [] } // first import on this machine
  }
  if (!current) return { text: next, kept: [] }

  const curLines = current.split(/\r?\n/)
  const payloadHas = (id) =>
    new RegExp(`^-\\s*id:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(next)

  const kept = []
  const blocks = []
  for (let i = 0; i < curLines.length; i++) {
    const idm = /^-\s*id:\s*(\S+)\s*$/.exec(curLines[i].trimEnd()) // top level only
    if (!idm) continue
    const id = idm[1]
    if (payloadHas(id)) continue

    // The comment block directly above documents this row: keep it with the row.
    let start = i
    while (start > 0 && /^\s*#/.test(curLines[start - 1])) start--

    // Body runs until the next line that starts at column 0 (next top-level row).
    let end = i + 1
    while (end < curLines.length && !/^\S/.test(curLines[end])) end++
    let lastNonBlank = end - 1
    while (lastNonBlank > i && curLines[lastNonBlank].trim() === '') lastNonBlank--

    blocks.push(curLines.slice(start, lastNonBlank + 1).join('\n'))
    kept.push(id)
  }

  if (blocks.length === 0) return { text: next, kept }

  // Keep the live order: local-only rows go last, which YAML does not care about
  // (rows are matched by id) but keeps diffs stable and readable.
  const trimmed = next.replace(/\s*$/, '')
  return { text: `${trimmed}\n\n${blocks.join('\n\n')}\n`, kept }
}


/**
 * Additive merge for `package.json` on pull.
 *
 * Sync is additive on this machine (see preserveLocalRows): dependencies and
 * bundles carried by the payload win, while local-only entries the payload
 * omits — including plugins deliberately excluded from sync — survive. A
 * plugin the user wants to remove from every machine is removed via the shared
 * exclusion list, not by a pull silently deleting local installs.
 *
 * @param profileDir - live profile directory
 * @param next - the expanded payload package.json text
 * @returns {{ text: string, kept: string[] }} merged text and local-only names kept
 */
function mergeLocalPackageJson(profileDir, next) {
  let current = ''
  try { current = fsSync.readFileSync(path.join(profileDir, 'package.json'), 'utf8') } catch { return { text: next, kept: [] } }
  let cur, incoming
  try { cur = JSON.parse(current); incoming = JSON.parse(next) } catch { return { text: next, kept: [] } }
  if (!cur || typeof cur !== 'object' || !incoming || typeof incoming !== 'object') return { text: next, kept: [] }

  const kept = []
  const curDeps = cur.dependencies && typeof cur.dependencies === 'object' ? cur.dependencies : {}
  const nextDeps = incoming.dependencies && typeof incoming.dependencies === 'object' ? incoming.dependencies : {}
  for (const dep of Object.keys(curDeps)) {
    if (dep === SELF_PACKAGE || Object.prototype.hasOwnProperty.call(nextDeps, dep)) continue
    nextDeps[dep] = curDeps[dep]
    kept.push(dep)
  }
  if (Object.keys(nextDeps).length) incoming.dependencies = nextDeps

  const curBundles = cur.dsh?.profile?.bundles
  const nextBundles = incoming.dsh?.profile?.bundles
  if (Array.isArray(curBundles) && Array.isArray(nextBundles)) {
    const present = new Set(nextBundles)
    for (const bundle of curBundles) {
      if (present.has(bundle)) continue
      nextBundles.push(bundle)
      present.add(bundle)
      kept.push(bundle)
    }
  }
  return { text: JSON.stringify(incoming, null, 2), kept: [...new Set(kept)] }
}

export { placeholderTable, applyPlaceholders, expandPlaceholders, tokensIn, expandJsonValues, splitPatchBlocks, definedId, dropUnresolvedBlocks, dropOrphans, washPatch, pruneEmptyInsertShells, BANNER_BEGIN_RE, BANNER_END_RE, dropDanglingBanners, preserveRuntimeState, preserveLocalRows, mergeLocalPackageJson }