// 把 fixtures/exposure-feed.json 的成像信封回放到运行中的联课服务。
// 用法：node scripts/replay-feed.mjs [feedPath]
// 依赖环境变量：SERVICE_URL（默认 http://127.0.0.1:4200）、INGEST_SECRET（默认 dev-ingest-secret）
import { readFile } from 'node:fs/promises'

const serviceUrl = process.env.SERVICE_URL ?? 'http://127.0.0.1:4200'
const secret = process.env.INGEST_SECRET ?? 'dev-ingest-secret'
const feedPath = process.argv[2] ?? new URL('../fixtures/exposure-feed.json', import.meta.url)

const envelopes = JSON.parse(await readFile(feedPath, 'utf8'))
const response = await fetch(serviceUrl.replace(/\/$/, '') + '/v1/ingest/exposure-events', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-ingest-secret': secret },
  body: JSON.stringify(envelopes),
})
const body = await response.json()
console.log(JSON.stringify({ status: response.status, count: envelopes.length, body }, null, 2))
if (!response.ok) process.exitCode = 1
