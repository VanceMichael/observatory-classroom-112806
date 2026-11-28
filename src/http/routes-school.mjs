import { fail } from '../errors.mjs'
import { send } from './util.mjs'

// 学校/课程系统侧接口。
export const schoolRoutes = [
  ['POST', '/v1/bookings', ({ app, identity, body, res }) => {
    if (identity.role !== 'school-admin') {
      throw fail.forbidden('只有学校课程系统可以登记报名')
    }
    send(res, 201, app.booking.register({ ...body, school: body.school ?? identity.school }))
  }],

  ['GET', '/v1/bookings', ({ app, identity, query, res }) => {
    const filter = {}
    if (identity.role !== 'operator') filter.school = identity.school
    if (query.get('group')) filter.group = query.get('group')
    if (query.get('instrument')) filter.instrument = query.get('instrument')
    send(res, 200, { bookings: app.booking.list(filter) })
  }],

  ['GET', '/v1/bookings/:bookingId', ({ app, identity, params, res }) => {
    const booking = app.booking.get(params.bookingId)
    if (identity.role !== 'operator' &&
      !(identity.role.startsWith('school') && identity.school === booking.school)) {
      throw fail.forbidden('不能查看其他学校的预约')
    }
    send(res, 200, booking)
  }],

  ['POST', '/v1/bookings/:bookingId/teacher-switch', ({ app, identity, params, body, res }) => {
    send(res, 200, app.teacher.switchTeacher(params.bookingId, identity, body))
  }],

  // 老师提前拿到课程入口：申请远程控制代次（需控台 applied 后才真正开放）。
  ['POST', '/v1/bookings/:bookingId/control', ({ app, identity, params, res }) =>
    app.control.requestRemoteControl(params.bookingId, identity).then((grant) =>
      send(res, 200, grant))],

  ['GET', '/v1/grants/:grantId', ({ app, identity, params, res }) =>
    app.control.syncGrant(params.grantId).then((grant) => {
      if (identity.role === 'school' && grant.holderSchool &&
        grant.holderSchool !== identity.school) {
        throw fail.forbidden('不能查看其他学校的授权')
      }
      send(res, 200, grant)
    })],

  ['POST', '/v1/bookings/:bookingId/exposures', ({ app, identity, params, body, res }) =>
    app.exposure.submit(params.bookingId, identity, body).then((exposure) =>
      send(res, 202, exposure))],

  ['GET', '/v1/bookings/:bookingId/exposures', ({ app, identity, params, res }) => {
    send(res, 200, app.exposure.listForBooking(params.bookingId, identity))
  }],

  // 学校授权片段给馆方公开演示。
  ['POST', '/v1/bookings/:bookingId/clips', ({ app, identity, params, body, res }) => {
    send(res, 201, app.clip.authorize(params.bookingId, identity, body))
  }],

  ['GET', '/v1/clips', ({ app, identity, res }) => {
    send(res, 200, { clips: app.clip.listForGroup(identity) })
  }],

  ['POST', '/v1/clips/:clipId/revoke', ({ app, identity, params, res }) => {
    send(res, 200, app.clip.revoke(params.clipId, identity))
  }],

  ['POST', '/v1/bookings/:bookingId/close', ({ app, identity, params, res }) => {
    send(res, 200, app.booking.close(params.bookingId, identity))
  }],

  ['GET', '/v1/notifications', ({ app, identity, res }) => {
    send(res, 200, { notifications: app.store.listNotificationsFor(identity) })
  }],

  ['POST', '/v1/notifications/read', ({ app, identity, res }) => {
    send(res, 200, { marked: app.store.markNotificationsRead(identity) })
  }],
]
