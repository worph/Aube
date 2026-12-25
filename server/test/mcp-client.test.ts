import Fastify from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { callTool, listTools } from '../src/mcp/client.js'

let closers: Array<() => unknown> = []
afterEach(async () => {
  await Promise.all(closers.map((c) => c()))
  closers = []
})

/** A minimal MCP server with session ids. `hangOnDelete` leaves the DELETE unanswered. */
async function statefulServer(options: { hangOnDelete?: boolean } = {}) {
  const open = new Set<string>()
  const seen = { sessions: 0, deletes: 0 }
  const app = Fastify()
  app.get('/mcp', async (_req, reply) => reply.code(405).send())
  app.delete('/mcp', async (req, reply) => {
    seen.deletes++
    if (options.hangOnDelete) {
      reply.hijack()
      return
    }
    open.delete(String(req.headers['mcp-session-id']))
    return reply.code(200).send()
  })
  app.post('/mcp', async (req, reply) => {
    const { id, method, params } = req.body as { id?: number; method: string; params?: any }
    if (id === undefined) return reply.code(202).send()
    if (method === 'initialize') {
      const session = `s${++seen.sessions}`
      open.add(session)
      reply.header('mcp-session-id', session)
      return { jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stateful', version: '1' } } }
    }
    if (method === 'tools/call') return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'broken' }], isError: true } }
    return { jsonrpc: '2.0', id, result: { tools: [{ name: 'one', inputSchema: { type: 'object' } }] } }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  closers.push(() => app.close())
  const conn = { transport: 'http' as const, via: 'direct' as const, url: `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp` }
  return { conn, open, seen }
}

describe('MCP HTTP sessions', () => {
  it('are ended after each call', async () => {
    const { conn, open, seen } = await statefulServer()
    await listTools(conn)
    await listTools(conn)
    expect(seen).toEqual({ sessions: 2, deletes: 2 })
    expect(open.size).toBe(0)
  })

  it('are ended after a call that fails, keeping its error', async () => {
    const { conn, open, seen } = await statefulServer()
    await expect(callTool(conn, 'one', {})).rejects.toMatchObject({ name: 'McpError', message: 'broken' })
    expect(seen).toEqual({ sessions: 1, deletes: 1 })
    expect(open.size).toBe(0)
  })

  it('do not hold up the call when the server never answers the DELETE', async () => {
    const { conn, seen } = await statefulServer({ hangOnDelete: true })
    expect((await listTools(conn)).map((t) => t.name)).toEqual(['one'])
    expect(seen.deletes).toBe(1)
  }, 10_000)
})
