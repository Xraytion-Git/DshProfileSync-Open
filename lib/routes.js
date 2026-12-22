/**
 * DSH Profile Sync — Loopback-only HTTP routes for the client panel.
 *
 * Every route is registered through this one table; adding an endpoint means
 * adding one entry here plus a method on the service. Handlers stay thin:
 * they read the request, call the service, and return a plain JSON object.
 */

import { ROUTE_BASE } from './config.js'
import { mergeScopeUpdate, readSyncScope, writeSyncScope } from './scope.js'
import { listLocalPlugins } from './local-plugins.js'

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function hostIsLoopback(host) {
  if (!host) return false
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

function originIsLoopback(origin) {
  if (!origin) return true
  try {
    const u = new URL(origin)
    const h = u.hostname.toLowerCase()
    return h === 'localhost' || h === '127.0.0.1' || h === '::1'
  } catch {
    return false
  }
}

/**
 * True when the socket peer is this machine. The Host/Origin checks below stop
 * DNS-rebinding pages, but the peer address is the harder guarantee: a remote
 * client cannot forge it.
 */
function peerIsLoopback(req) {
  const addr = req.socket?.remoteAddress
  if (!addr) return false
  const bare = addr.replace(/^::ffff:/, '')
  return bare === '127.0.0.1' || bare === '::1' || bare.startsWith('127.')
}

/** Reject anything that is not this machine's own browser talking to us. */
function loopbackOnly(req, res) {
  if (peerIsLoopback(req) && hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin)) {
    return true
  }
  json(res, 403, { ok: false, error: '仅允许本机访问' })
  return false
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * Build the route table for one activation.
 * @param serviceReady - promise resolving to the sync service
 * @param config - resolved YAML row config (legacy keys still readable)
 */
export function buildRoutes(serviceReady, config) {
  return [
    {
      path: `${ROUTE_BASE}/status`,
      // GET /status?refresh=1 = manual force re-check; plain GET may reuse the local incremental checkpoint.
      handler: async (req) => {
        let force = false
        try { force = new URL(req.url || '/', 'http://localhost').searchParams.get('refresh') === '1' } catch { force = false }
        return (await serviceReady).status(force ? { refresh: true } : undefined)
      },
    },
    {
      path: `${ROUTE_BASE}/save`,
      handler: async (req) => {
        const body = await readBody(req)
        return (await serviceReady).save(body.message)
      },
    },
    {
      path: `${ROUTE_BASE}/pull`,
      handler: async () => (await serviceReady).pull(),
    },
    {
      path: `${ROUTE_BASE}/resolve`,
      // POST { choice: 'local' | 'cloud' } — settle a divergence explicitly.
      handler: async (req) => {
        const body = await readBody(req)
        return (await serviceReady).resolveConflict(body.choice)
      },
    },
    {
      path: `${ROUTE_BASE}/remote`,
      // POST: { remote: '<url>' } -> point origin at the new URL.
      // GET: read the currently active remote (same source as /status).
      handler: async (req) => {
        const service = await serviceReady
        if (req.method === 'GET') {
          const s = await service.status()
          return { ok: true, remote: s.activeRemote ?? '' }
        }
        const body = await readBody(req)
        return service.setRemote(body.remote)
      },
    },
    {
      path: `${ROUTE_BASE}/blacklist`,
      // GET: current sync scope. POST: partial or full scope object; fields not
      // present keep their current value (so the panel can send one changed list).
      handler: async (req) => {
        const service = await serviceReady
        const dir = service.repoDir
        if (req.method === 'GET') {
          const scope = await readSyncScope(dir)
          return { ok: true, file: 'sync-blacklist.json', ...scope }
        }
        const body = await readBody(req)
        for (const key of ['excludePlugins', 'excludePatchRows', 'excludePresets', 'excludeCredentialProviders', 'excludeCredentialRefs']) {
          if (body[key] !== undefined && (!Array.isArray(body[key]) || body[key].some((x) => typeof x !== 'string'))) {
            return { ok: false, error: `${key} 必须是字符串数组` }
          }
        }
        const current = await readSyncScope(dir)
        const next = mergeScopeUpdate(current, body)
        const saved = await writeSyncScope(dir, next)
        return { ok: true, file: 'sync-blacklist.json', ...saved, present: true }
      },
    },
    {
      path: `${ROUTE_BASE}/local-plugins`,
      // GET: plugins discovered on THIS machine, with whether each is included
      // in sync (i.e. absent from excludePlugins). Never a hard-coded list.
      handler: async () => {
        const service = await serviceReady
        const plugins = await listLocalPlugins(service.repoDir, config)
        return { ok: true, plugins }
      },
    },
  ]
}

/**
 * Register every route on the optional web server. webServer is optional: the
 * plugin stays inactive in a profile that mounts none instead of throwing.
 */
export function registerRoutes(ctx, serviceReady, config) {
  for (const route of buildRoutes(serviceReady, config)) {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        const dispose = webCtx.webServer.register({
          kind: 'exact',
          path: route.path,
          handler: async (req, res) => {
            if (!loopbackOnly(req, res)) return
            if (req.method === 'OPTIONS') {
              res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS' })
              res.end()
              return
            }
            try {
              const result = await route.handler(req)
              json(res, 200, result)
            } catch (err) {
              json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          },
        })
        return () => dispose()
      }, `dsh-profile-sync-open: ${route.path}`)
    })
  }
}

export { json, hostIsLoopback, originIsLoopback, peerIsLoopback, loopbackOnly, readBody }
