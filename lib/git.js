/**
 * DSH Profile Sync — Git process helper, UTF-8 safety checks, and repository status.
 *
 * Public edition: files are read as plain UTF-8 bytes. No executable is spawned
 * to inspect or transform profile files, and git runs with its normal behaviour.
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: err === null,
        code: err === null ? 0 : (typeof err.code === 'number' ? err.code : 1),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      })
    })
  })
}

async function git(repoDir, args, opts = {}) {
  return run('git', ['-C', repoDir, ...args], opts)
}

/** Push the current sync commit, for example HEAD:main. Caller handles errors. */
async function pushBranch(repoDir, refspec) {
  return git(repoDir, ['push', 'origin', refspec])
}

/**
 * Validate that bytes are clean UTF-8 text before they are exported or imported.
 * This is deliberately a read-only validation: invalid input is rejected, never repaired.
 *
 * @param raw - bytes or string read from a profile or payload file
 * @param label - relative file name used in error messages
 * @returns the decoded UTF-8 text; throws when the input is binary, damaged or UTF-16
 */
function assertPlainText(raw, label) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')

  const nul = buf.indexOf(0)
  if (nul !== -1) {
    throw new Error(`${label} 含 NUL 字节（偏移 ${nul}），看起来是二进制或损坏的文本，拒绝处理。`)
  }

  // U+FFFD density: a few can be legitimate, a flood means a lossy decode.
  const text = buf.toString('utf8')
  const replacements = (text.match(/\uFFFD/g) ?? []).length
  if (replacements > 0 && replacements / Math.max(text.length, 1) > 0.01) {
    throw new Error(
      `${label} 有 ${replacements} 个 U+FFFD 替换字符（占 ${(replacements / text.length * 100).toFixed(1)}%），`
      + '说明内容没有按 UTF-8 正确解码，拒绝处理。',
    )
  }

  // UTF-16LE ASCII text has alternating NUL bytes and is caught above; also
  // reject the characteristic NUL-free pattern before it reaches YAML.
  if (buf.length >= 4 && buf[1] === 0 && buf[3] === 0 && buf[0] >= 0x20 && buf[0] < 0x7f) {
    throw new Error(`${label} 看起来是 UTF-16 编码的文本，本插件只接受 UTF-8。`)
  }

  return text
}

/** Extensions treated as text when validating copied `_linked` package trees. */
const LINKED_TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx',
  '.json', '.yml', '.yaml', '.md', '.txt', '.ps1', '.py',
  '.toml', '.ini', '.cfg', '.svg', '.css', '.html',
])

/** Files above this size are usually build artefacts; skip rather than stall. */
const LINKED_TEXT_MAX = 2 * 1024 * 1024

/**
 * Walk a file or directory and verify every text-like file is clean UTF-8.
 * Binary extensions (png/tgz/woff) are expected to be opaque and are not decoded.
 * Validation never modifies the file; the first invalid file throws.
 *
 * @param target - absolute path to a file or directory
 * @param label - path fragment used in error messages
 * @returns nothing; throws on the first invalid file found
 */
async function assertTreePlain(target, label) {
  let st
  try {
    st = await fs.stat(target)
  } catch {
    return
  }

  if (st.isFile()) {
    if (!LINKED_TEXT_EXT.has(path.extname(target).toLowerCase())) return
    if (st.size > LINKED_TEXT_MAX) return
    assertPlainText(await fs.readFile(target), label)
    return
  }

  for (const entry of await fs.readdir(target)) {
    if (entry === 'node_modules') continue
    await assertTreePlain(path.join(target, entry), `${label}/${entry}`)
  }
}

/** Are all commits in `origin/<branch>..HEAD` auto-generated sync commits? */
async function localCommitsAreAutoSync(repoDir, remoteRef) {
  const list = await git(repoDir, ['log', '--format=%s', `${remoteRef}..HEAD`])
  if (!list.ok) return false
  const subjects = list.stdout.split(/\r?\n/).filter((s) => s.trim() !== '')
  if (subjects.length === 0) return false
  return subjects.every((s) => /^sync:\s/.test(s.trim()))
}

async function detectExecutable(candidates) {
  for (const c of candidates) {
    if (!c) continue
    try {
      const st = await fs.stat(c)
      if (st.isFile()) return c
    } catch { /* next */ }
  }
  return ''
}

/** Report the repository state used by the panel. Read-only. */
async function repoStatus(repoDir, branch) {
  const exists = await fs.stat(repoDir).then(() => true).catch(() => false)
  if (!exists) return { repoDir, initialised: false, dirty: false, changes: [], remote: '', behind: 0, ahead: 0, lastCommit: '' }

  const inside = await git(repoDir, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { repoDir, initialised: false, dirty: false, changes: [], remote: '', behind: 0, ahead: 0, lastCommit: '' }

  const status = await git(repoDir, ['status', '--porcelain'])
  const changes = status.ok
    ? status.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.trim())
    : []

  const remoteRes = await git(repoDir, ['remote', 'get-url', 'origin'])
  const logRes = await git(repoDir, ['log', '-1', '--pretty=%s|%an|%ar'])

  return {
    repoDir,
    initialised: true,
    dirty: changes.length > 0,
    changes: changes.slice(0, 50),
    changeCount: changes.length,
    remote: remoteRes.ok ? remoteRes.stdout.trim() : '',
    branch,
    lastCommit: logRes.ok ? logRes.stdout.trim() : '',
  }
}

// ───────────────────────────────────────────────────────────────── handlers ──

export { run, git, pushBranch, assertPlainText, LINKED_TEXT_EXT, LINKED_TEXT_MAX, assertTreePlain, localCommitsAreAutoSync, detectExecutable, repoStatus }
