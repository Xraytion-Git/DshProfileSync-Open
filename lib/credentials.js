/**
 * DSH Profile Sync — credential-scope helpers.
 *
 * The live credential file ($DSH_HOME/.credentials.yaml) has two maps:
 *   records — account tokens / browser sessions (whole-map, follows the master switch)
 *   refs    — API-key bindings such as XIAOMI_API_KEY: secret
 *
 * API providers are NOT hard-coded here. They come from the local llm-pi-ai row
 * in cordis.patch.yml: provider-id -> apiKeyEnv. A provider can be excluded
 * from sync without touching its models/settings; only its API-key ref stays
 * local. Unbound refs (keys no configured provider points at) are independently
 * selectable too. Everything else in credentials follows the master switch.
 *
 * Manipulation is deliberately line-preserving for the refs block: YAML files
 * written by DSH are block-style, single-line scalars for these values, and
 * keeping raw lines means secret bytes never get decoded, logged or re-encoded.
 * When a requested exclusion cannot be mapped safely the caller fails closed
 * instead of publishing the file unfiltered.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { CREDENTIALS_FILE } from './config.js'

function errorText(err) {
  return err instanceof Error ? err.message : String(err)
}

function err(message) {
  return new Error('凭据同步范围：' + message)
}

function bareMessage(e) {
  return errorText(e).replace(/^凭据同步范围：/, '')
}

function cleanNames(v) {
  return [...new Set((Array.isArray(v) ? v : [])
    .filter((x) => typeof x === 'string' && x.trim() !== '')
    .map((x) => x.trim()))]
}

function leadingSpaces(line) {
  let n = 0
  while (line[n] === ' ') n++
  return n
}

function isIgnorable(line) {
  const t = line.trim()
  return t === '' || t.startsWith('#')
}

/** Strip a trailing inline comment only when it is preceded by whitespace. */
function inlineRest(raw) {
  let t = raw.trim()
  if (t === '' || t.startsWith('#')) return ''
  const cut = t.search(/\s+#/)
  if (cut >= 0) t = t.slice(0, cut).trim()
  return t
}

/** Decode one scalar written by yaml.stringify (plain / single / double quoted). */
function scalarText(raw) {
  const s = raw.trim()
  if (s[0] === '"') {
    let i = 1
    while (i < s.length) {
      if (s[i] === '\\') { i += 2; continue }
      if (s[i] === '"') {
        const lit = s.slice(0, i + 1)
        try { return JSON.parse(lit) } catch { return lit.slice(1, -1).replace(/\\(.)/g, '$1') }
      }
      i++
    }
    return s
  }
  if (s[0] === "'") {
    let i = 1
    while (i < s.length) {
      if (s[i] === "'" && s[i + 1] === "'") { i += 2; continue }
      if (s[i] === "'") return s.slice(1, i).replace(/''/g, "'")
      i++
    }
    return s
  }
  return inlineRest(s)
}

/** Split "key: rest" where key may be plain or quoted. Returns null when not a mapping entry. */
function parseKeyValue(content) {
  const s = content.trimStart()
  let rawKey
  let rest
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0]
    let i = 1
    let closed = -1
    while (i < s.length) {
      if (q === '"' && s[i] === '\\') { i += 2; continue }
      if (q === "'" && s[i] === "'" && s[i + 1] === "'") { i += 2; continue }
      if (s[i] === q) { closed = i; break }
      i++
    }
    if (closed < 0) return null
    let j = closed + 1
    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++
    if (s[j] !== ':') return null
    rawKey = s.slice(0, closed + 1)
    rest = s.slice(j + 1)
  } else {
    let idx = -1
    for (let i = 0; i < s.length; i++) {
      if (s[i] === ':' && (i + 1 === s.length || /\s/.test(s[i + 1]))) { idx = i; break }
    }
    if (idx < 0) return null
    rawKey = s.slice(0, idx)
    rest = s.slice(idx + 1)
  }
  const key = scalarText(rawKey)
  if (key === '') return null
  return { key, rest }
}

/** Find the top-level "refs:" mapping and its immediate entries without decoding values. */
function analyzeRefs(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  let header = -1
  let inlineEmpty = false
  for (let i = 0; i < lines.length; i++) {
    const m = /^refs[ \t]*:[ \t]*(.*)$/.exec(lines[i])
    if (!m) continue
    header = i
    const rest = inlineRest(m[1])
    if (rest === '') break
    if (rest === '{}' || rest === 'null' || rest === '~') { inlineEmpty = true; break }
    throw err('.credentials.yaml 的 refs 不是块映射，无法在不破坏凭据的前提下按供应商筛选')
  }
  if (header < 0) return { eol, lines, found: false, header, inlineEmpty, sectionEnd: lines.length, childIndent: -1, entries: [] }

  let sectionEnd = header + 1
  while (sectionEnd < lines.length) {
    const ln = lines[sectionEnd]
    if (!isIgnorable(ln) && leadingSpaces(ln) === 0) break
    sectionEnd++
  }
  if (inlineEmpty) {
    return { eol, lines, found: true, header, inlineEmpty, sectionEnd, childIndent: -1, entries: [] }
  }

  let childIndent = -1
  let current = null
  let lastContent = -1
  const entries = []
  for (let i = header + 1; i < sectionEnd; i++) {
    const line = lines[i]
    const t = line.trim()
    if (t === '') continue
    if (t.startsWith('#')) {
      if (current) lastContent = i
      continue
    }
    const ind = leadingSpaces(line)
    if (childIndent < 0) childIndent = ind
    if (ind < childIndent) throw err('refs 的缩进结构异常，无法安全筛选')
    if (ind === childIndent) {
      if (t.startsWith('-')) throw err('refs 不是键值映射，无法安全筛选')
      const kv = parseKeyValue(line.slice(ind))
      if (!kv) throw err('refs 中有无法识别的条目，无法安全筛选')
      if (current) { current.end = lastContent + 1; entries.push(current) }
      current = { key: kv.key, start: i, end: 0 }
    }
    lastContent = i
  }
  if (current) { current.end = lastContent + 1; entries.push(current) }
  return { eol, lines, found: true, header, inlineEmpty, sectionEnd, childIndent, entries }
}

/** Ref keys only — used for the panel list, never values. */
function credentialRefKeys(text) {
  const a = analyzeRefs(text)
  if (!a.found || a.inlineEmpty) return []
  return a.entries.map((e) => e.key)
}

/**
 * Providers configured under the llm-pi-ai row. The cordis patch carries custom
 * !!js tags elsewhere, so this intentionally reads only the indentation-based
 * providers mapping instead of parsing the whole file. Throws on a structure it
 * cannot read safely; absent row/file simply means no providers configured.
 */
function parseProvidersFromPatch(text) {
  const lines = text.split(/\r?\n/)
  let start = -1
  let rowIndent = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)-\s+id\s*:\s*(.*)$/.exec(lines[i])
    if (!m) continue
    if (scalarText(m[2]) === 'llm-pi-ai') { start = i; rowIndent = m[1].length; break }
  }
  if (start < 0) return []
  let rowEnd = lines.length
  for (let j = start + 1; j < lines.length; j++) {
    if (!isIgnorable(lines[j]) && leadingSpaces(lines[j]) <= rowIndent) { rowEnd = j; break }
  }

  let providersAt = -1
  let providersIndent = 0
  let inlineProviders = ''
  for (let i = start + 1; i < rowEnd; i++) {
    const ln = lines[i]
    if (isIgnorable(ln)) continue
    const ind = leadingSpaces(ln)
    const m = /^providers\s*:\s*(.*)$/.exec(ln.trimStart())
    if (!m) continue
    providersAt = i
    providersIndent = ind
    inlineProviders = inlineRest(m[1])
    break
  }
  if (providersAt < 0) return []
  if (inlineProviders !== '') {
    if (inlineProviders === '{}' || inlineProviders === 'null' || inlineProviders === '~') return []
    throw err('cordis.patch.yml 的 llm-pi-ai.providers 不是块映射，无法识别供应商')
  }

  let childIndent = -1
  let mapEnd = rowEnd
  for (let i = providersAt + 1; i < rowEnd; i++) {
    const ln = lines[i]
    if (isIgnorable(ln)) continue
    const ind = leadingSpaces(ln)
    if (ind <= providersIndent) { mapEnd = i; break }
    if (childIndent < 0) childIndent = ind
  }
  if (childIndent < 0) return []

  const starts = []
  for (let i = providersAt + 1; i < mapEnd; i++) {
    const ln = lines[i]
    if (isIgnorable(ln)) continue
    const ind = leadingSpaces(ln)
    if (ind === childIndent) {
      if (ln.trimStart().startsWith('-')) throw err('cordis.patch.yml 的 llm-pi-ai.providers 不是映射，无法识别供应商')
      const kv = parseKeyValue(ln.slice(ind))
      if (!kv) throw err('cordis.patch.yml 的 API 供应商列表中有无法识别的条目')
      starts.push({ id: kv.key, start: i })
    }
  }

  const providers = []
  const seen = new Set()
  for (let n = 0; n < starts.length; n++) {
    const cur = starts[n]
    const blockEnd = n + 1 < starts.length ? starts[n + 1].start : mapEnd
    let propIndent = -1
    for (let i = cur.start + 1; i < blockEnd; i++) {
      if (isIgnorable(lines[i])) continue
      const ind = leadingSpaces(lines[i])
      if (ind > childIndent) { propIndent = ind; break }
    }
    let apiKeyEnv = ''
    let displayName = ''
    if (propIndent >= 0) {
      for (let i = cur.start + 1; i < blockEnd; i++) {
        const ln = lines[i]
        if (isIgnorable(ln) || leadingSpaces(ln) !== propIndent) continue
        const kv = parseKeyValue(ln.trimStart())
        if (!kv) continue
        if (kv.key === 'apiKeyEnv') apiKeyEnv = scalarText(kv.rest)
        else if (kv.key === 'displayName') displayName = scalarText(kv.rest)
      }
    }
    if (!cur.id || seen.has(cur.id)) continue
    seen.add(cur.id)
    providers.push({ id: cur.id, label: displayName || cur.id, apiKeyEnv })
  }
  return providers
}

async function readProvidersFromProfile(profileDir) {
  try {
    const text = await fs.readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')
    return parseProvidersFromPatch(text)
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

/** Resolve which refs must stay local. Shared refs stay synced while any using provider is included. */
function excludedCredentialRefs(providers, excludeProviders = [], excludeRefs = []) {
  const ids = new Set(cleanNames(excludeProviders))
  const refs = new Set(cleanNames(excludeRefs))
  const list = Array.isArray(providers) ? providers.filter((p) => p && typeof p === 'object') : []
  const usedByIncluded = new Set()
  for (const p of list) {
    if (!ids.has(p.id) && typeof p.apiKeyEnv === 'string' && p.apiKeyEnv) usedByIncluded.add(p.apiKeyEnv)
  }
  for (const p of list) {
    if (ids.has(p.id) && typeof p.apiKeyEnv === 'string' && p.apiKeyEnv && !usedByIncluded.has(p.apiKeyEnv)) refs.add(p.apiKeyEnv)
  }
  return refs
}

/**
 * Export-side filter: drop excluded ref entries, keep records and every other
 * line untouched. With no exclusions the original text is returned byte-for-byte.
 */
function filterCredentialsText(text, excludedKeys) {
  const excluded = new Set(cleanNames(excludedKeys))
  if (excluded.size === 0) return text
  let a
  try { a = analyzeRefs(text) } catch (e) { throw err(bareMessage(e) + '。已停止保存，避免把未纳入同步的 Key 写入仓库') }
  if (!a.found || a.inlineEmpty) return text
  const removeLines = new Set()
  let kept = 0
  for (const entry of a.entries) {
    if (excluded.has(entry.key)) {
      for (let i = entry.start; i < entry.end; i++) removeLines.add(i)
    } else kept++
  }
  if (removeLines.size === 0) return text
  const out = a.lines.filter((_, i) => !removeLines.has(i))
  if (kept === 0) out[a.header] = 'refs: {}'
  return out.join(a.eol)
}

/**
 * Import-side merge: the cloud file is authoritative for records and for every
 * included/unbound ref. Local entries belonging to excluded refs are appended
 * from the live file, so a pull can neither erase nor overwrite local-only keys.
 */
function mergeCredentialFiles(cloudText, localText, excludedKeys) {
  const excluded = new Set(cleanNames(excludedKeys))
  if (excluded.size === 0) return cloudText
  let base
  try { base = filterCredentialsText(cloudText, [...excluded]) } catch (e) { throw err(bareMessage(e) + '。已停止导入凭据') }
  if (typeof localText !== 'string') return base
  let local
  try { local = analyzeRefs(localText) } catch (e) { throw err('无法解析本机 .credentials.yaml 的 refs，已停止导入以避免丢失未同步的 Key（' + bareMessage(e) + '）') }
  if (!local.found || local.inlineEmpty) return base
  const raw = []
  for (const entry of local.entries) {
    if (!excluded.has(entry.key)) continue
    raw.push(...local.lines.slice(entry.start, entry.end))
  }
  if (raw.length === 0) return base

  let target
  try { target = analyzeRefs(base) } catch (e) { throw err(bareMessage(e) + '。已停止导入，避免覆盖本地未同步的 Key') }
  const baseLines = target.lines.slice()
  const targetIndent = target.found && !target.inlineEmpty && target.childIndent >= 0 ? target.childIndent : 2
  const adjusted = raw.map((line) => {
    if (line.trim() === '') return ''
    const ind = leadingSpaces(line)
    if (ind < local.childIndent) throw err('本机 refs 的缩进异常，已停止导入以避免丢失未同步的 Key')
    return ' '.repeat(targetIndent) + line.slice(local.childIndent)
  })

  if (target.found) {
    let insertAt
    if (target.inlineEmpty) {
      baseLines[target.header] = 'refs:'
      insertAt = target.header + 1
    } else if (target.entries.length > 0) {
      insertAt = target.entries[target.entries.length - 1].end
    } else {
      insertAt = target.header + 1
    }
    baseLines.splice(insertAt, 0, ...adjusted)
    return baseLines.join(target.eol)
  }

  let pos = baseLines.length
  while (pos > 0 && baseLines[pos - 1].trim() === '') pos--
  const out = [...baseLines.slice(0, pos), 'refs:', ...adjusted, ...baseLines.slice(pos)].join('\n')
  return out.endsWith('\n') ? out : out + '\n'
}

/**
 * Read-only panel data: configured providers + API refs not bound to any of
 * them. Only names are exposed; credential values never enter the response.
 */
async function credentialScopeInfo(home, profileDir) {
  let providers = []
  try { providers = await readProvidersFromProfile(profileDir) } catch { providers = [] }
  let keys = []
  try {
    keys = credentialRefKeys(await fs.readFile(path.join(home, CREDENTIALS_FILE), 'utf8'))
  } catch { keys = [] }
  const used = new Set(providers.map((p) => p.apiKeyEnv).filter(Boolean))
  return {
    providers: providers.map((p) => ({ id: p.id, label: p.label, apiKeyEnv: p.apiKeyEnv })),
    otherRefs: keys.filter((k) => !used.has(k)),
  }
}

export {
  analyzeRefs,
  credentialRefKeys,
  credentialScopeInfo,
  excludedCredentialRefs,
  filterCredentialsText,
  mergeCredentialFiles,
  parseProvidersFromPatch,
  readProvidersFromProfile,
}
