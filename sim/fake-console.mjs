import { createServer } from 'node:http'

// 有状态的本地控台/成像对接方：
// - /desk/control 校验 prior 代次，先回 202 waiting，轮询后才转 applied（current 安装、retired 退出）
// - /desk/exposure 记录受理并回 queued，真正归属由成像事件流决定
// - 可切换不可达、注入 409，用于验证 fail-closed 与代次冲突处理
export function createFakeConsole(options = {}) {
  const state = {
    station: options.station ?? 'OBS',
    instruments: new Map(Object.entries(options.instruments ?? { I2: { generation: 17 } })),
    operations: new Map(),
    exposures: [],
    requestLog: [],
    unreachable: false,
    nextControl409: false,
  }
  let opSeq = 600

  function respond(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  async function readJson(req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return null
    }
  }

  const handler = async (req, res) => {
    if (state.unreachable) return respond(res, 503, { error: 'offline' })
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname

    if (req.method === 'GET' && path === '/health') {
      return respond(res, 200, { ok: !state.unreachable })
    }
    if (req.method === 'GET' && path === '/__state') {
      return respond(res, 200, {
        instruments: Object.fromEntries(state.instruments),
        operations: [...state.operations.values()],
        exposures: state.exposures,
        requestLog: state.requestLog,
      })
    }
    if (req.method === 'POST' && path === '/__control/flip') {
      state.unreachable = !state.unreachable
      return respond(res, 200, { unreachable: state.unreachable })
    }
    if (req.method === 'POST' && path === '/__control/next-409') {
      state.nextControl409 = true
      return respond(res, 200, { nextControl409: true })
    }
    if (req.method === 'POST' && path === '/__control/confirm-all') {
      for (const op of state.operations.values()) {
        if (op.state === 'waiting') {
          const instrument = state.instruments.get(op.instrument)
          op.retired = instrument.generation
          instrument.generation = op.current
          instrument.holder = op.holder
          op.state = 'applied'
        }
      }
      return respond(res, 200, { confirmed: true })
    }

    if (req.method === 'POST' && path === '/desk/control') {
      const body = await readJson(req)
      state.requestLog.push({ method: 'POST', path, body })
      const instrument = state.instruments.get(body.instrument)
      if (!instrument) return respond(res, 404, { error: '未知仪器' })
      if (state.nextControl409) {
        state.nextControl409 = false
        return respond(res, 409, { operation: null, confirmed: false, reason: 'injected' })
      }
      if (body.prior !== instrument.generation) {
        return respond(res, 409, {
          operation: null,
          confirmed: false,
          expected: instrument.generation,
          received: body.prior,
        })
      }
      const operation = `C${++opSeq}`
      state.operations.set(operation, {
        operation,
        instrument: body.instrument,
        holder: body.holder,
        prior: body.prior,
        current: instrument.generation + 1,
        retired: null,
        state: 'waiting',
      })
      return respond(res, 202, { operation, confirmed: false })
    }

    let opMatch = req.method === 'GET' && path.match(/^\/desk\/control\/(C\d+)$/)
    if (opMatch) {
      const op = state.operations.get(opMatch[1])
      if (!op) return respond(res, 404, { error: '未知操作' })
      state.requestLog.push({ method: 'GET', path })
      if (op.state === 'applied') {
        return respond(res, 200, {
          current: op.current,
          retired: op.retired,
          holder: op.holder,
          state: 'applied',
        })
      }
      return respond(res, 200, { current: op.prior, state: 'waiting' })
    }

    if (req.method === 'POST' && path === '/desk/exposure') {
      const body = await readJson(req)
      state.requestLog.push({ method: 'POST', path, body })
      if (state.exposures.some((item) => item.ref === body.ref)) {
        return respond(res, 409, { ref: body.ref, error: 'duplicate' })
      }
      const instrument = state.instruments.get(body.instrument)
      if (!instrument || body.ticket !== instrument.generation) {
        return respond(res, 409, { ref: body.ref, error: 'ticket-generation-mismatch' })
      }
      state.exposures.push({ ...body, phase: 'queued', queuedAt: new Date().toISOString() })
      return respond(res, 202, { ref: body.ref, phase: 'queued' })
    }

    return respond(res, 404, { error: '未知接口' })
  }

  return {
    server: createServer(handler),
    state,
    // 测试辅助：立即让所有 waiting 操作 applied。
    async confirmAll() {
      for (const op of state.operations.values()) {
        if (op.state === 'waiting') {
          const instrument = state.instruments.get(op.instrument)
          op.retired = instrument.generation
          instrument.generation = op.current
          instrument.holder = op.holder
          op.state = 'applied'
        }
      }
    },
    setUnreachable(value) {
      state.unreachable = value
    },
    injectNext409() {
      state.nextControl409 = true
    },
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve) => this.server.listen(port, host, resolve))
      return `http://127.0.0.1:${this.server.address().port}`
    },
    close() {
      return new Promise((resolve) => this.server.close(resolve))
    },
  }
}
