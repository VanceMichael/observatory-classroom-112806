import { createHmac, timingSafeEqual } from 'node:crypto'
import { fail } from '../errors.mjs'

// 学校从本组成果中选授权片段给馆方公开演示；
// 片段携带 HMAC 来源凭证，馆方可独立核验来源与授权状态；撤回后演示入口立即取不到。
export function createClipService(store, exposureService, hmacSecret) {
  function sign(clipId) {
    return createHmac('sha256', hmacSecret).update(clipId).digest('base64url')
  }

  function checkSignature(clipId, signature) {
    const expected = sign(clipId)
    if (typeof signature !== 'string' || signature.length !== expected.length) return false
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  }

  function assertOwnGroup(identity, exposure) {
    if (identity.role !== 'school' || identity.school !== exposure.school ||
      identity.group !== exposure.group) {
      throw fail.forbidden('只能授权本小组的成果片段')
    }
  }

  function authorize(bookingId, identity, input = {}) {
    const ref = input.ref
    if (typeof ref !== 'string') throw fail.validation('必须指定曝光引用', { field: 'ref' })
    const exposure = store.getExposure(ref)
    if (exposure.bookingId !== bookingId) {
      throw fail.notFound('该曝光不属于此预约', { ref, bookingId })
    }
    assertOwnGroup(identity, exposure)
    if (!exposureService.isReadyForClip(exposure)) {
      throw fail.clipNotReady('曝光尚未受理或暂无成像数据，不能授权公开', {
        ref,
        status: exposure.status,
        images: exposure.images.length,
      })
    }

    const existing = [...store.clips.values()].find(
      (clip) => clip.ref === ref && clip.status === 'active',
    )
    if (existing) return describe(existing)

    const clip = {
      id: store.id('K'),
      ref,
      bookingId,
      school: exposure.school,
      group: exposure.group,
      instrument: exposure.instrument,
      title: typeof input.title === 'string' ? input.title : `演示片段 ${ref}`,
      status: 'active', // active | revoked
      authorizedAt: store.clock.iso(),
      revokedAt: null,
    }
    clip.token = sign(clip.id)
    store.clips.set(clip.id, clip)
    store.addNotification('clip-authorized', {
      target: { role: 'operator' },
      clipId: clip.id,
      ref,
      group: clip.group,
    })
    return describe(clip)
  }

  function revoke(clipId, identity) {
    const clip = store.getClip(clipId)
    if (identity.role !== 'school' || identity.school !== clip.school ||
      identity.group !== clip.group) {
      throw fail.forbidden('只有授权小组可以撤回公开许可')
    }
    if (clip.status === 'revoked') return describe(clip)
    clip.status = 'revoked'
    clip.revokedAt = store.clock.iso()
    store.addNotification('clip-revoked', {
      target: { role: 'operator' },
      clipId: clip.id,
      ref: clip.ref,
    })
    return describe(clip)
  }

  // 馆方演示入口：撤回后直接 410，片段无法再被取到。
  function fetchForDemo(clipId, token) {
    const clip = store.clips.get(clipId)
    if (!clip) throw fail.notFound('演示片段不存在')
    if (!checkSignature(clipId, token)) {
      throw fail.forbidden('来源凭证无效，拒绝演示')
    }
    if (clip.status === 'revoked') {
      throw fail.clipRevoked('公开许可已撤回，演示入口已关闭', { clipId })
    }
    const exposure = store.exposures.get(clip.ref)
    return {
      clipId: clip.id,
      title: clip.title,
      status: clip.status,
      authorizedAt: clip.authorizedAt,
      source: {
        ref: clip.ref,
        school: clip.school,
        group: clip.group,
        instrument: clip.instrument,
        generation: exposure?.ticket ?? null,
        ownership: exposure?.ownership ?? null,
      },
      images: exposure?.images ?? [],
    }
  }
  // 馆方独立核验来源与授权（不含像素数据）。
  function verify(clipId, token) {
    const validSignature = store.clips.has(clipId) && checkSignature(clipId, token)
    const clip = store.clips.get(clipId)
    if (!validSignature || !clip) {
      return { clipId, valid: false, reason: 'bad-signature' }
    }
    const exposure = store.exposures.get(clip.ref)
    return {
      clipId: clip.id,
      valid: clip.status === 'active',
      status: clip.status,
      authorization: {
        school: clip.school,
        group: clip.group,
        authorizedAt: clip.authorizedAt,
        revokedAt: clip.revokedAt,
      },
      source: {
        ref: clip.ref,
        school: clip.school,
        group: clip.group,
        instrument: clip.instrument,
        generation: exposure?.ticket ?? null,
        ownership: exposure?.ownership ?? null,
      },
    }
  }

  function listForGroup(identity) {
    return [...store.clips.values()]
      .filter((clip) => identity.role === 'operator' ||
        (clip.school === identity.school && clip.group === identity.group))
      .map(describe)
  }

  function describe(clip) {
    return { ...clip, token: clip.token }
  }

  return { authorize, revoke, fetchForDemo, verify, listForGroup }
}
