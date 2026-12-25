import { lookup } from 'node:dns/promises'
import { networkInterfaces } from 'node:os'
import { ConfigStore } from './config/store.js'
import { openDb } from './db/index.js'
import { firstBoot } from './firstboot.js'
import { pathsFor } from './paths.js'
import { buildApp, type GateNetwork } from './app.js'
import type { AppContext } from './context.js'
import { makeServices } from './services.js'

const log = (msg: string) => console.log(`[aube] ${msg}`)

/** The network on which `host` is this container's own name. Throws if there is none. */
async function gateNetwork(host: string): Promise<GateNetwork> {
  const { address } = await lookup(host, { family: 4 })
  const own = Object.values(networkInterfaces()).flat().find((i) => i?.address === address)
  if (!own?.cidr) throw new Error(`AUBE_UI_HOST=${host} resolves to ${address}, which is not an address of this container`)
  return { address, prefix: Number(own.cidr.split('/')[1]) }
}

async function main() {
  const paths = pathsFor(process.env.AUBE_DATA_DIR ?? './data')
  firstBoot(paths, log)
  const config = new ConfigStore(paths.config, log)
  const db = openDb(paths.db)
  const ctx: AppContext = { paths, config, db, log, now: () => new Date() }
  const svc = makeServices(ctx)

  // If the name does not resolve, the boot fails rather than serving the UI and API everywhere.
  const uiHost = process.env.AUBE_UI_HOST
  const gate = uiHost ? await gateNetwork(uiHost) : undefined

  const app = await buildApp(ctx, svc, { serveWeb: true, gate })
  const port = Number(process.env.AUBE_PORT ?? 8080)
  await app.listen({ host: '0.0.0.0', port })
  log(`listening on :${port}, data in ${paths.root}`)
  if (gate) log(`UI and API only on ${uiHost} (${gate.address}/${gate.prefix})`)
  svc.scheduler.start()

  const stop = async () => {
    svc.scheduler.stop()
    await app.close().catch(() => undefined)
    db.$client.close()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
