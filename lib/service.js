/**
 * DSH Profile Sync — createSyncService: save / pull / conflict resolution / status bound to one activation.
 */

import { exportProfile } from './export.js'
import { git, localCommitsAreAutoSync, pushBranch, repoStatus } from './git.js'
import { importProfile } from './import.js'
import { DEFAULT_EXCLUDES } from './config.js'
import { legacyExtraExcludes, readSyncScope, scopeFlags, scopeItems, writeSyncScope } from './scope.js'
import { compareLiveToPayload } from './sync-check.js'
import { credentialScopeInfo } from './credentials.js'
import { resolvePaths } from './paths.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyStagedPayload, fingerprintLive, readCheckpoint, writeCheckpoint } from './incremental.js'

/** Summarise a git --numstat result: files touched and lines added/deleted. */
function numstat(stdout) {
  const out = { files: 0, addedLines: 0, deletedLines: 0 }
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const col = line.split('\t'); if (col.length < 3) continue
    out.files++; if (/^\d+$/.test(col[0])) out.addedLines += Number(col[0]); if (/^\d+$/.test(col[1])) out.deletedLines += Number(col[1])
  }
  return out
}

/**
 * Create the sync operations bound to one activation's configuration.
 * @param ctx - plugin context
 * @param config - resolved configuration
 * @returns the operation table shared by HTTP routes and tools
 */
function createSyncService(ctx, config, repoDir) {
  const profile = process.env.DSH_PROFILE || 'desktop'
  const branch = config.branch || 'main'
  // Exclusions are read fresh from sync-blacklist.json on every save/pull so
  // panel edits apply without a restart. The legacy YAML `extraExcludes` key is
  // only honoured while that shared file does not exist (see legacyExtraExcludes).
  // `remote` may be a configured URL, a user-provided override, or empty
  // (fall back to the repo's existing origin).
  let activeRemote = typeof config.remote === 'string' ? config.remote : ''

  // Mutating operations are exclusive. A save can take seconds while it
  // exports, commits and pushes; without this guard a concurrent conflict
  // resolution could reset the checkout under the in-flight push (incident
  // 2026-12-22: cloud resolve reverted the branch to the previous commit while
  // the new commit was already being pushed). Only the exported entry points
  // take the lock; internal helpers call doSave/doPull directly.
  let inFlight = ''
  async function withLock(label, fn) {
    if (inFlight) {
      return { ok: false, step: 'busy', busy: true, error: `另一个同步操作正在进行（${inFlight}），本次操作未执行，请等它完成后刷新状态再试。` }
    }
    inFlight = label
    try {
      return await fn()
    } finally {
      inFlight = ''
    }
  }

  /**
   * When a remote is configured, make sure the local origin matches it.
   * Runs on every save so a user who edited the remote in the UI is picked
   * up without a restart. No-op when they already agree or when no remote
   * is set (the repo's existing origin stands).
   */
  async function syncOrigin() {
    if (!activeRemote) return { ok: true }
    const current = await git(repoDir, ['remote', 'get-url', 'origin'])
    if (current.ok && current.stdout.trim() === activeRemote) return { ok: true }
    const setUrl = await git(repoDir, ['remote', 'set-url', 'origin', activeRemote])
    return setUrl
  }

  /** Point the repo's origin at a new URL. */
  async function setRemote(url) {
    if (typeof url !== 'string' || url.trim() === '') {
      return { ok: false, error: 'remote 不能为空（留空则沿用仓库现有 origin）' }
    }
    const status = await repoStatus(repoDir, branch)
    if (!status.initialised) {
      return { ok: false, error: `仓库不存在或不是 git 仓库：${repoDir}` }
    }
    const setUrl = await git(repoDir, ['remote', 'set-url', 'origin', url.trim()])
    if (!setUrl.ok) return { ok: false, error: setUrl.stderr.trim() || 'git remote set-url 失败' }
    activeRemote = url.trim()
    const now = await git(repoDir, ['remote', 'get-url', 'origin'])
    return { ok: true, remote: now.ok ? now.stdout.trim() : url.trim() }
  }

  async function invalidateStatusCache() {
    const now = new Date().toISOString()
    await writeCheckpoint(profile, repoDir, { head: '', fingerprint: 'stale:' + now, scopeKey: 'stale:' + now, same: false, changes: [], detail: [], reason: 'mutated', updatedAt: now }).catch(() => {})
  }

  /** Save: export the portable slice, commit, and push. */
  async function doSave(commitMessage) {
    const originCheck = await syncOrigin()
    if (!originCheck.ok) {
      return { ok: false, step: 'origin', error: originCheck.error || 'origin 更新失败' }
    }

    // Refuse BEFORE committing when the remote has moved ahead.
    //
    // The old order was commit-then-push. When the push was rejected (remote
    // already advanced, credentials expired, network down) the freshly created
    // commit stayed behind in the local checkout. The next pull then needed a
    // fast-forward, found two diverged branch tips, and stopped with
    // "历史分叉" — leaving the machine unable to sync at all until someone ran
    // git by hand. Checking first keeps a failed save a true no-op.
    const preFetch = await git(repoDir, ['fetch', 'origin', branch])
    if (!preFetch.ok) {
      // A failed fetch used to fall through to commit+push. If the cloud had
      // advanced meanwhile, that created a local-only commit and turned the
      // next pull into a manual conflict. Only the brand-new remote branch
      // case may proceed without a successful fetch: a reachable origin with
      // no branch of this name proves there is no remote commit to overwrite.
      const remoteRefs = await git(repoDir, ['ls-remote', 'origin', `refs/heads/${branch}`])
      const remoteBranchExists = remoteRefs.ok && remoteRefs.stdout.trim() !== ''
      if (!remoteRefs.ok || remoteBranchExists) {
        const detail = (preFetch.stderr || preFetch.stdout || remoteRefs.stderr || '').trim()
        return {
          ok: false,
          step: 'fetch',
          committed: false,
          error: '保存前无法确认云端状态，本次未提交任何更改。' + (detail ? ' ' + detail : '请检查网络、凭据或仓库地址后重试。'),
        }
      }
    }
    if (preFetch.ok) {
      const localHead = await git(repoDir, ['rev-parse', 'HEAD'])
      const remoteHead = await git(repoDir, ['rev-parse', `origin/${branch}`])
      if (localHead.ok && remoteHead.ok && localHead.stdout.trim() !== remoteHead.stdout.trim()) {
        // Remote is an ancestor of HEAD → we are merely ahead, push will work.
        const remoteIsAncestor = await git(repoDir, [
          'merge-base', '--is-ancestor', remoteHead.stdout.trim(), localHead.stdout.trim(),
        ])
        if (!remoteIsAncestor.ok) {
          return {
            ok: false,
            step: 'behind',
            conflict: true,
            resolvable: true,
            error: '云端已有其他机器的新提交，本次保存已中止，未产生新的本地提交。请在冲突卡片里选择保留本地配置还是云端配置。',
            hasLocalCommits: true,
          }
        }
      }
    }

    const scope = await readSyncScope(repoDir)
    const flags = scopeFlags(scope, config)
    const effectiveExcludes = [...DEFAULT_EXCLUDES, ...legacyExtraExcludes(scope, config), ...scope.excludePlugins]
    // Build a complete, validated export in a throw-away staging directory,
    // then copy only files whose bytes changed into the real payload. The
    // checkout is never wiped/reinitialised just to save a small edit.
    const beforeHead = (await git(repoDir, ['rev-parse', 'HEAD'])).stdout?.trim() || ''
    const stage = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-profile-sync-export-'))
    let exported; let applied
    try {
      exported = await exportProfile(stage, profile, effectiveExcludes, flags.credentials === true,
        scope.excludePatchRows, scope.linkOverrides ?? {},
        { plugins: flags.plugins, dshSettings: flags.dshSettings, excludePresets: scope.excludePresets,
          excludeCredentialProviders: scope.excludeCredentialProviders ?? [], excludeCredentialRefs: scope.excludeCredentialRefs ?? [] })
      applied = await applyStagedPayload(stage, repoDir)
    } finally {
      await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {})
    }

    const addRes = await git(repoDir, ['add', '-A'])
    if (!addRes.ok) return { ok: false, step: 'add', error: addRes.stderr.trim() || 'git add 失败' }

    const diff = await git(repoDir, ['status', '--porcelain'])
    if (diff.ok && diff.stdout.trim() === '') {
      return { ok: true, step: 'noop', message: '没有变化，无需提交', exported, delta: { scope: 'none', files: 0, written: [], deleted: [], addedLines: 0, deletedLines: 0 } }
    }

    const message = commitMessage || `sync: ${profile} @ ${new Date().toISOString()}`
    const commit = await git(repoDir, ['commit', '-m', message])
    if (!commit.ok) {
      return { ok: false, step: 'commit', error: commit.stderr.trim() || '提交失败' }
    }

    const afterHead = (await git(repoDir, ['rev-parse', 'HEAD'])).stdout?.trim() || ''
    const ns = beforeHead && afterHead ? numstat((await git(repoDir, ['diff', '--numstat', '--no-renames', beforeHead, afterHead, '--', 'payload'])).stdout) : { files: 0, addedLines: 0, deletedLines: 0 }
    const delta = { scope: 'saved', files: applied.written.length + applied.deleted.length, written: applied.written, deleted: applied.deleted, addedLines: ns.addedLines, deletedLines: ns.deletedLines }
    const push = await pushBranch(repoDir, `HEAD:${branch}`)
    if (!push.ok) {
      // Some git transports print ordinary progress on stderr and can even return
      // non-zero after the ref landed. Confirm the remote tip before calling it failed.
      const landed = await git(repoDir, ['ls-remote', 'origin', `refs/heads/${branch}`])
      const landedSha = landed.ok ? landed.stdout.trim().split(/\s+/)[0] : ''
      if (afterHead && landedSha === afterHead) {
        return { ok: true, step: 'pushed', message: `已保存并推送（增量更新 ${delta.files} 个文件；已确认远端收到提交）`, exported, delta }
      }
      return { ok: false, step: 'push', error: push.stderr.trim() || '推送失败', committed: true, delta }
    }

    return {
      ok: true,
      step: 'pushed',
      message: `已保存并推送（增量更新 ${delta.files} 个文件）`,
      exported,
      delta,
    }
  }

  /** Pull: fetch and fast-forward only. Never merge, never overwrite local work. */
  async function doPull() {
    const status = await repoStatus(repoDir, branch)
    if (!status.initialised) {
      return { ok: false, step: 'repo', error: `仓库不存在或不是 git 仓库：${repoDir}` }
    }

    const fetch = await git(repoDir, ['fetch', 'origin', branch])
    if (!fetch.ok) {
      return { ok: false, step: 'fetch', error: fetch.stderr.trim() || '拉取远端失败' }
    }

    if (status.dirty) {
      // Local edits exist: refuse before touching anything.
      return {
        ok: false,
        step: 'dirty',
        conflict: true,
        resolvable: true,
        error: '本地仓库有未提交改动，为避免覆盖已停止同步。请先处理或备份后再试。',
        changes: status.changes,
      }
    }

    const local = await git(repoDir, ['rev-parse', 'HEAD'])
    const remote = await git(repoDir, ['rev-parse', `origin/${branch}`])
    const upToDate = local.ok && remote.ok && local.stdout.trim() === remote.stdout.trim()

    // Pull must always be able to RESTORE the local profile, not only move the
    // checkout forward. Returning early when HEAD already equals origin/main
    // used to skip importProfile entirely, so a profile that drifted from the
    // repository (deleted dependency rows, hand-edited YAML, a damaged
    // cordis.patch.yml) could never be repaired by pulling — the button
    // reported "已是最新" while the local files stayed wrong.
    //
    // So the fast-forward is now only a precondition check: when it is needed
    // and cannot be done, that is still a conflict. When it is not needed, the
    // import goes ahead regardless.
    if (!upToDate) {
      // Fast-forward only: a non-ff means histories diverged, which is a
      // conflict the user must settle, so stop instead of merging.
      const ff = await git(repoDir, ['merge', '--ff-only', `origin/${branch}`])
      if (!ff.ok) {
        // One recoverable case: every local commit is an auto-generated sync
        // commit. Those carry no hand-written content — the payload is rebuilt
        // by the next export — so a machine that once failed to push (and was
        // left with a stray commit) can repair itself instead of importing
        // nothing forever. A single non-sync commit still stops the pull.
        const onlyAutoCommits = await localCommitsAreAutoSync(repoDir, `origin/${branch}`)
        if (onlyAutoCommits) {
          const reset = await git(repoDir, ['reset', '--hard', `origin/${branch}`])
          if (!reset.ok) {
            return {
              ok: false,
              step: 'conflict',
              conflict: true,
              resolvable: true,
              error: '本地与远端历史分叉，自动修复失败，已停止。请手动处理后重试。',
              detail: reset.stderr.trim(),
            }
          }
          const applied = await applyPayload()
          return {
            ok: true,
            step: 'applied',
            message: '本地只有自动同步提交，已丢弃并重置到远端，随后重写本机配置',
            selfHealed: true,
            upToDate: false,
            imported: applied,
          }
        }
        return {
          ok: false,
          step: 'conflict',
          conflict: true,
          resolvable: true,
          error: '本地与远端历史分叉，无法快进合并，已停止以避免覆盖。请手动处理后重试。',
          detail: ff.stderr.trim(),
        }
      }
    }


    // Judge alignment AFTER the merge: reporting the pre-merge comparison made a
    // pull that had just caught up still say "已从仓库同步到本机", so a repo that
    // was in fact current never confirmed it.
    const localAfter = await git(repoDir, ['rev-parse', 'HEAD'])
    const remoteAfter = await git(repoDir, ['rev-parse', `origin/${branch}`])
    const localSha = localAfter.ok ? localAfter.stdout.trim() : ''
    const remoteSha = remoteAfter.ok ? remoteAfter.stdout.trim() : ''
    const aligned = localSha !== '' && localSha === remoteSha
    const ahead = aligned ? 0 : (await git(repoDir, ['rev-list', '--count', `origin/${branch}..HEAD`])).stdout?.trim() || '?'
    const behind = aligned ? 0 : (await git(repoDir, ['rev-list', '--count', `HEAD..origin/${branch}`])).stdout?.trim() || '?'

    // Already aligned at the git level: only rewrite the live profile when it
    // actually differs from the payload. An identical profile is a true no-op
    // (don't back up and rewrite every unchanged file on every pull/startup).
    if (aligned) {
      const scopeNow = await readSyncScope(repoDir)
      const cmp = await compareLiveToPayload(repoDir, profile, scopeNow, config)
      if (cmp.same === true) {
        return {
          ok: true,
          step: 'in-sync',
          message: `本机配置与云端已一致（${localSha.slice(0, 7)}），无需重复同步`,
          upToDate: true,
          localSha,
          remoteSha,
          imported: null,
          delta: { scope: 'none', files: 0, written: [], deleted: [] },
        }
      }
    }

    const applied = await applyPayload()
    const changedFiles = Array.isArray(applied?.changed) ? applied.changed : []
    const delta = { scope: changedFiles.length ? 'applied' : 'none', files: changedFiles.length, written: changedFiles, deleted: applied?.deleted || [] }
    const extent = changedFiles.length ? `增量应用 ${changedFiles.length} 项变更` : '没有文件需要改写'
    return {
      ok: true,
      step: 'applied',
      message: ((applied && applied.refreshedInstalls && applied.refreshedInstalls.length > 0)
        ? `已刷新 ${applied.refreshedInstalls.length} 个已安装插件副本，重启 DSH 后生效。`
        : '') + (aligned
          ? `仓库已是最新（${localSha.slice(0, 7)}），${extent}`
          : `已从仓库同步到本机（本机 ${localSha.slice(0, 7)}，仓库 ${remoteSha.slice(0, 7)}，领先 ${ahead} / 落后 ${behind}），${extent}`),
      upToDate: aligned,
      localSha,
      remoteSha,
      imported: applied,
      delta,
    }
  }

  /**
   * Import the payload using the current shared scope flags. Read fresh so a
   * checkbox changed in the panel applies to the very next pull.
   */
  async function applyPayload() {
    const scope = await readSyncScope(repoDir)
    const flags = scopeFlags(scope, config)
    return importProfile(repoDir, profile, flags.credentials === true, {
      plugins: flags.plugins,
      dshSettings: flags.dshSettings,
      excludePresets: scope.excludePresets,
      excludeCredentialProviders: scope.excludeCredentialProviders ?? [],
      excludeCredentialRefs: scope.excludeCredentialRefs ?? [],
    })
  }

  /**
   * Settle a divergence explicitly — the two buttons on the conflict card.
   *   local — the cloud is rewritten from THIS machine's live profile (export,
   *           commit, push as a normal child commit; no force-push).
   *   cloud — this machine's live profile is rewritten from the cloud payload.
   * Both directions fetch first and reset the checkout onto origin/<branch>, so
   * neither relies on merging diverged histories.
   */
  async function doResolveConflict(choice) {
    if (choice !== 'local' && choice !== 'cloud') {
      return { ok: false, error: 'choice 必须是 local 或 cloud' }
    }
    const originCheck = await syncOrigin()
    if (!originCheck.ok) return { ok: false, step: 'origin', error: originCheck.error || 'origin 更新失败' }
    const status = await repoStatus(repoDir, branch)
    if (!status.initialised) return { ok: false, step: 'repo', error: `仓库不存在或不是 git 仓库：${repoDir}` }

    const fetch = await git(repoDir, ['fetch', 'origin', branch])
    if (!fetch.ok) return { ok: false, step: 'fetch', error: fetch.stderr.trim() || '拉取远端失败' }

    const remoteRef = `origin/${branch}`

    if (choice === 'cloud') {
      // Throw away local checkout state (its payload is generated from the
      // profile on the next save) and take the cloud payload as the base.
      const reset = await git(repoDir, ['reset', '--hard', remoteRef])
      if (!reset.ok) return { ok: false, step: 'reset', error: reset.stderr.trim() || '无法重置到云端配置' }
      const applied = await applyPayload()
      return {
        ok: true,
        step: 'resolved-cloud',
        resolved: 'cloud',
        message: '已用云端配置覆盖本机配置' + (applied?.backup ? '（本机原配置已备份）' : ''),
        imported: applied,
      }
    }

    // local wins: the shared scope file the user just edited on this machine
    // must survive the reset, otherwise the reset would revert their checkboxes
    // to the remote copy before the export reads them.
    const localScope = await readSyncScope(repoDir)
    const ancestor = await git(repoDir, ['merge-base', '--is-ancestor', remoteRef, 'HEAD'])
    if (!ancestor.ok) {
      const reset = await git(repoDir, ['reset', '--hard', remoteRef])
      if (!reset.ok) return { ok: false, step: 'reset', error: reset.stderr.trim() || '无法重置到云端基线' }
      await writeSyncScope(repoDir, localScope)
    }
    const saved = await doSave(`sync: ${profile} @ ${new Date().toISOString()} (local wins)`)
    if (!saved.ok) return { ...saved, resolved: 'local' }
    return { ...saved, resolved: 'local', message: saved.message || '已用本地配置覆盖云端' }
  }

  /** Status/update check. `refresh: true` is the explicit manual button: bypass the local comparison cache and re-check now. */
  async function status(options = {}) {
    const forceRefresh = options.refresh === true
    const repo = await repoStatus(repoDir, branch)
    // Refresh origin so "behind" reflects what is actually in the cloud right
    // now, not a stale tracking ref from the last manual fetch. Best-effort and
    // bounded: offline status still returns, but cannot claim already-in-sync.
    let ahead = 0
    let behind = 0
    let shortSha = ''
    let fullSha = ''
    let countsOk = false
    let remoteChecked = false
    if (repo.initialised) {
      const shortRes = await git(repoDir, ['rev-parse', '--short', 'HEAD'])
      if (shortRes.ok) shortSha = shortRes.stdout.trim()
      const fullRes = await git(repoDir, ['rev-parse', 'HEAD'])
      if (fullRes.ok) fullSha = fullRes.stdout.trim()
      if (!inFlight) {
        const fetched = await git(repoDir, ['fetch', 'origin', branch], { timeout: 8000 })
        remoteChecked = fetched.ok
      }
      const counts = await git(repoDir, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`])
      if (counts.ok) {
        const parts = counts.stdout.trim().split(/\s+/).map((x) => Number.parseInt(x, 10) || 0)
        ahead = parts[0] || 0
        behind = parts[1] || 0
        countsOk = true
      }
    }
    const scope = await readSyncScope(repoDir)
    // Names only (provider ids/labels/apiKeyEnv and unbound ref keys), never
    // credential values. Reading this is best-effort: status must still work
    // when the credential file is absent or unreadable.
    let credentialProviders = []
    let credentialOtherRefs = []
    try {
      const paths = resolvePaths(profile)
      const info = await credentialScopeInfo(paths.home, paths.profileDir)
      credentialProviders = info.providers
      credentialOtherRefs = info.otherRefs
    } catch { /* names are optional panel metadata */ }
    // Is the LIVE profile already identical to what this machine would publish,
    // with a clean checkout that matches the freshly fetched cloud tip? Only
    // then may the UI lock both sync buttons as already in sync.
    let sync
    let incremental = { mode: 'none', reused: false, baseline: false }
    let deltaDetail = []
    if (!repo.initialised) {
      sync = { state: 'uninitialised', inSync: false, local: null, changes: [], remoteChecked }
    } else if (!remoteChecked) {
      sync = { state: 'unknown', inSync: false, local: null, changes: [], remoteChecked, reason: 'cloud-unreachable' }
    } else if (!countsOk) {
      sync = { state: 'unknown', inSync: false, local: null, changes: [], remoteChecked, reason: 'no-branch-counts' }
    } else if (repo.dirty) {
      sync = { state: 'repo-dirty', inSync: false, local: null, changes: [], remoteChecked }
    } else if (ahead > 0 && behind > 0) {
      sync = { state: 'diverged', inSync: false, local: null, changes: [], remoteChecked }
    } else if (ahead > 0) {
      sync = { state: 'ahead', inSync: false, local: null, changes: [], remoteChecked }
    } else if (behind > 0) {
      sync = { state: 'behind', inSync: false, local: null, changes: [], remoteChecked }
    } else {
      // Incremental status check: while the live-source fingerprint and repo
      // HEAD are unchanged since the previous comparison, reuse that result.
      // Only a real change pays for a fresh export-and-compare. The checkpoint
      // lives under DSH_HOME and survives DSH restarts, so only the genuine
      // first connection is a full baseline.
      const flagsNow = scopeFlags(scope, config)
      const fp = await fingerprintLive(profile, {
        excludes: [...DEFAULT_EXCLUDES, ...legacyExtraExcludes(scope, config), ...scope.excludePlugins],
        excludePatchRows: scope.excludePatchRows || [], plugins: flagsNow.plugins, dshSettings: flagsNow.dshSettings,
        excludePresets: scope.excludePresets || [], syncCredentials: flagsNow.credentials === true,
        excludeCredentialProviders: scope.excludeCredentialProviders ?? [], excludeCredentialRefs: scope.excludeCredentialRefs ?? [],
        linkOverrides: scope.linkOverrides ?? {},
      })
      const saved = await readCheckpoint(profile, repoDir)
      const reusable = Boolean(!forceRefresh && fp && saved && saved.head === fullSha && saved.fingerprint === fp.fingerprint && saved.scopeKey === fp.scopeKey && typeof saved.same === 'boolean')
      let cmp
      if (reusable) {
        cmp = { same: saved.same, changes: saved.changes || [], detail: saved.detail || [], reason: saved.reason || undefined }
        incremental = { mode: 'incremental', reused: true, baseline: false, reason: 'cache-hit', updatedAt: saved.updatedAt }
      } else {
        cmp = await compareLiveToPayload(repoDir, profile, scope, config)
        const why = forceRefresh ? 'manual' : !saved ? 'first-baseline' : !fp ? 'full-only' : saved.head !== fullSha ? 'repo-updated' : (saved.fingerprint !== fp.fingerprint || saved.scopeKey !== fp.scopeKey) ? 'source-changed' : 'cache-unavailable'
        incremental = { mode: 'full', reused: false, baseline: !saved, reason: why, updatedAt: new Date().toISOString() }
        if (fp && typeof cmp.same === 'boolean') {
          await writeCheckpoint(profile, repoDir, { head: fullSha, ...fp, same: cmp.same, changes: cmp.changes || [], detail: cmp.detail || [], reason: cmp.reason || '', updatedAt: incremental.updatedAt }).catch(() => {})
        }
      }
      if (cmp.same === true) {
        sync = { state: 'in-sync', inSync: true, local: 'same', changes: [], remoteChecked }
      } else if (cmp.same === false) {
        sync = { state: 'local-changed', inSync: false, local: 'different', changes: cmp.changes, remoteChecked }
        deltaDetail = cmp.detail || []
      } else {
        sync = { state: 'unknown', inSync: false, local: 'unknown', changes: [], remoteChecked, reason: cmp.reason || cmp.error || 'compare-failed' }
      }
    }
    // Update extent: exact files/commits/lines, never a destructive "level".
    let update = { scope: 'none', files: 0, commits: 0, addedLines: 0, deletedLines: 0, kinds: { added: 0, modified: 0, removed: 0 } }
    if (repo.initialised && remoteChecked) {
      if (sync.state === 'local-changed') {
        update = { ...update, scope: 'local', files: deltaDetail.length }
        for (const d of deltaDetail) { if (d.kind === 'local-only') update.kinds.added++; else if (d.kind === 'repo-only') update.kinds.removed++; else update.kinds.modified++ }
      } else if (ahead > 0 && behind === 0 && !repo.dirty) {
        const ns = numstat((await git(repoDir, ['diff', '--numstat', '--no-renames', `origin/${branch}`, 'HEAD', '--', 'payload'])).stdout)
        update = { ...update, scope: 'commits', files: ns.files, commits: ahead, addedLines: ns.addedLines, deletedLines: ns.deletedLines }
      } else if (behind > 0) {
        const ns = numstat((await git(repoDir, ['diff', '--numstat', '--no-renames', 'HEAD', `origin/${branch}`, '--', 'payload'])).stdout)
        update = { ...update, scope: ahead > 0 ? 'both' : 'cloud', files: ns.files, commits: behind + ahead, addedLines: ns.addedLines, deletedLines: ns.deletedLines }
      }
    }
    return {
      ok: true,
      profile,
      repoDir,
      branch,
      configured: Boolean(repo.remote || config.remote),
      activeRemote,
      repo: { ...repo, ahead, behind, diverged: ahead > 0 && behind > 0, shortSha },
      sync,
      incremental,
      update,
      scopeItems: scopeItems(scope, config),
      credentialProviders,
      credentialOtherRefs,
    }
  }

  // Public API: everything that can change the repo or the live profile waits
  // for exclusive access. resolveConflict('local') calls doSave internally so
  // it does not deadlock against its own lock.
  async function save(commitMessage) {
    const result = await withLock('保存到仓库', () => doSave(commitMessage))
    if (result?.ok) await invalidateStatusCache()
    return result
  }
  async function pull() {
    const result = await withLock('从仓库拉取', () => doPull())
    if (result?.ok) await invalidateStatusCache()
    return result
  }
  function resolveConflict(choice) { return withLock('处理冲突', () => doResolveConflict(choice)) }

  return { save, pull, resolveConflict, status, setRemote, get activeRemote() { return activeRemote }, repoDir, branch }
}

// ──────────────────────────────────────────────────────────────── activation ──

export { createSyncService }