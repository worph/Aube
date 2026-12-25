import { existsSync } from 'node:fs'
import { BlockList } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import type { AppContext } from './context.js'
import { registerConfigRoutes } from './routes/config.js'
import { registerBriefRoutes } from './routes/briefs.js'
import { registerPromptRoutes } from './routes/prompt.js'
import type { Services } from './services.js'
import { registerMcpEndpoint } from './mcp/endpoint.js'
import { registerChatRoutes } from './routes/chat.js'
import { registerMemoryRoutes } from './routes/memory.js'
import { registerPushRoutes } from './routes/push.js'

/** Routes served on every interface: liveness, and the MCP endpoints, which check their own bearer. */
const OPEN_ROUTES: ReadonlySet<string> = new Set(['/health', '/mcp', '/mcp/admin'])

/** The network this server shares with AppShield only: its own address there, and the prefix length. */
export interface GateNetwork {
  address: string
  prefix: number
}

/**
 * The HTTP surface. No login: Aube sits behind AppShield (ARCHITECTURE invariant 9) and never
 * binds a host port itself.
 *
 * With `gate` set, everything but OPEN_ROUTES is refused unless the connection is to that address
 * and from that subnet, so the other containers of a shared network cannot walk around AppShield.
 * The peer is checked too because Linux accepts packets for any local address on any interface.
 */
export async function buildApp(ctx: AppContext, svc: Services, opts: { serveWeb?: boolean; gate?: GateNetwork } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 })

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500
    if (status >= 500) ctx.log(`error: ${err.stack ?? err.message}`)
    reply.code(status).send({ error: err.message })
  })

  const { gate } = opts
  if (gate) {
    const peers = new BlockList()
    peers.addSubnet(gate.address, gate.prefix)
    app.addHook('onRequest', async (req, reply) => {
      // The matched route, not the raw URL: nothing to normalise, and an unmatched URL is refused.
      if (OPEN_ROUTES.has(req.routeOptions.url ?? '')) return
      const { localAddress, remoteAddress } = req.socket
      if (localAddress !== gate.address || !remoteAddress || !peers.check(remoteAddress)) {
        return reply.code(403).send({ error: 'only reachable through the AppShield gate' })
      }
    })
  }

  /** Liveness only: touches no port, so it stays green with Beacon and the LLM down. */
  app.get('/health', async () => ({ ok: true }))

  registerConfigRoutes(app, ctx)
  registerBriefRoutes(app, ctx, svc)
  registerPromptRoutes(app, ctx)
  registerMcpEndpoint(app, ctx, svc)
  registerChatRoutes(app, ctx, svc)
  registerMemoryRoutes(app, ctx, svc)
  registerPushRoutes(app, svc)

  if (opts.serveWeb) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public')
    if (existsSync(root)) {
      await app.register(fastifyStatic, { root, wildcard: false })
      // SPA fallback: any non-API GET serves index.html.
      app.setNotFoundHandler((req, reply) => {
        if (req.method === 'GET' && !req.url.startsWith('/api/') && req.url !== '/mcp') return reply.sendFile('index.html')
        reply.code(404).send({ error: 'not found' })
      })
    }
  }
  return app
}
