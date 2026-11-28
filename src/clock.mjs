// 可注入时钟：测试里手动推进时间，生产默认系统时钟。
export function createClock(start) {
  let current = start ? new Date(start).getTime() : Date.now()
  return {
    now: () => current,
    iso: () => new Date(current).toISOString(),
    advance(ms) {
      current += ms
    },
    set(value) {
      current = new Date(value).getTime()
    },
  }
}

export const systemClock = {
  now: () => Date.now(),
  iso: () => new Date().toISOString(),
}
