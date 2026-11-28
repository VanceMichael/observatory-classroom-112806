import { AppError, toEnvelope } from '../errors.mjs'

// 解析调用方身份头。联调阶段用明文头表达角色，生产应替换为签名令牌。
export function parseIdentity(req) {
  const role = req.headers['x-role']
  if (!role) return null
  const identity = {
    role,
    school: req.headers['x-school'] ?? null,
    group: req.headers['x-group'] ?? null,
    teacher: req.headers['x-teacher'] ?? null,
    operator: req.headers['x-operator'] ?? null,
  }
  if (role.startsWith('school') && !identity.school) {
    throw new AppError(401, 'UNAUTHENTICATED', '学校身份缺少 x-school')
  }
  if (role === 'operator' && !identity.operator) {
    throw new AppError(401, 'UNAUTHENTICATED', '馆员身份缺少 x-operator')
  }
  return identity
}

export async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1MiB')
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AppError(400, 'VALIDATION', '请求体不是合法 JSON')
  }
}

export function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

// 路由表：[method, pattern, handler] 或 [method, pattern, handler, options]。
// options.auth = 'custom' 表示处理器自行鉴权（如成像事件密钥），跳过统一身份头。
export function createRouter(routes) {
  const compiled = routes.map(([method, pattern, handler, options = {}]) => {
    const names = []
    const regex = new RegExp(
      '^' + pattern.replace(/:[^/]+/g, (part) => {
        names.push(part.slice(1))
        return '([^/]+)'
      }) + '$',
    )
    return { method, regex, names, handler, auth: options.auth ?? 'identity' }
  })

  return async function router(req, res, app) {
    const url = new URL(req.url, 'http://localhost')
    for (const route of compiled) {
      if (route.method !== req.method) continue
      const match = url.pathname.match(route.regex)
      if (!match) continue
      const params = Object.fromEntries(route.names.map((name, i) => [name, match[i + 1]]))
      try {
        const identity = route.auth === 'custom' ? null : parseIdentity(req)
        if (route.auth === 'identity' && !identity) {
          throw new AppError(401, 'UNAUTHENTICATED', '缺少身份头 x-role')
        }
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {}
        await route.handler({
          app,
          req,
          res,
          identity,
          params,
          body,
          query: url.searchParams,
        })
      } catch (err) {
        const { status, body: envelope } = toEnvelope(err)
        send(res, status, envelope)
      }
      return
    }
    send(res, 404, { error: { code: 'NOT_FOUND', message: '未知接口' } })
  }
}
