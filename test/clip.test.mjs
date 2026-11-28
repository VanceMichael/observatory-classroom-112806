import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startHarness, sampleBooking } from './helpers.mjs'

async function readyExposure(harness, bookingId, ref = 'E51') {
  const { call, ingest, identities } = harness
  const grant = await call('POST', `/v1/bookings/${bookingId}/control`, undefined, identities.teacherT4)
  await harness.fake.confirmAll()
  await call('GET', `/v1/grants/${grant.body.id}`, undefined, identities.teacherT4)
  await call('POST', `/v1/bookings/${bookingId}/exposures`, { ref }, undefined, identities.teacherT4)
  await ingest([
    { event: 'accepted', station: 'OBS', ticket: 18, ref, group: 'G25' },
    { event: 'image', station: 'OBS', ticket: 18, ref, blob: `pixel-${ref}` },
  ])
}

test('学校授权片段后馆方可核验来源，撤回后演示入口立即失效但课程原始结果保留', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await readyExposure(harness, booking.body.id)

    const unauthorized = await call('POST', `/v1/bookings/${booking.body.id}/clips`, {
      ref: 'E51',
    }, { role: 'school', school: 'S8', group: 'G39', teacher: 'T8' })
    assert.equal(unauthorized.status, 403)

    const clip = await call('POST', `/v1/bookings/${booking.body.id}/clips`, {
      ref: 'E51',
      title: '木星广角演示',
    }, identities.teacherT4)
    assert.equal(clip.status, 201)
    const { token } = clip.body

    const verify = await call('GET', `/v1/museum/demo/${clip.body.id}/verify?token=${token}`, undefined, identities.operator)
    assert.equal(verify.body.valid, true)
    assert.equal(verify.body.source.group, 'G25')
    assert.equal(verify.body.source.generation, 18)

    const demo = await call('GET', `/v1/museum/demo/${clip.body.id}?token=${token}`, undefined, identities.operator)
    assert.equal(demo.body.source.ref, 'E51')
    assert.equal(demo.body.images.length, 1)

    // 篡改凭证被拒。
    const bad = await call('GET', `/v1/museum/demo/${clip.body.id}?token=${token.slice(0, -2)}aa`, undefined, identities.operator)
    assert.equal(bad.status, 403)

    // 小组撤回公开许可。
    const revoke = await call('POST', `/v1/clips/${clip.body.id}/revoke`, undefined, identities.teacherT4)
    assert.equal(revoke.status, 200)
    const gone = await call('GET', `/v1/museum/demo/${clip.body.id}?token=${token}`, undefined, identities.operator)
    assert.equal(gone.status, 410)
    assert.equal(gone.body.error.code, 'CLIP_REVOKED')
    const verifyAfter = await call('GET', `/v1/museum/demo/${clip.body.id}/verify?token=${token}`, undefined, identities.operator)
    assert.equal(verifyAfter.body.valid, false)

    // 原始观测成果仍可在课程记录中查看。
    const list = await call('GET', `/v1/bookings/${booking.body.id}/exposures`, identities.teacherT4)
    assert.ok(list.body.exposures.find((item) => item.ref === 'E51'))
  } finally {
    await harness.stop()
  }
})

test('未受理或没有成像数据的曝光不能授权公开', async () => {
  const harness = await startHarness()
  const { call, ingest, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    const grant = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, identities.teacherT4)
    await harness.fake.confirmAll()
    await call('GET', `/v1/grants/${grant.body.id}`, undefined, identities.teacherT4)
    await call('POST', `/v1/bookings/${booking.body.id}/exposures`, { ref: 'E70' }, undefined, identities.teacherT4)

    const notReady = await call('POST', `/v1/bookings/${booking.body.id}/clips`, {
      ref: 'E70',
    }, identities.teacherT4)
    assert.equal(notReady.status, 409)
    assert.equal(notReady.body.error.code, 'CLIP_NOT_READY')

    await ingest([{ event: 'accepted', station: 'OBS', ticket: 18, ref: 'E70', group: 'G25' }])
    const stillNoImage = await call('POST', `/v1/bookings/${booking.body.id}/clips`, {
      ref: 'E70',
    }, identities.teacherT4)
    assert.equal(stillNoImage.body.error.code, 'CLIP_NOT_READY')
  } finally {
    await harness.stop()
  }
})
