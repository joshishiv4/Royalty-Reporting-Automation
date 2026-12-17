import { describe, expect, it, vi } from 'vitest';
import { SupabaseError, type SupabaseClient } from '../src/supabase/client.js';
import { WlRequestError } from '../src/wl/client.js';
import {
  claimBatch,
  afterRowFilter,
  enqueue,
  ENQUEUE_CHUNK,
  ENQUEUE_CHUNK_ATTEMPTS,
  ENQUEUE_RETRY_PAUSE_MS,
  outcomeFromError,
  outcomeFromWlError,
  SUPABASE_TRANSIENT_REQUEUE_MS,
  type QueueHandler,
  type QueueItem,
  runQueue,
  settle,
} from '../src/sync/queue.js';

const NOW = '2026-08-21T00:00:00.000Z';

interface Responses {
  select?: (table: string, query: string) => unknown[];
  update?: (table: string, patch: Record<string, unknown>, query: string) => unknown[];
}

function fakeDb(responses: Responses = {}) {
  const calls: Array<{
    op: string;
    table: string;
    patch?: Record<string, unknown>;
    query?: string;
    rows?: unknown[];
  }> = [];
  const db = {
    select: vi.fn((table: string, query: string) => {
      calls.push({ op: 'select', table, query });
      return Promise.resolve(responses.select?.(table, query) ?? []);
    }),
    update: vi.fn((table: string, patch: Record<string, unknown>, query: string) => {
      if (table === 'sync_job_state') return Promise.resolve([{ job_name: 'j' }]);
      calls.push({ op: 'update', table, patch, query });
      return Promise.resolve(responses.update?.(table, patch, query) ?? []);
    }),
    // enqueue writes through a Postgres function now (migration 0032), because
    // PostgREST cannot express ON CONFLICT DO NOTHING against a partial index.
    // Recorded as op 'insert' so the tests below still assert on the write
    // itself rather than on which client method happened to carry it.
    rpc: vi.fn((fn: string, args: { items: unknown[] }) => {
      calls.push({ op: 'insert', table: fn, rows: args.items });
      return Promise.resolve(args.items.length);
    }),
    insert: vi.fn((table: string, rows: unknown[]) => {
      calls.push({ op: 'insert', table, rows });
      return Promise.resolve(rows);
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

const item: QueueItem = {
  id: 'q1',
  work_type: 'staff_list',
  target_key: 'all',
  k_business: '111111',
  attempt_count: 0,
};

function wlError(requeueAfterMs: number | null): WlRequestError {
  return new WlRequestError('transient', 'throttled', {
    path: '/v1/staff/list',
    sid: 'rate-limit',
    sField: null,
    traceId: 't.1',
    kLog: null,
    httpStatus: 200,
    latencyMs: 5,
    retryAfterMs: null,
    attempts: 4,
    requeueAfterMs,
  });
}

describe('outcomeFromWlError', () => {
  it('requeues when the client still has guidance', () => {
    const outcome = outcomeFromWlError(wlError(60_000));
    expect(outcome.kind).toBe('requeue');
    if (outcome.kind === 'requeue') {
      expect(outcome.requeueAfterMs).toBe(60_000);
      expect(outcome.failure.sid).toBe('rate-limit');
      expect(outcome.failure.traceId).toBe('t.1');
    }
  });

  it('dead-letters when requeue guidance is null (spent or permanent)', () => {
    expect(outcomeFromWlError(wlError(null)).kind).toBe('dead');
  });
});

describe('SupabaseError.isTransient', () => {
  const mk = (status: number | null) => new SupabaseError('purchase', status, 'x');
  it('treats a network failure or timeout (null status) as transient', () => {
    expect(mk(null).isTransient).toBe(true);
  });
  it('treats 429, 408 and any 5xx as transient', () => {
    expect(mk(429).isTransient).toBe(true);
    expect(mk(408).isTransient).toBe(true);
    expect(mk(500).isTransient).toBe(true);
    expect(mk(503).isTransient).toBe(true);
  });
  it('treats a 4xx (constraint, bad column) as NOT transient', () => {
    expect(mk(400).isTransient).toBe(false);
    expect(mk(404).isTransient).toBe(false);
    expect(mk(409).isTransient).toBe(false);
  });
});

describe('outcomeFromError', () => {
  it('delegates a WL error to the WL mapping', () => {
    const outcome = outcomeFromError(wlError(60_000));
    expect(outcome).not.toBeNull();
    expect(outcome?.kind).toBe('requeue');
    if (outcome?.kind === 'requeue') expect(outcome.requeueAfterMs).toBe(60_000);
  });

  // The bug this whole change fixes: a transient DB hiccup must requeue ONE item,
  // not escape the handler and abort the whole pass.
  it('requeues a transient SupabaseError instead of letting it throw', () => {
    const outcome = outcomeFromError(new SupabaseError('purchase', 503, 'unavailable'));
    expect(outcome?.kind).toBe('requeue');
    if (outcome?.kind === 'requeue') {
      expect(outcome.requeueAfterMs).toBe(SUPABASE_TRANSIENT_REQUEUE_MS);
      expect(outcome.failure.traceId).toBe('supabase:purchase');
      expect(outcome.failure.httpStatus).toBe(503);
    }
  });

  it('requeues a DB network failure (null status) too', () => {
    expect(outcomeFromError(new SupabaseError('purchase', null, 'TypeError'))?.kind).toBe(
      'requeue',
    );
  });

  // A real bug (constraint, bad column) must still surface, not be requeued
  // forever: outcomeFromError returns null so the caller rethrows.
  it('returns null for a non-transient SupabaseError, so the caller rethrows', () => {
    expect(outcomeFromError(new SupabaseError('purchase', 400, 'bad column'))).toBeNull();
  });

  it('returns null for an unrelated error', () => {
    expect(outcomeFromError(new Error('boom'))).toBeNull();
  });
});

describe('settle', () => {
  it('marks a done item done', async () => {
    const { db, calls } = fakeDb();
    await settle(db, item, { kind: 'done' }, NOW);
    expect(calls[0]).toMatchObject({ op: 'update', table: 'sync_queue', patch: { state: 'done' } });
    expect(calls[0]!.query).toContain('id=eq.q1');
  });

  it('requeues with next_attempt_at and advances attempt_count (decision 4)', async () => {
    const { db, calls } = fakeDb();
    await settle(db, item, outcomeFromWlError(wlError(60_000)), NOW);

    const patch = calls[0]!.patch as Record<string, unknown>;
    expect(patch.state).toBe('pending');
    // attempt_count 0 -> 1: the NEXT failure lands a rung further out.
    expect(patch.attempt_count).toBe(1);
    // next_attempt_at = now + the client's requeue delay.
    expect(patch.next_attempt_at).toBe(new Date(Date.parse(NOW) + 60_000).toISOString());
    expect(patch.last_error_sid).toBe('rate-limit');
    // Lease is released so the item is cleanly claimable again.
    expect(patch.claim_expires_at).toBeNull();
  });

  it('dead-letters with the error recorded', async () => {
    const { db, calls } = fakeDb();
    await settle(db, item, outcomeFromWlError(wlError(null)), NOW);
    const patch = calls[0]!.patch as Record<string, unknown>;
    expect(patch.state).toBe('dead');
    expect(patch.last_error).toBe('throttled');
  });

  // Defer is waiting, not failing: back to pending on a delay, but NO error and
  // NO attempt_count bump - a slow report must never dead-letter itself.
  it('defers back to pending without an error or an attempt bump', async () => {
    const { db, calls } = fakeDb();
    await settle(db, item, { kind: 'defer', requeueAfterMs: 5_000 }, NOW);
    const patch = calls[0]!.patch as Record<string, unknown>;
    expect(patch.state).toBe('pending');
    expect(patch.next_attempt_at).toBe(new Date(Date.parse(NOW) + 5_000).toISOString());
    expect('attempt_count' in patch).toBe(false);
    expect('last_error' in patch).toBe(false);
    expect(patch.claim_expires_at).toBeNull();
  });
});

describe('claimBatch', () => {
  const opts = {
    now: NOW,
    workerId: 'run-1',
    limit: 5,
    leaseMs: 55_000,
    workTypes: ['staff_list'],
  };

  it('claims a candidate whose compare-and-swap wins', async () => {
    const { db } = fakeDb({
      select: () => [item],
      update: () => [item], // the conditional PATCH matched: we won the row
    });
    const claimed = await claimBatch(db, opts);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.id).toBe('q1');
  });

  it('skips a candidate another worker already claimed (empty swap)', async () => {
    const { db } = fakeDb({
      select: () => [item],
      update: () => [], // conditional filter matched nothing: lost the race
    });
    expect(await claimBatch(db, opts)).toEqual([]);
  });

  it('claims only the requested work types - no cross-job theft', async () => {
    let claimQuery = '';
    const { db } = fakeDb({
      select: (_t, q) => {
        claimQuery = q;
        return [];
      },
    });
    await claimBatch(db, opts);
    expect(claimQuery).toContain('work_type=in.(staff_list)');
  });

  it('claims under a lease that expires after now', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const { db } = fakeDb({
      select: () => [item],
      update: (_t, patch) => {
        seen.push(patch);
        return [item];
      },
    });
    await claimBatch(db, opts);
    expect(seen[0]!.claim_expires_at).toBe(new Date(Date.parse(NOW) + 55_000).toISOString());
    expect(seen[0]!.state).toBe('in_progress');
  });
});

describe('runQueue', () => {
  const opts = {
    now: NOW,
    workerId: 'run-1',
    limit: 5,
    leaseMs: 55_000,
    workTypes: ['staff_list'],
  };

  it('reclaims, claims, runs the handler and settles, counting outcomes', async () => {
    const { db, calls } = fakeDb({
      // reclaim update -> [], claim select -> [item], claim swap -> [item]
      update: (_t, _p, query) => (query.includes('claim_expires_at=lt') ? [] : [item]),
      select: () => [item],
    });
    const handler: QueueHandler = vi.fn((claimed: QueueItem) => {
      // The handler can read attempt_count to pass as priorAttempt (decision 4).
      expect(claimed.attempt_count).toBe(0);
      return Promise.resolve({ kind: 'done' as const });
    });

    const summary = await runQueue(db, handler, opts);

    expect(handler).toHaveBeenCalledOnce();
    expect(summary).toMatchObject({ claimed: 1, done: 1, requeued: 0, dead: 0 });
    // Last write settles the item done.
    expect(calls.at(-1)).toMatchObject({ table: 'sync_queue', patch: { state: 'done' } });
  });
});

describe('enqueue', () => {
  it('skips a target that already has an active item', async () => {
    const { db, calls } = fakeDb({
      select: () => [{ work_type: 'staff_list', target_key: 'all', k_business: '111111' }],
    });
    const added = await enqueue(db, [
      { work_type: 'staff_list', target_key: 'all', k_business: '111111' },
    ]);
    expect(added).toBe(0);
    expect(calls.some((c) => c.op === 'insert')).toBe(false);
  });

  it('inserts a genuinely new target', async () => {
    const { db, calls } = fakeDb({ select: () => [] });
    const added = await enqueue(db, [
      { work_type: 'staff_list', target_key: 'all', k_business: '111111' },
    ]);
    expect(added).toBe(1);
    expect(calls.some((c) => c.op === 'insert')).toBe(true);
  });

  // Regression: the earlier draft dedupe-queried WITHOUT a work_type filter,
  // and did not paginate. Once the queue held more than PostgREST's 1000-row
  // cap of active items (measured 1,301 pending in receipt_sync alone during a
  // heavy backfill), the `seen` set silently missed rows and the follow-up
  // insert hit the (work_type, target_key, k_business WHERE active) unique
  // index. Every affected pass failed its whole seed with a SupabaseError.
  // The check must be BOTH scoped and paginated: scoping cuts noise, and
  // pagination is what makes it complete no matter how deep the queue is.
  it('scopes the active-item lookup by work_type and k_business', async () => {
    const { db, calls } = fakeDb({ select: () => [] });
    await enqueue(db, [
      { work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' },
      { work_type: 'purchase_list', target_key: 'uid-2', k_business: '111111' },
    ]);
    const selectCall = calls.find((c) => c.op === 'select');
    expect(selectCall).toBeDefined();
    const query = selectCall!.query ?? '';
    expect(query).toContain('work_type=in.(purchase_list)');
    expect(query).toContain('k_business=in.(111111)');
    expect(query).toContain('state=in.(pending,in_progress)');
  });

  it('pages past the PostgREST 1000-row cap so a deep queue does not slip rows', async () => {
    // A first page that fills the limit means "there might be more"; enqueue
    // must ask for a second page. Return a full page once, empty page after.
    let pages = 0;
    const firstPage = Array.from({ length: 1000 }, (_, i) => ({
      work_type: 'purchase_receipt',
      target_key: `existing-${String(i)}`,
      k_business: '111111',
    }));
    const { db, calls } = fakeDb({
      select: (_table, query) => {
        pages += 1;
        // The first page carries no "after this row" filter; the second starts
        // after the last row of the first, and comes back empty.
        if (!query.includes('&or=')) return firstPage;
        return [];
      },
    });
    // The item we try to enqueue is one of the "existing" ones - it must be
    // deduped away by the SECOND page's contribution to `seen`, not skipped
    // because the first page was truncated.
    const added = await enqueue(db, [
      { work_type: 'purchase_receipt', target_key: 'existing-0', k_business: '111111' },
    ]);
    expect(added).toBe(0);
    expect(pages).toBeGreaterThanOrEqual(2);
    // The second page must be asked for, AFTER the last row of the first - by
    // key (17 Dec 2026), never by offset.
    const active = calls.filter(
      (c) => c.op === 'select' && (c.query ?? '').includes('state=in.(pending,in_progress)'),
    );
    expect(active.some((c) => (c.query ?? '').includes('offset='))).toBe(false);
    expect(decodeURIComponent(active[1]?.query ?? '')).toContain(
      '&or=(work_type.gt."purchase_receipt",and(work_type.eq."purchase_receipt",target_key.gt."existing-999"),' +
        'and(work_type.eq."purchase_receipt",target_key.eq."existing-999",k_business.gt."111111"))',
    );
    expect(calls.some((c) => c.op === 'insert')).toBe(false);
  });

  // Regression: an earlier draft only deduped against pending/in_progress rows,
  // so a target with a recent 'done' row was re-enqueued on every sync run.
  // Measured live: seven full-sync invocations in nine hours grew purchase_list
  // from 517 rows to 3,737, and client_visits from 517 to 5,307. The fresh-done
  // window makes a same-day re-invocation a no-op instead of a multiplier.
  it('skips a target with a recent done row within the fresh-done window', async () => {
    const NOW_MS = Date.parse('2026-08-27T10:00:00Z');
    const RECENT = new Date(NOW_MS - 60 * 60 * 1000).toISOString(); // 1h ago
    const { db, calls } = fakeDb({
      select: (_table, query) => {
        // active-item lookup: nothing pending or in-progress
        if (query.includes('state=in.(pending,in_progress)')) return [];
        // fresh-done lookup: one recent done row for the target
        if (query.includes('state=eq.done') && query.includes('updated_at=gte.')) {
          return [
            {
              work_type: 'purchase_list',
              target_key: 'uid-1',
              k_business: '111111',
              updated_at: RECENT,
            },
          ];
        }
        return [];
      },
    });
    const added = await enqueue(
      db,
      [{ work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' }],
      undefined,
      { now: () => NOW_MS },
    );
    expect(added).toBe(0);
    expect(calls.some((c) => c.op === 'insert')).toBe(false);
  });

  it('re-enqueues a target whose only done row is OLDER than the window', async () => {
    const NOW_MS = Date.parse('2026-08-27T10:00:00Z');
    const { db, calls } = fakeDb({
      // Both dedupe lookups return nothing - the old done row is not in the
      // window, and there is no active row either.
      select: () => [],
    });
    const added = await enqueue(
      db,
      [{ work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' }],
      undefined,
      { now: () => NOW_MS },
    );
    expect(added).toBe(1);
    expect(calls.some((c) => c.op === 'insert')).toBe(true);
  });

  it('honours forceReseed even when the target has a fresh done row', async () => {
    const NOW_MS = Date.parse('2026-08-27T10:00:00Z');
    const RECENT = new Date(NOW_MS - 60 * 60 * 1000).toISOString();
    let freshDoneQueried = false;
    const { db, calls } = fakeDb({
      select: (_table, query) => {
        if (query.includes('state=eq.done')) {
          freshDoneQueried = true;
          return [
            {
              work_type: 'ghl_contact_match',
              target_key: 'uid-1',
              k_business: '111111',
              updated_at: RECENT,
            },
          ];
        }
        return [];
      },
    });
    const added = await enqueue(
      db,
      [{ work_type: 'ghl_contact_match', target_key: 'uid-1', k_business: '111111' }],
      undefined,
      { now: () => NOW_MS, forceReseed: true },
    );
    // forceReseed skips the fresh-done query entirely - the retry MUST override
    // the "already synced" filter, otherwise a human-initiated re-check silently
    // does nothing for anyone matched within the last day.
    expect(freshDoneQueried).toBe(false);
    expect(added).toBe(1);
    expect(calls.some((c) => c.op === 'insert')).toBe(true);
  });

  it('scopes the fresh-done lookup by work_type and k_business, same as active', async () => {
    const NOW_MS = Date.parse('2026-08-27T10:00:00Z');
    const { db, calls } = fakeDb({ select: () => [] });
    await enqueue(
      db,
      [{ work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' }],
      undefined,
      { now: () => NOW_MS },
    );
    const done = calls.find((c) => c.op === 'select' && (c.query ?? '').includes('state=eq.done'));
    expect(done).toBeDefined();
    const q = done!.query ?? '';
    expect(q).toContain('work_type=in.(purchase_list)');
    expect(q).toContain('k_business=in.(111111)');
    expect(q).toContain('updated_at=gte.');
  });

  // Ordered by id, this read timed out on live dev for a work type with no fresh
  // rows (purchase_item_element, 1 Oct 2026): the planner walked the primary key
  // instead of using sync_queue_fresh_done_idx (0050). The order is what lets the
  // index answer it, so the order is the guarantee.
  it('orders the fresh-done lookup by updated_at, so the 0050 index serves it', async () => {
    const NOW_MS = Date.parse('2026-08-27T10:00:00Z');
    const { db, calls } = fakeDb({ select: () => [] });
    await enqueue(
      db,
      [{ work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' }],
      undefined,
      { now: () => NOW_MS },
    );
    const done = calls.find((c) => c.op === 'select' && (c.query ?? '').includes('state=eq.done'));
    const q = done!.query ?? '';
    expect(q).toContain('&order=updated_at.asc,id.asc&');
    expect(q).not.toContain('order=id.asc');
  });

  // The same trap on the other dedupe read: ordered by id, session_attendance's
  // active lookup timed out on live dev (1 Oct 2026) and killed attendance_sync.
  // Ordered as sync_queue_active_target_key (0007) holds it, it took 353 ms.
  it('orders the active lookup in the active_target_key index order', async () => {
    const { db, calls } = fakeDb({ select: () => [] });
    await enqueue(db, [{ work_type: 'purchase_list', target_key: 'uid-1', k_business: '111111' }]);
    const active = calls.find(
      (c) => c.op === 'select' && (c.query ?? '').includes('state=in.(pending,in_progress)'),
    );
    const q = active!.query ?? '';
    expect(q).toContain('&order=work_type.asc,target_key.asc,k_business.asc&');
    expect(q).not.toContain('order=id.asc');
  });
});

/**
 * The 23505 that killed attendance_sync on 31 Aug 2026.
 *
 * enqueue dedupes with a READ and then inserts with a later WRITE, and nothing
 * holds between them. sync:full-parallel starts every pass at the same instant,
 * and a run that never closed can still be draining, so two runs of one pass
 * overlap easily: one moves rows pending->done while the other is paging the
 * dedupe read, that read skips rows, and the insert collides with the partial
 * unique index sync_queue_active_target_key.
 *
 * The dedupe stays - it saves sending tens of thousands of rows the database
 * would only discard - but it is no longer load-bearing for correctness.
 */
describe('enqueue cannot be broken by a racing run', () => {
  function harness(active: Array<Record<string, string>> = []) {
    const inserts: Array<{ method: string; rows: unknown[] }> = [];
    const db = {
      select: vi.fn((table: string, query: string) => {
        if (table === 'sync_queue' && query.includes('state=in.(pending,in_progress)')) {
          // The first page is the one with no "after this row" filter.
          return Promise.resolve(query.includes('&or=') ? [] : active);
        }
        return Promise.resolve([]);
      }),
      insert: vi.fn((_t: string, rows: unknown[]) => {
        inserts.push({ method: 'insert', rows });
        return Promise.resolve(rows);
      }),
      // enqueue writes through a Postgres function now (migration 0032).
      rpc: vi.fn((_fn: string, args: { items: unknown[] }) => {
        inserts.push({ method: 'rpc', rows: args.items });
        return Promise.resolve(args.items.length);
      }),
    } as unknown as SupabaseClient;
    return { db, inserts };
  }

  const item = (target: string) => ({
    work_type: 'session_attendance',
    target_key: target,
    k_business: '111111',
  });

  // A plain INSERT fails the whole pass on one duplicate. ON CONFLICT DO
  // NOTHING - which is what insertIgnoringDuplicates emits - skips it, and a
  // duplicate here means the target already has an active item, which is
  // exactly the state the index exists to guarantee.
  it('writes through the atomic function, never a plain insert', async () => {
    const h = harness();
    await enqueue(h.db, [item('a'), item('b')]);

    // Nothing may reach a plain insert: that is the write that raised 23505.
    expect(h.inserts.map((i) => i.method)).toEqual(['rpc']);
  });

  // The dedupe read only knows what is stored. A caller handing the same target
  // in twice would collide with ITSELF inside a single insert, which no amount
  // of reading the database can prevent.
  it('dedupes the batch against itself, not just against the database', async () => {
    const h = harness();
    const added = await enqueue(h.db, [item('a'), item('a'), item('b')]);

    expect(h.inserts[0]?.rows).toHaveLength(2);
    expect(added).toBe(2);
  });

  // Reporting what we hoped to add would hide precisely the races worth seeing.
  it('reports what was actually inserted, not what was attempted', async () => {
    const db = {
      select: vi.fn(() => Promise.resolve([])),
      insert: vi.fn(() => Promise.resolve([])),
      // Two sent, ONE stored: the other lost the race and the database skipped
      // it. That gap is the whole reason this number is reported.
      rpc: vi.fn(() => Promise.resolve(1)),
    } as unknown as SupabaseClient;

    expect(await enqueue(db, [item('a'), item('b')])).toBe(1);
  });

  it('still skips a target the database already has active', async () => {
    const h = harness([{ work_type: 'session_attendance', target_key: 'a', k_business: '111111' }]);
    await enqueue(h.db, [item('a'), item('b')]);

    expect(h.inserts[0]?.rows).toHaveLength(1);
  });

  it('writes nothing at all when every target is already queued', async () => {
    const h = harness([{ work_type: 'session_attendance', target_key: 'a', k_business: '111111' }]);
    const added = await enqueue(h.db, [item('a')]);

    expect(h.inserts).toEqual([]);
    expect(added).toBe(0);
  });
});

/**
 * One slow statement must not cost a whole pass.
 *
 * Measured 26 Nov 2026 (Actions run 45912241531): attendance_sync's seed sent
 * chunks of 500 to `enqueue_sync_items`, thirty went in at seconds apiece, and
 * the 31st hit the statement timeout - `57014 ... [table=enqueue_sync_items]`.
 * The seed runs before anything is claimed, so the pass failed with 15,000 items
 * queued and none processed.
 *
 * Two guarantees: a statement is small enough to have headroom, and a chunk that
 * hits a transient error is sent again - safe because the function is one atomic
 * statement with ON CONFLICT DO NOTHING (0032).
 */
describe('enqueue survives a slow statement', () => {
  const STATEMENT_TIMEOUT = () =>
    new SupabaseError(
      'enqueue_sync_items',
      500,
      '57014: canceling statement due to statement timeout',
    );

  const targets = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      work_type: 'session_attendance',
      target_key: `period-${String(i)}`,
      k_business: '111111',
    }));

  /** A db whose rpc runs `script` per call, recording what each call carried. */
  function harness(script: (call: number, rows: unknown[]) => number) {
    const sent: unknown[][] = [];
    const pauses: number[] = [];
    const db = {
      select: vi.fn(() => Promise.resolve([])),
      rpc: vi.fn((_fn: string, args: { items: unknown[] }) => {
        sent.push(args.items);
        // A throw inside the executor rejects the promise, as a failed call does.
        return new Promise<number>((resolve) => {
          resolve(script(sent.length, args.items));
        });
      }),
    } as unknown as SupabaseClient;
    const sleep = (ms: number) => {
      pauses.push(ms);
      return Promise.resolve();
    };
    return { db, sent, pauses, sleep };
  }

  it('sends no statement larger than ENQUEUE_CHUNK, and loses no row doing it', async () => {
    const h = harness((_call, rows) => rows.length);
    const added = await enqueue(h.db, targets(ENQUEUE_CHUNK * 2 + 1), NOW, { sleep: h.sleep });

    expect(h.sent.map((rows) => rows.length)).toEqual([ENQUEUE_CHUNK, ENQUEUE_CHUNK, 1]);
    expect(added).toBe(ENQUEUE_CHUNK * 2 + 1);
  });

  it('keeps a statement well under the 500 rows that timed out', () => {
    // The number is the guarantee: 500 rows took seconds against a ~9 s timeout.
    expect(ENQUEUE_CHUNK).toBeLessThanOrEqual(200);
  });

  it('sends a chunk again when the statement times out, and carries on', async () => {
    // Second statement is cancelled once; every other one succeeds.
    let failed = false;
    const h = harness((call, rows) => {
      if (call === 2 && !failed) {
        failed = true;
        throw STATEMENT_TIMEOUT();
      }
      return rows.length;
    });
    const all = targets(ENQUEUE_CHUNK * 3);
    const added = await enqueue(h.db, all, NOW, { sleep: h.sleep });

    // Four statements for three chunks: the second was sent twice, IDENTICALLY.
    expect(h.sent).toHaveLength(4);
    expect(h.sent[2]).toEqual(h.sent[1]);
    // And the chunk after it still went: the seed did not stop at the failure.
    expect(h.sent[3]).toHaveLength(ENQUEUE_CHUNK);
    expect(added).toBe(all.length);
    expect(h.pauses).toEqual([ENQUEUE_RETRY_PAUSE_MS]);
  });

  it('retries a network failure too - the statement may or may not have landed', async () => {
    let failed = false;
    const h = harness(() => {
      if (!failed) {
        failed = true;
        throw new SupabaseError('enqueue_sync_items', null, 'timed out after 30000ms');
      }
      // The first try DID commit, so the retry inserts nothing: ON CONFLICT DO
      // NOTHING is what makes sending it twice harmless.
      return 0;
    });
    const added = await enqueue(h.db, targets(2), NOW, { sleep: h.sleep });

    expect(h.sent).toHaveLength(2);
    expect(added).toBe(0);
  });

  it('gives up after ENQUEUE_CHUNK_ATTEMPTS tries, with the original error', async () => {
    const h = harness(() => {
      throw STATEMENT_TIMEOUT();
    });

    await expect(enqueue(h.db, targets(1), NOW, { sleep: h.sleep })).rejects.toThrow(/57014/);
    expect(h.sent).toHaveLength(ENQUEUE_CHUNK_ATTEMPTS);
    // Waits between tries only, and longer each time.
    expect(h.pauses).toEqual([ENQUEUE_RETRY_PAUSE_MS, ENQUEUE_RETRY_PAUSE_MS * 2]);
  });

  it('does not retry a 4xx - a constraint or a bad column is a bug, not a blip', async () => {
    const h = harness(() => {
      throw new SupabaseError('enqueue_sync_items', 400, '42703: column "x" does not exist');
    });

    await expect(enqueue(h.db, targets(1), NOW, { sleep: h.sleep })).rejects.toThrow(/42703/);
    expect(h.sent).toHaveLength(1);
    expect(h.pauses).toEqual([]);
  });

  it('does not retry an error that is not the database at all', async () => {
    const h = harness(() => {
      throw new TypeError('not a SupabaseError');
    });

    await expect(enqueue(h.db, targets(1), NOW, { sleep: h.sleep })).rejects.toThrow(TypeError);
    expect(h.sent).toHaveLength(1);
  });
});

/**
 * BY KEY, NOT OFFSET (17 Dec 2026). enqueue()'s two dedupe reads paged by
 * offset: the fresh-done window held 28,737 session_attendance rows, and a page
 * at offset 20,000 took 2.0 s on an idle database - inside every attendance_sync
 * seed, during a scheduled run whose other reads were timing out. Each page now
 * starts after the last row of the one before.
 */
describe('afterRowFilter - "the rows after this one", for keyset paging', () => {
  const plain = (f: string) => decodeURIComponent(f);

  it('one column: just greater than', () => {
    expect(plain(afterRowFilter(['k'], ['5']))).toBe('&k=gte.5&or=(k.gt."5")');
  });

  it("two columns: the session seed's primary key", () => {
    expect(plain(afterRowFilter(['k_period', 'dt'], ['10', '2026-11-24T22:30:00+00:00']))).toBe(
      '&k_period=gte.10&or=(k_period.gt."10",and(k_period.eq."10",dt.gt."2026-11-24T22:30:00+00:00"))',
    );
  });

  it('three columns: equal on every earlier column, greater on the last', () => {
    expect(plain(afterRowFilter(['a', 'b', 'c'], ['1', '2', '3']))).toBe(
      '&a=gte.1&or=(a.gt."1",and(a.eq."1",b.gt."2"),and(a.eq."1",b.eq."2",c.gt."3"))',
    );
  });

  it('quotes and escapes, so | , : . " and \\ in a key cannot change the filter', () => {
    const f = plain(afterRowFilter(['target_key'], ['a|b,c:d.e"f\\g']));
    expect(f).toBe('&target_key=gte.a|b,c:d.e"f\\g&or=(target_key.gt."a|b,c:d.e\\"f\\\\g")');
  });

  // The bound sits outside the OR, where PostgREST does not unquote: a quoted
  // value there would be compared WITH its quotes. Encoded, so a timestamp's +
  // reaches the server as + and not as a space.
  it('bounds the leading column, unquoted and encoded', () => {
    const raw = afterRowFilter(['updated_at', 'id'], ['2026-12-17T03:05:12.5+00:00', 'x']);
    expect(raw.startsWith('&updated_at=gte.2026-12-17T03%3A05%3A12.5%2B00%3A00&or=(')).toBe(true);
  });

  it('refuses a mismatched or empty column list', () => {
    expect(() => afterRowFilter([], [])).toThrow();
    expect(() => afterRowFilter(['a', 'b'], ['1'])).toThrow();
  });
});

describe('enqueue dedupe reads page by key', () => {
  /** n rows in the active index's order. */
  const activeRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      work_type: 'session_attendance',
      target_key: `k${String(i).padStart(5, '0')}`,
      k_business: '111111',
    }));
  /** A fake that serves the active read by key: rows after the cursor's target_key. */
  const activeByKey = (rows: ReturnType<typeof activeRows>) => (_t: string, q: string) => {
    if (!q.includes('state=in.(pending,in_progress)')) return [];
    const m = /target_key\.gt\."([^"]+)"/.exec(decodeURIComponent(q));
    const from = m === null ? 0 : rows.findIndex((r) => r.target_key === m[1]) + 1;
    return rows.slice(from, from + 1000);
  };

  it('a target active only on page 3 of the queue is still not queued twice', async () => {
    const rows = activeRows(2500);
    const { db, calls } = fakeDb({ select: activeByKey(rows) });

    const added = await enqueue(db, [
      { work_type: 'session_attendance', target_key: 'k02345', k_business: '111111' },
      { work_type: 'session_attendance', target_key: 'new-one', k_business: '111111' },
    ]);

    expect(added).toBe(1);
    const reads = calls.filter((c) => (c.query ?? '').includes('state=in.(pending,in_progress)'));
    expect(reads).toHaveLength(3);
    expect(reads.some((c) => (c.query ?? '').includes('offset='))).toBe(false);
  });

  it('the fresh-done read selects its cursor columns and pages after (updated_at, id)', async () => {
    const NOW_MS = Date.parse('2026-12-17T10:00:00Z');
    const done = Array.from({ length: 1500 }, (_, i) => ({
      work_type: 'session_attendance',
      target_key: `d${String(i).padStart(5, '0')}`,
      k_business: '111111',
      updated_at: `2026-12-17T0${String(Math.floor(i / 500))}:00:00.${String(i % 500).padStart(6, '0')}+00:00`,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    }));
    const { db, calls } = fakeDb({
      select: (_t, q) => {
        if (!q.includes('state=eq.done')) return [];
        const m = /id\.gt\."([^"]+)"/.exec(decodeURIComponent(q));
        const from = m === null ? 0 : done.findIndex((r) => r.id === m[1]) + 1;
        return done.slice(from, from + 1000);
      },
    });

    const added = await enqueue(
      db,
      [
        { work_type: 'session_attendance', target_key: 'd01234', k_business: '111111' },
        { work_type: 'session_attendance', target_key: 'fresh', k_business: '111111' },
      ],
      undefined,
      { now: () => NOW_MS },
    );

    // d01234 finished inside the window, on the SECOND page: covered, not re-queued.
    expect(added).toBe(1);
    const reads = calls.filter((c) => (c.query ?? '').includes('state=eq.done'));
    expect(reads).toHaveLength(2);
    expect(
      reads.every((c) =>
        (c.query ?? '').includes('select=work_type,target_key,k_business,updated_at,id'),
      ),
    ).toBe(true);
    expect(reads.some((c) => (c.query ?? '').includes('offset='))).toBe(false);
    const last = done[999];
    expect(decodeURIComponent(reads[1]?.query ?? '')).toContain(
      `&or=(updated_at.gt."${last?.updated_at}",and(updated_at.eq."${last?.updated_at}",id.gt."${last?.id}"))`,
    );
  });

  it('exactly one full page asks once more, then stops', async () => {
    const { db, calls } = fakeDb({ select: activeByKey(activeRows(1000)) });
    await enqueue(db, [{ work_type: 'session_attendance', target_key: 'x', k_business: '111111' }]);
    expect(
      calls.filter((c) => (c.query ?? '').includes('state=in.(pending,in_progress)')),
    ).toHaveLength(2);
  });
});
