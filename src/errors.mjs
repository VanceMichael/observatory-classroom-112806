// 统一业务错误：携带 HTTP 状态码与稳定错误码，路由层统一转成错误信封。
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export const fail = {
  validation: (message, details) => new AppError(400, 'VALIDATION', message, details),
  notFound: (message, details) => new AppError(404, 'NOT_FOUND', message, details),
  forbidden: (message, details) => new AppError(403, 'FORBIDDEN', message, details),
  conflict: (message, details) => new AppError(409, 'CONFLICT', message, details),
  remoteFrozen: (message, details) => new AppError(409, 'REMOTE_FROZEN', message, details),
  windowClosed: (message, details) => new AppError(409, 'WINDOW_CLOSED', message, details),
  quotaExhausted: (message, details) => new AppError(409, 'QUOTA_EXHAUSTED', message, details),
  grantNotConfirmed: (message, details) =>
    new AppError(409, 'GRANT_NOT_CONFIRMED', message, details),
  generationConflict: (message, details) =>
    new AppError(409, 'GENERATION_CONFLICT', message, details),
  clipNotReady: (message, details) => new AppError(409, 'CLIP_NOT_READY', message, details),
  clipRevoked: (message, details) => new AppError(410, 'CLIP_REVOKED', message, details),
  consoleUnreachable: (message, details) =>
    new AppError(503, 'CONSOLE_UNREACHABLE', message, details),
}

// 控台网络不可达：动作未送达，调用方不得假定任何设备侧状态。
export class ConsoleUnreachableError extends AppError {
  constructor(message, details) {
    super(503, 'CONSOLE_UNREACHABLE', message, details)
    this.name = 'ConsoleUnreachableError'
  }
}

// 控台拒绝代次转换（prior 对不上、重复转换等）。
export class GenerationConflictError extends AppError {
  constructor(message, details) {
    super(409, 'GENERATION_CONFLICT', message, details)
    this.name = 'GenerationConflictError'
  }
}

export function toEnvelope(err) {
  if (err instanceof AppError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message, details: err.details } } }
  }
  return {
    status: 500,
    body: { error: { code: 'INTERNAL', message: err?.message ?? '内部错误' } },
  }
}
