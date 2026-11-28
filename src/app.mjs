import { readFile } from 'node:fs/promises'
import { createStore } from './store.mjs'
import { createClock, systemClock } from './clock.mjs'
import { createConsoleClient } from './console-client.mjs'
import { createBookingService } from './services/booking.mjs'
import { createControlService } from './services/control.mjs'
import { createExposureService } from './services/exposure.mjs'
import { createTeacherService } from './services/teacher.mjs'
import { createClipService } from './services/clip.mjs'
import { loadConfig } from './config.mjs'

async function loadDeskSeed(config) {
  try {
    const url = config.deskFixture instanceof URL
      ? config.deskFixture
      : new URL(config.deskFixture, import.meta.url)
    const text = await readFile(url, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 组装全部领域服务；clock 可注入以便确定性测试。
export async function createApp(options = {}) {
  const config = options.config ?? loadConfig(options.env ?? process.env)
  const clock = options.clock ?? systemClock
  const store = createStore({ clock })
  const client = options.consoleClient ??
    createConsoleClient({
      baseUrl: config.consoleBaseUrl,
      station: config.station,
      fetchImpl: options.fetchImpl,
    })

  const bookingService = createBookingService(store)
  const controlService = createControlService(store, client, bookingService)
  const exposureService = createExposureService(store, client, controlService, bookingService)
  const teacherService = createTeacherService(store)
  const clipService = createClipService(store, exposureService, config.hmacSecret)

  // 馆站种子：仪器目录/成像模式、初始控台代次、已登记换人委托。
  const seed = await loadDeskSeed(config)
  if (seed) {
    store.registerInstrument(seed.instrument, {
      generation: config.seedGeneration,
      modes: seed.modes,
    })
    for (const delegate of seed.delegates ?? []) {
      store.addDelegate({ id: store.id('D'), ...delegate })
    }
  }
  if (options.extraInstruments) {
    for (const item of options.extraInstruments) {
      store.registerInstrument(item.instrument, item)
    }
  }

  return {
    config,
    clock,
    store,
    client,
    booking: bookingService,
    control: controlService,
    exposure: exposureService,
    teacher: teacherService,
    clip: clipService,
  }
}

// 测试用确定性时钟版本。
export async function createTestApp(options = {}) {
  const clock = options.clock ?? createClock(options.startAt ?? '2026-12-05T01:05:00Z')
  return createApp({ ...options, clock })
}
