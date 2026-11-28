import { createServer } from 'node:http'
import { createApp } from './app.mjs'
import { createRouter, send } from './http/util.mjs'
import { schoolRoutes } from './http/routes-school.mjs'
import { deskRoutes } from './http/routes-desk.mjs'
import { createIngestRoutes } from './http/routes-ingest.mjs'
import { loadConfig } from './config.mjs'

export async function createHttpServer(options = {}) {
  const app = options.app ?? await createApp({ config: options.config, clock: options.clock })
  const routes = [
    ...schoolRoutes,
    ...deskRoutes,
    ...createIngestRoutes(app.config.ingestSecret),
  ]
  const router = createRouter(routes)
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, service: 'observatory-classroom' })
    }
    return router(req, res, app)
  })
  return { server, app }
}

if (process.argv[1] && new URL(import.meta.url).href === new URL(`file://${process.argv[1]}`).href) {
  const config = loadConfig()
  const { server, app } = await createHttpServer({ config })
  const stop = app.control.startReconciler(config.pollIntervalMs)
  server.listen(config.port, '127.0.0.1', () => {
    console.log(`联课服务监听 http://127.0.0.1:${server.address().port}，对接方 ${config.consoleBaseUrl}`)
  })
  const shutdown = () => {
    stop()
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
