import { fail } from '../errors.mjs'

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw fail.validation('字段必须是非空字符串', { field })
  }
  return value
}

// 学校报名：课程窗口、小组、指导老师、仪器、成像模式与有效曝光额度。
export function createBookingService(store) {
  function validateRegistration(input) {
    for (const field of ['school', 'group', 'teacher', 'instrument', 'mode']) {
      requireString(input[field], field)
    }
    if (!ISO.test(input.start) || !ISO.test(input.end)) {
      throw fail.validation('时间窗口必须是 UTC ISO-8601 字符串', {
        start: input.start,
        end: input.end,
      })
    }
    const start = new Date(input.start).getTime()
    const end = new Date(input.end).getTime()
    if (!(end > start)) throw fail.validation('课程结束时间必须晚于开始时间')
    const quota = Number(input.exposures)
    if (!Number.isInteger(quota) || quota <= 0) {
      throw fail.validation('有效曝光额度必须是正整数', { exposures: input.exposures })
    }
    const instrument = store.getInstrument(input.instrument)
    if (!instrument.modes.includes(input.mode)) {
      throw fail.validation('仪器不支持该成像模式', {
        instrument: input.instrument,
        mode: input.mode,
        supportedModes: instrument.modes,
      })
    }
    return {
      school: input.school,
      group: input.group,
      teacher: input.teacher,
      instrument: input.instrument,
      mode: input.mode,
      start: input.start,
      end: input.end,
      quota,
    }
  }

  function quotaView(booking) {
    const items = [...store.exposures.values()].filter(
      (exposure) => exposure.bookingId === booking.id,
    )
    let held = 0
    let consumed = 0
    let refunded = 0
    for (const exposure of items) {
      if (exposure.terminal && exposure.refunded) refunded += 1
      if (exposure.terminal && !exposure.refunded) consumed += 1
      if (!exposure.terminal) held += 1
    }
    // 补还的终态不计入 held/consumed，额度自然回到可用池；
    // 未决（held）在控台给终态前一直冻结，不能转给后续会话。
    const available = Math.max(0, booking.quota - held - consumed)
    return { total: booking.quota, held, consumed, refunded, available }
  }

  function describeBooking(booking) {
    return {
      ...booking,
      conflicts: store
        .findOverlappingBookings(booking.instrument, booking.window.start, booking.window.end, booking.id)
        .map((other) => ({ bookingId: other.id, school: other.school, group: other.group })),
      quota: quotaView(booking),
    }
  }

  return {
    register(input) {
      const data = validateRegistration(input)
      const booking = {
        id: store.id('B'),
        school: data.school,
        group: data.group,
        teacher: data.teacher,
        instrument: data.instrument,
        mode: data.mode,
        window: { start: data.start, end: data.end },
        quota: data.quota,
        status: 'promised', // promised | active | teacher_switch_pending | closed | cancelled
        createdAt: store.clock.iso(),
        history: [{ at: store.clock.iso(), event: 'registered', teacher: data.teacher }],
      }
      store.bookings.set(booking.id, booking)
      return describeBooking(booking)
    },

    get(bookingId) {
      return describeBooking(store.getBooking(bookingId))
    },

    list(filter = {}) {
      return [...store.bookings.values()]
        .filter((booking) =>
          (!filter.school || booking.school === filter.school) &&
          (!filter.group || booking.group === filter.group) &&
          (!filter.instrument || booking.instrument === filter.instrument))
        .map(describeBooking)
    },

    assertInWindow(booking, at = store.clock.now()) {
      const start = new Date(booking.window.start).getTime()
      const end = new Date(booking.window.end).getTime()
      if (at < start || at >= end) {
        throw fail.windowClosed('当前不在课程窗口内，不能发起远程控制', {
          window: booking.window,
          now: new Date(at).toISOString(),
        })
      }
    },

    quotaView,
    describeBooking,

    close(bookingId, identity) {
      const booking = store.getBooking(bookingId)
      if (identity.role !== 'operator' &&
        !(identity.role === 'school' && identity.school === booking.school)) {
        throw fail.forbidden('只有课程学校或馆方可以关闭预约')
      }
      const pending = [...store.exposures.values()].filter(
        (exposure) => exposure.bookingId === booking.id && !exposure.terminal,
      )
      if (pending.length > 0) {
        throw fail.conflict('仍有曝光未取得终态，不能关闭预约', {
          pending: pending.map((item) => item.ref),
        })
      }
      booking.status = 'closed'
      booking.history.push({ at: store.clock.iso(), event: 'closed' })
      return describeBooking(booking)
    },
  }
}
