'use strict';

const { getEnv, resetEnvCache } = require('../../src/config/env');
const {
  modeKey,
  reconnectDelay,
  createRedisClient,
  safeCloseRedis,
  pingRedis,
  getRedisMemory,
  cached,
} = require('../../src/config/redis');

describe('integration: Redis module & stampede-safe cache (T-009, ARCH §6.1)', () => {
  let demoClient;
  let liveClient;

  beforeAll(async () => {
    resetEnvCache();
    const env = getEnv();
    demoClient = createRedisClient(env, { role: 'test-demo' });
    liveClient = createRedisClient({ ...env, DATA_MODE: 'live', activeRedisDb: env.REDIS_DB_LIVE }, { role: 'test-live' });
    await demoClient.ping();
    await liveClient.ping();
  });

  afterAll(async () => {
    await safeCloseRedis(demoClient);
    await safeCloseRedis(liveClient);
    resetEnvCache();
  });

  it('builds mode-prefixed keys and computes bounded jittered backoff', () => {
    expect(modeKey('demo', 'cache', 'overview')).toBe('demo:cache:overview');
    expect(modeKey('live', 'state', 'device', 42)).toBe('live:state:device:42');
    for (let i = 1; i <= 12; i += 1) {
      const d = reconnectDelay(i, 100, 10000);
      expect(d).toBeGreaterThanOrEqual(50);
      expect(d).toBeLessThanOrEqual(15000);
    }
  });

  it('isolates demo DB index (1) from live DB index (0) (R-DATA-02)', async () => {
    const key = modeKey('demo', 'test', 'isolation');
    await demoClient.set(key, 'demo-only', 'EX', 30);
    expect(await demoClient.get(key)).toBe('demo-only');
    expect(await liveClient.get(key)).toBeNull();
    await demoClient.del(key);
  });

  it('executes loader once across 100 concurrent cached() calls (P-12)', async () => {
    const key = modeKey('demo', 'test', `stampede-${Date.now()}`);
    await demoClient.del(key, `${key}:lock`);

    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { value: 97.4, ts: 12345 };
    };

    const results = await Promise.all(
      Array.from({ length: 100 }, () => cached(demoClient, key, 10, loader))
    );

    expect(loaderCalls).toBe(1);
    for (const r of results) {
      expect(r).toEqual({ value: 97.4, ts: 12345 });
    }
    await demoClient.del(key, `${key}:lock`);
  });

  it('degrades gracefully when Redis client errors (R-REL-14)', async () => {
    const brokenRedis = {
      get: async () => {
        throw new Error('ECONNREFUSED');
      },
      set: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const res = await cached(brokenRedis, 'demo:test:broken', 5, async () => ({ ok: true }));
    expect(res).toEqual({ ok: true });
  });

  it('reports ping latency and INFO memory bytes', async () => {
    const p = await pingRedis(demoClient);
    expect(p.ok).toBe(true);
    expect(p.db).toBe(1);
    expect(p.latency_ms).toBeGreaterThanOrEqual(0);

    const mem = await getRedisMemory(demoClient);
    expect(mem.used_bytes).toBeGreaterThan(0);
    expect(mem.max_bytes).toBeGreaterThanOrEqual(0);
    // Redis containers without explicit --maxmemory report maxmemory=0 while total_system_memory > 0
    expect(mem.max_bytes > 0 || mem.total_system_bytes > 0).toBe(true);
  });
});
