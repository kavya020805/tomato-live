import Fastify from 'fastify';
import { describe as group, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import {
  admit,
  describe,
  policies,
  timing,
  type Limit,
} from '../../src/rate-limit/policy.ts';
import { createSubject, normalizeIp } from '../../src/rate-limit/subject.ts';
import { testEnv } from '../support/config.ts';

const second = 1_000_000;
// Ten per minute: one request every six seconds, ten at once.
const limit = { perMinute: 10, burst: 10 };

// Replays arrivals through the model, keeping only the arrival time as state.
function replay(arrivals: number[], rule: Limit = limit) {
  let tat = -Infinity;
  return arrivals.map((now) => {
    const next = admit(rule, Math.max(0, tat - now));
    if (next !== undefined) tat = now + next;
    return next !== undefined;
  });
}

group('allowance', () => {
  it('admits exactly the burst, then one request per interval', () => {
    const at = (time: number, count: number) => Array<number>(count).fill(time);
    expect(replay(at(0, 11))).toEqual([...at(1, 10).map(Boolean), false]);
    // One microsecond early is rejected. The boundary itself is admitted.
    expect(replay([...at(0, 10), 6 * second - 1]).at(-1)).toBe(false);
    expect(replay([...at(0, 10), 6 * second]).at(-1)).toBe(true);
    expect(replay([...at(0, 10), ...at(6 * second, 2)]).slice(-2)).toEqual([
      true,
      false,
    ]);
    // A minute of silence restores the full burst and never more.
    expect(
      replay([...at(0, 10), ...at(3600 * second, 11)])
        .slice(10)
        .filter(Boolean),
    ).toHaveLength(10);
  });

  it('sustains the documented rate indefinitely', () => {
    const steady = Array.from({ length: 1000 }, (_, i) => i * 6 * second);
    expect(replay(steady).every(Boolean)).toBe(true);
    // Riders send twelve pings per minute, a fifth of their sustained rate.
    const gps = Array.from({ length: 1000 }, (_, i) => i * 5 * second);
    expect(replay(gps, policies.location).every(Boolean)).toBe(true);
  });

  it('never exceeds burst plus elapsed intervals over any seeded window', () => {
    let seed = 10;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let round = 0; round < 40; round++) {
      const rule = {
        perMinute: [1, 10, 30, 60, 240, 600][Math.floor(random() * 6)]!,
        burst: 1 + Math.floor(random() * 20),
      };
      const { intervalUs } = timing(rule);
      let now = 0;
      const arrivals = Array.from({ length: 200 }, () => {
        if (random() > 0.6) now += Math.floor(random() * 3 * intervalUs);
        return now;
      });
      const allowed = replay(arrivals, rule);
      expect(replay(arrivals, rule)).toEqual(allowed);
      const times = arrivals.filter((_, i) => allowed[i]);
      for (let i = 0; i < times.length; i += 7)
        for (let j = i; j < times.length; j++)
          expect(j - i + 1).toBeLessThanOrEqual(
            rule.burst + Math.floor((times[j]! - times[i]!) / intervalUs),
          );
    }
  });

  it('keeps every published policy exact in integer microseconds', () => {
    for (const policy of Object.values(policies)) {
      const { intervalUs, horizonUs, windowUs } = timing(policy);
      for (const value of [intervalUs, horizonUs, windowUs])
        expect(Number.isSafeInteger(value)).toBe(true);
      expect(windowUs - horizonUs).toBe(intervalUs);
      expect(admit(policy, horizonUs)).toBe(windowUs);
      expect(admit(policy, horizonUs + 1)).toBeUndefined();
    }
  });

  it.each([
    { perMinute: 0, burst: 1 },
    { perMinute: 7, burst: 1 },
    { perMinute: 1.5, burst: 1 },
    { perMinute: NaN, burst: 1 },
    { perMinute: 10, burst: 0 },
    { perMinute: 10, burst: 1.5 },
    { perMinute: 10, burst: 10_001 },
  ])('rejects the invalid limit $perMinute/$burst', (rule) => {
    expect(() => timing(rule)).toThrow(RangeError);
  });

  it('rejects an undefined backlog', () => {
    for (const value of [NaN, Infinity]) {
      expect(() => admit(limit, value)).toThrow(RangeError);
      expect(() => describe(limit, value, true)).toThrow(RangeError);
    }
  });
});

group('response metadata', () => {
  it('reports remaining requests and rounds waits up', () => {
    expect(describe(limit, 6 * second, true)).toEqual({
      remaining: 9,
      resetSeconds: 6,
      windowSeconds: 60,
      retrySeconds: 0,
    });
    expect(describe(limit, 60 * second, true).remaining).toBe(0);
    expect(describe(limit, 60 * second, false)).toMatchObject({
      remaining: 0,
      resetSeconds: 60,
      retrySeconds: 6,
    });
    expect(describe(limit, 54 * second + 1, false).retrySeconds).toBe(1);
    expect(describe(limit, 55 * second + 1, false).retrySeconds).toBe(2);
  });

  it('stays positive when allowance recovers before the follow-up read', () => {
    for (const backlog of [-3600 * second, 0, 54 * second])
      expect(describe(limit, backlog, false).retrySeconds).toBe(1);
    expect(describe(limit, -5 * second, true).resetSeconds).toBe(0);
  });

  it('advises a wait that always suffices', () => {
    for (let backlog = 54 * second + 1; backlog < 70 * second; backlog += 77777)
      expect(
        admit(
          limit,
          backlog - describe(limit, backlog, false).retrySeconds * second,
        ),
      ).toBeDefined();
  });
});

group('subjects', () => {
  it('normalizes equivalent addresses and groups an IPv6 /64', () => {
    expect(normalizeIp('192.0.2.7')).toBe('192.0.2.7');
    expect(normalizeIp('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(normalizeIp('::FFFF:c000:207')).toBe('192.0.2.7');
    expect(normalizeIp('2001:DB8::1')).toBe('2001:db8:0:0::/64');
    expect(normalizeIp('2001:db8:0:0:ffff:1:2:3')).toBe('2001:db8:0:0::/64');
    expect(normalizeIp('2001:db8:0:1::1')).toBe('2001:db8:0:1::/64');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(normalizeIp('::1')).toBe('0:0:0:0::/64');
    for (const value of ['', 'unknown', '1.2.3', '1.2.3.4:80', '[::1]'])
      expect(normalizeIp(value)).toBeUndefined();
  });

  it('separates kinds, values and deployments without storing the address', () => {
    const key = Buffer.alloc(32, 1);
    const subject = createSubject(key);
    const digest = subject('ip', '192.0.2.7');
    expect(digest).toHaveLength(16);
    expect(createSubject(key)('ip', '192.0.2.7')).toEqual(digest);
    expect(digest.includes('192.0.2.7')).toBe(false);
    for (const other of [
      subject('ip', '192.0.2.8'),
      subject('actor', '192.0.2.7'),
      createSubject(Buffer.alloc(32, 2))('ip', '192.0.2.7'),
    ])
      expect(other).not.toEqual(digest);
  });
});

group('configuration', () => {
  const load = (env: Record<string, string>) =>
    loadConfig({ ...testEnv, ...env });

  it('is off by default and validates its bounds', () => {
    expect(load({}).rateLimit).toEqual({ enabled: false, cleanupMs: 60_000 });
    expect(
      load({ RATE_LIMIT_ENABLED: 'true', RATE_LIMIT_CLEANUP_SECONDS: '5' })
        .rateLimit,
    ).toEqual({ enabled: true, cleanupMs: 5000 });
    for (const env of [
      { RATE_LIMIT_ENABLED: '1' },
      { RATE_LIMIT_CLEANUP_SECONDS: '4' },
      { RATE_LIMIT_CLEANUP_SECONDS: '3601' },
      { RATE_LIMIT_CLEANUP_SECONDS: '5.5' },
    ])
      expect(() => load(env)).toThrow('RATE_LIMIT');
  });

  it('accepts explicit proxies and refuses to trust everyone', () => {
    expect(load({}).trustedProxies).toEqual([]);
    expect(
      load({ TRUSTED_PROXIES: '127.0.0.1, 172.18.0.0/16,fd00::/8' })
        .trustedProxies,
    ).toEqual(['127.0.0.1', '172.18.0.0/16', 'fd00::/8']);
    for (const value of [
      'true',
      'loopback',
      '0.0.0.0/0',
      '::/0',
      '10.0.0.0/33',
      '10.0.0.0/8/8',
      '10.0.0.1,',
      '10.0.0.0/-1',
    ])
      expect(() => load({ TRUSTED_PROXIES: value })).toThrow('TRUSTED_PROXIES');
  });

  it('uses a forwarded address only from a listed peer', async () => {
    async function seen(proxies: string, peer: string, forwarded: string) {
      const list = load({ TRUSTED_PROXIES: proxies }).trustedProxies;
      const app = Fastify({ trustProxy: list.length ? list : false });
      app.get('/', (request) => ({ ip: normalizeIp(request.ip) }));
      const response = await app.inject({
        url: '/',
        remoteAddress: peer,
        headers: { 'x-forwarded-for': forwarded },
      });
      return response.json<{ ip: string }>().ip;
    }
    const peer = '172.18.0.1';
    expect(await seen('', peer, '203.0.113.9')).toBe(peer);
    expect(await seen('172.18.0.1', peer, '203.0.113.9')).toBe('203.0.113.9');
    expect(await seen('172.18.0.1', '198.51.100.4', '203.0.113.9')).toBe(
      '198.51.100.4',
    );
    // The proxy appends the real peer. Client-supplied entries stay ignored.
    expect(await seen('172.18.0.1', peer, '6.6.6.6, 203.0.113.9')).toBe(
      '203.0.113.9',
    );
    expect(await seen('172.18.0.1', '::ffff:172.18.0.1', '203.0.113.9')).toBe(
      '203.0.113.9',
    );
  });
});
