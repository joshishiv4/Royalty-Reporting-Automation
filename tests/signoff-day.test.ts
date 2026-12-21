import { describe, expect, it } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import { notifySignoffDigest, standingOutcome } from '../src/notify/signoff-day.js';
import type { SupabaseClient } from '../src/supabase/client.js';

/**
 * The end-of-day digest's own reads (task 049), against an in-memory database
 * that honours the filters: which webhooks arrived, which lessons they were
 * about, which attended lessons are uncovered - and never a guess for a figure
 * that could not be read. The wording is tests/signoff-digest.test.ts.
 */

type Row = Record<string, unknown>;

const BUSINESS = '111111';
const DAY = '2026-12-17';
const TITLE = 'Music For Everyone | In-Home | 60 Minutes';
const SIGNOFF = {
  startDate: '2026-11-24',
  classes: ['Music For Everyone'],
  eligibleGroup: 'SDC Clients',
  timeZone: 'America/New_York',
  requireApproval: true,
} as unknown as SignoffConfig;

/** eq / in / gte / lt / not.is.null, limit, and attendance's embedded session. */
function memoryDb(tables: Record<string, Row[]>, broken: readonly string[] = []) {
  const compare = (v: unknown, bound: string): number => {
    const [a, b] = [Date.parse(String(v)), Date.parse(`${bound}`.replace(' ', 'T'))];
    return Number.isFinite(a) && Number.isFinite(b) ? a - b : String(v) < bound ? -1 : 1;
  };
  const read = (t: string, q: string): Promise<Row[]> => {
    if (broken.includes(t)) return Promise.reject(new Error(`${t} is not there`));
    let rows = [...(tables[t] ?? [])];
    let limit: number | undefined;
    for (const part of q.split('&')) {
      const at = part.indexOf('=');
      const col = part.slice(0, at);
      const cond = decodeURIComponent(part.slice(at + 1));
      if (col === 'limit') limit = Number(cond);
      if (['select', 'order', 'limit'].includes(col)) continue;
      const list = /^in\.\((.*)\)$/.exec(cond)?.[1]?.split(',');
      rows = rows.filter((r) => {
        const v = r[col];
        if (list !== undefined) return list.includes(String(v));
        if (cond === 'not.is.null') return v !== null && v !== undefined;
        if (cond.startsWith('eq.')) return String(v) === cond.slice(3);
        if (v === null || v === undefined) return false;
        if (cond.startsWith('gte.')) return compare(v, cond.slice(4)) >= 0;
        if (cond.startsWith('lt.')) return compare(v, cond.slice(3)) < 0;
        throw new Error(`memoryDb: unsupported filter ${part}`);
      });
    }
    if (t === 'attendance' && q.includes('session(updated_at)')) {
      rows = rows.map((r) => ({
        ...r,
        session: (tables.session ?? []).find(
          (s) => s.k_period === r.k_period && s.dt_start_utc === r.dt_start_utc,
        ),
      }));
    }
    return Promise.resolve(limit === undefined ? rows : rows.slice(0, limit));
  };
  return { select: read, selectAll: read } as unknown as SupabaseClient;
}

/** One lesson, at 4:30 PM New York on the day unless told otherwise. */
function lesson(n: number, over: { utc?: string; local?: string; title?: string } = {}) {
  const utc = over.utc ?? `${DAY}T21:30:00+00:00`;
  return {
    attendance: {
      k_business: BUSINESS,
      k_visit: `v${String(n)}`,
      uid: `u${String(n)}`,
      k_period: `a${String(n)}`,
      dt_start_utc: utc,
      id_visit: '3',
    } as Row,
    session: {
      k_period: `a${String(n)}`,
      dt_start_utc: utc,
      dtl_start_local: over.local ?? `${DAY}T16:30:00`,
      text_title: over.title ?? TITLE,
      session_kind: 'appointment',
      updated_at: '2026-12-17T22:00:00+00:00',
    } as Row,
  };
}

function signoffRow(n: number, over: Row = {}): Row {
  return {
    id: `s${String(n)}`,
    k_business: BUSINESS,
    k_visit: `v${String(n)}`,
    student_name: `Student ${String(n)}`,
    dtl_start_local: `${DAY}T16:30:00`,
    class_title: TITLE,
    fi_title: 'ISS',
    status: 'pending',
    skip_reason: null,
    sent_at: null,
    sent_to: null,
    reminder_count: 0,
    approved_at: null,
    ...over,
  };
}

const delivery = (n: number, outcome: string | null, over: Row = {}): Row => ({
  id: `d${String(n)}`,
  k_business: BUSINESS,
  k_appointment: `a${String(n)}`,
  uid: `u${String(n)}`,
  received_at: '2026-12-17T21:45:00+00:00',
  outcome,
  reason: null,
  ...over,
});

/** Proof that recording was already on before the day began. */
const EARLIER = delivery(99, 'not-attended', { received_at: '2026-12-10T12:00:00+00:00' });

function world(over: Record<string, Row[]> = {}): Record<string, Row[]> {
  const one = lesson(1);
  return {
    attendance: [one.attendance],
    session: [one.session],
    lesson_signoff: [signoffRow(1)],
    wl_webhook_delivery: [EARLIER, delivery(1, 'awaiting-approval')],
    member_group: [{ k_business: BUSINESS, title: 'SDC Clients', k_member_group: 'g' }],
    member_group_member: [1, 2, 3].map((n) => ({ k_member_group: 'g', uid: `u${String(n)}` })),
    person: [1, 2, 3].map((n) => ({
      uid: `u${String(n)}`,
      first_name: 'Student',
      last_name: String(n),
    })),
    sync_queue: [],
    ...over,
  };
}

/** Sends through a fake mailbox-less run and returns what it counted. */
async function counts(tables: Record<string, Row[]>, broken: readonly string[] = []) {
  const result = await notifySignoffDigest(
    memoryDb(tables, broken),
    { host: null } as never,
    null,
    SIGNOFF,
    { day: DAY, kBusiness: BUSINESS },
  );
  return result.counts;
}

describe('the webhooks of the day', () => {
  it('counts deliveries and lessons apart, and only this day', async () => {
    const c = await counts(
      world({
        wl_webhook_delivery: [
          EARLIER,
          delivery(1, 'not-attended', { id: 'x', received_at: '2026-12-17T15:00:00+00:00' }),
          delivery(1, 'awaiting-approval'),
          delivery(2, 'not-attended'),
          // 11 PM New York on the 17th is the 18th in UTC: still this day.
          delivery(3, 'not-attended', { received_at: '2026-12-18T04:00:00+00:00' }),
          // Midnight New York: the next day.
          delivery(4, 'not-attended', { received_at: '2026-12-18T05:00:00+00:00' }),
          delivery(5, 'not-acted', { k_appointment: null, uid: null }),
        ],
      }),
    );
    expect(c.webhookDeliveries).toBe(5);
    expect(c.webhookLessons).toBe(3);
  });

  // A database without 0092, or a failed read. Zero would be a claim.
  it('says it does not know when the table cannot be read', async () => {
    const c = await counts(world(), ['wl_webhook_delivery']);
    expect(c.webhookDeliveries).toBeNull();
    expect(c.attendedWithoutWebhook).toBeNull();
    // The rest of the digest is untouched.
    expect(c.awaitingApproval).toBe(1);
  });

  it('names an attended lesson no webhook arrived for', async () => {
    const [one, two] = [lesson(1), lesson(2)];
    const c = await counts(
      world({
        attendance: [one.attendance, two.attendance],
        session: [one.session, two.session],
        lesson_signoff: [signoffRow(1), signoffRow(2)],
      }),
    );
    expect(c.attendedWithoutWebhook).toBe(1);
  });

  it('does not take the booking webhook of an earlier day for the attendance', async () => {
    const c = await counts(
      world({ wl_webhook_delivery: [EARLIER, delivery(1, 'not-attended', EARLIER_AT)] }),
    );
    expect(c.attendedWithoutWebhook).toBe(1);
  });

  // The day 0092 goes live, the morning has no records and proves nothing.
  it('claims nothing about missing webhooks until recording covers the whole day', async () => {
    const c = await counts(
      world({
        wl_webhook_delivery: [delivery(9, 'sent', { received_at: '2026-12-17T18:00:00+00:00' })],
      }),
    );
    expect(c.webhookDeliveries).toBe(1);
    expect(c.attendedWithoutWebhook).toBeNull();
  });

  it('expects no webhook for a class booking', async () => {
    const one = lesson(1);
    const c = await counts(
      world({
        session: [{ ...one.session, session_kind: 'class' }],
        wl_webhook_delivery: [EARLIER],
      }),
    );
    expect(c.attendedWithoutWebhook).toBe(0);
  });
});

const EARLIER_AT = { received_at: '2026-12-10T13:00:00+00:00' };

describe('standingOutcome - what a lesson with several deliveries came to', () => {
  const of = (...outcomes: Array<string | null>) =>
    standingOutcome(outcomes.map((outcome) => ({ outcome })))?.outcome;

  it('is the last delivery: WL sends one per change', () => {
    expect(of('not-attended', 'awaiting-approval')).toBe('awaiting-approval');
    expect(of('awaiting-approval', 'not-attended')).toBe('not-attended');
    expect(of('failed', 'sent')).toBe('sent');
    expect(of('sent', null)).toBeNull();
  });

  it('keeps what was done when a later delivery only finds it done', () => {
    expect(of('sent', 'not-eligible')).toBe('sent');
    expect(of('held', 'not-eligible')).toBe('held');
    expect(of('not-attended', 'not-eligible')).toBe('not-eligible');
  });
});

describe('attended lessons with no sign-off record', () => {
  it('finds one', async () => {
    expect((await counts(world({ lesson_signoff: [] }))).eligibleWithoutRow).toBe(1);
  });

  it('does not count a class that needs no form', async () => {
    const other = lesson(1, { title: 'DJ Private | Virtual | 60 Minutes' });
    const c = await counts(
      world({ attendance: [other.attendance], session: [other.session], lesson_signoff: [] }),
    );
    expect(c.eligibleWithoutRow).toBe(0);
  });

  // 15 and 17 Dec 2026: the old date's row was reported as a lost lesson.
  it('does not count the old date of a rescheduled lesson', async () => {
    const old = lesson(1);
    const now = lesson(1, { utc: '2026-12-19T21:30:00+00:00', local: '2026-12-19T16:30:00' });
    now.session.updated_at = '2026-12-19T22:00:00+00:00';
    const c = await counts(
      world({
        attendance: [old.attendance, now.attendance],
        session: [old.session, now.session],
        lesson_signoff: [],
      }),
    );
    expect(c.eligibleWithoutRow).toBe(0);
    expect(c.attendedWithoutWebhook).toBe(0);
  });

  it('does not count a lesson whose record sits under another day', async () => {
    const c = await counts(
      world({ lesson_signoff: [signoffRow(1, { dtl_start_local: '2026-12-19T16:30:00' })] }),
    );
    expect(c.eligibleWithoutRow).toBe(0);
  });
});

describe('forms emailed during the day', () => {
  it("counts by when it was sent, not by the lesson's day", async () => {
    const lastWeek = { dtl_start_local: '2026-12-09T16:30:00', status: 'sent' };
    const c = await counts(
      world({
        lesson_signoff: [
          signoffRow(1),
          signoffRow(2, { ...lastWeek, sent_at: '2026-12-17T20:00:00+00:00' }),
          signoffRow(3, { ...lastWeek, sent_at: '2026-12-16T20:00:00+00:00' }),
        ],
      }),
    );
    expect(c.formsSent).toBe(1);
    // Last week's lesson is not one of today's.
    expect(c.awaitingSignature).toBe(0);
  });
});

describe('a lesson WellnessLiving has since un-attended', () => {
  it('is not left waiting for approval', async () => {
    const one = lesson(1);
    const c = await counts(world({ attendance: [{ ...one.attendance, id_visit: '6' }] }));
    expect(c.noLongerAttended).toBe(1);
    expect(c.awaitingApproval).toBe(0);
  });
});
