import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { CircuitOpenError, circuitBreaker } from '../src/integrations/circuit-breaker';
import { login, mock, post } from './helpers';
import { db } from '../src/db';
import { outbox } from '../src/db/schema';
import { relayOutbox } from '../src/jobs/outbox-relay';

const outage = () => Promise.reject(new Error('ECONNREFUSED'));
const ok = () => Promise.resolve('ok');
const always = () => true;
const never = () => false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('circuitBreaker', () => {
  it('opens after `threshold` outage failures in a row and then fails fast without calling', async () => {
    const b = circuitBreaker('x', { threshold: 3, cooldownMs: 1000 });
    for (let i = 0; i < 3; i++) await expect(b.run(outage, always)).rejects.toThrow('ECONNREFUSED');
    const fn = vi.fn(ok);
    const err = await b.run(fn, always).catch((e) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(err.retryAt.getTime()).toBeGreaterThan(Date.now());
    expect(fn).not.toHaveBeenCalled();
  });

  it('a success or a non-outage error resets the count', async () => {
    const b = circuitBreaker('x', { threshold: 2 });
    await b.run(outage, always).catch(() => {});
    await b.run(ok, always);
    await b.run(outage, always).catch(() => {});
    await b.run(() => Promise.reject(new Error('400')), never).catch(() => {});
    await b.run(outage, always).catch(() => {});
    await expect(b.run(ok, always)).resolves.toBe('ok'); // never 2 outages in a row: still closed
  });

  it('after cooldown lets one probe through; others still fail fast; success closes', async () => {
    const b = circuitBreaker('x', { threshold: 1, cooldownMs: 20 });
    await b.run(outage, always).catch(() => {});
    await sleep(25);
    let release!: () => void;
    const probe = b.run(() => new Promise<string>((r) => (release = () => r('probed'))), always);
    await expect(b.run(ok, always)).rejects.toBeInstanceOf(CircuitOpenError);
    release();
    await expect(probe).resolves.toBe('probed');
    await expect(b.run(ok, always)).resolves.toBe('ok');
  });

  it('a failed probe re-opens for another cooldown', async () => {
    const b = circuitBreaker('x', { threshold: 1, cooldownMs: 20 });
    await b.run(outage, always).catch(() => {});
    await sleep(25);
    await expect(b.run(outage, always)).rejects.toThrow('ECONNREFUSED');
    await expect(b.run(ok, always)).rejects.toBeInstanceOf(CircuitOpenError);
  });
});

describe('outbox relay with an open circuit', () => {
  beforeEach(async () => {
    await db.delete(outbox);
    mock.reset();
  });

  it('a Cosbo outage opens its circuit; queued rows wait without spending attempts', async () => {
    mock.fail.cosbo = 503;
    for (let i = 0; i < 6; i++) await post('/v1/sellers/register', { name: `S${i}` }, (await login()).auth);

    await relayOutbox(20);

    expect(mock.sent.cosbo).toHaveLength(5); // 5 failures open the circuit; the 6th never goes out
    const rows = await db.select().from(outbox);
    const cos = rows.filter((r) => r.kind === 'cosbo.register_seller');
    expect(cos.filter((r) => r.attempts === 1)).toHaveLength(5);
    const waiting = cos.find((r) => r.attempts === 0)!;
    expect(waiting).toMatchObject({ status: 'pending', lastError: 'CircuitOpenError: cosbo circuit open' });
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 20_000); // ~30s cooldown

    // still open: a due row is skipped again without a call
    await db.update(outbox).set({ nextAttemptAt: new Date(0) }).where(eq(outbox.id, waiting.id));
    await relayOutbox();
    expect(mock.sent.cosbo).toHaveLength(5);
  });
});
