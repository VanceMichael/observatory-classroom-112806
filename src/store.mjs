import { randomUUID } from 'node:crypto'
import { fail } from './errors.mjs'

// 内存存储：单进程联调足够；所有写操作经服务层，存储层只做集合管理与查找。
export function createStore({ clock }) {
  const bookings = new Map()
  const grants = new Map()
  const exposures = new Map()
  const clips = new Map()
  const notifications = []
  const instruments = new Map()
  const delegates = []
  const seenEnvelopes = new Set()

  const id = (prefix) => `${prefix}_${randomUUID().slice(0, 10)}`
  const seq = (() => {
    let value = 100
    return () => ++value
  })()

  const store = {
    id,
    seq,
    clock,
    bookings,
    grants,
    exposures,
    clips,
    notifications,
    instruments,
    delegates,
    seenEnvelopes,

    registerInstrument(instrument, { generation, modes }) {
      instruments.set(instrument, {
        instrument,
        modes,
        currentGeneration: generation,
        holder: null,
        mode: 'idle',
        frozen: false,
        takeoverPending: false,
      })
      return instruments.get(instrument)
    },

    getInstrument(instrument) {
      const item = instruments.get(instrument)
      if (!item) throw fail.notFound('仪器未登记', { instrument })
      return item
    },

    addDelegate(entry) {
      delegates.push({ ...entry })
      return delegates.at(-1)
    },

    addNotification(type, body) {
      const note = { id: id('N'), type, at: clock.iso(), read: false, body }
      notifications.push(note)
      return note
    },

    listNotificationsFor(identity) {
      const { role, school, group } = identity
      return notifications
        .filter((note) => {
          const target = note.body.target
          if (!target) return role === 'operator'
          if (role === 'operator') return target.role === 'operator'
          return target.role === role && target.school === school &&
            (target.group === undefined || target.group === group)
        })
        .sort((a, b) => a.at.localeCompare(b.at))
    },

    markNotificationsRead(identity) {
      let count = 0
      for (const note of store.listNotificationsFor(identity)) {
        if (!note.read) {
          note.read = true
          count += 1
        }
      }
      return count
    },

    // 同一仪器、时间窗相交即构成排期冲突；登记不拦截，只标记让双方看到承诺边界。
    findOverlappingBookings(instrument, start, end, excludeId) {
      return [...bookings.values()].filter((booking) =>
        booking.instrument === instrument &&
        booking.id !== excludeId &&
        booking.status !== 'cancelled' &&
        !(end <= booking.window.start || start >= booking.window.end))
    },

    activeGrantForInstrument(instrument) {
      return [...grants.values()].find(
        (grant) => grant.instrument === instrument &&
          (grant.status === 'applied' || grant.status === 'local')) ?? null
    },

    pendingGrants() {
      return [...grants.values()].filter((grant) =>
        grant.status === 'waiting' || grant.status === 'retire_waiting')
    },

    latestGrantForBooking(bookingId) {
      const list = [...grants.values()].filter((grant) => grant.bookingId === bookingId)
      return list.sort((a, b) => b.seq - a.seq)[0] ?? null
    },

    getBooking(bookingId) {
      const booking = bookings.get(bookingId)
      if (!booking) throw fail.notFound('预约不存在', { bookingId })
      return booking
    },

    getGrant(grantId) {
      const grant = grants.get(grantId)
      if (!grant) throw fail.notFound('控制授权不存在', { grantId })
      return grant
    },

    getExposure(ref) {
      const exposure = exposures.get(ref)
      if (!exposure) throw fail.notFound('曝光记录不存在', { ref })
      return exposure
    },

    getClip(clipId) {
      const clip = clips.get(clipId)
      if (!clip) throw fail.notFound('演示片段不存在', { clipId })
      return clip
    },
  }

  return store
}
