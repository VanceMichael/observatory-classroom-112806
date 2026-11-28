import { ConsoleUnreachableError, GenerationConflictError, AppError } from './errors.mjs'

// 本地控台/成像对接方的 HTTP 适配器。
// 协议要点：POST /desk/control 仅代表控台受理（202），真正生效要轮询 operation；
// 任何网络失败都上抛 CONSOLE_UNREACHABLE，服务层不得假定设备侧发生了任何变化。
export function createConsoleClient({ baseUrl, station, fetchImpl = fetch }) {
  async function call(path, options = {}) {
    let response
    try {
      response = await fetchImpl(baseUrl.replace(/\/$/, '') + path, {
        ...options,
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
      })
    } catch (cause) {
      throw new ConsoleUnreachableError('控台不可达，动作未送达，设备代次待确认', {
        url: baseUrl + path,
        cause: cause?.message,
      })
    }
    const body = await response.json().catch(() => null)
    if (response.status === 503) {
      throw new ConsoleUnreachableError('控台不可达，动作未送达，设备代次待确认', {
        url: baseUrl + path,
        status: 503,
      })
    }
    if (response.status === 409) {
      throw new GenerationConflictError('控台拒绝控制转换，代次前提不匹配', body ?? undefined)
    }
    if (response.status >= 400) {
      throw new AppError(response.status, 'CONSOLE_REJECTED', '控台返回错误', body ?? undefined)
    }
    return body
  }

  return {
    baseUrl,

    async health() {
      return call('/health')
    },

    // 申请安装新代次。holder 为本地馆员或学校身份，prior 为服务方认定的当前代次。
    async requestControl({ instrument, prior, holder }) {
      return call('/desk/control', {
        method: 'POST',
        body: JSON.stringify({ station, instrument, prior, holder }),
      })
    },

    async getControl(operation) {
      return call(`/desk/control/${operation}`)
    },

    // 提交曝光。ticket 必须是当前已 applied 的控台代次，控台只回 queued 受理。
    async submitExposure({ instrument, ticket, mode, group, ref }) {
      return call('/desk/exposure', {
        method: 'POST',
        body: JSON.stringify({ station, instrument, ticket, mode, group, ref }),
      })
    },
  }
}
