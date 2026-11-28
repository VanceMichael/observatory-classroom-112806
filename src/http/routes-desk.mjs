import { fail } from '../errors.mjs'
import { send } from './util.mjs'

// 馆方本地控台侧接口与成像事件回放入口。
export const deskRoutes = [
  // 当地馆员临时收回控制：立即冻结远程新操作，再向控台申请本地代次。
  ['POST', '/v1/instruments/:instrumentId/takeover', ({ app, identity, params, res }) =>
    app.control.takeOver(params.instrumentId, identity).then((result) =>
      send(res, result.confirmed ? 200 : 202, result))],

  ['POST', '/v1/instruments/:instrumentId/release', ({ app, identity, params, res }) => {
    send(res, 200, app.control.releaseToRemote(params.instrumentId, identity))
  }],

  ['GET', '/v1/instruments/:instrumentId', ({ app, identity, params, res }) => {
    if (identity.role !== 'operator') throw fail.forbidden('只有馆员可查看控台状态')
    send(res, 200, app.store.getInstrument(params.instrumentId))
  }],

  // 馆方核验片段来源与授权。
  ['GET', '/v1/museum/demo/:clipId', ({ app, identity, params, query, res }) => {
    const token = query.get('token')
    send(res, 200, app.clip.fetchForDemo(params.clipId, token))
  }],

  ['GET', '/v1/museum/demo/:clipId/verify', ({ app, params, query, res }) => {
    send(res, 200, app.clip.verify(params.clipId, query.get('token')))
  }],

  ['POST', '/v1/admin/reconcile', ({ app, identity, res }) => {
    if (identity.role !== 'operator') throw fail.forbidden('只有馆员可触发代次对账')
    app.control.reconcileOnce().then((results) => send(res, 200, { results }))
  }],
]
