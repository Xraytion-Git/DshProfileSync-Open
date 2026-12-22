/**
 * DSH Profile Sync — Host half, entry point.
 *
 * Syncs a DSH profile's portable parts through a private git repository:
 *   profiles/<name>/package.json        plugin & bundle manifest
 *   profiles/<name>/cordis.patch.yml    settings, model routes, persona
 *   profiles/<name>/pnpm-workspace.yaml
 *   profiles/<name>/cordis.yml
 *   .agent-presets/                     agent presets
 *   _linked/                            local link:/file: packages
 *
 * Deliberately excluded: sessions/ memory/ (per-machine data), skills/ (local
 * paths), node_modules/ (rebuilt by pnpm), pnpm-lock.yaml. `.credentials.yaml`
 * is opt-in via the `credentials` sync scope. Rendering, patching, git guards
 * and the HTTP layer each live in their own module; this file only wires them:
 *
 *   config.js    constants + YAML-row defaults
 *   git.js       git runner, UTF-8 safety checks, repo status
 *   patch.js     cordis.patch.yml wash / merge / placeholders (pure text)
 *   pnpm.js      pnpm resolution + reinstall of packed dependencies
 *   paths.js     harness-home / profile / workspace / default repo paths
 *   export.js    exportProfile — build the payload from the live profile
 *   import.js    importProfile — apply a payload, with backup and migration
 *   scope.js     sync-blacklist.json model, SYNC_SCOPES registry, toggles
 *   local-plugins.js  dynamic discovery of plugins installed on this machine
 *   service.js   createSyncService — save / pull / resolveConflict / status
 *   routes.js    loopback-only HTTP route table and registration
 */

import { resolveConfig } from './config.js'
import { createSyncService } from './service.js'
import { defaultRepoDir } from './paths.js'
import { registerRoutes } from './routes.js'

export const name = 'dsh-profile-sync-open'

/**
 * Host entry: register the routes and run the startup pull.
 * @param ctx - plugin context
 * @param config - row configuration
 */
export function apply(ctx, config) {
  // Defaults come from resolveConfig because this bundle exports no Config schema.
  const resolved = resolveConfig(config)

  // repoDir resolution is async (filesystem probe), so routes are registered
  // against a promise; each request awaits it. Activation stays synchronous.
  const serviceReady = (async () => {
    const repoDir = resolved.repoDir || await defaultRepoDir()
    return createSyncService(ctx, resolved, repoDir)
  })()

  registerRoutes(ctx, serviceReady, resolved)

  if (resolved.pullOnStart) {
    // Deferred so activation never blocks on network or file IO.
    // Startup pull must be a no-op when the checkout has uncommitted changes:
    // a restart after editing the profile must never have those edits
    // overwritten by an incoming payload. The dirty check happens BEFORE any
    // network traffic — not inside pull() after the fetch — so a dirty repo
    // costs nothing and logs one explicit line instead of a silent skip.
    ctx.effect(() => {
      const timer = setTimeout(() => {
        serviceReady.then(async (service) => {
          const status = await service.status()
          const repo = status.repo ?? {}
          if (!repo.initialised) return
          if (repo.dirty) {
            ctx.logger?.warn?.(`[profile-sync-open] 本地仓库有 ${repo.changeCount ?? (repo.changes?.length ?? '?')} 处未提交改动，本次启动跳过拉取（保护本地修改；需同步请先提交或在同步面板手动拉取）`)
            return
          }
          if (status.sync && status.sync.inSync) {
            ctx.logger?.info?.('[profile-sync-open] 本机配置与云端已一致，启动时无需重复拉取')
            return
          }
          return service.pull()
        }).then((result) => {
          if (result && !result.ok && result.conflict) {
            ctx.logger?.warn?.(`[profile-sync-open] 启动拉取已停止：${result.error}`)
          }
        }).catch((err) => {
          ctx.logger?.warn?.(`[profile-sync-open] 启动拉取失败：${err instanceof Error ? err.message : String(err)}`)
        })
      }, 3000)
      return () => clearTimeout(timer)
    }, 'dsh-profile-sync-open: startup pull')
  }
}
