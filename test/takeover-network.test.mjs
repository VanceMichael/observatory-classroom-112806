import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startHarness, sampleBooking } from './helpers.mjs'

async function establishRemote(harness, bookingId) {
  const { call, identities } = harness
  const grant = await call('POST', `/v1/bookings/${bookingId}/control`, undefined, identities.teacherT4)
  assert.equal(grant.status, 200)
  await harness.fake.confirmAll()
  const applied = await call('GET', `/v1/grants/${grant.body.id}`, identities.teacherT4)
  assert.equal(applied.body.status, 'applied')
  return grant.body.id
}

test('馆员接管立即冻结远程新操作，本地代次 applied 后新远程须再确认', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)

    // 接管先冻结远程并向控台申请本地代次；控台 applied 前停在 waiting。
    const takeover = await call('POST', '/v1/instruments/I2/takeover', undefined, identities.operator)
    assert.equal(takeover.status, 202)
    assert.equal(takeover.body.confirmed, false)
    assert.equal(takeover.body.grant.status, 'waiting')

    // 冻结在申请发出的同一时刻已生效，无需等待控台确认。
    const blocked = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E_BLOCKED',
    }, identities.teacherT4)
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.error.code, 'REMOTE_FROZEN')

    await harness.fake.confirmAll()
    const reconcile = await call('POST', '/v1/admin/reconcile', undefined, identities.operator)
    assert.equal(reconcile.status, 200)
    const localGrant = reconcile.body.results[0]
    assert.equal(localGrant.status, 'local')
    assert.equal(localGrant.generation, 19)

    // 馆方释放后，老师重新申请；控台确认新代次（20）安装、上代（19）退出后才开放。
    await call('POST', '/v1/instruments/I2/release', undefined, identities.operator)
    const grant2 = await call('POST', `/v1/bookings/${booking.body.id}/control`, undefined, identities.teacherT4)
    assert.equal(grant2.body.status, 'waiting')
    const stillWaiting = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E_WAIT',
    }, identities.teacherT4)
    assert.equal(stillWaiting.body.error.code, 'GRANT_NOT_CONFIRMED')

    await harness.fake.confirmAll()
    const applied2 = await call('GET', `/v1/grants/${grant2.body.id}`, identities.teacherT4)
    assert.equal(applied2.body.status, 'applied')
    assert.equal(applied2.body.generation, 20)
    assert.equal(applied2.body.retiredGeneration, 19)

    const ok = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E_AFTER',
    }, identities.teacherT4)
    assert.equal(ok.status, 202)
  } finally {
    await harness.stop()
  }
})

test('断网时预约承诺保留且提示控台待确认，任何动作不送往无法确认代次的设备', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)

    harness.fake.setUnreachable(true)

    // 断网后任何需要控台确认代次的新动作都 fail-closed，曝光不会被送往设备。
    const exposure = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E_NET',
    }, identities.teacherT4)
    assert.equal(exposure.status, 503)
    assert.equal(exposure.body.error.code, 'CONSOLE_UNREACHABLE')
    // 未确认受理的提交不占额度，预约仍保留原承诺。
    const view = await call('GET', `/v1/bookings/${booking.body.id}`, identities.teacherT4)
    assert.equal(view.body.quota.held, 0)
    assert.equal(view.body.quota.available, 2)
    assert.equal(view.body.status, 'promised')
    // 控台确实没有收到这次曝光动作。
    assert.equal(
      harness.fake.state.requestLog.filter((r) => r.path === '/desk/exposure').length,
      0,
    )

    // 馆员接管：远程先冻结，本地代次因断网停在待确认，预约承诺不变。
    const takeover = await call('POST', '/v1/instruments/I2/takeover', undefined, identities.operator)
    assert.equal(takeover.status, 202)
    assert.equal(takeover.body.confirmed, false)
    assert.equal(takeover.body.console, 'unreachable')

    const notes = await call('GET', '/v1/notifications', identities.operator)
    assert.ok(notes.body.notifications.some((n) => n.type === 'takeover-pending'))

    // 网络恢复：先对账重新登记本地代次申请（控台受理），控台确认安装后再次对账即 applied。
    harness.fake.setUnreachable(false)
    const firstReconcile = await call('POST', '/v1/admin/reconcile', undefined, identities.operator)
    assert.equal(firstReconcile.status, 200)
    assert.equal(firstReconcile.body.results[0].consoleState, 'waiting')

    await harness.fake.confirmAll()
    const reconcile = await call('POST', '/v1/admin/reconcile', undefined, identities.operator)
    assert.equal(reconcile.status, 200)
    assert.equal(reconcile.body.results[0].status, 'local')
    const instrument = await call('GET', '/v1/instruments/I2', identities.operator)
    assert.equal(instrument.body.currentGeneration, 19)
    assert.equal(instrument.body.frozen, true)
  } finally {
    await harness.stop()
  }
})

test('断网期间提交在控台恢复后仍 fail-closed，不基于陈旧代次放行', async () => {
  const harness = await startHarness()
  const { call, identities } = harness
  try {
    const booking = await call('POST', '/v1/bookings', sampleBooking(), identities.schoolAdmin)
    await establishRemote(harness, booking.body.id)
    harness.fake.setUnreachable(true)
    const blocked = await call('POST', `/v1/bookings/${booking.body.id}/exposures`, {
      ref: 'E_STALE',
    }, identities.teacherT4)
    assert.equal(blocked.body.error.code, 'CONSOLE_UNREACHABLE')
    assert.equal(harness.fake.state.requestLog.filter((r) => r.path === '/desk/exposure').length, 0)
  } finally {
    await harness.stop()
  }
})
