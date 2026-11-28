// 进程配置，全部来自环境变量并给出离线联调默认值。
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 4200),
    station: env.STATION ?? 'OBS',
    consoleBaseUrl: env.CONSOLE_URL ?? 'http://127.0.0.1:4100',
    ingestSecret: env.INGEST_SECRET ?? 'dev-ingest-secret',
    hmacSecret: env.HMAC_SECRET ?? 'dev-clip-hmac',
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 2000),
    seedGeneration: Number(env.SEED_GENERATION ?? 17),
    deskFixture: env.DESK_FIXTURE ?? new URL('../fixtures/desk.json', import.meta.url),
  }
}
