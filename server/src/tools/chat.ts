import { z } from 'zod'
import { ConnectionSchema, type AubeConfig, type Connection } from '@aube/shared'
import { validate } from '../config/store.js'
import { interpolate, missingVars, referencedVars } from '../config/interpolate.js'
import { complete } from '../llm/client.js'
import { probe } from '../llm/client.js'
import { discoverCatalogue, listTools, looksLikeBeacon } from '../mcp/client.js'
import { currentPrompt, getPromptVersion, listPromptVersions, savePrompt } from '../prompt/store.js'
import { RunBusy } from '../run/runner.js'
import { defineTool, error, json, text, type ToolContext } from './registry.js'

/** Chat tools (ARCHITECTURE §6.4): also served by the admin MCP endpoint; never by the run's endpoint or tool loop. */

export function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === null) return undefined
  if (!isObj(base) || !isObj(patch)) return patch
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    const merged = deepMerge(base[k], v)
    if (merged === undefined) delete out[k]
    else out[k] = merged
  }
  return out
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Changed leaves between two configs, `path: before → after`. */
export function configChanges(before: unknown, after: unknown, at = ''): string[] {
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    return [...keys].flatMap((k) => configChanges(before[k], after[k], at ? `${at}.${k}` : k))
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [`${at}: ${JSON.stringify(before) ?? '(unset)'} → ${JSON.stringify(after) ?? '(removed)'}`]
}

function lineSummary(before: string, after: string): string {
  const a = new Set(before.split('\n'))
  const b = new Set(after.split('\n'))
  const removed = before.split('\n').filter((l) => !b.has(l) && l.trim())
  const added = after.split('\n').filter((l) => !a.has(l) && l.trim())
  return [...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)].join('\n') || '(no change)'
}

/**
 * The connection a test tool probes: a configured one by name (its `${VAR}` references resolved), or
 * a caller-supplied candidate taken literally. A candidate never resolves `${VAR}` (that would send a
 * server secret to a target the caller chose) and is never a stdio command (that would run it here).
 */
function connectionToProbe(name: string | undefined, connection: Connection | undefined, t: ToolContext): Connection | string {
  if (connection) {
    if (connection.transport === 'stdio') return 'a candidate stdio connection cannot be tested here; save it in Settings and test it by name'
    if (referencedVars(connection).length) return 'a candidate connection cannot hold ${VAR} references; save it in Settings and test it by name'
    return connection
  }
  const conn = name ? t.ctx.config.raw().connections[name] : undefined
  if (!conn) return name ? `no connection named "${name}"` : 'give a connection name or a connection object'
  return interpolate(conn)
}

export const chatTools = [
  defineTool({
    name: 'prompt_get',
    title: 'Read the master prompt',
    description:
      'The current master prompt (what goes into the brief) and its version id, or an older version by id (from prompt_versions). To restore an old version, prompt_save its text with the note "restored #N".',
    input: { version: z.number().int().positive().optional() },
    scope: ['chat'],
    writes: false,
    handler: async ({ version }, t) => {
      const current = currentPrompt(t.ctx)
      if (version === undefined || version === current.version.id) return text(`Version #${current.version.id} (current):\n\n${current.body}`)
      const v = getPromptVersion(t.ctx, version)
      if (!v) return error(`no master prompt version #${version}`)
      return text(`Version #${v.id} (${v.savedAt}, by ${v.savedBy}${v.note ? `, "${v.note}"` : ''}; the current one is #${current.version.id}):\n\n${v.body}`)
    },
  }),
  defineTool({
    name: 'prompt_versions',
    title: 'Master prompt history',
    description: 'Saved versions of the master prompt: id, when, by whom, note.',
    input: {},
    scope: ['chat'],
    writes: false,
    handler: async (_a, t) => json(listPromptVersions(t.ctx, 20).map(({ body: _b, ...v }) => v)),
  }),
  defineTool({
    name: 'prompt_save',
    title: 'Save the master prompt',
    description: 'Replace the master prompt with a new full text (always the whole text, not a fragment), saved as a new version; older versions stay in history. The next run uses it. How to write one: aube_guide topic master-prompt.',
    input: { body: z.string().min(1).max(100_000), note: z.string().max(200).optional() },
    scope: ['chat'],
    writes: true,
    confirm: ({ body }, t) => `Save the master prompt as a new version:\n\n${lineSummary(currentPrompt(t.ctx).body, body)}`,
    handler: async ({ body, note }, t) => {
      const v = savePrompt(t.ctx, body, t.by.startsWith('mcp:') ? 'mcp' : 'chat', note)
      return text(`Saved as version #${v.id}. The next run uses it.`)
    },
  }),
  defineTool({
    name: 'settings_get',
    title: 'Read the settings',
    description: 'The current configuration (secrets appear as ${VAR} references) and the environment variables it references that are unset.',
    input: {},
    scope: ['chat'],
    writes: false,
    handler: async (_a, t) => {
      const raw = t.ctx.config.raw()
      return json({ config: raw, missingVars: missingVars(raw) })
    },
  }),
  defineTool({
    name: 'settings_save',
    title: 'Change settings',
    description:
      'Change the configuration with a partial object merged into the current one (null removes a key; a list such as addons is replaced whole). Example: {"llm":{"base_url":"http://claude-code:9091/v1","model":"sonnet"}} or {"notify_at":"07:30"}. Secrets must be ${VAR} references (set values with secret_set). Validated, and refused with the reason if invalid. Every key is explained in aube_guide topic settings.',
    input: { patch: z.record(z.string(), z.unknown()) },
    scope: ['chat'],
    writes: true,
    confirm: ({ patch }, t) => {
      const before = t.ctx.config.raw()
      const next = validate(deepMerge(before, patch))
      return `Change these settings:\n\n${configChanges(before, next).join('\n') || '(no change)'}`
    },
    handler: async ({ patch }, t) => {
      let before: unknown
      const saved = await t.ctx.config.update((current) => {
        before = current
        return deepMerge(current, patch)
      })
      return text(`Saved:\n${configChanges(before, saved).join('\n') || '(no change)'}`)
    },
  }),
  defineTool({
    name: 'llm_test',
    title: 'Test the LLM endpoint',
    description: 'Probe the configured LLM endpoint (or a candidate given as a partial llm object): list models, then a one-word completion.',
    input: { llm: z.record(z.string(), z.unknown()).optional() },
    scope: ['chat'],
    // It sends the LLM bearer to a URL: guarded like a write while a run is in progress (§6.4).
    writes: true,
    handler: async ({ llm }, t) => {
      const candidate = llm ?? {}
      if (referencedVars(candidate).length) return error('a candidate llm object cannot hold ${VAR} references; save it with settings_save and test it with no arguments')
      const configured = interpolate(t.ctx.config.raw().llm)
      const l = { ...configured, ...candidate } as AubeConfig['llm']
      // The configured key and extra_body (both ${VAR}-resolved) go only to the configured endpoint.
      if (l.base_url !== configured.base_url) {
        if (!('api_key' in candidate)) l.api_key = ''
        l.extra_body = (candidate.extra_body ?? {}) as AubeConfig['llm']['extra_body']
      }
      return json(await probe({ baseUrl: l.base_url, apiKey: l.api_key, model: l.model, timeoutS: Math.min(l.timeout_s, 60), extraBody: l.extra_body }))
    },
  }),
  defineTool({
    name: 'connection_test',
    title: 'Test an MCP connection',
    description: 'Probe an MCP connection: a configured one by name, or a candidate {transport, url, via}. Lists its tools and says whether it is a Beacon.',
    input: { name: z.string().optional(), connection: ConnectionSchema.optional() },
    scope: ['chat'],
    // It reaches out to a caller-chosen target: guarded like a write while a run is in progress (§6.4).
    writes: true,
    handler: async ({ name, connection }, t) => {
      const conn = connectionToProbe(name, connection, t)
      if (typeof conn === 'string') return error(conn)
      const tools = await listTools(conn)
      return json({ ok: true, beacon: looksLikeBeacon(tools), tools: tools.map((x) => x.name) })
    },
  }),
  defineTool({
    name: 'beacon_discover',
    title: 'Discover a Beacon',
    description: 'List the servers and tools behind a Beacon (a configured connection by name, or a candidate connection).',
    input: { name: z.string().optional(), connection: ConnectionSchema.optional() },
    scope: ['chat'],
    // It reaches out to a caller-chosen target: guarded like a write while a run is in progress (§6.4).
    writes: true,
    handler: async ({ name, connection }, t) => {
      const conn = connectionToProbe(name, connection, t)
      if (typeof conn === 'string') return error(conn)
      const cat = await discoverCatalogue(conn)
      return text(cat.servers.map((s) => `## ${s.name}\n${s.tools.map((x) => `- ${x.name}${x.description ? ` — ${x.description.slice(0, 120)}` : ''}`).join('\n')}`).join('\n\n'))
    },
  }),
  defineTool({
    name: 'backend_ask',
    title: 'Ask the nightly backend',
    description:
      'Send one plain question to the LLM backend that prepares the brief, with its own tools available (e.g. "Which MCP tools can you use? List them."). Its answer is its own description, not a guarantee.',
    input: { question: z.string().min(1).max(4000) },
    scope: ['chat'],
    writes: false,
    handler: async ({ question }, t) => {
      const llm = t.ctx.config.get().llm
      const c = await complete({ baseUrl: llm.base_url, apiKey: llm.api_key, model: llm.model, timeoutS: 90, extraBody: llm.extra_body }, [{ role: 'user', content: question }])
      return text(c.content)
    },
  }),
  defineTool({
    name: 'run_preview',
    title: 'Preview the brief',
    description:
      "Start a preview run now with the current master prompt: it does not notify and does not replace the day's brief. phase 'evening' previews tomorrow's evening run (with the wake-up time). Returns the run id at once; a run takes about 1–5 minutes; read the result with run_get (also shown on the app's Master prompt page).",
    input: { phase: z.enum(['morning', 'evening']).optional() },
    scope: ['chat'],
    writes: false,
    handler: async (a, t) =>
      text(`Preview run #${t.svc.runner.start('preview', undefined, a.phase ?? 'morning')} started. It takes about 1–5 minutes; read it with run_get (or on the Master prompt page).`),
  }),
  defineTool({
    name: 'run_now',
    title: 'Run the brief now',
    description:
      "Run today's brief now (phase 'morning', the default; it replaces today's brief and notifies if the notify time has passed), or prepare tomorrow's evening preview now (phase 'evening'; notified when ready). Returns the run id; follow it with run_get.",
    input: { phase: z.enum(['morning', 'evening']).optional() },
    scope: ['chat'],
    writes: true,
    confirm: (a) =>
      a.phase === 'evening'
        ? "Prepare tomorrow's evening preview now? You are notified when it is ready."
        : "Run today's brief now? It replaces today's brief and notifies you if the notify time has already passed.",
    handler: async (a, t) => {
      try {
        return text(`Run #${t.svc.runner.start('manual', undefined, a.phase ?? 'morning')} started. It takes about 1–5 minutes; read it with run_get (or on the Briefs page).`)
      } catch (err) {
        if (err instanceof RunBusy) return error(err.message)
        throw err
      }
    },
  }),
]
