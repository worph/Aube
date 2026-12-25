import { promises as fs, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { appendMessage, startThread } from '../src/chat/thread.js'
import { listTools } from '../src/mcp/client.js'
import { MemoryStore } from '../src/memory/store.js'
import { briefView, createRun, dayRunId, getRun, listArtifacts, updateRun } from '../src/run/store.js'
import { makeServices } from '../src/services.js'
import { findTool, resultText, runTool } from '../src/tools/index.js'
import { fakeLlm, validAnswer, type Step } from './fake-llm.js'
import { makeContext } from './helpers.js'

/** What must survive a failure, a restart or two callers at once. */

let closers: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(closers.map((c) => c()))
  closers = []
})

describe('memory when a step fails', () => {
  async function setup() {
    const ctx = makeContext()
    const mem = new MemoryStore(ctx)
    await mem.write('a.md', 'one', { by: 'ui' })
    await mem.write('a.md', 'two', { by: 'ui' })
    const breakJournal = () => ctx.db.$client.exec(`create trigger broken before insert on memory_journal begin select raise(abort, 'disk full'); end`)
    return { ctx, mem, breakJournal }
  }

  it('does not touch the files when the journal cannot be written', async () => {
    const { ctx, mem, breakJournal } = await setup()
    const first = mem.history('a.md').at(-1)!.id
    // Edited outside Aube: no journal row holds this content.
    writeFileSync(path.join(ctx.paths.memory, 'a.md'), 'by hand')
    breakJournal()
    const writeFile = vi.spyOn(fs, 'writeFile')
    await expect(mem.delete('a.md', { by: 'ui' })).rejects.toThrow(/disk full/)
    await expect(mem.write('a.md', 'three', { by: 'ui' })).rejects.toThrow(/disk full/)
    await expect(mem.restore(first, { by: 'ui' })).rejects.toThrow(/disk full/)
    await expect(mem.write('sub/new.md', 'new', { by: 'ui' })).rejects.toThrow(/disk full/)
    expect(writeFile).not.toHaveBeenCalled()
    expect(await mem.read('a.md')).toMatchObject({ text: 'by hand' })
    expect(readdirSync(ctx.paths.memory).sort()).toEqual(['MEMORY.md', 'a.md'])
  })

  it('does not journal a delete that failed', async () => {
    const { mem } = await setup()
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('read-only'))
    await expect(mem.delete('a.md', { by: 'ui' })).rejects.toThrow(/read-only/)
    expect(mem.history('a.md').map((e) => e.action)).toEqual(['write', 'write'])
    expect(await mem.read('a.md')).toMatchObject({ text: 'two' })
  })

  it('does not journal a write or a restore that failed', async () => {
    const { mem } = await setup()
    const first = mem.history('a.md').at(-1)!.id
    vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('ENOSPC'))
    await expect(mem.write('a.md', 'three', { by: 'ui' })).rejects.toThrow(/ENOSPC/)
    await expect(mem.restore(first, { by: 'ui' })).rejects.toThrow(/ENOSPC/)
    expect(mem.history('a.md').map((e) => e.action)).toEqual(['write', 'write'])
    expect(await mem.read('a.md')).toMatchObject({ text: 'two' })
  })
})

describe('settings', () => {
  it('keeps both of two concurrent settings_save changes', async () => {
    const ctx = makeContext()
    const t = { ctx, svc: makeServices(ctx), by: 'mcp:admin', runId: null }
    const save = (patch: object) => runTool(findTool('settings_save', 'chat')!, { patch }, t)
    const [a, b] = await Promise.all([save({ notify_at: '08:15' }), save({ run_at: '04:10' })])
    expect(ctx.config.raw()).toMatchObject({ notify_at: '08:15', run_at: '04:10' })
    // Each answer reports its own change only.
    expect(resultText(a)).not.toContain('run_at')
    expect(resultText(b)).not.toContain('notify_at')
  })

  it('refuses an unknown time zone', async () => {
    const ctx = makeContext()
    await expect(ctx.config.save({ ...ctx.config.raw(), timezone: 'Europe/Pariss' })).rejects.toThrow(/timezone: unknown time zone/)
    await expect(ctx.config.save({ ...ctx.config.raw(), timezone: 'America/New_York' })).resolves.toMatchObject({ timezone: 'America/New_York' })
  })

  it('refuses a time zone reference that does not resolve to a known zone', async () => {
    const ctx = makeContext()
    const before = readFileSync(ctx.paths.config, 'utf8')
    const save = () => ctx.config.save({ ...ctx.config.raw(), timezone: '${ZZ_TZ}' })
    vi.stubEnv('ZZ_TZ', undefined)
    await expect(save()).rejects.toThrow(/timezone: \$\{ZZ_TZ\} is unset or not a known time zone/)
    vi.stubEnv('ZZ_TZ', 'Europe/Pariss')
    const err = await save().catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    // The value of a variable never goes back to the browser.
    expect((err as Error).message).not.toContain('Pariss')
    expect(readFileSync(ctx.paths.config, 'utf8')).toBe(before)
    vi.stubEnv('ZZ_TZ', 'America/New_York')
    await expect(save()).resolves.toMatchObject({ timezone: '${ZZ_TZ}' })
    expect(ctx.config.get().timezone).toBe('America/New_York')
  })
})

describe('a run interrupted by a restart', () => {
  async function setup(baseUrl?: string) {
    const fake = await fakeLlm([{ content: validAnswer() }])
    closers.push(fake.close)
    const ctx = makeContext()
    ctx.now = () => new Date('2026-11-04T08:00:00Z') // 09:00 Paris: past run_at and notify_at
    await ctx.config.save({ ...ctx.config.raw(), llm: { ...ctx.config.raw().llm, base_url: baseUrl ?? fake.url, model: 'm', api_key: '' } })
    const dead = createRun(ctx, { date: '2026-11-04', kind: 'scheduled', phase: 'morning', toolMode: 'backend', model: 'm' }).id
    updateRun(ctx, dead, { status: 'RUNNING' })
    const svc = makeServices(ctx)
    closers.push(() => svc.scheduler.stop())
    return { ctx, svc, dead }
  }

  it('is settled at boot and run again', async () => {
    const { ctx, svc, dead } = await setup()
    svc.scheduler.start()
    expect(getRun(ctx, dead)).toMatchObject({ status: 'FAILED', failureClass: 'interrupted' })
    const id = svc.runner.activeRunId()!
    expect(id).toBeTypeOf('number')
    await svc.runner.finished.get(id)
    expect(getRun(ctx, id)!.status).toBe('NOTIFIED')
    expect(dayRunId(ctx, '2026-11-04')).toBe(id)
    // Replaced, so it leaves no failure brief of its own.
    expect(briefView(ctx, dead)).toBeUndefined()
  })

  it('gets a failure brief, notified, when it cannot be run again', async () => {
    const { ctx, svc, dead } = await setup('')
    svc.scheduler.start()
    expect(svc.runner.activeRunId()).toBeNull()
    expect(briefView(ctx, dead)!.shape).toBe('failure')
    expect(getRun(ctx, dead)!.notifiedAt).not.toBeNull()
  })
})

describe('chat confirmation', () => {
  it('runs a proposal once when it is confirmed twice at the same time', async () => {
    const ctx = makeContext()
    const svc = makeServices(ctx)
    const app = await buildApp(ctx, svc)
    closers.push(() => app.close())
    await svc.memory.write('old.md', 'x', { by: 'ui' })
    const m = appendMessage(ctx, { threadId: startThread(ctx), role: 'tool', tool: 'memory_delete', args: { path: 'old.md' }, confirmWith: 'Delete old.md' })
    const confirm = () => app.inject({ method: 'POST', url: '/api/v1/chat/confirm', payload: { messageId: m.id, decision: 'confirm' } })
    const answers = await Promise.all([confirm(), confirm()])
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect(answers.find((r) => r.statusCode === 200)!.json().message.ok).toBe(true)
  })
})

describe('tool loop failure', () => {
  it('keeps the trace and the usage of the rounds before a failed call', async () => {
    const write = (path: string): Step => ({ toolCalls: [{ id: path, type: 'function', function: { name: 'memory_write', arguments: JSON.stringify({ path, content: 'x' }) } }] })
    const fake = await fakeLlm([write('x1.md'), { status: 500 }, write('x3.md'), { status: 500 }])
    closers.push(fake.close)
    const ctx = makeContext()
    await ctx.config.save({ ...ctx.config.raw(), llm: { ...ctx.config.raw().llm, base_url: fake.url, model: 'm', api_key: '', tool_mode: 'aube', tool_connections: [] } })
    const svc = makeServices(ctx)
    const id = svc.runner.start('preview')
    await svc.runner.finished.get(id)
    expect(getRun(ctx, id)).toMatchObject({ status: 'FAILED', failureClass: 'error', inputTokens: 200, outputTokens: 40 })
    const traces = listArtifacts(ctx, id).filter((a) => a.kind === 'tool_trace')
    expect(traces.map((a) => JSON.parse(a.body).calls.map((c: any) => c.args.path))).toEqual([['x1.md'], ['x3.md']])
  })
})

describe('listTools', () => {
  /** A minimal MCP server whose `tools/list` answers with `page(cursor)`. */
  async function server(page: (cursor?: string) => { name: string; nextCursor?: string }) {
    const app = Fastify()
    app.get('/mcp', async (_req, reply) => reply.code(405).send())
    app.post('/mcp', async (req, reply) => {
      const { id, method, params } = req.body as { id?: number; method: string; params?: any }
      if (id === undefined) return reply.code(202).send()
      if (method === 'initialize') {
        return { jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'paged', version: '1' } } }
      }
      const { name, nextCursor } = page(params?.cursor)
      return { jsonrpc: '2.0', id, result: { tools: [{ name, inputSchema: { type: 'object' } }], ...(nextCursor ? { nextCursor } : {}) } }
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    closers.push(() => app.close())
    return { transport: 'http' as const, via: 'direct' as const, url: `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp` }
  }

  it('reads every page', async () => {
    const conn = await server((cursor) => (cursor === '2' ? { name: 'two' } : { name: 'one', nextCursor: '2' }))
    expect((await listTools(conn)).map((t) => t.name)).toEqual(['one', 'two'])
  })

  it('stops on a server that repeats its cursor', async () => {
    const conn = await server(() => ({ name: 'again', nextCursor: 'same' }))
    await expect(listTools(conn)).rejects.toThrow(/never ends/)
  })
})
