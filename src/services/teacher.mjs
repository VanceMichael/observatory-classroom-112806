import { fail } from '../errors.mjs'

// 临时换老师：必须由学校授权（登记在册的委托），并通知课程方。
// 换人后未使用的操作权限可转交给新老师；已提交曝光的归属在 accepted 时已固化，不随人切换。
export function createTeacherService(store) {
  function assertSchoolAdmin(identity) {
    if (identity.role !== 'school-admin') {
      throw fail.forbidden('换老师必须由学校授权身份发起')
    }
  }

  function findDelegate(school, group, from, to) {
    return store.delegates.find(
      (entry) => entry.school === school && entry.group === group &&
        entry.from === from && entry.to === to,
    )
  }

  function switchTeacher(bookingId, identity, input = {}) {
    assertSchoolAdmin(identity)
    const booking = store.getBooking(bookingId)
    if (identity.school !== booking.school) {
      throw fail.forbidden('学校只能授权本校课程的换人')
    }
    const { to } = input
    if (typeof to !== 'string' || to.trim() === '') {
      throw fail.validation('必须指定接任老师', { field: 'to' })
    }
    if (to === booking.teacher) {
      throw fail.conflict('接任老师与当前老师相同')
    }
    const delegate = findDelegate(booking.school, booking.group, booking.teacher, to)
    if (!delegate) {
      throw fail.forbidden('未登记的换人委托，学校授权不成立', {
        school: booking.school,
        group: booking.group,
        from: booking.teacher,
        to,
      })
    }

    const previous = booking.teacher
    booking.teacher = to
    booking.status = 'teacher_switch_pending'
    booking.history.push({
      at: store.clock.iso(),
      event: 'teacher-switched',
      from: previous,
      to,
      authorization: delegate.id,
    })

    // 未使用的控制权限转交：旧远程授权立即失效，新老师需重新申请并由控台确认新代次。
    const retiredGrants = []
    for (const grant of store.grants.values()) {
      if (grant.bookingId === booking.id &&
        ['applied', 'waiting'].includes(grant.status) && grant.kind === 'remote') {
        grant.status = grant.status === 'waiting' ? 'rejected' : 'superseded'
        grant.retiredAt = store.clock.iso()
        grant.retiredReason = 'teacher-switch'
        retiredGrants.push(grant.id)
      }
    }

    // 已提交曝光保持原归属：ownership 在 accepted 时固化，这里不改任何曝光记录。
    store.addNotification('teacher-switched', {
      target: { role: 'school', school: booking.school, group: booking.group },
      bookingId: booking.id,
      from: previous,
      to,
      retiredGrants,
    })

    return {
      booking: { ...booking },
      retiredGrants,
      note: '未用权限随换人转交；新远程控制需控台确认新代次后开放；已提交曝光归属不变',
    }
  }

  return { switchTeacher, findDelegate }
}
