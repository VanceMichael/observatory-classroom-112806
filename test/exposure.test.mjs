import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startHarness, sampleBooking } from './helpers.mjs'

async function establishRemote(harness, bookingId) {
  const { call, identities } = harness
  const grant = await call('POST', `/v1/bookings/${bookingId}/control`, undefined, identities.teacherT4)
  await harness.fake.confirmAll()
  await call('GET', `/v1/grants/${grant.body.id}`, identities.teacherT4)
  return grant.body.id
}

test('成像数据先于受理、重复与晚到均按 ref 幂等归并', async () => {
  const harness = await startHarness()
  const { call, ingest, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)
    const submitted = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E51',
    }, identities.teacherT4)
    assert.equal(submitted.status, 202)

    // 先到图像帧（先于受理）、再受理、再重复图像。
    const first = await ingest([
      { event: 'image', station: 'OBS', ticket: 18, ref: 'E51', blob: 'pixel-fixture-51' },
      { event: 'accepted', station: 'OBS', ticket: 18, ref: 'E51', group: 'G25' },
      { event: 'image', station: 'OBS', ticket: 18, ref: 'E51', blob: 'pixel-fixture-51' },
      { event: 'completed', station: 'OBS', ticket: 18, ref: 'E51' },
    ])
    assert.equal(first.status, 200)

    const list = await call('GET', `/v1/bookings/${booking.body.id}/exposures`, identities.teacherT4)
    const exposure = list.body.exposures.find((item) => item.ref === 'E51')
    assert.equal(exposure.status, 'completed')
    assert.equal(exposure.images.length, 1, '重复 blob 只保留一帧')
    assert.equal(exposure.ownership.group, 'G25')
    assert.equal(exposure.ownership.generation, 18)
    assert.equal(list.body.quota.held, 0)
    assert.equal(list.body.quota.consumed, 1)

    // 完全相同的信封重放：全部判重，状态不漂移。
    const replay = await ingest([
      { event: 'image', station: 'OBS', ticket: 18, ref: 'E51', blob: 'pixel-fixture-51' },
      { event: 'accepted', station: 'OBS', ticket: 18, ref: 'E51', group: 'G25' },
    ])
    assert.ok(replay.body.results.every((item) => item.duplicate))
    const again = await call('GET', `/v1/bookings/${booking.body.id}/exposures`, identities.teacherT4)
    assert.equal(again.body.exposures[0].images.length, 1)
  } finally {
    await harness.stop()
  }
})

test('馆内接管明确拒绝的曝光补还额度，未决额度不提前转给下个会话', async () => {
  const harness = await startHarness()
  const { call, ingest, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)

    await call('POST', `/v1/bookings/${booking.body.id}/exposures`, { ref: 'E51' }, identities.teacherT4)
    await call('POST', `/v1/bookings/${booking.body.id}/exposures`, { ref: 'E52' }, identities.teacherT4)

    let view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.deepEqual(view.body.quota, {
      total: 2, held: 2, consumed: 0, refunded: 0, available: 0,
    })

    // E52 因馆内接管被明确拒绝：额度补还。
    const rejected = await ingest([
      { event: 'rejected', station: 'OBS', ticket: 18, ref: 'E52', reason: 'local-takeover' },
    ])
    assert.equal(rejected.body.results[0].refunded, true)
    view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.equal(view.body.quota.held, 1)
    assert.equal(view.body.quota.refunded, 1)
    assert.equal(view.body.quota.available, 1, '补还额度回到可用池，剩余一份继续冻结')

    // E51 仍无终态：它的额度继续冻结；新提交用掉补还回来的那一份后额度再次用尽。
    const reused = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E53',
    }, identities.teacherT4)
    assert.equal(reused.status, 202)
    view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.equal(view.body.quota.held, 2)
    assert.equal(view.body.quota.available, 0, '补还额已被 E53 占用，两份额度全部冻结')
    const exhausted = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E55',
    }, identities.teacherT4)
    assert.equal(exhausted.status, 409)
    assert.equal(exhausted.body.error.code, 'QUOTA_EXHAUSTED')

    // 非接管原因拒绝不补还。
    await ingest([{ event: 'accepted', station: 'OBS', ticket: 18, ref: 'E51', group: 'G25' }])
    await ingest([{ event: 'rejected', station: 'OBS', ticket: 18, ref: 'E53', reason: 'weather' }])
    view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.equal(view.body.quota.refunded, 1, '只有接管拒绝的一份补还')
    assert.equal(view.body.quota.consumed, 1, '天气拒绝仍计入消耗')
    assert.equal(view.body.quota.available, 0, 'E51 未决冻结，E53 天气拒绝计入消耗')

    await ingest([{ event: 'completed', station: 'OBS', ticket: 18, ref: 'E51' }])
    view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.equal(view.body.quota.held, 0)
    assert.equal(view.body.quota.consumed, 2)
    assert.equal(view.body.quota.available, 0)
  } finally {
    await harness.stop()
  }
})

test('曝光归属以受理时代次和身份固化，换师后不随接班人改变', async () => {
  const harness = await startHarness()
  const { call, ingest, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)
    await call('POST', `/v1/bookings/${booking.body.id}/exposures`, { ref: 'E51' }, identities.teacherT4)
    await ingest([
      { event: 'accepted', station: 'OBS', ticket: 18, ref: 'E51', group: 'G25' },
      { event: 'image', station: 'OBS', ticket: 18, ref: 'E51', blob: 'pixel-51' },
    ])

    // 学校授权 T4→T5（desk.json 已登记委托）。
    const switched = await call('POST', `/v1/bookings/${booking.body.id}/teacher-switch`, {
      to: 'T5',
    }, identities.schoolAdmin)
    assert.equal(switched.status, 200)
    assert.equal(switched.body.retiredGrants.length, 1)

    const list = await call('GET', `/v1/bookings/${booking.body.id}/exposures`, identities.teacherT5)
    const exposure = list.body.exposures.find((item) => item.ref === 'E51')
    assert.equal(exposure.ownership.teacherAtAccept, 'T4')
    assert.equal(exposure.ownership.group, 'G25')

    // 未登记的换人委托被拒绝。
    const bad = await call('POST', `/v1/bookings/${booking.body.id}/teacher-switch`, {
      to: 'T9',
    }, identities.schoolAdmin)
    assert.equal(bad.status, 403)
  } finally {
    await harness.stop()
  }
})

test('回放里出现未知 ref 的信封时先建占位，受理到达后再定归属', async () => {
  const harness = await startHarness()
  const { call, ingest, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    const result = await ingest([
      { event: 'image', station: 'OBS', ticket: 99, ref: 'E99', blob: 'pixel-99' },
      { event: 'accepted', station: 'OBS', ticket: 99, ref: 'E99', group: 'G25' },
    ])
    assert.equal(result.status, 200)
    const list = await call('GET', `/v1/bookings/${booking.body.id}/exposures`, identities.teacherT4)
    const exposure = list.body.exposures.find((item) => item.ref === 'E99')
    assert.ok(exposure)
    assert.equal(exposure.status, 'accepted')
    assert.equal(exposure.ownership.group, 'G25')
    assert.equal(exposure.ownership.generation, 99)
  } finally {
    await harness.stop()
  }
})
