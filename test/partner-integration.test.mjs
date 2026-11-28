import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { createConsoleClient } from '../src/console-client.mjs'
import { createApp } from '../src/app.mjs'
import { createClock } from '../src/clock.mjs'

// 与 sim/partner.mjs 的真实重放协议联调：
// 服务端控制台客户端必须按 fixtures/partner-http.json 的形状发请求并理解 202/409/轮询语义。
test('控制台客户端与回放对接方完成控制代次 202→waiting→applied 流程', async () => {
  const contract = await loadPartnerContract()
  const partner = createPartner(contract)
  await new Promise((resolve) => partner.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${partner.address().port}`
  const client = createConsoleClient({ baseUrl: base, station: 'OBS' })

  try {
    const accepted = await client.requestControl({ instrument: 'I2', prior: 17, holder: 'O6' })
    assert.deepEqual(accepted, { operation: 'C71', confirmed: false })

    const waiting = await client.getControl('C71')
    assert.deepEqual(waiting, { current: 17, state: 'waiting' })

    const applied = await client.getControl('C71')
    assert.equal(applied.state, 'applied')
    assert.equal(applied.current, 18)
    assert.equal(applied.retired, 17)
  } finally {
    await new Promise((resolve) => partner.close(resolve))
  }
})

test('代次前提不符时回放 409 被映射为 GENERATION_CONFLICT', async () => {
  const contract = await loadPartnerContract()
  const partner = createPartner(contract)
  await new Promise((resolve) => partner.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${partner.address().port}`
  const client = createConsoleClient({ baseUrl: base, station: 'OBS' })
  try {
    await client.requestControl({ instrument: 'I2', prior: 17, holder: 'O6' }) // 先消费 202
    await assert.rejects(
      client.requestControl({ instrument: 'I2', prior: 17, holder: 'O6' }),
      (err) => err.code === 'GENERATION_CONFLICT',
    )
  } finally {
    await new Promise((resolve) => partner.close(resolve))
  }
})

test('网络错误映射为 CONSOLE_UNREACHABLE，不暴露为成功', async () => {
  const partner = createPartner(await loadPartnerContract())
  await new Promise((resolve) => partner.listen(0, '127.0.0.1', resolve))
  const port = partner.address().port
  const client = createConsoleClient({ baseUrl: `http://127.0.0.1:${port}`, station: 'OBS' })
  await new Promise((resolve) => partner.close(resolve))
  await assert.rejects(
    client.requestControl({ instrument: 'I2', prior: 17, holder: 'O6' }),
    (err) => err.code === 'CONSOLE_UNREACHABLE',
  )
})

test('服务装配后可直接消费 exposure-feed 回放信封', async () => {
  const clock = createClock('2026-12-05T01:30:00Z')
  const app = await createApp({
    clock,
    config: {
      port: 0, station: 'OBS', consoleBaseUrl: 'http://127.0.0.1:1',
      ingestSecret: 's', hmacSecret: 'h', pollIntervalMs: 9999, seedGeneration: 17,
      deskFixture: new URL('../fixtures/desk.json', import.meta.url),
    },
  })
  app.booking.register({
    school: 'S4', group: 'G25', teacher: 'T4', instrument: 'I2', mode: 'wide',
    start: '2026-12-05T01:00:00Z', end: '2026-12-05T02:00:00Z', exposures: 3,
  })
  const feed = JSON.parse(await readFile(new URL('../fixtures/exposure-feed.json', import.meta.url), 'utf8'))
  const results = app.exposure.ingest(feed)
  assert.equal(results.length, 4)
  assert.equal(results.filter((r) => r.duplicate).length, 1, '第四条重复 image 信封判重')

  const e51 = app.store.getExposure('E51')
  assert.equal(e51.status, 'accepted')
  assert.equal(e51.images.length, 1)
  assert.equal(e51.ownership.group, 'G25')

  const e52 = app.store.getExposure('E52')
  assert.equal(e52.status, 'rejected')
  assert.equal(e52.refunded, true)
})
