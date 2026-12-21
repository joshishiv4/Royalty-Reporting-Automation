import { describe, expect, it, vi } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import type { SupabaseClient } from '../src/supabase/client.js';
import {
  approvedUnsent,
  awaitingApproval,
  awaitingApprovalSummary,
  awaitingMapping,
  releaseApprovedLesson,
  studioToday,
  type ReleaseResult,
} from '../src/sync/lesson-signoff-approval.js';
import type { ParentMapping } from '../src/sync/lesson-signoff.js';
import { assertSelectAllQuery } from './helpers/fake-postgrest.js';

const K_BUSINESS = '111111';
const NOW = '2026-12-03T14:00:00.000Z';
const LESSON_ID = '11111111-2222-3333-4444-555555555555';

const SIGNOFF: SignoffConfig = {
  to: 'admin@example.test',
  startDate: '2026-11-24',
  classes: ['Music For Everyone'],
  eligibleGroup: 'SDC Clients',
  formHost: 'form.example.test',
  formId: '42',
  apiHost: 'api.example.test',
  apiKey: 'test-jotform-key',
  timeZone: 'America/New_York',
  // ON, because this file is about what happens behind the gate.
  requireApproval: true,
  allowTestRecipient: false,
  pauseReminders: false,
  digestTo: null,
  drive: {
    oauthHost: null,
    apiHost: null,
    clientId: null,
    clientSecret: null,
    refreshToken: null,
    inboxFolderId: null,
    rootFolderId: null,
    sheetsApiHost: null,
  },
};

interface SignoffRow {
  readonly id: string;
  readonly k_visit: string;
  readonly uid: string | null;
  readonly status: string;
  readonly approved_at: string | null;
  readonly sent_at: string | null;
  readonly reminder_count: number;
  readonly dtl_start_local: string;
  readonly student_name: string | null;
  readonly teacher_name: string | null;
  readonly course_code: string;
  readonly fi_title: string | null;
  readonly sent_to: string | null;
  readonly skip_reason: string | null;
  readonly dt_start_utc: string;
}

const LESSON_START = '2026-11-24T22:30:00+00:00';

function row(over: Partial<SignoffRow> = {}): SignoffRow {
  return {
    dt_start_utc: LESSON_START,
    id: LESSON_ID,
    k_visit: 'v1',
    uid: 'stu',
    status: 'pending',
    approved_at: '2026-12-03T13:55:00+00:00',
    sent_at: null,
    reminder_count: 0,
    dtl_start_local: '2026-11-24T17:30:00',
    student_name: 'Test Student',
    teacher_name: 'Test Teacher',
    course_code: 'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES',
    fi_title: 'ISS',
    sent_to: null,
    skip_reason: null,
    ...over,
  };
}

const MAPPED: ParentMapping = {
  uid: 'stu',
  parent_uid: 'par',
  relationship_type: 'parent',
  parent_email: 'parent@example.test',
  parent_first_name: 'Ryan',
  can_sign: true,
};

interface World {
  readonly signoff: readonly SignoffRow[];
  /** `id_visit` '3' is attended; anything else, or absent, is not. */
  readonly attendance: Readonly<Record<string, string | null>>;
  /** Where the lesson is NOW, when it was rescheduled after the row was written. */
  readonly movedTo?: string;
  readonly parents: Readonly<Record<string, ParentMapping>>;
  /** `public.person` by uid, so the queue's parent name has somewhere to come from. */
  readonly people: Readonly<
    Record<string, { first_name: string | null; last_name: string | null }>
  >;
}

function world(over: Partial<World> = {}): World {
  return {
    signoff: [row()],
    attendance: { v1: '3' },
    parents: { stu: MAPPED },
    people: { par: { first_name: 'Ryan', last_name: 'Deegan' } },
    ...over,
  };
}

const eq = (q: string, col: string): string | undefined =>
  new RegExp(`${col}=eq\\.([^&]+)`).exec(q)?.[1];

function fakeDb(w: World) {
  const updates: Array<{ patch: Record<string, unknown>; query: string }> = [];
  const queries: string[] = [];
  const mappingLookups: string[] = [];
  let live = 0;
  const peak = { rpc: 0 };
  const read = (table: string, q: string): unknown[] => {
    queries.push(`${table}?${q}`);
    if (table === 'lesson_signoff') {
      const id = eq(q, 'id');
      if (id !== undefined) return w.signoff.filter((r) => r.id === id);
      // The two opposite reads this module makes: approvedUnsent wants pending
      // AND approved, awaitingApproval wants pending AND NOT approved. Both
      // filters are honoured here, because a fake that ignores one of them
      // cannot tell the two queues apart - and they are defined as opposites.
      //
      // The status is READ from the query rather than compared against
      // 'pending', because awaitingMapping asks for 'skipped' and a fake that
      // hard-codes one status would hand it the queue instead - passing while
      // the filter it is meant to prove does nothing.
      const status = eq(q, 'status');
      const skipReason = eq(q, 'skip_reason');
      const approved = q.includes('approved_at=not.is.null');
      const unapproved = /(?:^|&)approved_at=is.null/.test(q);
      const matching = w.signoff.filter(
        (r) =>
          (status === undefined || r.status === status) &&
          (skipReason === undefined || r.skip_reason === skipReason) &&
          (!approved || r.approved_at !== null) &&
          (!unapproved || r.approved_at === null),
      );
      // `offset` and `limit` honoured as PostgREST does, in that order, over
      // the rows as the world lists them (the world is written in queue order).
      // A fake that ignored them could not tell page 2 from page 1.
      const offset = Number(/(?:^|&)offset=(\d+)/.exec(q)?.[1] ?? 0);
      const limit = /(?:^|&)limit=(\d+)/.exec(q)?.[1];
      return matching.slice(offset, limit === undefined ? undefined : offset + Number(limit));
    }
    if (table === 'attendance') {
      const k = eq(q, 'k_visit') ?? '';
      const id = w.attendance[k];
      return id === undefined
        ? []
        : [{ k_visit: k, id_visit: id, dt_start_utc: w.movedTo ?? LESSON_START }];
    }
    if (table === 'person') {
      const p = w.people[eq(q, 'uid') ?? ''];
      return p === undefined ? [] : [p];
    }
    return [];
  };
  const db = {
    select: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    // The size of the whole matching set, whatever page the reader is on.
    count: vi.fn((t: string, q: string) =>
      Promise.resolve(read(t, q.replace(/(?:^|&)(?:limit|offset)=\d+/g, '')).length),
    ),
    selectAll: vi.fn((t: string, q: string) => {
      assertSelectAllQuery(t, q);
      return Promise.resolve(read(t, q));
    }),
    // ASYNC, AND IT COUNTS WHAT IS IN FLIGHT. A fake that resolved immediately
    // could not tell a bounded wave of lookups from an unbounded one: every
    // call would be finished before the next began, and `peak` would read 1
    // however many were fired at once. One microtask is enough, because
    // Promise.all starts every call in its wave synchronously.
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'signoff_parent_recipient') mappingLookups.push(String(args['p_uid']));
      live += 1;
      peak.rpc = Math.max(peak.rpc, live);
      await Promise.resolve();
      live -= 1;
      return fn === 'signoff_parent_recipient' ? (w.parents[String(args['p_uid'])] ?? null) : null;
    }),
    update: vi.fn((_t: string, patch: Record<string, unknown>, query: string) => {
      updates.push({ patch, query });
      return Promise.resolve([patch]);
    }),
  };
  return { db: db as unknown as SupabaseClient, updates, queries, peak, mappingLookups };
}

function fakeSmtp(ok = true) {
  const sent: MailEnvelope[] = [];
  const smtp = {
    send: vi.fn((m: MailEnvelope) => {
      sent.push(m);
      return Promise.resolve(ok ? { ok: true } : { ok: false, detail: 'relay refused' });
    }),
  };
  return { smtp: smtp as unknown as SmtpClient, sent };
}

const release = (db: SupabaseClient, smtp: SmtpClient, id = LESSON_ID): Promise<ReleaseResult> =>
  releaseApprovedLesson(db, smtp, SIGNOFF, id, NOW);

describe('approvedUnsent - the release queue seed', () => {
  it('returns the approved pending lessons', async () => {
    const { db } = fakeDb(world());
    expect(await approvedUnsent(db, K_BUSINESS)).toEqual([LESSON_ID]);
  });

  it('asks for pending AND approved, so an unapproved lesson is never seeded', async () => {
    const { db, queries } = fakeDb(world());
    await approvedUnsent(db, K_BUSINESS);
    expect(queries[0]).toContain('status=eq.pending');
    expect(queries[0]).toContain('approved_at=not.is.null');
  });

  it('skips a pending lesson nobody has approved', async () => {
    const { db } = fakeDb(world({ signoff: [row({ approved_at: null })] }));
    expect(await approvedUnsent(db, K_BUSINESS)).toEqual([]);
  });

  it('skips a lesson already sent', async () => {
    const { db } = fakeDb(world({ signoff: [row({ status: 'sent', sent_at: NOW })] }));
    expect(await approvedUnsent(db, K_BUSINESS)).toEqual([]);
  });
});

describe('releaseApprovedLesson - the send', () => {
  it('emails the parent and marks the lesson sent', async () => {
    const { db, updates } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'sent' });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('parent@example.test');
    expect(sent[0]?.text).toContain("Test Student's lesson on Tuesday, November 24, 2026");
    // THE SAME LINK the admin approved, because it is built from the row's own
    // id by the same builder the first send uses - not rebuilt from anything
    // the queue or the portal passed along.
    expect(sent[0]?.text).toContain(
      `&fi=ISS&lessonTime%5BtimeInput%5D=05%3A30&lessonTime%5Bampm%5D=PM&lessonId=${LESSON_ID}`,
    );
    // `status=eq.pending` in the filter: two runs racing cannot both send.
    expect(updates).toEqual([
      {
        patch: { status: 'sent', sent_at: NOW },
        query: `id=eq.${LESSON_ID}&status=eq.pending`,
      },
    ]);
  });

  it('sends nothing for a lesson nobody approved', async () => {
    const { db, updates } = fakeDb(world({ signoff: [row({ approved_at: null })] }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'not-due' });
    expect(sent).toEqual([]);
    expect(updates).toEqual([]);
  });

  // The pass is safe to run twice, and the send-now endpoint can race it.
  it('sends nothing for a lesson already sent', async () => {
    const { db, updates } = fakeDb(world({ signoff: [row({ status: 'sent', sent_at: NOW })] }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'not-due' });
    expect(sent).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('sends nothing for a lesson id that does not exist', async () => {
    const { db } = fakeDb(world({ signoff: [] }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'not-due' });
    expect(sent).toEqual([]);
  });
});

// AN APPROVAL IS NOT A STANDING ORDER. It says "this was right when I looked",
// and these are the three things that can change between the click and the send.
describe('releaseApprovedLesson - re-checks at send time', () => {
  it('does not send when WellnessLiving no longer marks the lesson attended', async () => {
    const { db, updates } = fakeDb(world({ attendance: { v1: '2' } }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'not-attended' });
    expect(sent).toEqual([]);
    // Nothing rewritten: WL may mark it attended again, and the approval stands.
    expect(updates).toEqual([]);
  });

  // The form prints the row's date, so a moved lesson must wait for the rewrite.
  it('does not send a lesson that was rescheduled after the row was written', async () => {
    const { db, updates } = fakeDb(world({ movedTo: '2026-11-26T22:30:00+00:00' }));
    const { smtp, sent } = fakeSmtp();
    expect(await releaseApprovedLesson(db, smtp, SIGNOFF, LESSON_ID, NOW)).toEqual({
      kind: 'date-changed',
    });
    expect(sent).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('does not send when the attendance row is gone', async () => {
    const { db } = fakeDb(world({ attendance: {} }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'not-attended' });
    expect(sent).toEqual([]);
  });

  it('does not send when the mapping has been removed, and records the skip', async () => {
    const { db, updates } = fakeDb(world({ parents: {} }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'no-parent' });
    expect(sent).toEqual([]);
    // Skipped, not left pending: it stops offering itself in the queue as
    // something the admin can release.
    expect(updates).toEqual([
      {
        patch: { status: 'skipped', skip_reason: 'no-parent' },
        query: `id=eq.${LESSON_ID}&status=eq.pending`,
      },
    ]);
  });

  it('does not send to a relationship that may no longer sign', async () => {
    const { db } = fakeDb(
      world({
        parents: { stu: { ...MAPPED, relationship_type: 'sibling', can_sign: false } },
      }),
    );
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'no-parent' });
    expect(sent).toEqual([]);
  });

  // The student's own child. Refused in this file as well as in SQL - see
  // NEVER_A_SIGNER: emailing a child's lesson details to their dependant is a
  // privacy incident rather than a misconfiguration.
  it('does not send to a dependant even if the database says it may sign', async () => {
    const { db } = fakeDb(
      world({
        parents: { stu: { ...MAPPED, relationship_type: 'child', can_sign: true } },
      }),
    );
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'no-parent' });
    expect(sent).toEqual([]);
  });

  it('does not send when a snapshotted form field is missing', async () => {
    const { db, updates } = fakeDb(world({ signoff: [row({ teacher_name: null })] }));
    const { smtp, sent } = fakeSmtp();

    expect(await release(db, smtp)).toEqual({ kind: 'missing-detail' });
    expect(sent).toEqual([]);
    expect(updates).toEqual([]);
  });
});

describe('releaseApprovedLesson - a failed send', () => {
  // THE ACCEPTANCE CRITERION: retryable without a second approval. The row
  // stays pending AND approved, so the next pass seeds it again.
  it('leaves the lesson pending and approved so the next pass retries it', async () => {
    const { db, updates } = fakeDb(world());
    const { smtp } = fakeSmtp(false);

    expect(await release(db, smtp)).toEqual({
      kind: 'send-failed',
      detail: 'relay refused',
    });
    expect(updates).toEqual([]);

    // And it is still in the seed, with nobody re-approving anything.
    const again = fakeDb(world());
    expect(await approvedUnsent(again.db, K_BUSINESS)).toEqual([LESSON_ID]);
  });
});

// ---------------------------------------------------------------------------
// Task 045: a lesson an admin addressed somewhere other than the parent
// ---------------------------------------------------------------------------

/** The same deployment, with the chosen recipient allowed. */
const ALLOWING: SignoffConfig = { ...SIGNOFF, allowTestRecipient: true };

const releaseWith = (
  db: SupabaseClient,
  smtp: SmtpClient,
  signoff: SignoffConfig,
): Promise<ReleaseResult> => releaseApprovedLesson(db, smtp, signoff, LESSON_ID, NOW);

/** A lesson the admin addressed to themselves when they approved it. */
const addressed = () => world({ signoff: [row({ sent_to: 'tester@example.test' })] });

describe('releaseApprovedLesson - the chosen recipient (task 045)', () => {
  it('emails the address on the row instead of the parent', async () => {
    const { db } = fakeDb(addressed());
    const { smtp, sent } = fakeSmtp();

    expect(await releaseWith(db, smtp, ALLOWING)).toEqual({ kind: 'sent' });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('tester@example.test');
    // Nothing else moved. That is the point of running the real flow: the
    // tester receives the message the parent would have received.
    expect(sent[0]?.text).toContain("Test Student's lesson on Tuesday, November 24, 2026");
    expect(sent[0]?.text).toContain(
      `&fi=ISS&lessonTime%5BtimeInput%5D=05%3A30&lessonTime%5Bampm%5D=PM&lessonId=${LESSON_ID}`,
    );
  });

  // THE CRITERION. A deployment that does not allow a chosen recipient refuses
  // the lesson outright. It must NOT send to the parent instead - that is the
  // form going somewhere the admin did not choose, through the backstop that
  // exists to make their click safe.
  it('refuses when the deployment does not allow it, and does NOT fall back to the parent', async () => {
    const { db, updates } = fakeDb(addressed());
    const { smtp, sent } = fakeSmtp();

    expect(await releaseWith(db, smtp, SIGNOFF)).toEqual({ kind: 'override-not-allowed' });

    expect(sent).toHaveLength(0);
    expect(updates).toEqual([]);
  });

  it('does not rewrite sent_to on the send - the approval already put it there', async () => {
    const { db, updates } = fakeDb(addressed());
    const { smtp } = fakeSmtp();

    await releaseWith(db, smtp, ALLOWING);

    expect(updates).toEqual([
      {
        patch: { status: 'sent', sent_at: NOW },
        query: `id=eq.${LESSON_ID}&status=eq.pending`,
      },
    ]);
  });

  it('emails the parent when the approval chose nobody, flag on or off', async () => {
    for (const signoff of [SIGNOFF, ALLOWING]) {
      const { db } = fakeDb(world());
      const { smtp, sent } = fakeSmtp();

      expect(await releaseWith(db, smtp, signoff)).toEqual({ kind: 'sent' });
      expect(sent[0]?.to).toBe('parent@example.test');
    }
  });

  it('still refuses a lesson WL no longer marks attended', async () => {
    const { db, updates } = fakeDb({ ...addressed(), attendance: { v1: '1' } });
    const { smtp, sent } = fakeSmtp();

    // The chosen address says where a form goes, never whether it may go. A
    // lesson that did not happen is not sent anywhere - a tester's inbox too.
    expect(await releaseWith(db, smtp, ALLOWING)).toEqual({ kind: 'not-attended' });
    expect(sent).toHaveLength(0);
    expect(updates).toEqual([]);
  });

  it('still refuses a student with nobody who may sign', async () => {
    const { db } = fakeDb({ ...addressed(), parents: {} });
    const { smtp, sent } = fakeSmtp();

    // Re-check 2 asks whether anybody may sign for this student, which a chosen
    // address does not answer: the signature still has to come from a parent.
    expect(await releaseWith(db, smtp, ALLOWING)).toEqual({ kind: 'no-parent' });
    expect(sent).toHaveLength(0);
  });

  it('still refuses a lesson nobody approved', async () => {
    const { db } = fakeDb(
      world({ signoff: [row({ sent_to: 'tester@example.test', approved_at: null })] }),
    );
    const { smtp, sent } = fakeSmtp();

    expect(await releaseWith(db, smtp, ALLOWING)).toEqual({ kind: 'not-due' });
    expect(sent).toHaveLength(0);
  });

  it('does not mark the lesson sent when the chosen address bounces', async () => {
    const { db, updates } = fakeDb(addressed());
    const { smtp } = fakeSmtp(false);

    expect(await releaseWith(db, smtp, ALLOWING)).toEqual({
      kind: 'send-failed',
      detail: 'relay refused',
    });
    // Still releasable: a failed test send must not consume the lesson.
    expect(updates).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// awaitingApproval - the queue the page is built from
// ---------------------------------------------------------------------------

/**
 * UNTESTED UNTIL NOW, AND IT SHIPPED BROKEN BECAUSE OF IT (3 Dec 2026).
 *
 * The queue read asked `selectAll` for a bounded page. `selectAll` pages with
 * its own limit and offset, so it refuses a query carrying one - it threw a
 * SupabaseError before a single request left the process, the route turned that
 * into a 500, and the portal showed "the royalty service refused this portal's
 * request" on every load. The approvals page had never worked.
 *
 * Nothing caught it: the endpoint's tests mock this function out, the fakes
 * were looser than the real client, and this function had no test of its own.
 * All three are fixed here - the fakes now assert what the client asserts, and
 * the queue reader is exercised rather than stubbed.
 */
describe('studioToday - the date every age is counted from', () => {
  // 02:30 UTC on the 10th is 21:30 on the 9th in New York. A page rendered on
  // a UTC server at that moment must not age a lesson taught that evening as
  // if a day had passed.
  const LATE = new Date('2026-12-10T02:30:00.000Z');

  it("answers with the studio's date, not the server's", () => {
    expect(studioToday('America/New_York', LATE)).toBe('2026-12-09');
  });

  it('and the two genuinely differ at that moment', () => {
    expect(studioToday('UTC', LATE)).toBe('2026-12-10');
  });

  it('pads a single-digit month and day, so the date sorts and parses', () => {
    expect(studioToday('UTC', new Date('2026-01-05T12:00:00.000Z'))).toBe('2026-01-05');
  });

  it('puts the year first, whatever the runtime locale would print', () => {
    expect(studioToday('UTC', new Date('2026-09-12T12:00:00.000Z'))).toBe('2026-09-12');
  });
});

// HRRAFEBAV-190: the studio form's dropdown options, read from Jotform per request.
describe("the form's dropdown options, at release and in the queue", () => {
  const COURSE = 'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES';
  const options = (teacherName: string[]) =>
    ({
      ...SIGNOFF,
      formOptions: { teacherName, courseCode: [COURSE], fi: ['ISS'] },
    }) as SignoffConfig;

  it('refuses to send an approved lesson whose teacher the form has no option for', async () => {
    const { db, updates } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();
    expect(
      await releaseApprovedLesson(db, smtp, options(['Somebody Else']), LESSON_ID, NOW),
    ).toEqual({ kind: 'missing-detail' });
    expect(sent).toEqual([]);
    // Nothing written: the approval stands, and adding the option releases it.
    expect(updates).toEqual([]);
  });

  it("sends with the form's spelling when the option exists", async () => {
    const { db } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();
    expect(
      await releaseApprovedLesson(db, smtp, options(['TEST TEACHER']), LESSON_ID, NOW),
    ).toEqual({ kind: 'sent' });
    expect(sent[0]?.text).toContain('teacherName=TEST%20TEACHER');
  });

  // The admin must not be offered a link that would reach the parent blank.
  it('shows no link in the queue for a lesson the send would refuse', async () => {
    const { db } = fakeDb(world({ signoff: [row({ approved_at: null })] }));
    const queue = await awaitingApproval(db, K_BUSINESS, options(['Somebody Else']));
    expect(queue).toHaveLength(1);
    expect(queue[0]?.url).toBeNull();
  });
});

describe('awaitingApproval - the queue', () => {
  const waiting = () => world({ signoff: [row({ approved_at: null })] });

  it('returns the lessons an admin has not released yet', async () => {
    const { db } = fakeDb(waiting());

    const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      id: LESSON_ID,
      student_name: 'Test Student',
      lesson_date: 'Tuesday, November 24, 2026',
      lesson_time: '5:30 PM',
      parent_email: 'parent@example.test',
      approved_at: null,
    });
  });

  // RUN IN THE STUDIO'S ZONE, not in whatever zone this machine is set to.
  // The trap is that a local stamp put through a Date is read as UTC and lands
  // on a different day - which happens in New York and does NOT happen on a
  // machine set to UTC. Pinned, this test can fail; unpinned, it could not.
  it('carries a sortable local date that does not shift the day', async () => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const { db } = fakeDb(
        world({ signoff: [row({ approved_at: null, dtl_start_local: '2026-12-09T20:30:00' })] }),
      );
      const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);
      expect(queue[0]?.lesson_date_iso).toBe('2026-12-09');
    } finally {
      process.env.TZ = original;
    }
  });

  it('reports no sortable date rather than a malformed one', async () => {
    const { db } = fakeDb(
      world({ signoff: [row({ approved_at: null, dtl_start_local: 'not a date' })] }),
    );
    const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);
    expect(queue[0]?.lesson_date_iso).toBeNull();
  });

  // THE BUG. A bounded queue cannot be read with selectAll, which sets its own
  // limit and offset; the fakes assert that rule exactly as the client does, so
  // reaching for the wrong method fails here rather than in production.
  it('reads one bounded page rather than paging the whole table', async () => {
    const { db, queries } = fakeDb(waiting());

    await awaitingApproval(db, K_BUSINESS, SIGNOFF, 200);

    const read = queries.find((q) => q.startsWith('lesson_signoff?'));
    expect(read).toContain('limit=200');
    expect(read).toContain('status=eq.pending');
    expect(read).toContain('approved_at=is.null');
  });

  it('hands the portal the finished link, built by the sender', async () => {
    const { db } = fakeDb(waiting());

    const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

    // The SAME builder the send uses: a second builder in the portal could
    // drift, and then the admin approves a link that is not the one emailed.
    expect(queue[0]?.url).toContain(
      `&fi=ISS&lessonTime%5BtimeInput%5D=05%3A30&lessonTime%5Bampm%5D=PM&lessonId=${LESSON_ID}`,
    );
  });

  it('lists a lesson with nobody mapped rather than hiding it', async () => {
    const { db } = fakeDb({ ...waiting(), parents: {} });

    const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

    // A lesson the admin cannot release is still something they need to see.
    expect(queue).toHaveLength(1);
    expect(queue[0]?.parent_email).toBeNull();
  });

  it('leaves out a lesson somebody has already approved', async () => {
    const { db } = fakeDb(world());

    expect(await awaitingApproval(db, K_BUSINESS, SIGNOFF)).toEqual([]);
  });

  // ===========================================================================
  // THE 23-SECOND READ (16 Dec 2026).
  //
  // This loop awaited one mapping lookup AND one name lookup per LESSON, one
  // after another. Measured against production: 200 lessons waiting, 75
  // students behind them, 23.3 seconds - past the portal's 20-second abort, so
  // every load of the approvals page logged `unreachable` and the studio saw a
  // red banner instead of its queue. The batching that fixed `awaitingMapping`
  // on 10 Dec had never been applied here.
  // ===========================================================================
  describe('the lookups behind the queue', () => {
    const lessons = (n: number, uidOf: (i: number) => string): SignoffRow[] =>
      Array.from({ length: n }, (_, i) =>
        row({
          id: `lesson-${String(i)}`,
          k_visit: `v${String(i)}`,
          uid: uidOf(i),
          approved_at: null,
        }),
      );

    const mappingFor = (uid: string, parentUid: string | null): ParentMapping => ({
      ...MAPPED,
      uid,
      parent_uid: parentUid,
    });

    it('asks once per student, however many lessons that student is holding', async () => {
      // Five lessons, two students: the answer for a student is one answer.
      const parents = { a: mappingFor('a', 'par'), b: mappingFor('b', 'par') };
      const { db, mappingLookups } = fakeDb(
        world({ signoff: lessons(5, (i) => (i < 3 ? 'a' : 'b')), parents }),
      );

      const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

      expect(queue).toHaveLength(5);
      expect(mappingLookups).toEqual(['a', 'b']);
    });

    it('asks once per parent, however many students share them', async () => {
      // A guardian mapped to three children is one name, not three.
      const parents = {
        a: mappingFor('a', 'par'),
        b: mappingFor('b', 'par'),
        c: mappingFor('c', 'par'),
      };
      const { db, queries } = fakeDb(
        world({ signoff: lessons(3, (i) => ['a', 'b', 'c'][i] as string), parents }),
      );

      const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

      expect(queries.filter((q) => q.startsWith('person?'))).toHaveLength(1);
      // And the name still reaches every row that earned it.
      expect(queue.map((l) => l.parent_name)).toEqual([
        'Ryan Deegan',
        'Ryan Deegan',
        'Ryan Deegan',
      ]);
    });

    it('asks for no name at all when the mapping is a typed address', async () => {
      // 0075's fallback: parent_uid null, so there is no person row to read and
      // nothing to ask `public.person` about.
      const { db, queries } = fakeDb(
        world({ signoff: lessons(2, () => 'a'), parents: { a: mappingFor('a', null) } }),
      );

      const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

      expect(queries.filter((q) => q.startsWith('person?'))).toHaveLength(0);
      expect(queue[0]?.parent_name).toBeNull();
    });

    it('asks for nothing when no lesson carries a student', async () => {
      const { db, mappingLookups } = fakeDb(
        world({ signoff: lessons(3, () => null as unknown as string) }),
      );

      const queue = await awaitingApproval(db, K_BUSINESS, SIGNOFF);

      expect(queue).toHaveLength(3);
      expect(mappingLookups).toEqual([]);
    });

    // THE WAVE, not the total. Thirty students must not become thirty
    // simultaneous requests to render one page - the bound is the whole reason
    // this is batched rather than fired at once.
    it('never has more than 24 lookups in flight at a time', async () => {
      const parents = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`s${String(i)}`, mappingFor(`s${String(i)}`, null)]),
      );
      const { db, peak } = fakeDb(world({ signoff: lessons(30, (i) => `s${String(i)}`), parents }));

      await awaitingApproval(db, K_BUSINESS, SIGNOFF);

      expect(peak.rpc).toBeGreaterThan(1);
      expect(peak.rpc).toBeLessThanOrEqual(24);
    });
  });
});

// PAGED (16 Dec 2026), the way /admin pages its roster: one page of the queue
// per read, only that page's students resolved, and the whole queue's size and
// oldest lesson asked of the database rather than of the page.
describe('awaitingApproval - one page at a time', () => {
  /** 60 waiting lessons, one student each, in queue order. */
  const sixty = (): World =>
    world({
      signoff: Array.from({ length: 60 }, (_, i) =>
        row({
          id: `l${String(i).padStart(2, '0')}`,
          k_visit: `v${String(i)}`,
          uid: `stu-${String(i)}`,
          approved_at: null,
          dtl_start_local: `2026-11-${String(1 + Math.floor(i / 3)).padStart(2, '0')}T17:30:00`,
        }),
      ),
      parents: {},
    });

  it('returns only the page asked for, in queue order', async () => {
    const { db } = fakeDb(sixty());

    const page2 = await awaitingApproval(db, K_BUSINESS, SIGNOFF, 25, 25);

    expect(page2.map((l) => l.id)).toEqual(
      Array.from({ length: 25 }, (_, i) => `l${String(25 + i).padStart(2, '0')}`),
    );
  });

  it("resolves only the page's own students, not the whole queue's", async () => {
    const { db, mappingLookups } = fakeDb(sixty());

    await awaitingApproval(db, K_BUSINESS, SIGNOFF, 25, 50);

    expect(mappingLookups.sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `stu-${String(50 + i)}`).sort(),
    );
  });

  // Lessons share start times - every 5:30 PM slot - and an order with ties can
  // hand one row to two pages and none to another.
  it('orders by start and then id, and sends no offset for the first page', async () => {
    const { db, queries } = fakeDb(sixty());

    await awaitingApproval(db, K_BUSINESS, SIGNOFF, 25, 0);
    await awaitingApproval(db, K_BUSINESS, SIGNOFF, 25, 25);

    const reads = queries.filter((q) => q.startsWith('lesson_signoff?'));
    expect(reads.every((q) => q.includes('order=dt_start_utc.asc,id.asc'))).toBe(true);
    expect(reads[0]).not.toContain('offset=');
    expect(reads[1]).toContain('limit=25&offset=25');
  });

  it('a page past the end is empty, not an error', async () => {
    const { db } = fakeDb(sixty());
    expect(await awaitingApproval(db, K_BUSINESS, SIGNOFF, 25, 75)).toEqual([]);
  });

  it("the summary counts the WHOLE queue and names its oldest lesson's date", async () => {
    const { db } = fakeDb(sixty());

    expect(await awaitingApprovalSummary(db, K_BUSINESS)).toEqual({
      total: 60,
      oldestDateIso: '2026-11-01',
    });
  });

  it('the summary counts only lessons still waiting - not approved, not sent', async () => {
    const w = sixty();
    const { db } = fakeDb({
      ...w,
      signoff: [
        ...w.signoff,
        row({ id: 'approved', approved_at: '2026-12-03T13:55:00+00:00' }),
        row({ id: 'sent', status: 'sent', approved_at: null }),
      ],
    });

    expect((await awaitingApprovalSummary(db, K_BUSINESS)).total).toBe(60);
  });

  it('an empty queue: total 0 and no oldest date', async () => {
    const { db } = fakeDb(world({ signoff: [] }));
    expect(await awaitingApprovalSummary(db, K_BUSINESS)).toEqual({
      total: 0,
      oldestDateIso: null,
    });
  });

  it('a malformed oldest stamp is reported as no date, never a wrong one', async () => {
    const { db } = fakeDb(
      world({ signoff: [row({ approved_at: null, dtl_start_local: 'not a date' })] }),
    );
    expect((await awaitingApprovalSummary(db, K_BUSINESS)).oldestDateIso).toBeNull();
  });

  it('the summary asks for one row in queue order, and no parent at all', async () => {
    const { db, queries, mappingLookups } = fakeDb(sixty());

    await awaitingApprovalSummary(db, K_BUSINESS);

    const read = queries.find((q) => q.includes('select=dtl_start_local'));
    expect(read).toContain('order=dt_start_utc.asc,id.asc&limit=1');
    expect(read).toContain(`k_business=eq.${K_BUSINESS}`);
    expect(mappingLookups).toEqual([]);
  });
});

describe('awaitingMapping - the lessons nobody can be sent', () => {
  const held = (over: Partial<SignoffRow> = {}): SignoffRow =>
    row({ status: 'skipped', skip_reason: 'no-parent', approved_at: null, ...over });

  /** The held-back set with NOBODY mapped - the state the rows were written in. */
  const nobodyMapped = (signoff: readonly SignoffRow[]) => world({ signoff, parents: {} });

  it('returns a lesson whose student is still unmapped', async () => {
    const { db } = fakeDb(nobodyMapped([held()]));
    const out = await awaitingMapping(db, K_BUSINESS);
    expect(out).toHaveLength(1);
    expect(out[0]?.student_name).toBe('Test Student');
    expect(out[0]?.lesson_date).toBe('Tuesday, November 24, 2026');
    expect(out[0]?.lesson_time).toBe('5:30 PM');
    expect(out[0]?.uid).toBe('stu');
  });

  it('asks for skipped and no-parent, and for this business', async () => {
    const { db, queries } = fakeDb(nobodyMapped([held()]));
    await awaitingMapping(db, K_BUSINESS);
    const q = queries.find((x) => x.startsWith('lesson_signoff?')) ?? '';
    expect(q).toContain('status=eq.skipped');
    expect(q).toContain('skip_reason=eq.no-parent');
    expect(q).toContain(`k_business=eq.${K_BUSINESS}`);
  });

  it('leaves the approval queue alone - a pending lesson is not in this list', async () => {
    const { db } = fakeDb(nobodyMapped([row({ approved_at: null })]));
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(0);
  });

  it('leaves a lesson skipped for any OTHER reason alone', async () => {
    const { db } = fakeDb(nobodyMapped([held({ skip_reason: 'multiple-fi' }), held()]));
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(1);
  });

  // ================== THE REASON THIS FUNCTION RESOLVES LIVE ==================
  // `skip_reason` is what was true when the lesson was processed. The admin maps
  // the parent afterwards and nothing rewrites the row until the sync next runs.
  // On the dev database 57 of 64 students were in exactly this state - 103
  // lessons of 115 - so a list built from the stored column alone sent admins to
  // map parents who were already mapped.
  // ===========================================================================
  it('EXCLUDES a lesson whose student has been mapped since', async () => {
    const { db } = fakeDb(world({ signoff: [held()], parents: { stu: MAPPED } }));
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(0);
  });

  it('keeps the two sets apart in one read', async () => {
    const { db } = fakeDb(
      world({
        signoff: [
          held({ id: 'a', k_visit: 'a', uid: 'stu' }),
          held({ id: 'b', k_visit: 'b', uid: 'other' }),
        ],
        parents: { stu: MAPPED },
      }),
    );
    expect((await awaitingMapping(db, K_BUSINESS)).map((l) => l.uid)).toEqual(['other']);
  });

  // The SAME predicate the sync applies, not a second copy of it: a mapping that
  // exists but may not sign is not a mapping as far as this list is concerned.
  it('treats a relationship that may not sign as still unmapped', async () => {
    const { db } = fakeDb(
      world({ signoff: [held()], parents: { stu: { ...MAPPED, can_sign: false } } }),
    );
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(1);
  });

  it('treats a mapping with a blank address as still unmapped', async () => {
    const { db } = fakeDb(
      world({ signoff: [held()], parents: { stu: { ...MAPPED, parent_email: '  ' } } }),
    );
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(1);
  });

  it('looks a student up ONCE however many lessons they are holding', async () => {
    const { db } = fakeDb(
      nobodyMapped([
        held({ id: 'a', k_visit: 'a' }),
        held({ id: 'b', k_visit: 'b' }),
        held({ id: 'c', k_visit: 'c' }),
      ]),
    );
    await awaitingMapping(db, K_BUSINESS);
    // Five lessons behind one missing mapping share one answer, and this set is
    // lessons-per-student by nature - 115 rows were 64 students.
    expect((db.rpc as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1);
  });

  // The lookups run in batches (MAPPING_LOOKUPS_AT_ONCE), so a set larger than
  // one batch is where an off-by-one in the slicing would show: it would not
  // fail loudly, it would hand one student ANOTHER student's answer. Twenty
  // students, alternating, so every batch boundary falls between two opposites.
  it('classifies every student correctly across batch boundaries', async () => {
    const signoff: SignoffRow[] = [];
    const parents: Record<string, ParentMapping> = {};
    for (let i = 0; i < 20; i += 1) {
      const uid = `stu-${String(i)}`;
      signoff.push(held({ id: `l${String(i)}`, k_visit: `v${String(i)}`, uid, student_name: uid }));
      if (i % 2 === 0) parents[uid] = { ...MAPPED, uid };
    }
    const { db } = fakeDb(world({ signoff, parents }));

    const out = await awaitingMapping(db, K_BUSINESS);

    expect(out).toHaveLength(10);
    // Named, not just counted: a mis-sliced batch returns the right NUMBER.
    expect(out.map((l) => l.uid)).toEqual(
      ['1', '3', '5', '7', '9', '11', '13', '15', '17', '19'].map((n) => `stu-${n}`),
    );
    expect((db.rpc as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(20);
  });

  it('keeps a lesson with no uid, which can never be resolved either way', async () => {
    const { db } = fakeDb(world({ signoff: [held({ uid: null })], parents: { stu: MAPPED } }));
    expect(await awaitingMapping(db, K_BUSINESS)).toHaveLength(1);
  });

  // Pinned to the studio's zone for the reason the queue's twin gives: on a
  // machine set to UTC, a Date-parsed local stamp keeps its day and the broken
  // version passes.
  it('carries a sortable local date that does not shift the day', async () => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const { db } = fakeDb(nobodyMapped([held({ dtl_start_local: '2026-12-09T20:30:00' })]));
      const out = await awaitingMapping(db, K_BUSINESS);
      expect(out[0]?.lesson_date_iso).toBe('2026-12-09');
    } finally {
      process.env.TZ = original;
    }
  });

  it('reports no date rather than a malformed one', async () => {
    const { db } = fakeDb(nobodyMapped([held({ dtl_start_local: 'not a date' })]));
    expect((await awaitingMapping(db, K_BUSINESS))[0]?.lesson_date_iso).toBeNull();
  });

  it('honours the limit it is given', async () => {
    const { db, queries } = fakeDb(nobodyMapped([held()]));
    await awaitingMapping(db, K_BUSINESS, 25);
    expect(queries.find((x) => x.startsWith('lesson_signoff?')) ?? '').toContain('limit=25');
  });
});
