/**
 * DSH Profile Sync — Client half.
 *
 * Registers a global sidebar entry (sidebar.panellist) and its main panel
 * (main keyed by the same PANEL_ID), replacing the old Settings > General row.
 * The panel is a small Apple-style page: repo status + Save/Pull, conflict
 * resolution (local vs cloud), a registry-driven sync-scope list, and a
 * dynamically detected local-plugin list. All data comes from the Host routes;
 * nothing about the machine or its plugins is hard-coded here.
 */

window.__ModuleLoader__.load({
  id: 'dsh-profile-sync-open',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const BASE = '/plugins/dsh-profile-sync-open'
    const PANEL_ID = 'profile-sync-open'
    const SLOT_ORDER = 60
    const STYLE_ID = 'dsh-profile-sync-open-style'

    const COPY = {
      title: '配置同步',
      description: '在私有仓库与这台机器之间同步插件、设置与人格。会话与记忆始终留在本机。',
      save: '保存到仓库',
      saving: '保存中…',
      pull: '从仓库拉取',
      pulling: '拉取中…',
      editRemote: '修改同步仓库',
      cancel: '取消',
      noRepo: '仓库尚未初始化，请先在配置里填写 repoDir 与 remote。',
      branch: '分支',
      remote: '远端',
      clean: '工作区干净',
      changes: '未提交改动',
      lastCommit: '最近提交',
      loading: '正在读取状态…',
      unreachable: '无法连接同步服务：',
      synced: '已同步',
      syncedHint: '本机配置与云端完全一致，已禁用重复同步。',
      localChanged: '本机有尚未保存到仓库的更改',
      localChanges: '待保存改动',
      cloudAhead: '云端有更新，可点「从仓库拉取」获取',
      localAhead: '本机有尚未推送到云端的提交',
      unknownState: '暂时无法确认是否已同步',
      conflictTitle: '检测到配置冲突',
      conflictDesc: '本地与云端都改过配置，选择要保留的一方。',
      conflictDirty: '本地有尚未提交到仓库的改动，选择要保留的一方。',
      conflictGeneric: '本地与云端存在分歧，选择要保留的一方。',
      conflictBehind: '云端已有其他机器的新提交，这次保存已中止。选择要保留的一方。',
      conflictStatus: '检测到冲突，请先选择要保留的一方',
      localChoice: '用本地配置',
      cloudChoice: '用云端配置',
      localHint: '将用这台机器的当前配置覆盖云端仓库（作为一次正常提交推送，不改写历史）。',
      cloudHint: '将用云端仓库的配置覆盖这台机器；旧配置会先自动备份。',
      confirm: '确认并继续',
      resolving: '处理中…',
      scopeTitle: '同步范围',
      scopeHint: '勾选 = 纳入同步',
      scopeEmpty: '正在读取同步范围…',
      credScopeTitle: 'API 供应商同步范围',
      credScopeHint: '勾选 = 纳入同步；不勾的供应商 Key 仅留本机',
      credScopeEmpty: '未在本机 cordis.patch.yml 的 llm-pi-ai 中找到 API 供应商。',
      credOtherTitle: '其他 API Key',
      credOtherHint: '未关联到供应商的 Key，勾选 = 纳入同步',
      credOtherEmpty: '没有未关联到供应商的 API Key。',
      credRetainHint: '账号令牌、登录会话等其他凭据仍随「凭据」总开关同步。',
      pluginTitle: '插件同步范围',
      pluginHint: '勾选 = 纳入同步（不勾则仅留本机）',
      pluginsLoading: '正在检测本机插件…',
      noPlugins: '没有检测到本地插件。',
      advanced: '编辑原始排除清单（高级）',
      advancedHide: '收起原始排除清单',
      advancedHint: '直接编辑 sync-blacklist.json。excludePlugins = 不同步的插件；excludePatchRows = 不随 cordis.patch.yml 同步的顶层段；excludePresets = 不同步的 ~/.dsh/.agent-presets 预设目录；excludeCredentialProviders = 不同步其 API Key 的供应商 id；excludeCredentialRefs = 不同步的未关联 API Key 变量名；linkOverrides = 本地链接包的源目录。JSON 格式。',
      saveAdvanced: '保存清单',
      savingAdvanced: '保存中…',
      advancedSaved: '排除清单已保存，下次保存或拉取时生效。',
      remoteHint: '远端仓库地址（origin）。留空则沿用当前 origin；填了会立即生效，下次「保存」自动用新地址推送。',
      applyRemote: '应用',
      applying: '应用中…',
      remoteApplied: '远端仓库已更新',
      remoteNeverWarn: '把远端地址填上再应用吧。',
      refresh: '刷新状态',
      refreshing: '刷新中…',
      refreshDone: '页面状态已刷新（已重新核对，不修改配置）。',
      incremental: '增量检查：沿用本机基线，仅核对变化',
      firstBaseline: '首次连接：已建立完整基线',
      manualChecked: '手动刷新：已重新核对状态',
      refreshed: '已核对变化并刷新增量基线',
      localExtent: '待保存范围',
      updateExtent: '可增量更新',
      foot: '首次连接建立完整基线；之后只核对变化、只写入有变化的文件。同步范围保存在仓库的 sync-blacklist.json 中，所有同步此仓库的机器共享。',
    }

    const CSS = ".dps-root{box-sizing:border-box;height:100%;overflow-y:auto;background:#f5f5f7;color:#1d1d1f;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.47;-webkit-font-smoothing:antialiased;color-scheme:light}\n.dps-root *{box-sizing:border-box}\n.dps-wrap{width:100%;max-width:720px;margin:0 auto;padding:46px 40px 80px}\n.dps-h1{font-size:30px;font-weight:650;letter-spacing:-.02em;margin:0 0 4px;color:#1d1d1f}\n.dps-sub{color:#6e6e73;font-size:14px;margin:0 0 30px}\n.dps-card{background:#fff;border-radius:16px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 28px rgba(0,0,0,.06);margin-bottom:20px;overflow:hidden}\n.dps-sec{padding:20px 22px;border-bottom:1px solid rgba(60,60,67,.12)}\n.dps-sec:last-child{border-bottom:none}\n.dps-sec-h{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}\n.dps-sec-t{font-size:13px;font-weight:600;color:#6e6e73;letter-spacing:.01em}\n.dps-hint{font-size:12px;color:#6e6e73}\n.dps-status{display:flex;align-items:flex-start;gap:14px}\n.dps-dot{width:10px;height:10px;border-radius:50%;background:#1d8a4b;margin-top:5px;flex:none;box-shadow:0 0 0 4px rgba(29,138,75,.12)}\n.dps-dot.off{background:#b26a00;box-shadow:0 0 0 4px rgba(178,106,0,.12)}\n.dps-status-line{font-size:15px;font-weight:560;margin-bottom:3px}\n.dps-meta{color:#6e6e73;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 16px}\n.dps-meta code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#1d1d1f;word-break:break-all}\n.dps-actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}\n.dps-btn{font:inherit;cursor:pointer;border:none;border-radius:10px;padding:10px 18px;font-weight:560;font-size:14px;transition:background .18s,transform .1s,opacity .18s;line-height:1.35}\n.dps-btn:active{transform:scale(.98)}\n.dps-btn:focus-visible{outline:3px solid rgba(0,113,227,.35);outline-offset:2px}\n.dps-btn:disabled{cursor:not-allowed;opacity:.5}\n.dps-btn-primary{background:#0071e3;color:#fff}\n.dps-btn-primary:hover:not(:disabled){background:#0077ed}\n.dps-btn-secondary{background:#e8e8ed;color:#1d1d1f}\n.dps-btn-secondary:hover:not(:disabled){background:#dcdce1}\n.dps-btn-tertiary{background:transparent;color:#0071e3;padding:10px 12px}\n.dps-btn-tertiary:hover:not(:disabled){background:rgba(0,113,227,.08)}\n.dps-list{border-top:1px solid rgba(60,60,67,.12)}\n.dps-row{display:flex;align-items:center;gap:12px;padding:11px 20px;border-bottom:1px solid rgba(60,60,67,.12);min-height:44px;cursor:pointer}\n.dps-row:last-child{border-bottom:none}\n.dps-row:hover{background:#fafafc}\n.dps-name{flex:1;min-width:0}\n.dps-name b{display:block;font-weight:560;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.dps-name small{display:block;color:#6e6e73;font-size:12px;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.dps-cb{appearance:none;-webkit-appearance:none;width:20px;height:20px;flex:none;border-radius:6px;border:1.5px solid #c7c7cc;background:#fff;position:relative;cursor:pointer;transition:background .15s,border-color .15s;margin:0}\n.dps-cb:checked{background:#0071e3;border-color:#0071e3}\n.dps-cb:checked::after{content:'';position:absolute;left:6px;top:2.5px;width:5px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}\n.dps-cb:focus-visible{outline:3px solid rgba(0,113,227,.35);outline-offset:2px}\n.dps-cb:disabled{cursor:not-allowed;opacity:.55}\n.dps-seg{display:inline-flex;background:#e8e8ed;border-radius:9px;padding:2px;flex:none}\n.dps-segbtn{padding:7px 16px;border-radius:7px;background:transparent;color:#1d1d1f;font-size:13px;font-weight:560;border:none;cursor:pointer;font-family:inherit}\n.dps-segbtn.on{background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.12)}\n.dps-segbtn:disabled{cursor:not-allowed;opacity:.6}\n.dps-banner{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}\n.dps-banner-t{font-size:14px;font-weight:560}\n.dps-banner-d{font-size:12.5px;color:#6e6e73;margin-top:2px}\n.dps-confirm{margin-top:14px;padding-top:14px;border-top:1px solid rgba(60,60,67,.12)}\n.dps-foot{text-align:center;color:#6e6e73;font-size:11.5px;margin-top:26px}\n.dps-notice{font-size:12.5px;line-height:1.55;padding:10px 12px;border-radius:10px;white-space:pre-wrap;word-break:break-word;background:rgba(60,60,67,.06);color:#1d1d1f;margin-top:12px}\n.dps-notice.dps-ok{background:rgba(29,138,75,.09);color:#155c34}\n.dps-notice.dps-bad{background:rgba(209,47,47,.08);color:#a32626}\n.dps-sub-line{margin-top:2px}\n.dps-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}\n.dps-input{appearance:none;font-size:13px;line-height:20px;padding:9px 12px;border-radius:10px;border:1px solid rgba(60,60,67,.2);background:#fff;color:#1d1d1f;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;flex:1;min-width:0;width:100%}\n.dps-input:focus-visible,.dps-textarea:focus-visible{outline:3px solid rgba(0,113,227,.35);outline-offset:1px}\n.dps-textarea{appearance:none;width:100%;min-height:180px;resize:vertical;font-size:12px;line-height:1.5;padding:10px 12px;border-radius:10px;border:1px solid rgba(60,60,67,.2);background:#fff;color:#1d1d1f;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;tab-size:2}\n.dps-remote{display:flex;flex-direction:column;gap:8px;margin-top:4px}\n.dps-empty{padding:16px 20px;font-size:12.5px;color:#6e6e73}\n.dps-adv{padding:14px 20px 16px;border-top:1px solid rgba(60,60,67,.12)}\n.dps-linkbtn{background:transparent;border:none;color:#0071e3;font:inherit;font-size:12.5px;cursor:pointer;padding:2px 0}\n.dps-linkbtn:hover:not(:disabled){text-decoration:underline}\n.dps-linkbtn:disabled{opacity:.5;cursor:not-allowed}\n.dps-advbox{display:flex;flex-direction:column;gap:8px;margin-top:10px}\n@media (max-width:640px){.dps-wrap{padding:28px 18px 60px}.dps-h1{font-size:26px}}\n.dps-cred{margin:0 20px 18px;padding:14px 16px 10px;border:1px solid rgba(60,60,67,.12);border-radius:12px;background:#f8f8fa}\n.dps-cred-h{display:flex;align-items:baseline;justify-content:space-between;gap:10px 14px;flex-wrap:wrap;margin-bottom:4px}\n.dps-cred-t{font-size:12.5px;font-weight:600;color:#1d1d1f;letter-spacing:.01em}\n.dps-cred-sub{margin-top:12px;padding-top:10px;border-top:1px solid rgba(60,60,67,.1)}\n.dps-cred .dps-list{border-top:none}\n.dps-cred .dps-row{padding:8px 2px;min-height:36px;border-bottom:1px solid rgba(60,60,67,.08)}\n.dps-cred .dps-row:last-child{border-bottom:none}\n.dps-cred .dps-name b{font-size:13px;font-weight:560}\n.dps-cred-note{font-size:11.5px;color:#6e6e73;line-height:1.55;margin:8px 2px 2px}"

    const STYLES = {
      noticeOk: 'dps-notice dps-ok',
      noticeBad: 'dps-notice dps-bad',
      notice: 'dps-notice',
      hint: 'dps-hint',
      code: 'dps-mono',
    }

    /** Insert the panel stylesheet once (idempotent; keeps the latest text on HMR). */
    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        document.head.appendChild(el)
      }
      if (el.textContent !== CSS) el.textContent = CSS
    }

    /** Call one Host route and always resolve to a result object. */
    async function call(path, init) {
      try {
        const res = await fetch(BASE + path, {
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          ...init,
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok && body.ok !== false) {
          return { ok: false, error: body.error || 'HTTP ' + res.status }
        }
        return body
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    /** Short, credential-free display form of a remote URL or path. */
    function remoteLabel(url) {
      if (!url) return ''
      let s = String(url).replace(/\/+$/, '')
      s = s.replace(/^[a-z+]+:\/\//i, '')
      s = s.replace(/^[^@/]+@/, '')
      s = s.replace(/\.git$/i, '')
      const parts = s.split('/').filter(Boolean)
      if (parts.length >= 2) return parts.slice(-2).join('/')
      return s
    }

    /** Scope shape accepted by POST /blacklist (drops transport fields). */
    function scopeJson(scope) {
      const out = {
        excludePlugins: Array.isArray(scope.excludePlugins) ? scope.excludePlugins : [],
        excludePatchRows: Array.isArray(scope.excludePatchRows) ? scope.excludePatchRows : [],
      }
      if (scope.excludePresets && scope.excludePresets.length) out.excludePresets = scope.excludePresets
      if (scope.excludeCredentialProviders && scope.excludeCredentialProviders.length) out.excludeCredentialProviders = scope.excludeCredentialProviders
      if (scope.excludeCredentialRefs && scope.excludeCredentialRefs.length) out.excludeCredentialRefs = scope.excludeCredentialRefs
      if (scope.linkOverrides && Object.keys(scope.linkOverrides).length) out.linkOverrides = scope.linkOverrides
      if (scope.scopes) {
        const explicit = {}
        for (const key of ['plugins', 'dshSettings']) {
          if (typeof scope.scopes[key] === 'boolean') explicit[key] = scope.scopes[key]
        }
        if (Object.keys(explicit).length) out.scopes = explicit
      }
      if (typeof scope.credentials === 'boolean') out.credentials = scope.credentials
      return out
    }

    function SidebarIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18
      const active = !!(props && props.active)
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { display: 'block', width: size + 'px', height: size + 'px', opacity: active ? 1 : 0.78 },
      },
        h('path', { d: 'M20 11a8 8 0 0 0-14.9-3' }),
        h('path', { d: 'M4 4v4h4' }),
        h('path', { d: 'M4 13a8 8 0 0 0 14.9 3' }),
        h('path', { d: 'M20 20v-4h-4' }))
    }

    function CheckRow(props) {
      return h('label', { className: 'dps-row' },
        h('input', {
          type: 'checkbox', className: 'dps-cb',
          checked: !!props.checked, disabled: !!props.disabled,
          onChange: (e) => props.onChange(e.target.checked),
        }),
        h('span', { className: 'dps-name' },
          h('b', null, props.label),
          props.desc ? h('small', null, props.desc) : null))
    }

    // The slot host unmounts this panel when another sidebar tab is selected.
    // React state alone therefore looks like a fresh connection on every return.
    // Keep the last rendered snapshot in the module closure (which survives tab
    // switches) and hydrate from it synchronously. A short freshness window
    // makes a quick tab round-trip entirely request-free; after it expires the
    // cached view stays on screen while one read-only status refresh runs in background.
    let PANEL_CACHE = null
    const PANEL_CACHE_TTL_MS = 30000

    function SyncPanel() {
      const saved = PANEL_CACHE
      const [state, setState] = useState(saved ? saved.state : null)
      const [plugins, setPlugins] = useState(saved ? saved.plugins : null)
      const [scope, setScope] = useState(saved ? saved.scope : null)
      const [busy, setBusy] = useState('')
      const [refreshBusy, setRefreshBusy] = useState(false)
      const [rowBusy, setRowBusy] = useState('')
      const [notice, setNotice] = useState(saved ? saved.notice : null)
      const [resolveChoice, setResolveChoice] = useState('')
      const [resolveBusy, setResolveBusy] = useState('')
      const [remoteEditing, setRemoteEditing] = useState(false)
      const [remoteInput, setRemoteInput] = useState('')
      const [remoteBusy, setRemoteBusy] = useState(false)
      const [advOpen, setAdvOpen] = useState(false)
      const [advText, setAdvText] = useState('')
      const [advError, setAdvError] = useState('')
      const [advBusy, setAdvBusy] = useState(false)
      // Synchronous in-flight guard shared by save/pull and conflict resolution:
      // React state updates are async, so a second click in the same tick must
      // not be able to launch a conflicting request.
      const actionRef = useRef(false)

      const updateNotice = useCallback((value) => {
        setNotice(value)
        if (PANEL_CACHE) PANEL_CACHE.notice = value
      }, [])

      const loadAll = useCallback(async (mode = 'auto') => {
        const statusPath = mode === 'manual' ? '/status?refresh=1' : '/status'
        const [st, lp, bl] = await Promise.all([call(statusPath), call('/local-plugins'), call('/blacklist')])
        const prior = PANEL_CACHE
        const nextPlugins = lp && lp.ok ? (lp.plugins || []) : (prior ? prior.plugins : null)
        const nextScope = bl && bl.ok ? bl : (prior ? prior.scope : null)
        setState(st)
        setPlugins(nextPlugins)
        if (nextScope) setScope(nextScope)
        if (st && st.ok !== false) {
          PANEL_CACHE = { ...(prior || {}), state: st, plugins: nextPlugins, scope: nextScope, notice: prior ? prior.notice : null, fetchedAt: Date.now() }
        }
        return { st, lp, bl }
      }, [])

      useEffect(() => {
        // Quick tab round-trip: cached snapshot is already complete, no fetch at all.
        // Stale return: show cached snapshot and revalidate read-only in background.
        const cached = PANEL_CACHE
        if (cached && Date.now() - cached.fetchedAt < PANEL_CACHE_TTL_MS) return
        loadAll()
      }, [loadAll])

      const run = useCallback(async (kind) => {
        if (actionRef.current) return
        actionRef.current = true
        setBusy(kind)
        updateNotice(null)
        setResolveChoice('')
        try {
          const result = kind === 'save'
            ? await call('/save', { method: 'POST', body: JSON.stringify({}) })
            : await call('/pull')
          setBusy('')
          updateNotice({ kind: 'action', result })
          await loadAll()
        } finally {
          actionRef.current = false
          setBusy('')
        }
      }, [loadAll, updateNotice])

      // Explicit user refresh: re-read status with ?refresh=1 (bypasses the
      // incremental comparison cache for this call), plus current plugins and
      // scope. Read-only: it never saves, pulls, rewrites config or moves HEAD.
      const refreshStatus = useCallback(async () => {
        if (actionRef.current) return
        actionRef.current = true
        setRefreshBusy(true)
        updateNotice(null)
        try {
          const { st, lp, bl } = await loadAll('manual')
          if (st && st.ok !== false) {
            const partial = []
            if (!(lp && lp.ok)) partial.push('插件列表')
            if (!(bl && bl.ok)) partial.push('同步范围')
            updateNotice({ kind: 'info', result: { ok: true, message: COPY.refreshDone + (partial.length ? '（' + partial.join('、') + ' 读取失败，沿用上次内容）' : '') } })
          } else {
            updateNotice({ kind: 'info', result: st || { ok: false, error: '刷新失败' } })
          }
        } finally {
          actionRef.current = false
          setRefreshBusy(false)
        }
      }, [loadAll, updateNotice])

      const toggleScope = useCallback(async (id, checked) => {
        if (!scope) return
        const next = { ...(scope.scopes || {}), [id]: !!checked }
        setRowBusy('scope:' + id)
        updateNotice(null)
        const result = await call('/blacklist', { method: 'POST', body: JSON.stringify({ scopes: next }) })
        setRowBusy('')
        if (result.ok) {
          setScope(result)
          await loadAll()
        } else {
          updateNotice({ kind: 'info', result })
        }
      }, [scope, loadAll])

      const togglePlugin = useCallback(async (id, included) => {
        if (!scope) return
        const cur = Array.isArray(scope.excludePlugins) ? scope.excludePlugins : []
        const matches = (ex) => id === ex || id.endsWith(ex) || ex.endsWith(id)
        let next
        if (included) next = cur.filter((ex) => !matches(ex))
        else next = cur.some(matches) ? cur : [...cur, id]
        setRowBusy('plugin:' + id)
        updateNotice(null)
        const result = await call('/blacklist', { method: 'POST', body: JSON.stringify({ excludePlugins: next }) })
        setRowBusy('')
        if (result.ok) {
          setScope(result)
          await loadAll()
        } else {
          updateNotice({ kind: 'info', result })
        }
      }, [scope, loadAll])

      const toggleCredentialProvider = useCallback(async (id, included) => {
        if (!scope) return
        const cur = Array.isArray(scope.excludeCredentialProviders) ? scope.excludeCredentialProviders : []
        const next = included ? cur.filter((x) => x !== id) : (cur.includes(id) ? cur : [...cur, id])
        setRowBusy('cred-provider:' + id)
        updateNotice(null)
        const result = await call('/blacklist', { method: 'POST', body: JSON.stringify({ excludeCredentialProviders: next }) })
        setRowBusy('')
        if (result.ok) {
          setScope(result)
          await loadAll()
        } else {
          updateNotice({ kind: 'info', result })
        }
      }, [scope, loadAll])

      const toggleCredentialRef = useCallback(async (ref, included) => {
        if (!scope) return
        const cur = Array.isArray(scope.excludeCredentialRefs) ? scope.excludeCredentialRefs : []
        const next = included ? cur.filter((x) => x !== ref) : (cur.includes(ref) ? cur : [...cur, ref])
        setRowBusy('cred-ref:' + ref)
        updateNotice(null)
        const result = await call('/blacklist', { method: 'POST', body: JSON.stringify({ excludeCredentialRefs: next }) })
        setRowBusy('')
        if (result.ok) {
          setScope(result)
          await loadAll()
        } else {
          updateNotice({ kind: 'info', result })
        }
      }, [scope, loadAll])

      const toggleRemote = useCallback(() => {
        if (remoteEditing) { setRemoteEditing(false); updateNotice(null); return }
        setRemoteInput(state?.repo?.remote || state?.activeRemote || '')
        setRemoteEditing(true)
      }, [remoteEditing, state])

      const applyRemote = useCallback(async () => {
        const url = remoteInput.trim()
        if (!url) { updateNotice({ kind: 'info', result: { ok: false, error: COPY.remoteNeverWarn } }); return }
        setRemoteBusy(true)
        updateNotice(null)
        const result = await call('/remote', { method: 'POST', body: JSON.stringify({ remote: url }) })
        setRemoteBusy(false)
        if (result.ok) {
          setRemoteEditing(false)
          updateNotice({ kind: 'info', result: { ok: true, message: COPY.remoteApplied + '：' + remoteLabel(result.remote || url) } })
          await loadAll()
        } else {
          updateNotice({ kind: 'info', result })
        }
      }, [remoteInput, loadAll])

      const doResolve = useCallback(async (choice) => {
        if (actionRef.current) return
        actionRef.current = true
        setResolveBusy(choice)
        updateNotice(null)
        try {
          const result = await call('/resolve', { method: 'POST', body: JSON.stringify({ choice }) })
          setResolveBusy('')
          setResolveChoice('')
          updateNotice({ kind: 'action', result })
          await loadAll()
        } finally {
          actionRef.current = false
          setResolveBusy('')
        }
      }, [loadAll])

      const openAdvanced = useCallback(() => {
        if (advOpen) { setAdvOpen(false); setAdvError(''); return }
        if (!scope) return
        setAdvText(JSON.stringify(scopeJson(scope), null, 2))
        setAdvError('')
        setAdvOpen(true)
      }, [advOpen, scope])

      const saveAdvanced = useCallback(async () => {
        let parsed
        try {
          parsed = JSON.parse(advText)
        } catch (err) {
          setAdvError('JSON 无效：' + (err instanceof Error ? err.message : String(err)))
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setAdvError('JSON 无效：顶层必须是对象')
          return
        }
        for (const key of ['excludePlugins', 'excludePatchRows', 'excludePresets', 'excludeCredentialProviders', 'excludeCredentialRefs']) {
          if (parsed[key] !== undefined && (!Array.isArray(parsed[key]) || parsed[key].some((x) => typeof x !== 'string'))) {
            setAdvError(key + ' 必须是字符串数组')
            return
          }
        }
        setAdvBusy(true)
        setAdvError('')
        const result = await call('/blacklist', { method: 'POST', body: JSON.stringify(parsed) })
        setAdvBusy(false)
        if (result.ok) {
          setScope(result)
          setAdvOpen(false)
          await loadAll()
          updateNotice({ kind: 'info', result: { ok: true, message: COPY.advancedSaved } })
        } else {
          setAdvError(result.error || '保存失败')
        }
      }, [advText, loadAll])

      const repo = state && state.repo ? state.repo : null
      const initialised = !!(repo && repo.initialised)
      const stateOk = !!(state && state.ok !== false)
      const saving = busy === 'save'
      const pulling = busy === 'pull'
      const anyBusy = !!busy || refreshBusy || !!resolveBusy || remoteBusy || advBusy || !!rowBusy
      const locked = anyBusy || !initialised
      const syncState = state && state.sync ? state.sync : null
      const inSync = !!(syncState && syncState.inSync)
      const conflictResult = notice && notice.kind === 'action' && notice.result && notice.result.conflict && notice.result.resolvable ? notice.result : null
      // Conflict choices appear only for a REAL conflict:
      //   • git histories diverged (known from status), or
      //   • the last save/pull was stopped as a conflict (behind / dirty / non-ff).
      // A merely dirty checkout is NOT a conflict: it only gets the amber
      // 'uncommitted changes' status, and Save is allowed to commit it. Pull on
      // a dirty repo is what turns it into conflictResult above. And never show
      // stale conflict UI once status says we are already in sync.
      const showConflict = !inSync && (Boolean(conflictResult) || Boolean(repo && repo.diverged))
      // Already synced: both actions are meaningless. Unresolved conflict: the
      // user must explicitly pick a side in the card before another sync runs.
      const syncLocked = locked || inSync || showConflict

      let statusLine = COPY.loading
      let dotOff = true
      if (state && state.ok !== false) {
        if (!initialised) { statusLine = '仓库尚未初始化'; dotOff = true }
        else if (saving) { statusLine = '正在保存到仓库…'; dotOff = true }
        else if (pulling) { statusLine = '正在从仓库拉取…'; dotOff = true }
        else if (refreshBusy) { statusLine = '正在刷新状态…'; dotOff = true }
        else if (resolveBusy) { statusLine = '正在处理冲突…'; dotOff = true }
        else if (showConflict) { statusLine = COPY.conflictStatus; dotOff = true }
        else if (repo.diverged) { statusLine = '本地与云端历史分叉'; dotOff = true }
        else if (repo.dirty) { statusLine = '有尚未提交的本地改动'; dotOff = true }
        else if (inSync) { statusLine = COPY.synced; dotOff = false }
        else if (syncState && syncState.state === 'local-changed') { statusLine = COPY.localChanged; dotOff = true }
        else if (repo.behind > 0 && repo.ahead === 0) { statusLine = COPY.cloudAhead; dotOff = true }
        else if (repo.ahead > 0 && repo.behind === 0) { statusLine = COPY.localAhead; dotOff = true }
        else if (syncState && syncState.state === 'unknown') { statusLine = COPY.unknownState; dotOff = true }
        else { statusLine = '仓库已就绪'; dotOff = false }
      }

      function noticeView(n) {
        if (!n) return null
        const r = n.result || {}
        if (r.ok) {
          const children = [r.message || '完成']
          const imp = r.imported
          if (imp && imp.missing && imp.missing.length) {
            children.push(h('div', { key: 'm', className: 'dps-sub-line' }, '以下占位符未能解析：' + imp.missing.join(', ')))
          }
          if (imp && imp.migrated && imp.migrated.length) {
            children.push(h('div', { key: 'g', className: 'dps-sub-line' }, '已按本机 DSH 版本改写模块名：' + imp.migrated.map((x) => x.from + ' → ' + x.to).join('; ')))
          }
          if (imp && imp.unknownModules && imp.unknownModules.length) {
            children.push(h('div', { key: 'u', className: 'dps-sub-line dps-mono' }, '以下模块在本机找不到，相关行会被跳过：' + imp.unknownModules.slice(0, 12).join(', ')))
          }
          if (imp && imp.backup) {
            children.push(h('div', { key: 'b', className: 'dps-sub-line dps-mono' }, '旧配置已备份到 ' + imp.backup))
          }
          return h('div', { className: STYLES.noticeOk }, ...children)
        }
        if (r.conflict) return null
        return h('div', { className: STYLES.noticeBad }, r.error || '操作失败')
      }

      const metaBits = []
      if (initialised) {
        metaBits.push(h('span', { key: 'b' }, '分支 ', h('code', null, state.branch || repo.branch || 'main')))
        if (repo.remote) metaBits.push(h('span', { key: 'r' }, '远端 ', h('code', null, remoteLabel(repo.remote))))
        metaBits.push(h('span', { key: 'c' }, repo.dirty ? COPY.changes + ' ' + (repo.changeCount || (repo.changes ? repo.changes.length : 0)) : COPY.clean))
        const sha = repo.shortSha || ''
        if (sha) metaBits.push(h('span', { key: 'l' }, COPY.lastCommit + ' ', h('code', null, sha)))
        if (syncState && syncState.state === 'local-changed' && Array.isArray(syncState.changes) && syncState.changes.length) {
          metaBits.push(h('span', { key: 's', title: syncState.changes.slice(0, 20).join('\n') }, COPY.localChanges + ' ' + syncState.changes.length))
        }
      }
      // Incremental extent: the host tells us whether this entry reused the
      // persisted checkpoint and exactly how many files/commits/lines differ.
      const inc = state && state.incremental
      if (initialised && inc && (inc.mode === 'incremental' || inc.mode === 'full')) {
        const checkLabel = inc.reused ? COPY.incremental : inc.baseline ? COPY.firstBaseline : inc.reason === 'manual' ? COPY.manualChecked : COPY.refreshed
        metaBits.push(h('span', { key: 'inc', title: inc.updatedAt || '' }, checkLabel))
      }
      const extent = state && state.update
      if (initialised && extent && extent.files > 0) {
        let extentText = ''
        if (extent.scope === 'local') {
          const k = extent.kinds || {}
          extentText = COPY.localExtent + '：' + extent.files + ' 个文件（改 ' + (k.modified || 0) + ' · 增 ' + (k.added || 0) + ' · 去 ' + (k.removed || 0) + '）'
        } else if (extent.scope === 'cloud' || extent.scope === 'commits') {
          extentText = COPY.updateExtent + '：' + extent.files + ' 个文件' + (extent.commits ? ' · ' + extent.commits + ' 个提交' : '') + '（+' + extent.addedLines + ' / −' + extent.deletedLines + ' 行）'
        }
        if (extentText) metaBits.push(h('span', { key: 'extent' }, extentText))
      }

      const statusCard = state && stateOk ? h('section', { className: 'dps-card' },
        h('div', { className: 'dps-sec' },
          h('div', { className: 'dps-status' },
            h('span', { className: 'dps-dot' + (dotOff ? ' off' : '') }),
            h('div', { style: { minWidth: 0 } },
              h('div', { className: 'dps-status-line' }, statusLine),
              metaBits.length ? h('div', { className: 'dps-meta' }, ...metaBits) : null))),
        h('div', { className: 'dps-sec' },
          h('div', { className: 'dps-actions' },
            h('button', { className: 'dps-btn dps-btn-primary', type: 'button', disabled: syncLocked, title: inSync ? COPY.syncedHint : undefined, onClick: () => run('save') }, saving ? COPY.saving : COPY.save),
            h('button', { className: 'dps-btn dps-btn-secondary', type: 'button', disabled: syncLocked, title: inSync ? COPY.syncedHint : undefined, onClick: () => run('pull') }, pulling ? COPY.pulling : COPY.pull),
            h('button', { className: 'dps-btn dps-btn-tertiary', type: 'button', disabled: anyBusy || !initialised, title: '重新读取页面状态；只读检查，不保存、不拉取、不修改配置', onClick: refreshStatus }, refreshBusy ? COPY.refreshing : COPY.refresh),
            h('button', { className: 'dps-btn dps-btn-tertiary', type: 'button', disabled: anyBusy || !initialised, onClick: toggleRemote }, remoteEditing ? COPY.cancel : COPY.editRemote))),
        remoteEditing ? h('div', { className: 'dps-sec', style: { paddingTop: 0 } },
          h('div', { className: 'dps-remote' },
            h('div', { className: 'dps-hint' }, COPY.remoteHint),
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              h('input', { className: 'dps-input', value: remoteInput, placeholder: 'https://github.com/your-name/your-repo.git', spellCheck: false, onChange: (e) => setRemoteInput(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter' && !remoteBusy) applyRemote() } }),
              h('button', { className: 'dps-btn dps-btn-primary', type: 'button', disabled: remoteBusy, onClick: applyRemote }, remoteBusy ? COPY.applying : COPY.applyRemote)))) : null,
        !initialised ? h('div', { className: 'dps-sec', style: { paddingTop: 0 } }, h('div', { className: 'dps-notice dps-bad', style: { marginTop: 0 } }, COPY.noRepo)) : null) : null

      const noticeBox = noticeView(notice)

      // Describe the conflict from what actually stopped the operation, not from
      // incidental repo dirtiness (a dirty checkout can be saved normally).
      const conflictKind = conflictResult ? conflictResult.step : (repo && repo.diverged ? 'diverged' : '')
      const conflictDesc = conflictKind === 'dirty' ? COPY.conflictDirty
        : conflictKind === 'behind' ? COPY.conflictBehind
          : (conflictKind === 'conflict' || conflictKind === 'diverged') ? COPY.conflictDesc
            : COPY.conflictGeneric
      const conflictDetail = conflictResult && conflictResult.error ? conflictResult.error : ''
      const conflictCard = showConflict ? h('section', { className: 'dps-card' },
        h('div', { className: 'dps-sec' },
          h('div', { className: 'dps-banner' },
            h('div', { style: { minWidth: 0, flex: '1 1 260px' } },
              h('div', { className: 'dps-banner-t' }, COPY.conflictTitle),
              h('div', { className: 'dps-banner-d' }, conflictDesc),
              conflictDetail ? h('div', { className: 'dps-banner-d' }, conflictDetail) : null,
              conflictResult && conflictResult.changes && conflictResult.changes.length ? h('div', { className: 'dps-banner-d dps-mono', style: { maxHeight: '70px', overflow: 'hidden' } }, conflictResult.changes.slice(0, 3).join('  ·  ')) : null),
            h('div', { className: 'dps-seg', role: 'group', 'aria-label': '冲突处理' },
              h('button', { type: 'button', className: 'dps-segbtn' + (resolveChoice === 'local' ? ' on' : ''), disabled: anyBusy, onClick: () => setResolveChoice('local') }, COPY.localChoice),
              h('button', { type: 'button', className: 'dps-segbtn' + (resolveChoice === 'cloud' ? ' on' : ''), disabled: anyBusy, onClick: () => setResolveChoice('cloud') }, COPY.cloudChoice))),
          resolveChoice ? h('div', { className: 'dps-confirm' },
            h('div', { className: 'dps-hint', style: { color: '#1d1d1f' } }, resolveChoice === 'local' ? COPY.localHint : COPY.cloudHint),
            h('div', { className: 'dps-actions', style: { marginTop: '10px' } },
              h('button', { type: 'button', className: 'dps-btn dps-btn-primary', disabled: anyBusy, onClick: () => doResolve(resolveChoice) }, resolveBusy ? COPY.resolving : COPY.confirm),
              h('button', { type: 'button', className: 'dps-btn dps-btn-secondary', disabled: anyBusy, onClick: () => setResolveChoice('') }, COPY.cancel))) : null)) : null

      const scopeItems = (state && state.scopeItems) || []
      // Provider sub-scope appears ONLY while the credentials master switch is
      // ticked. Its exclusions persist in sync-blacklist.json while hidden, so
      // unticking 凭据 stops credential sync without losing the per-provider setup.
      const credentialsEnabled = scopeItems.some((item) => item.id === 'credentials' && item.enabled)
      const credentialProviders = state && Array.isArray(state.credentialProviders) ? state.credentialProviders : []
      const credentialOtherRefs = state && Array.isArray(state.credentialOtherRefs) ? state.credentialOtherRefs : []
      const excludedCredProviders = scope && Array.isArray(scope.excludeCredentialProviders) ? scope.excludeCredentialProviders : []
      const excludedCredRefs = scope && Array.isArray(scope.excludeCredentialRefs) ? scope.excludeCredentialRefs : []
      const credHeading = (title, hint) => h('div', { className: 'dps-cred-h' },
        h('span', { className: 'dps-cred-t' }, title), h('span', { className: 'dps-hint' }, hint))
      const credentialScopeBox = state && stateOk && credentialsEnabled ? h('div', { className: 'dps-cred' },
        credHeading(COPY.credScopeTitle, COPY.credScopeHint),
        h('div', { className: 'dps-list', style: { borderTop: 'none' } },
          credentialProviders.length === 0
            ? h('div', { className: 'dps-empty', style: { padding: '10px 2px' } }, COPY.credScopeEmpty)
            : credentialProviders.map((p) => h(CheckRow, {
              key: 'provider:' + p.id,
              label: p.label || p.id,
              desc: [p.label === p.id ? '' : p.id, p.apiKeyEnv].filter(Boolean).join(' · ') || 'API 供应商',
              checked: !excludedCredProviders.includes(p.id),
              disabled: locked || !scope,
              onChange: (checked) => toggleCredentialProvider(p.id, checked),
            }))),
        credentialOtherRefs.length > 0 ? h('div', { className: 'dps-cred-sub' },
          credHeading(COPY.credOtherTitle, COPY.credOtherHint),
          h('div', { className: 'dps-list', style: { borderTop: 'none' } },
            credentialOtherRefs.map((ref) => h(CheckRow, {
              key: 'ref:' + ref,
              label: ref,
              desc: '未关联到供应商的 API Key',
              checked: !excludedCredRefs.includes(ref),
              disabled: locked || !scope,
              onChange: (checked) => toggleCredentialRef(ref, checked),
            })))) : null,
        h('div', { className: 'dps-cred-note' }, COPY.credRetainHint)) : null
      const scopeCard = state && stateOk ? h('section', { className: 'dps-card' },
        h('div', { className: 'dps-sec' },
          h('div', { className: 'dps-sec-h' },
            h('span', { className: 'dps-sec-t' }, COPY.scopeTitle),
            h('span', { className: 'dps-hint' }, COPY.scopeHint))),
        h('div', { className: 'dps-list' },
          scopeItems.length === 0
            ? h('div', { className: 'dps-empty' }, COPY.scopeEmpty)
            : scopeItems.map((item) => h(CheckRow, {
              key: item.id, label: item.label, desc: item.description, checked: item.enabled,
              disabled: locked || !scope,
              onChange: (checked) => toggleScope(item.id, checked),
            }))),
        credentialScopeBox) : null

      const pluginRows = plugins || []
      const pluginCard = state && stateOk ? h('section', { className: 'dps-card' },
        h('div', { className: 'dps-sec' },
          h('div', { className: 'dps-sec-h' },
            h('span', { className: 'dps-sec-t' }, COPY.pluginTitle),
            h('span', { className: 'dps-hint' }, COPY.pluginHint))),
        h('div', { className: 'dps-list' },
          plugins === null
            ? h('div', { className: 'dps-empty' }, COPY.pluginsLoading)
            : pluginRows.length === 0
              ? h('div', { className: 'dps-empty' }, COPY.noPlugins)
              : pluginRows.map((p) => h(CheckRow, {
                key: p.id, label: p.name || p.id,
                desc: [p.description, p.version ? 'v' + p.version : ''].filter(Boolean).join(' · ') || '已安装插件',
                checked: p.included,
                disabled: locked || !scope,
                onChange: (checked) => togglePlugin(p.id, checked),
              }))),
        h('div', { className: 'dps-adv' },
          h('button', { type: 'button', className: 'dps-linkbtn', disabled: anyBusy || !scope, onClick: openAdvanced }, advOpen ? COPY.advancedHide : COPY.advanced),
          advOpen ? h('div', { className: 'dps-advbox' },
            h('div', { className: 'dps-hint' }, COPY.advancedHint),
            advError ? h('div', { className: 'dps-notice dps-bad', style: { marginTop: 0 } }, advError) : null,
            h('textarea', { className: 'dps-textarea', value: advText, spellCheck: false, onChange: (e) => { setAdvText(e.target.value); setAdvError('') } }),
            h('div', { className: 'dps-actions' },
              h('button', { type: 'button', className: 'dps-btn dps-btn-primary', disabled: advBusy, onClick: saveAdvanced }, advBusy ? COPY.savingAdvanced : COPY.saveAdvanced))) : null)) : null

      return h('div', { className: 'dps-root' },
        h('div', { className: 'dps-wrap' },
          h('h1', { className: 'dps-h1' }, COPY.title),
          h('p', { className: 'dps-sub' }, COPY.description),
          state === null ? h('div', { className: 'dps-notice', style: { marginTop: 0 } }, COPY.loading) : null,
          state && state.ok === false ? h('div', { className: 'dps-notice dps-bad', style: { marginTop: 0 } }, COPY.unreachable + (state.error || '未知错误')) : null,
          statusCard,
          noticeBox,
          conflictCard,
          scopeCard,
          pluginCard,
          h('div', { className: 'dps-foot' }, COPY.foot)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        // Global sidebar entry + matching keyed main panel (same id, like homepage).
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: SLOT_ORDER,
          label: COPY.title,
        }, SidebarIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          order: SLOT_ORDER,
        }, SyncPanel))
      },
    }
  },
})
