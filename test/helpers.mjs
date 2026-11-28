import { once } from 'node:events'
import { createHttpServer } from '../src/server.mjs'
import { createClock } from '../src/clock.mjs'
import { createFakeConsole } from '../sim/fake-console.mjs'

// 端到端测试环境：假控台 + 联课 HTTP 服务，时钟可手动推进。
export async function startHarness(options = {}) {
  const fake = createFakeConsole({ instruments: { I2: { generation: 17 } } })
  const consoleUrl = await fake.listen()
  const clock = createClock(options.startAt ?? '2026-12-05T01:05:00Z')
  const { server, app } = await createHttpServer({
    config: {
      port: 0,
      station: 'OBS',
      consoleBaseUrl: consoleUrl,
      ingestSecret: 'test-secret',
      hmacSecret: 'test-hmac',
      pollIntervalMs: 10_000,
      seedGeneration: 17,
      deskFixture: new URL('../fixtures/desk.json', import.meta.url),
    },
    clock,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  function call(method, path, ...rest) {
    // 兼容 call(method, path, identity)、call(method, path, body, identity)
    // 以及 call(method, path, body, undefined, identity) 等测试写法。
    const isIdentity = (value) =>
      value !== null && typeof value === 'object' &&
      !Array.isArray(value) && typeof value.role === 'string'
    const identity = [...rest].reverse().find(isIdentity) ?? {}
    const body = rest.find((value) =>
      value !== undefined && value !== identity && !isIdentity(value))
    const headers = { 'content-type': 'application/json' }
    for (const [key, value] of Object.entries(identity)) {
      if (value === null || value === undefined) continue
      headers['x-' + key] = String(value)
    }
    return fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (response) => ({
      status: response.status,
      body: await response.json().catch(() => null),
    }))
  }

  const schoolAdmin = { role: 'school-admin', school: 'S4' }
  const teacherT4 = { role: 'school', school: 'S4', group: 'G25', teacher: 'T4' }
  const teacherT5 = { role: 'school', school: 'S4', group: 'G25', teacher: 'T5' }
  const otherSchool = { role: 'school-admin', school: 'S8' }
  const operator = { role: 'operator', operator: 'O6' }

  async function ingest(envelopes) {
    const response = await fetch(base + '/v1/ingest/exposure-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ingest-secret': 'test-secret' },
      body: JSON.stringify(envelopes),
    })
    return { status: response.status, body: await response.json() }
  }

  return {
    base,
    app,
    clock,
    fake,
    call,
    ingest,
    identities: { schoolAdmin, teacherT4, teacherT5, otherSchool, operator },
    async stop() {
      await new Promise((resolve) => server.close(resolve))
      await fake.close()
    },
  }
}

export const sampleBooking = (overrides = {}) => ({
  school: 'S4',
  group: 'G25',
  teacher: 'T4',
  instrument: 'I2',
  mode: 'wide',
  start: '2026-12-05T01:00:00Z',
  end: '2026-12-05T02:00:00Z',
  exposures: 2,
  ...overrides,
})

export { once }
