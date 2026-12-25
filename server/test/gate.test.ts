import { get } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp, type GateNetwork } from '../src/app.js'
import { makeServices } from '../src/services.js'
import { makeContext } from './helpers.js'

let close: Array<() => Promise<unknown>> = []
afterEach(async () => {
  await Promise.all(close.map((c) => c()))
  close = []
})

const GATE: GateNetwork = { address: '127.0.0.1', prefix: 32 }

/** Listens on every interface, as in the container; 127.0.0.1 and 127.0.0.2 stand for its two networks. */
async function serve(gate?: GateNetwork) {
  const ctx = makeContext()
  const app = await buildApp(ctx, makeServices(ctx), { serveWeb: true, gate })
  await app.listen({ port: 0, host: '0.0.0.0' })
  close.push(() => app.close())
  const { port } = app.server.address() as { port: number }
  return { own: `http://127.0.0.1:${port}`, shared: `http://127.0.0.2:${port}` }
}

const statusFrom = (localAddress: string, url: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    get(url, { localAddress, agent: false }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })

describe('UI and API behind the gate', () => {
  it('refuses the API and pages on any other address', async () => {
    const { own, shared } = await serve(GATE)
    expect(await statusFrom('127.0.0.1', `${own}/api/v1/config`)).toBe(200)
    // From the gate's own address, so only the address connected to can be the reason.
    for (const url of ['/api/v1/config', '/%61pi/v1/config', '/api/v1/config?x=/health', '/', '/nope']) {
      expect(await statusFrom('127.0.0.1', shared + url), url).toBe(403)
    }
    const probe = await fetch(`${shared}/api/v1/config/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
      body: JSON.stringify({ kind: 'connection', connection: { transport: 'stdio', command: 'true', args: [] } }),
    })
    expect(probe.status).toBe(403)
  })

  it('refuses a peer outside the gate network, even on the gate address', async () => {
    const { own } = await serve(GATE)
    expect(await statusFrom('127.0.0.2', `${own}/api/v1/config`)).toBe(403)
  })

  it('keeps liveness and the MCP endpoints, with their own guard, on every address', async () => {
    const { shared } = await serve(GATE)
    expect((await fetch(`${shared}/health`)).status).toBe(200)
    // 404 is the endpoints' own answer while disabled, not the gate's 403.
    for (const url of ['/mcp', '/mcp/admin']) {
      expect((await fetch(shared + url, { method: 'POST' })).status, url).toBe(404)
    }
  })

  it('serves everything on every address when no gate network is set', async () => {
    const { shared } = await serve()
    expect((await fetch(`${shared}/api/v1/config`)).status).toBe(200)
  })
})
