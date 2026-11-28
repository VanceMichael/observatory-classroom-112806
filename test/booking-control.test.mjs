import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startHarness, sampleBooking } from './helpers.mjs'

test('报名保留课程窗口与额度，相撞课程互相可见但无法同时持权', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const first = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    assert.equal(first.status, 201)
    assert.equal(first.body.quota.available, 2)
    assert.deepEqual(first.body.conflicts, [])

    const second = await call('POST', '/v1/bookings', sampleBooking({
      school: 'S8',
      group: 'G39',
      teacher: 'T8',
      mode: 'narrow',
      start: '2026-12-05T01:40:00Z',
      end: '2026-12-05T02:40:00Z',
      exposures: 1,
    }), identities.otherSchool)
    assert.equal(second.status, 201)
    assert.equal(second.body.conflicts.length, 1)
    assert.equal(second.body.conflicts[0].group, 'G25')

    const firstAgain = await call('GET', `/v1/bookings/${first.body.id}`, identities.schoolAdmin)
    assert.equal(firstAgain.body.conflicts.length, 1)

    // 第一节拿到 applied 代次后，第二节申请被冲突拦截。
    const requested = await call('POST', `/v1/bookings/${first.body.id}/control`, undefined, identities.teacherT4)
    assert.equal(requested.status, 200)
    assert.equal(requested.body.status, 'waiting')
    await harness.fake.confirmAll()
    const applied = await call('GET', `/v1/grants/${requested.body.id}`, identities.teacherT4)
    assert.equal(applied.status, 200)
    assert.equal(applied.body.status, 'applied')
    assert.equal(applied.body.generation, 18)
    assert.equal(applied.body.retiredGeneration, 17)

    const blocked = await call('POST', `/v1/bookings/${second.body.id}/control`, undefined, {
      role: 'school', school: 'S8', group: 'G39', teacher: 'T8',
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.error.code, 'CONFLICT')
  } finally {
    await harness.stop()
  }
})

test('控台未 applied 前不开放远程控制，轮询确认后才放行', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    const grant = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, identities.teacherT4)
    assert.equal(grant.body.status, 'waiting')

    const blocked = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E-BEFORE-CONFIRM',
    }, identities.teacherT4)
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.error.code, 'GRANT_NOT_CONFIRMED')

    await harness.fake.confirmAll()
    const synced = await call('GET', `/v1/grants/${grant.body.id}`, identities.teacherT4)
    assert.equal(synced.body.status, 'applied')

    const submitted = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E51',
    }, identities.teacherT4)
    assert.equal(submitted.status, 202)
    assert.equal(submitted.body.phase, 'queued')
    assert.equal(submitted.body.ticket, 18)
  } finally {
    await harness.stop()
  }
})

test('窗口外不能申请远程控制，非本组老师无法操作', async () => {
  const harness = await startHarness({ startAt: '2026-12-05T00:30:00Z' })
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    const early = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, identities.teacherT4)
    assert.equal(early.status, 409)
    assert.equal(early.body.error.code, 'WINDOW_CLOSED')

    const stranger = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, {
      role: 'school', school: 'S4', group: 'G25', teacher: 'T9',
    })
    assert.equal(stranger.status, 403)
  } finally {
    await harness.stop()
  }
})

test('代次前提冲突时控台 409，服务拒绝开放控制', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    harness.fake.injectNext409()
    const conflicted = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, identities.teacherT4)
    assert.equal(conflicted.status, 409)
    assert.equal(conflicted.body.error.code, 'GENERATION_CONFLICT')
  } finally {
    await harness.stop()
  }
})
