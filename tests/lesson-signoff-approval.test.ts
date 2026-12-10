import { describe, expect, it, vi } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import type { SupabaseClient } from '../src/supabase/client.js';
import {
  approvedUnsent,
  awaitingApproval,
  releaseApprovedLesson,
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
}

function row(over: Partial<SignoffRow> = {}): SignoffRow {
  return {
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
  readonly parents: Readonly<Record<string, ParentMapping>>;
}

function world(over: Partial<World> = {}): World {
  return { signoff: [row()], attendance: { v1: '3' }, parents: { stu: MAPPED }, ...over };
}

const eq = (q: string, col: string): string | undefined =>
  new RegExp(`${col}=eq\\.([^&]+)`).exec(q)?.[1];

function fakeDb(w: World) {
  const updates: Array<{ patch: Record<string, unknown>; query: string }> = [];
  const queries: string[] = [];
  const read = (table: string, q: string): unknown[] => {
    queries.push(`${table}?${q}`);
    if (table === 'lesson_signoff') {
      const id = eq(q, 'id');
      if (id !== undefined) return w.signoff.filter((r) => r.id === id);
      // The two opposite reads this module makes: approvedUnsent wants pending
      // AND approved, awaitingApproval wants pending AND NOT approved. Both
      // filters are honoured here, because a fake that ignores one of them
      // cannot tell the two queues apart - and they are defined as opposites.
      const pending = q.includes('status=eq.pending');
      const approved = q.includes('approved_at=not.is.null');
      const unapproved = /(?:^|&)approved_at=is.null/.test(q);
      return w.signoff.filter(
        (r) =>
          (!pending || r.status === 'pending') &&
          (!approved || r.approved_at !== null) &&
          (!unapproved || r.approved_at === null),
      );
    }
    if (table === 'attendance') {
      const k = eq(q, 'k_visit') ?? '';
      const id = w.attendance[k];
      return id === undefined ? [] : [{ id_visit: id }];
    }
    return [];
  };
  const db = {
    select: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    selectAll: vi.fn((t: string, q: string) => {
      assertSelectAllQuery(t, q);
      return Promise.resolve(read(t, q));
    }),
    rpc: vi.fn((fn: string, args: Record<string, unknown>) =>
      Promise.resolve(
        fn === 'signoff_parent_recipient' ? (w.parents[String(args['p_uid'])] ?? null) : null,
      ),
    ),
    update: vi.fn((_t: string, patch: Record<string, unknown>, query: string) => {
      updates.push({ patch, query });
      return Promise.resolve([patch]);
    }),
  };
  return { db: db as unknown as SupabaseClient, updates, queries };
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
    expect(sent[0]?.text).toContain(`&fi=ISS&lessonId=${LESSON_ID}`);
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
    expect(sent[0]?.text).toContain(`&fi=ISS&lessonId=${LESSON_ID}`);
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
    expect(queue[0]?.url).toContain(`&fi=ISS&lessonId=${LESSON_ID}`);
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
});
