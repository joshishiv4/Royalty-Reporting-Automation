import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/schema.js';
import type { SupabaseClient } from '../src/supabase/client.js';
import type { WlClient } from '../src/wl/client.js';
import {
  runAttendanceSyncPass,
  runPurchaseElementSyncPass,
  runReceiptSyncPass,
  sessionKeysByKey,
} from '../src/sync/pass.js';

/**
 * Seed selects on unbounded tables MUST paginate.
 *
 * PostgREST caps a select at 1000 rows by default. Live dev sat at 14,148
 * unpriced purchases and 20,558 purchase_item rows. Without pagination each
 * seed only enqueued the first 1,000 - the pass reported ok, the queue drained
 * cleanly, and the actual data never arrived. Receipt pricing coverage stuck
 * at ~30% is the observation this test would have caught.
 */

const config = {
  env: 'dev',
  wl: { kBusiness: '111111', clientId: '', clientSecret: '', host: '', authHost: '', region: 0 },
  sync: { historyStart: '1980-01-01', dailyLookbackDays: 2 },
  runtime: { maxConcurrency: 5, httpTimeoutMs: 30000 },
} as unknown as AppConfig;

function fakeWl(): WlClient {
  return {
    runId: 'run-x',
    request: vi.fn(() =>
      Promise.resolve({ body: {}, traceId: 't', kLog: null, httpStatus: 200, latencyMs: 1 }),
    ),
    tokenStatus: () => ({ cached: true, expiresInMs: 1000, fetchCount: 1 }),
  } as unknown as WlClient;
}

function fakeDbTracking(rowsByTable: Record<string, unknown[]>) {
  const calls: Array<{ op: string; table: string; query: string }> = [];
  const db = {
    // enqueue writes through a Postgres function now (migration 0032), so a
    // fake db has to answer it. It reports everything as inserted: these
    // tests are about what gets queued, not how Postgres resolves a clash.
    rpc: vi.fn((_fn: string, args: { items: unknown[] }) => Promise.resolve(args.items.length)),
    insert: vi.fn((table: string, rows: unknown[]) =>
      Promise.resolve(table === 'sync_run' ? [{ run_id: 'run-x' }] : rows),
    ),
    update: vi.fn((table: string) =>
      Promise.resolve(table === 'sync_job_state' ? [{ job_name: 'j' }] : []),
    ),
    upsert: vi.fn((_t: string, rows: unknown[]) => Promise.resolve(rows)),
    select: vi.fn((table: string, query: string) => {
      calls.push({ op: 'select', table, query });
      // Serve rows for the seed queries, split at offset boundaries - or, for
      // a keyset read (`k_purchase=gt.<key>`), from after that key, as Postgres
      // would: the rows in k_purchase order, those greater than the key.
      let rows = rowsByTable[table] ?? [];
      const after = /(?:^|&)k_purchase=gt\.([^&]+)/.exec(query)?.[1];
      if (after !== undefined) {
        const key = decodeURIComponent(after);
        rows = (rows as Array<{ k_purchase: string }>).filter((r) => r.k_purchase > key);
      }
      // The session seed's keyset on the primary key, (k_period, dt_start_utc):
      // or=(k_period.gt."K",and(k_period.eq."K",dt_start_utc.gt."T")), honoured
      // as Postgres would, over rows the test lists in key order.
      const or = /(?:^|&)or=([^&]+)/.exec(query)?.[1];
      if (table === 'session' && or !== undefined) {
        const m =
          /^\(k_period\.gt\."((?:[^"\\]|\\.)*)",and\(k_period\.eq\."((?:[^"\\]|\\.)*)",dt_start_utc\.gt\."((?:[^"\\]|\\.)*)"\)\)$/.exec(
            decodeURIComponent(or),
          );
        if (m === null) throw new Error(`fake: unreadable keyset filter ${decodeURIComponent(or)}`);
        const unq = (v: string) => v.replace(/\\(.)/g, '$1');
        const k = unq(m[1] ?? '');
        const t = unq(m[3] ?? '');
        rows = (rows as Array<{ k_period: string; dt_start_utc: string }>).filter(
          (r) => r.k_period > k || (r.k_period === k && r.dt_start_utc > t),
        );
      }
      const offsetMatch = query.match(/offset=(\d+)/);
      const limitMatch = query.match(/limit=(\d+)/);
      const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
      const limit = limitMatch ? Number(limitMatch[1]) : rows.length;
      return Promise.resolve(rows.slice(offset, offset + limit));
    }),
    // selectAll pages in production (PostgREST caps a read at 1,000 rows);
    // a fake answers in one call, so it shares the select handler.
    selectAll(table: string, query: string) {
      // `this` is cast because several of these literals are inferred as {}
      // before the outer `as unknown as SupabaseClient` is applied.
      return (this as { select: (t: string, q: string) => Promise<unknown[]> }).select(
        table,
        query,
      );
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

/** Every target_key handed to enqueue, in order, across all its calls. */
function enqueued(db: SupabaseClient): string[] {
  const rpc = (db.rpc as unknown as { mock: { calls: Array<[string, { items: unknown[] }]> } }).mock
    .calls;
  return rpc
    .filter(([fn]) => fn === 'enqueue_sync_items')
    .flatMap(([, args]) => args.items as Array<{ target_key: string }>)
    .map((i) => i.target_key);
}

/** Unpriced purchases in the order Postgres returns them: by k_purchase. */
const purchases = (n: number): Array<{ k_purchase: string }> =>
  Array.from({ length: n }, (_, i) => ({ k_purchase: `p-${String(i).padStart(5, '0')}` }));

describe('receipt_sync seed pagination', () => {
  const seedReads = (calls: Array<{ op: string; table: string; query: string }>) =>
    calls.filter(
      (c) => c.op === 'select' && c.table === 'purchase' && c.query.includes('m_total=is.null'),
    );

  it('pages past the PostgREST 1000-row cap, queueing every unpriced purchase once', async () => {
    // 2,500 unpriced purchases: two full pages + one partial page.
    const unpriced = purchases(2500);
    const { db, calls } = fakeDbTracking({ purchase: unpriced });

    await runReceiptSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    expect(seedReads(calls)).toHaveLength(3);
    expect(enqueued(db)).toEqual(unpriced.map((p) => p.k_purchase));
  });

  // KEYSET, NOT OFFSET (16 Dec 2026): an offset page costs every row before
  // it, and this read crossed the statement timeout inside a scheduled run.
  it('starts each page after the last key of the one before, never at an offset', async () => {
    const { db, calls } = fakeDbTracking({ purchase: purchases(2500) });

    await runReceiptSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    const reads = seedReads(calls).map((c) => c.query);
    expect(reads.some((q) => q.includes('offset='))).toBe(false);
    expect(reads[0]).not.toContain('k_purchase=gt.');
    expect(reads[1]).toContain('k_purchase=gt.p-00999');
    expect(reads[2]).toContain('k_purchase=gt.p-01999');
    // Ordered on the key it pages by, or "after" would skip and repeat rows.
    expect(reads.every((q) => q.includes('order=k_purchase.asc'))).toBe(true);
    expect(reads.every((q) => q.includes('limit=1000'))).toBe(true);
  });

  it('a set of exactly one page asks once more, finds nothing, and stops', async () => {
    const { db, calls } = fakeDbTracking({ purchase: purchases(1000) });

    await runReceiptSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    expect(seedReads(calls)).toHaveLength(2);
    expect(enqueued(db)).toHaveLength(1000);
  });

  it('a key that needs escaping is sent escaped, and paging still continues past it', async () => {
    const odd = [
      ...purchases(999),
      { k_purchase: 'p-00999&x=1' }, // the last key of a full page
      { k_purchase: 'p-01000' },
    ];
    const { db, calls } = fakeDbTracking({ purchase: odd });

    await runReceiptSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    expect(seedReads(calls)[1]?.query).toContain('k_purchase=gt.p-00999%26x%3D1');
    expect(enqueued(db)).toEqual(odd.map((p) => p.k_purchase));
  });

  it('nothing unpriced: one read, nothing queued', async () => {
    const { db, calls } = fakeDbTracking({ purchase: [] });

    await runReceiptSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    expect(seedReads(calls)).toHaveLength(1);
    expect(enqueued(db)).toEqual([]);
  });
});

describe('purchase_element_sync seed pagination', () => {
  it('pages past the PostgREST 1000-row cap on the purchase_item query', async () => {
    const items = Array.from({ length: 3200 }, (_, i) => ({
      k_purchase_item: `pi-${String(i)}`,
    }));
    const { db, calls } = fakeDbTracking({ purchase_item: items });

    await runPurchaseElementSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    const itemSelects = calls.filter(
      (c) =>
        c.op === 'select' &&
        c.table === 'purchase_item' &&
        c.query.includes('select=k_purchase_item'),
    );
    // Four pages needed to cover 3200 rows: 0, 1000, 2000, 3000.
    expect(itemSelects.length).toBeGreaterThanOrEqual(4);
    expect(itemSelects.some((c) => c.query.includes('offset=3000'))).toBe(true);
  });
});

// KEYSET ON THE PRIMARY KEY (17 Dec 2026). attendance_sync's seed read every
// session by offset - 2.8 s a page deep in the table, and a statement timeout
// inside a scheduled run ([table=session], runs #335 and #343). It now walks
// (k_period, dt_start_utc) from the last row of the page before.
describe('attendance_sync seed: every session, by key', () => {
  const sessionReads = (calls: Array<{ op: string; table: string; query: string }>) =>
    calls.filter(
      (c) =>
        c.op === 'select' &&
        c.table === 'session' &&
        c.query.includes('select=k_period,dt_start_utc'),
    );

  /** n sessions in primary-key order; `perClass` sessions share each k_period. */
  const sessions = (n: number, perClass = 1) =>
    Array.from({ length: n }, (_, i) => ({
      k_period: `c${String(Math.floor(i / perClass)).padStart(5, '0')}`,
      dt_start_utc: `2026-11-${String(1 + ((i % perClass) % 28)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:30:00+00:00`,
    }));

  it('queues every session once, across pages, with no offset and one order', async () => {
    const all = sessions(2500);
    const { db, calls } = fakeDbTracking({ session: all });

    await runAttendanceSyncPass(config, { wl: fakeWl(), db, now: () => 0 });

    const reads = sessionReads(calls).map((c) => c.query);
    expect(reads).toHaveLength(3);
    expect(reads.some((q) => q.includes('offset='))).toBe(false);
    expect(reads.every((q) => q.includes('order=k_period.asc,dt_start_utc.asc'))).toBe(true);
    expect(reads.every((q) => (q.match(/(?:^|&)order=/g) ?? []).length === 1)).toBe(true);
    expect(enqueued(db)).toEqual(all.map((s) => `${s.k_period}|${s.dt_start_utc}`));
  });

  // A class with more sessions than a page: k_period alone cannot be the key.
  it('does not skip or repeat a class whose sessions straddle a page boundary', async () => {
    const all = Array.from({ length: 1500 }, (_, i) => ({
      k_period: 'class-1',
      dt_start_utc: `2026-${String(1 + Math.floor(i / 100)).padStart(2, '0')}-01T00:00:${String(i % 100).padStart(2, '0')}+00:00`,
    })).sort((a, b) => (a.dt_start_utc < b.dt_start_utc ? -1 : 1));
    const { db } = fakeDbTracking({ session: all });

    const keys = await sessionKeysByKey(db, '111111');

    expect(keys).toHaveLength(1500);
    expect(new Set(keys.map((k) => k.dt_start_utc)).size).toBe(1500);
  });

  it('continues after the last row of the page before, quoted so the timestamp is safe', async () => {
    const all = sessions(1001);
    const { db, calls } = fakeDbTracking({ session: all });

    await sessionKeysByKey(db, '111111');

    const second = decodeURIComponent(sessionReads(calls)[1]?.query ?? '');
    const last = all[999];
    expect(second).toContain(
      `or=(k_period.gt."${last?.k_period}",and(k_period.eq."${last?.k_period}",dt_start_utc.gt."${last?.dt_start_utc}"))`,
    );
  });

  it('exactly one page asks once more, finds nothing, and stops', async () => {
    const { db, calls } = fakeDbTracking({ session: sessions(1000) });
    expect(await sessionKeysByKey(db, '111111')).toHaveLength(1000);
    expect(sessionReads(calls)).toHaveLength(2);
  });

  it('no sessions: one read, nothing queued', async () => {
    const { db, calls } = fakeDbTracking({ session: [] });
    await runAttendanceSyncPass(config, { wl: fakeWl(), db, now: () => 0 });
    expect(sessionReads(calls)).toHaveLength(1);
    expect(enqueued(db)).toEqual([]);
  });

  it('escapes a quote or backslash inside a key', async () => {
    const all = [
      ...sessions(999),
      { k_period: 'x"9\\9', dt_start_utc: '2026-12-31T23:59:59+00:00' },
      { k_period: 'y', dt_start_utc: '2026-12-31T23:59:59+00:00' },
    ];
    const { db, calls } = fakeDbTracking({ session: all });

    const keys = await sessionKeysByKey(db, '111111');

    expect(decodeURIComponent(sessionReads(calls)[1]?.query ?? '')).toContain(
      'k_period.gt."x\\"9\\\\9"',
    );
    expect(keys).toHaveLength(1001);
  });
});
