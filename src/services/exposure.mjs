import { createHash } from 'node:crypto'
import { fail } from '../errors.mjs'

// 曝光生命周期：submitted(queued) → accepted（控台受理，身份代次在此刻固化）
//   → completed（成像数据到齐）；或 rejected（终态，馆内接管拒绝时补还额度）。
// 成像数据可能晚到、重复，或先于受理出现在回放中，因此事件按 ref 做幂等归并。
export function createExposureService(store, client, controlService, bookingService) {
  function envelopeKey(envelope) {
    return createHash('sha256').update(JSON.stringify(envelope)).digest('hex')
  }

  function findOwnerSnapshot(ticket, group) {
    // 归属以控台确认受理时的身份与代次为准：优先精确匹配该代次授权。
    const byGeneration = [...store.grants.values()]
      .filter((grant) => grant.generation === ticket)
      .sort((a, b) => b.seq - a.seq)[0]
    if (byGeneration?.bookingId) {
      const booking = store.bookings.get(byGeneration.bookingId)
      if (booking && (!group || booking.group === group || !byGeneration.holderGroup)) {
        return {
          bookingId: booking.id,
          school: booking.school,
          group: booking.group,
          teacherAtAccept: byGeneration.holder,
          generation: ticket,
        }
      }
    }
    // 回放早于本地授权记录（历史数据）时，按小组落到该组预约，代次仍保留。
    let booking = group
      ? [...store.bookings.values()].find((item) => item.group === group)
      : null
    // 拒绝信封可能不带 group：用代次反查曾持有该代次的授权（含已退役/被冻结）。
    if (!booking && ticket !== undefined && ticket !== null) {
      const historical = [...store.grants.values()]
        .filter((grant) =>
          grant.generation === ticket ||
          grant.priorGeneration === ticket ||
          grant.retiredGeneration === ticket)
        .sort((a, b) => b.seq - a.seq)[0]
      if (historical?.bookingId) booking = store.bookings.get(historical.bookingId)
    }
    // 纯回放（无任何本地授权）兜底：归到事件发生时刻处于课程窗口内、同仪器的预约。
    if (!booking) {
      const at = store.clock.now()
      booking = [...store.bookings.values()].find((item) => {
        if (group && item.group !== group) return false
        const start = new Date(item.window.start).getTime()
        const end = new Date(item.window.end).getTime()
        return start <= at && at < end
      })
    }
    if (booking) {
      return {
        bookingId: booking.id,
        school: booking.school,
        group: booking.group,
        teacherAtAccept: booking.teacher,
        generation: ticket,
      }
    }
    return null
  }

  async function submit(bookingId, identity, input = {}) {
    const booking = store.getBooking(bookingId)
    const grant = controlService.assertUsableRemoteGrant(booking, identity)

    const quota = bookingService.quotaView(booking)
    if (quota.available <= 0) {
      throw fail.quotaExhausted('有效曝光额度已用尽或仍被未决曝光冻结', quota)
    }

    const ref = typeof input.ref === 'string' && input.ref.trim()
      ? input.ref
      : store.id('E')
    if (store.exposures.has(ref)) {
      throw fail.conflict('曝光引用已存在', { ref })
    }

    const exposure = {
      ref,
      bookingId: booking.id,
      school: booking.school,
      group: booking.group,
      instrument: booking.instrument,
      mode: booking.mode,
      ticket: grant.generation,
      grantId: grant.id,
      holderAtSubmit: grant.holder,
      status: 'submitted',
      terminal: false,
      refunded: false,
      images: [],
      ownership: null, // accepted 事件到达后才固化，不随接班人切换而改变
      rejectReason: null,
      createdAt: store.clock.iso(),
      acceptedAt: null,
      completedAt: null,
      rejectedAt: null,
    }
    store.exposures.set(ref, exposure)

    try {
      await client.submitExposure({
        instrument: booking.instrument,
        ticket: grant.generation,
        mode: booking.mode,
        group: booking.group,
        ref,
      })
    } catch (err) {
      // 控台未确认受理：提交不成立，立即释放预占并清掉本地记录。
      store.exposures.delete(ref)
      throw err
    }
    return { ...exposure, phase: 'queued' }
  }

  function applyEvent(envelope) {
    const key = envelopeKey(envelope)
    const duplicate = store.seenEnvelopes.has(key)
    if (duplicate) return { ref: envelope.ref, duplicate: true }
    store.seenEnvelopes.add(key)

    const { event, ticket, ref, group, blob, reason } = envelope
    let exposure = store.exposures.get(ref)
    if (!exposure) {
      // 数据/受理先于本地提交记录出现：先建无主占位，待 accepted 再定归属。
      exposure = {
        ref,
        bookingId: null,
        school: null,
        group: group ?? null,
        instrument: envelope.instrument ?? null,
        mode: null,
        ticket: ticket ?? null,
        grantId: null,
        holderAtSubmit: null,
        status: 'orphan',
        terminal: false,
        refunded: false,
        images: [],
        ownership: null,
        rejectReason: null,
        createdAt: store.clock.iso(),
        acceptedAt: null,
        completedAt: null,
        rejectedAt: null,
      }
      store.exposures.set(ref, exposure)
    }
    if (ticket !== undefined && exposure.ticket === null) exposure.ticket = ticket

    if (event === 'image') {
      // 重复像素（同 blob）只保留一份；不同 blob 追加为后续数据帧。
      if (!exposure.images.some((item) => item.blob === blob)) {
        exposure.images.push({ blob, at: store.clock.iso() })
      }
      if (exposure.status === 'completed') {
        return { ref, duplicate: false, event, note: '迟到数据帧已追加' }
      }
      if (exposure.status === 'orphan' || exposure.status === 'submitted') {
        // 数据先于受理：暂存，不动归属与终态。
      }
      return { ref, duplicate: false, event, buffered: true }
    }

    if (event === 'accepted') {
      const snapshot = findOwnerSnapshot(ticket, group)
      exposure.ownership = snapshot ?? exposure.ownership
      if (snapshot) {
        exposure.bookingId = snapshot.bookingId
        exposure.school = snapshot.school
        exposure.group = snapshot.group
      }
      exposure.status = 'accepted'
      exposure.acceptedAt = store.clock.iso()
      store.addNotification('exposure-accepted', {
        target: snapshot
          ? { role: 'school', school: snapshot.school, group: snapshot.group }
          : { role: 'operator' },
        ref,
        generation: ticket,
      })
      return { ref, duplicate: false, event, ownership: exposure.ownership }
    }

    if (event === 'rejected') {
      // 拒绝信封可能没有前置本地记录：先尝试按代次/小组回溯预约，决定额度能否补还。
      if (!exposure.bookingId) {
        const snapshot = findOwnerSnapshot(ticket, group ?? exposure.group)
        if (snapshot) {
          exposure.ownership = snapshot
          exposure.bookingId = snapshot.bookingId
          exposure.school = snapshot.school
          exposure.group = snapshot.group
        }
      }
      exposure.status = 'rejected'
      exposure.terminal = true
      exposure.rejectedAt = store.clock.iso()
      exposure.rejectReason = reason ?? 'unspecified'
      // 馆方明确接管拒绝的曝光补还额度；未决冻结在此解除。
      if (reason === 'local-takeover' && exposure.bookingId && !exposure.refunded) {
        exposure.refunded = true
      }
      const booking = exposure.bookingId ? store.bookings.get(exposure.bookingId) : null
      store.addNotification('exposure-rejected', {
        target: booking
          ? { role: 'school', school: booking.school, group: booking.group }
          : { role: 'operator' },
        ref,
        reason: exposure.rejectReason,
        refunded: exposure.refunded,
      })
      return { ref, duplicate: false, event, refunded: exposure.refunded }
    }

    if (event === 'completed') {
      // 无论之前处于 submitted/accepted（或数据先到的暂存态），completed 都是终态结算。
      if (!exposure.ownership && group) {
        exposure.ownership = findOwnerSnapshot(ticket, group)
        if (exposure.ownership) {
          exposure.bookingId = exposure.ownership.bookingId
          exposure.school = exposure.ownership.school
          exposure.group = exposure.ownership.group
        }
      }
      exposure.status = 'completed'
      exposure.terminal = true
      exposure.completedAt = store.clock.iso()
      return { ref, duplicate: false, event }
    }

    return { ref, duplicate: false, event, note: '未识别事件已记录' }
  }

  // 批量回放成像服务信封（如 fixtures/exposure-feed.json）。
  function ingest(envelopes) {
    if (!Array.isArray(envelopes)) throw fail.validation('成像事件必须是信封数组')
    return envelopes.map((envelope) => applyEvent(envelope))
  }

  // 已受理且拿到至少一帧成像数据，才能授权公开演示。
  function isReadyForClip(exposure) {
    return Boolean(exposure.ownership) && exposure.images.length > 0 &&
      exposure.status !== 'rejected'
  }

  function listForBooking(bookingId, identity) {
    const booking = store.getBooking(bookingId)
    if (identity.role !== 'operator' &&
      !(identity.role === 'school' && identity.school === booking.school &&
        identity.group === booking.group)) {
      throw fail.forbidden('只能查询本小组的曝光记录')
    }
    const items = [...store.exposures.values()]
      .filter((exposure) => exposure.bookingId === booking.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    return {
      bookingId: booking.id,
      quota: bookingService.quotaView(booking),
      exposures: items.map((exposure) => ({
        ref: exposure.ref,
        status: exposure.status,
        terminal: exposure.terminal,
        mode: exposure.mode,
        ticket: exposure.ticket,
        ownership: exposure.ownership,
        images: exposure.images,
        rejectReason: exposure.rejectReason,
        refunded: exposure.refunded,
        createdAt: exposure.createdAt,
        acceptedAt: exposure.acceptedAt,
        completedAt: exposure.completedAt,
        rejectedAt: exposure.rejectedAt,
      })),
    }
  }

  return { submit, ingest, applyEvent, listForBooking, isReadyForClip, envelopeKey }
}
