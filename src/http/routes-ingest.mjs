import { timingSafeEqual } from 'node:crypto'
import { AppError } from '../errors.mjs'
import { send } from './util.mjs'

// 成像事件回放入口。信封示例见 fixtures/exposure-feed.json：
// event 取 image | accepted | rejected | completed，同内容信封按哈希去重。
export function createIngestRoutes(secret) {
  function check(secretHeader) {
    const expected = Buffer.from(String(secret))
    const given = Buffer.from(String(secretHeader ?? ''))
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new AppError(401, 'UNAUTHENTICATED', '成像事件密钥无效')
    }
  }

  return [
    ['POST', '/v1/ingest/exposure-events', ({ app, req, body, res }) => {
      check(req.headers['x-ingest-secret'])
      const envelopes = Array.isArray(body) ? body : [body]
      send(res, 200, { results: app.exposure.ingest(envelopes) })
    }, { auth: 'custom' }],
  ]
}
