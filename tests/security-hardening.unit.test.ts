import { afterEach, expect, it, vi } from 'vitest';
import { handleGroups } from '../cloudflare/groups';
import { handleStatsRequest, type StatsEnv } from '../cloudflare/stats';
import { fixture } from './groups.fixture';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(['list', 'schedule', 'cleanup', 'create', 'join', 'unknown'])(
  'rejects per-group %s before reaching the registry',
  async (action) => {
    const f = fixture();
    await f.init('owner');
    const { group } = await f.api('owner', '', { name: 'Security test' });
    const calls = f.invocations.length;
    await expect(
      handleGroups(
        new Request(`https://app.test/api/groups/${group.id}/${action}`, { method: 'POST' }),
        f.env,
        'owner',
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.invocations).toHaveLength(calls);
    // Rejected cleanup must not remove the caller's actual group.
    expect((await f.api('owner', `/${group.id}/weekly`, { enabled: false })).ok).toBe(true);
    expect((await f.api('owner', `/${group.id}`, {}, 'GET')).group.id).toBe(group.id);
  },
);

it('limits rotating stats tokens by hashed IP, isolates clients, and expires the bucket', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  const f = fixture();
  const record = vi.fn().mockImplementation(() => Response.json({ ok: true }));
  const limit = vi
    .fn()
    .mockImplementation((url: string, init: RequestInit) =>
      f.registry.fetch(new Request(url, init)),
    );
  const env = {
    SESSION_SECRET: 'security-test-session-secret-over-32-characters',
    STATS: { idFromName: () => 'stats', get: () => ({ fetch: record }) },
    REGISTRY: { idFromName: () => 'registry', get: () => ({ fetch: limit }) },
  } as unknown as StatsEnv;
  const post = (n: number, ip = '192.0.2.1') =>
    handleStatsRequest(
      new Request('https://app.test/api/stats', {
        method: 'POST',
        headers: {
          Origin: 'https://app.test',
          'Content-Type': 'application/json',
          'CF-Connecting-IP': ip,
        },
        body: JSON.stringify({ token: n.toString(16).padStart(32, '0'), events: ['app_open'] }),
      }),
      env,
    );
  for (let n = 0; n < 30; n++) expect((await post(n))?.status).toBe(200);
  expect((await post(30))?.status).toBe(429);
  expect(record).toHaveBeenCalledTimes(30);
  expect((await post(31, '192.0.2.2'))?.status).toBe(200);
  const bodies = limit.mock.calls.map((call) => JSON.parse(call[1].body));
  expect(bodies[0]).toMatchObject({ limit: 30, window: 600_000 });
  expect(bodies[0].key).toMatch(/^stats-ip:[a-f0-9]{64}$/);
  expect(bodies[30].key).toBe(bodies[0].key);
  expect(bodies[31].key).not.toBe(bodies[0].key);
  expect(JSON.stringify(bodies)).not.toContain('192.0.2.');
  expect(JSON.stringify(record.mock.calls)).not.toContain('192.0.2.');
  // IPv6 privacy addresses must not multiply a single network's allowance.
  for (let n = 40; n < 70; n++)
    expect((await post(n, `2001:db8:abcd:1234::${n.toString(16)}`))?.status).toBe(200);
  expect((await post(70, '2001:db8:abcd:1234::ffff'))?.status).toBe(429);
  expect((await post(71, '2001:db8:abcd:5678::1'))?.status).toBe(200);
  // A public dictionary must not reproduce the stored identity.
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET!),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode('stats:2026-11-30:192.0.2.1'),
  );
  expect(bodies[0].key).toBe(
    'stats-ip:' +
      Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  expect(
    (
      await handleStatsRequest(
        new Request('https://app.test/api/stats', {
          method: 'POST',
          headers: { Origin: 'https://app.test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'a'.repeat(32), events: ['app_open'] }),
        }),
        { ...env, SESSION_SECRET: undefined },
      )
    )?.status,
  ).toBe(503);
  vi.advanceTimersByTime(600_001);
  expect((await post(32))?.status).toBe(200);
});

it('fails closed without a limiter or when its storage is unavailable', async () => {
  const record = vi.fn().mockImplementation(() => Response.json({ ok: true }));
  const env = {
    SESSION_SECRET: 'security-test-session-secret-over-32-characters',
    STATS: { idFromName: () => 'stats', get: () => ({ fetch: record }) },
  } as unknown as StatsEnv;
  const post = () =>
    new Request('https://app.test/api/stats', {
      method: 'POST',
      headers: { Origin: 'https://app.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'a'.repeat(32), events: ['app_open'] }),
    });
  expect((await handleStatsRequest(post(), env))?.status).toBe(503);
  env.REGISTRY = {
    idFromName: () => 'registry',
    get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
  } as unknown as DurableObjectNamespace;
  expect((await handleStatsRequest(post(), env))?.status).toBe(503);
  expect(record).not.toHaveBeenCalled();
});
