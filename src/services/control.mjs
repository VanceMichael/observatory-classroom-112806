import { fail } from '../errors.mjs'

// 控制代次生命周期：
// waiting（控台受理但未安装）→ applied（远程生效）/ local（馆方生效）/ rejected
// applied 可被 frozen（馆方收回）或 superseded（换师、被新代次替换）。
// 唯一可信的生效凭据是控台 operation 轮询返回的 applied（current 已装、retired 已退）。
export function createControlService(store, client, bookingService) {
  function requireTeacher(identity, booking) {
    if (identity.role !== 'school' || identity.school !== booking.school ||
      identity.group !== booking.group || identity.teacher !== booking.teacher) {
      throw fail.forbidden('只有当前指导老师能操作本小组预约', {
        expected: { school: booking.school, group: booking.group, teacher: booking.teacher },
      })
    }
  }

  function requireOperator(identity) {
    if (identity.role !== 'operator') {
      throw fail.forbidden('只有馆站值守馆员可以执行该操作')
    }
  }

  function describe(grant) {
    return { ...grant }
  }

  // 向控台申请新代次；网络不可达时不落地任何待生效授权。
  function askConsole(instrument, holder, kind, bookingId, context = {}) {
    const prior = instrument.currentGeneration
    let accepted
    try {
      accepted = client.requestControl({ instrument: instrument.instrument, prior, holder })
    } catch (err) {
      if (err.status === 503) throw err
      throw err
    }
    return accepted.then((payload) => ({
      grant: {
        id: store.id('G'),
        seq: store.seq(),
        kind, // remote | local
        bookingId,
        instrument: instrument.instrument,
        holder,
        holderSchool: context.school ?? null,
        holderGroup: context.group ?? null,
        status: 'waiting',
        operation: payload.operation,
        priorGeneration: prior,
        generation: null,
        retiredGeneration: null,
        consoleState: 'waiting',
        createdAt: store.clock.iso(),
        appliedAt: null,
      },
      payload,
    }))
  }

  async function requestRemoteControl(bookingId, identity) {
    const booking = store.getBooking(bookingId)
    requireTeacher(identity, booking)

    const instrument = store.getInstrument(booking.instrument)
    if (instrument.frozen) {
      throw fail.remoteFrozen('馆方已收回控制，远程新操作已停止', { instrument: instrument.instrument })
    }

    const latest = store.latestGrantForBooking(booking.id)
    if (latest?.status === 'applied' && latest.holder === booking.teacher &&
      latest.generation === instrument.currentGeneration) {
      return describe(latest) // 幂等：同代次重复申请直接回现有授权
    }
    if (latest?.status === 'waiting') {
      throw fail.grantNotConfirmed('上一申请尚未得到控台 applied 确认', { grantId: latest.id })
    }

    // 排期冲突的另一节课已持权或在等待：不能同时得到同一台设备。
    const blocking = [...store.grants.values()].find(
      (grant) => grant.instrument === instrument.instrument &&
        grant.bookingId !== booking.id &&
        (grant.status === 'applied' || grant.status === 'waiting' || grant.status === 'local'),
    )
    if (blocking) {
      throw fail.conflict('设备控制仍在其他课程或馆方手中，代次未退出', {
        blockingGrant: blocking.id,
        holder: blocking.holder,
      })
    }

    // 窗口是本课程的承诺边界：冲突等设备侧判断先于时间窗校验。
    bookingService.assertInWindow(booking)

    const { grant } = await askConsole(instrument, booking.teacher, 'remote', booking.id, {
      school: booking.school,
      group: booking.group,
    })
    store.grants.set(grant.id, grant)
    return syncGrant(grant.id)
  }

  // 轮询控台 operation 并把确认结果落到本地代次视图。
  async function syncGrant(grantId) {
    const grant = store.getGrant(grantId)
    if (!['waiting', 'retire_waiting'].includes(grant.status)) return describe(grant)

    // 断网期间遗留的待确认授权没有受理号：恢复后用原前提代次重新申请。
    if (!grant.operation) {
      const instrument = store.getInstrument(grant.instrument)
      const payload = await client.requestControl({
        instrument: grant.instrument,
        prior: grant.priorGeneration,
        holder: grant.holder,
      })
      grant.operation = payload.operation
      grant.consoleState = 'waiting'
    }

    const payload = await client.getControl(grant.operation)
    grant.consoleState = payload.state

    if (payload.state === 'waiting') {
      return describe(grant)
    }
    if (payload.state === 'rejected') {
      grant.status = 'rejected'
      grant.rejectedAt = store.clock.iso()
      store.addNotification('grant-rejected', {
        target: grant.kind === 'local'
          ? { role: 'operator' }
          : { role: 'school', school: grant.holderSchool, group: grant.holderGroup },
        grantId: grant.id,
        instrument: grant.instrument,
      })
      return describe(grant)
    }
    if (payload.state !== 'applied') {
      return describe(grant)
    }

    const instrument = store.getInstrument(grant.instrument)
    // applied 只在 current 已安装、retired 已退出时出现；再校验一次前提代次。
    if (payload.retired !== undefined && payload.retired !== grant.priorGeneration) {
      throw fail.generationConflict('控台退役代次与本服务前提不一致，拒绝开放控制', {
        expected: grant.priorGeneration,
        retired: payload.retired,
      })
    }

    // 让同机上一代授权在本地视图中退出（含馆方接管冻结过的远程授权）。
    for (const other of store.grants.values()) {
      if (other.id !== grant.id && other.instrument === grant.instrument &&
        ['applied', 'local', 'waiting', 'frozen'].includes(other.status)) {
        other.status = other.status === 'waiting' ? 'rejected' : 'superseded'
        other.retiredAt = store.clock.iso()
        other.retiredGeneration = payload.retired ?? other.generation
      }
    }

    grant.generation = payload.current
    grant.retiredGeneration = payload.retired ?? null
    grant.appliedAt = store.clock.iso()
    grant.status = grant.kind === 'local' ? 'local' : 'applied'
    instrument.currentGeneration = payload.current
    instrument.holder = payload.holder ?? grant.holder
    instrument.takeoverPending = false
    if (grant.kind === 'local') instrument.frozen = true
    else instrument.frozen = false

    store.addNotification(grant.kind === 'local' ? 'takeover-confirmed' : 'grant-applied', {
      target: grant.kind === 'local'
        ? { role: 'operator' }
        : { role: 'school', school: grant.holderSchool, group: grant.holderGroup },
      grantId: grant.id,
      instrument: grant.instrument,
      generation: grant.generation,
      retired: grant.retiredGeneration,
    })
    return describe(grant)
  }

  async function takeOver(instrumentId, identity) {
    requireOperator(identity)
    const instrument = store.getInstrument(instrumentId)

    // 先在服务侧冻结：无论控台是否可达，远程新操作立即停止。
    instrument.frozen = true
    for (const grant of store.grants.values()) {
      if (grant.instrument === instrumentId &&
        ['applied', 'waiting'].includes(grant.status) && grant.kind === 'remote') {
        grant.status = 'frozen'
        grant.frozenAt = store.clock.iso()
        const booking = store.bookings.get(grant.bookingId)
        store.addNotification('remote-frozen', {
          target: { role: 'school', school: booking?.school, group: booking?.group },
          grantId: grant.id,
          instrument: instrumentId,
          reason: 'local-takeover',
        })
      }
    }

    let grant
    try {
      const result = await askConsole(instrument, identity.operator, 'local', null)
      grant = result.grant
      store.grants.set(grant.id, grant)
    } catch (err) {
      if (err.code !== 'CONSOLE_UNREACHABLE') throw err
      // 网络断开：预约仍保留原承诺，但控台代次待确认，不向设备继续送动作。
      instrument.takeoverPending = true
      grant = {
        id: store.id('G'),
        seq: store.seq(),
        kind: 'local',
        bookingId: null,
        instrument: instrumentId,
        holder: identity.operator,
        holderSchool: null,
        holderGroup: null,
        status: 'waiting',
        operation: null,
        priorGeneration: instrument.currentGeneration,
        generation: null,
        retiredGeneration: null,
        consoleState: 'unreachable',
        createdAt: store.clock.iso(),
        appliedAt: null,
      }
      store.grants.set(grant.id, grant)
      store.addNotification('takeover-pending', {
        target: { role: 'operator' },
        instrument: instrumentId,
        priorGeneration: instrument.currentGeneration,
      })
      return { confirmed: false, console: 'unreachable', grant: describe(grant) }
    }

    const synced = await syncGrant(grant.id)
    return { confirmed: synced.status === 'local', console: synced.consoleState, grant: synced }
  }

  // 馆方释放回远程可申请状态；设备上的本地代次会在下一张远程授权 applied 时正式退役。
  function releaseToRemote(instrumentId, identity) {
    requireOperator(identity)
    const instrument = store.getInstrument(instrumentId)
    const local = [...store.grants.values()].find(
      (grant) => grant.instrument === instrumentId &&
        (grant.status === 'local' || grant.status === 'waiting') && grant.kind === 'local',
    )
    instrument.frozen = false
    instrument.takeoverPending = false
    if (local && local.status !== 'rejected') {
      local.status = 'released'
      local.releasedAt = store.clock.iso()
    }
    store.addNotification('instrument-released', {
      target: { role: 'operator' },
      instrument: instrumentId,
    })
    return { instrument: instrumentId, frozen: false }
  }

  // 曝光提交前的门禁：必须存在与当前控台代次一致、属于当前老师的生效远程授权。
  function assertUsableRemoteGrant(booking, identity) {
    requireTeacher(identity, booking)
    const instrument = store.getInstrument(booking.instrument)
    if (instrument.frozen || instrument.takeoverPending) {
      throw fail.remoteFrozen('馆方接管期间远程操作停止，曝光不能提交', {
        instrument: booking.instrument,
      })
    }
    const grant = store.latestGrantForBooking(booking.id)
    if (!grant || grant.status !== 'applied') {
      throw fail.grantNotConfirmed('设备尚未确认上一代失效并接受本代次，远程控制未开放', {
        latest: grant?.id ?? null,
        status: grant?.status ?? 'none',
      })
    }
    if (grant.generation !== instrument.currentGeneration) {
      throw fail.generationConflict('本地记录代次与控台当前代次不一致，拒绝提交', {
        local: grant.generation,
        console: instrument.currentGeneration,
      })
    }
    return grant
  }

  // 后台轮询：推进所有 waiting 授权；单个失败不影响其他授权。
  async function reconcileOnce() {
    const results = []
    for (const grant of store.pendingGrants()) {
      try {
        results.push({ grantId: grant.id, ...(await syncGrant(grant.id)) })
      } catch (err) {
        results.push({ grantId: grant.id, error: err.code ?? 'INTERNAL' })
      }
    }
    return results
  }

  function startReconciler(intervalMs) {
    const timer = setInterval(() => {
      reconcileOnce().catch(() => {})
    }, intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  return {
    requestRemoteControl,
    syncGrant,
    takeOver,
    releaseToRemote,
    assertUsableRemoteGrant,
    reconcileOnce,
    startReconciler,
    describe,
  }
}
