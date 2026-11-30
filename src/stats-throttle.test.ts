import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('silently drops a throttled batch and pauses new sends for ten minutes', async () => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('navigator', { doNotTrack: '0' });
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetch);
  const stats = await import('./stats');
  stats.trackStats('app_open');
  await expect(stats.flushStats()).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
  for (let i = 0; i < 60; i++) stats.trackStats('practice_start');
  await stats.flushStats();
  await vi.advanceTimersByTimeAsync(599_999);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  stats.trackStats('learned');
  await stats.flushStats();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetch.mock.calls[1][1].body).events).toEqual(['learned']);
});
