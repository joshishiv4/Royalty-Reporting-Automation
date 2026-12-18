/**
 * Gathers one studio day for the sign-off digest (task 049) and mails it.
 *
 * WHY THE READ LIVES HERE and not in `src/sync`: this is a notification's own
 * data-gathering, the same shape as `notifyDeadLetter` reading `sync_queue` in
 * index.ts. Nothing in a sync pass calls it, and nothing it reads is written
 * here - a digest that could change what it reports would be a different kind
 * of thing entirely.
 *
 * THE DAY IS PASSED IN, NOT COMPUTED. The caller knows the studio timezone and
 * the clock; this module would otherwise have to agree with it independently,
 * which is two places holding one fact. It also makes the whole gather testable
 * by naming a day rather than mocking time.
 *
 * WHAT IT JOINS, AND WHY IT HAS TO. A failed send leaves the lesson row
 * `pending` with `sent_at` null, so the row alone cannot tell "nothing tried"
 * from "tried and failed". `sync_queue` holds the difference: pass.ts enqueues
 * sign-off work as `target_key = k_visit`, and `lesson_signoff.k_visit` is
 * unique (0070), so the join is exact and one-to-one. That is why no column was
 * added to the lesson row to record the same fact a second time - see 0085 for
 * what happens when one fact lives in two places.
 */

import type { SignoffConfig } from '../config/schema.js';
import type { SupabaseClient } from '../supabase/client.js';
import { eligibleGroupKey, ID_VISIT_ATTENDED } from '../sync/lesson-signoff.js';
import { wallClockMs } from '../sync/lesson-signoff-remind.js';
import {
  buildSignoffDigest,
  type DigestCounts,
  type DigestLesson,
  type DigestQueueState,
} from './signoff-digest.js';
import { createSmtpClient, nullSmtpClient, type MailboxConfig } from './smtp.js';

/** The work types a sign-off lesson can be queued under. */
const SIGNOFF_WORK_TYPES = [
  'lesson_signoff',
  'lesson_signoff_release',
  'lesson_signoff_reminder',
  'lesson_signoff_file',
] as const;

/** PostgREST `in.(...)` lists are URL-length bound; chunk the keys. */
const KEYS_PER_READ = 100;

/**
 * The UTC instants bounding a studio-local day.
 *
 * `attendance` records `dt_start_utc` and has no local column (0004) - the
 * local timestamp lives on `session` - so a local day has to become a UTC range
 * rather than a string comparison. `lesson_signoff` keeps its own
 * `dtl_start_local` and is filtered on that directly.
 *
 * THE OFFSET IS SETTLED TWICE because it is itself a function of the instant:
 * on a DST boundary the offset at the guessed instant differs from the offset
 * at the real one. Two passes converge for every real zone; a third would
 * change nothing.
 */
export function localDayWindowUtc(
  day: string,
  timeZone: string,
): { readonly from: string; readonly to: string } {
  // Shape-checked, not just parsed. "17-12-2026" splits into three perfectly
  // good numbers and would silently produce a window in the year 17 - a wrong
  // answer that looks like a right one, which is worse than a throw.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`localDayWindowUtc: day must be YYYY-MM-DD, got ${day}`);
  }
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const offsetAt = (instant: number): number => wallClockMs(instant, timeZone) - instant;
  const settle = (asIfUtc: number): number => {
    const once = asIfUtc - offsetAt(asIfUtc);
    return asIfUtc - offsetAt(once);
  };
  const midnight = Date.UTC(y, m - 1, d);
  return {
    from: new Date(settle(midnight)).toISOString(),
    to: new Date(settle(midnight + 86_400_000)).toISOString(),
  };
}

interface LessonRow {
  readonly approved_at: string | null;
  readonly k_visit: string;
  readonly student_name: string | null;
  readonly dtl_start_local: string;
  readonly fi_title: string | null;
  readonly status: string;
  readonly skip_reason: string | null;
  readonly sent_at: string | null;
  readonly reminder_count: number;
}

interface QueueRow {
  readonly target_key: string;
  readonly state: string;
  readonly attempt_count: number;
}

interface AttendanceRow {
  readonly uid: string;
  readonly k_visit: string | null;
}

/**
 * One queue row per lesson, when several work types queued the same visit.
 *
 * A `dead` row wins outright: it is the one that needs a human, and reporting a
 * lesson as "being retried" because a later filing attempt is still on the
 * ladder would hide the send that gave up. Otherwise the most-attempted row
 * wins, since it carries the most history.
 */
function pickQueueRow(a: QueueRow | undefined, b: QueueRow): QueueRow {
  if (a === undefined) return b;
  if (a.state === 'dead') return a;
  if (b.state === 'dead') return b;
  return b.attempt_count > a.attempt_count ? b : a;
}

export interface SignoffDigestResult {
  readonly day: string;
  readonly counts: DigestCounts;
  /** Whether the digest had anything to say. */
  readonly hasContent: boolean;
  readonly sent: boolean;
  readonly detail?: string;
}

/**
 * Reads the day, builds the digest, and sends it when there is a recipient.
 *
 * NEVER THROWS ON A READ IT CAN DO WITHOUT. Attendance and eligibility are
 * reported as "not available" rather than guessed; the lesson rows are the one
 * read worth failing on, because without them there is no digest at all.
 */
export async function notifySignoffDigest(
  db: SupabaseClient,
  mailbox: MailboxConfig,
  to: string | null,
  signoff: SignoffConfig,
  opts: { readonly day: string; readonly kBusiness: string },
): Promise<SignoffDigestResult> {
  const { day, kBusiness } = opts;
  const nextDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

  const rows = await db.select<LessonRow>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&dtl_start_local=gte.${day}%2000:00:00` +
      `&dtl_start_local=lt.${nextDay}%2000:00:00` +
      '&select=k_visit,student_name,dtl_start_local,fi_title,status,skip_reason,sent_at,reminder_count,approved_at' +
      '&order=dtl_start_local.asc&limit=500',
  );

  // Queue state for those visits only. Chunked: an in.() list of 500 keys makes
  // a URL no proxy will carry.
  const queueByVisit = new Map<string, QueueRow>();
  const visits = rows.map((r) => r.k_visit);
  for (let i = 0; i < visits.length; i += KEYS_PER_READ) {
    const chunk = visits.slice(i, i + KEYS_PER_READ);
    try {
      const queued = await db.select<QueueRow>(
        'sync_queue',
        `work_type=in.(${SIGNOFF_WORK_TYPES.join(',')})&target_key=in.(${chunk.join(',')})` +
          '&select=target_key,state,attempt_count&limit=500',
      );
      for (const q of queued) {
        queueByVisit.set(q.target_key, pickQueueRow(queueByVisit.get(q.target_key), q));
      }
    } catch {
      // Without the queue a failed send reads as "not sent yet". That is a
      // worse answer than no answer only if it is presented as certain, so the
      // digest still goes out and the wording for "not sent" already tells the
      // reader to check whether anything is running at all.
    }
  }

  const lessons: DigestLesson[] = rows.map((r) => {
    const q = queueByVisit.get(r.k_visit);
    const queue: DigestQueueState | null =
      q === undefined ? null : { state: q.state, attempt_count: q.attempt_count };
    return {
      student_name: r.student_name,
      dtl_start_local: r.dtl_start_local,
      fi_title: r.fi_title,
      status: r.status,
      skip_reason: r.skip_reason,
      sent_at: r.sent_at,
      reminder_count: r.reminder_count,
      approved_at: r.approved_at,
      queue,
    };
  });

  const attendance = await readAttendance(db, signoff, {
    day,
    kBusiness,
    haveVisits: new Set(visits),
  });

  const digest = buildSignoffDigest({
    day,
    attendance,
    lessons,
    requireApproval: signoff.requireApproval,
  });

  if (to === null || mailbox.host === null) {
    return {
      day,
      counts: digest.counts,
      hasContent: digest.send,
      sent: false,
      detail: to === null ? 'SIGNOFF_DIGEST_TO is not set' : 'no mailbox is configured',
    };
  }
  if (!digest.send) return { day, counts: digest.counts, hasContent: false, sent: false };

  const client = mailbox.host === null ? nullSmtpClient() : createSmtpClient(mailbox);
  const result = await client.send({ to, subject: digest.subject, text: digest.text });
  return {
    day,
    counts: digest.counts,
    hasContent: true,
    sent: result.ok,
    ...(result.detail === undefined ? {} : { detail: result.detail }),
  };
}

/**
 * Attendance WellnessLiving sent for the day, split into the part that needs a
 * sign-off and the part that does not.
 *
 * A STUDENT OUTSIDE THE ELIGIBLE GROUP IS NOT A FAULT - most of the difference
 * between "attendance received" and "sign-off rows" is exactly that, and
 * reporting the raw difference as missing work would cry wolf every day. What
 * is a fault is an ELIGIBLE student whose lesson produced no row: the sync
 * dropped it, and nothing else in the system would ever mention it.
 *
 * A failed read returns `received: null`, which the digest prints as not
 * available. Substituting the sign-off count here would produce a number that
 * always agreed with itself and never revealed anything.
 */
async function readAttendance(
  db: SupabaseClient,
  signoff: SignoffConfig,
  opts: {
    readonly day: string;
    readonly kBusiness: string;
    readonly haveVisits: ReadonlySet<string>;
  },
): Promise<{
  readonly received: number | null;
  readonly ineligible: number;
  readonly eligibleWithoutRow: readonly string[];
}> {
  const empty = { received: null, ineligible: 0, eligibleWithoutRow: [] as string[] };
  let window: { from: string; to: string };
  try {
    window = localDayWindowUtc(opts.day, signoff.timeZone);
  } catch {
    return empty;
  }

  let attended: AttendanceRow[];
  try {
    attended = await db.select<AttendanceRow>(
      'attendance',
      `k_business=eq.${opts.kBusiness}&id_visit=eq.${ID_VISIT_ATTENDED}` +
        `&dt_start_utc=gte.${window.from}&dt_start_utc=lt.${window.to}` +
        '&select=uid,k_visit&order=dt_start_utc.asc&limit=1000',
    );
  } catch {
    return empty;
  }

  let eligible: Set<string>;
  try {
    const groupKey = await eligibleGroupKey(db, opts.kBusiness, signoff);
    if (groupKey === null) return { ...empty, received: attended.length };
    const members = await db.selectAll<{ uid: string }>(
      'member_group_member',
      `k_member_group=eq.${groupKey}&select=uid&order=uid.asc`,
    );
    eligible = new Set(members.map((m) => m.uid));
  } catch {
    return { ...empty, received: attended.length };
  }

  const missing = attended.filter(
    (a) => eligible.has(a.uid) && (a.k_visit === null || !opts.haveVisits.has(a.k_visit)),
  );
  const ineligible = attended.filter((a) => !eligible.has(a.uid)).length;

  // Names, so the list is readable. A uid that cannot be resolved is still
  // reported - the lesson is missing either way.
  const names: string[] = [];
  const uids = [...new Set(missing.map((a) => a.uid))];
  for (let i = 0; i < uids.length; i += KEYS_PER_READ) {
    const chunk = uids.slice(i, i + KEYS_PER_READ);
    try {
      const people = await db.select<{
        uid: string;
        first_name: string | null;
        last_name: string | null;
      }>('person', `uid=in.(${chunk.join(',')})&select=uid,first_name,last_name&limit=100`);
      const byUid = new Map(people.map((p) => [p.uid, p]));
      for (const uid of chunk) {
        const p = byUid.get(uid);
        const name = [p?.first_name, p?.last_name]
          .map((n) => (n ?? '').trim())
          .filter((n) => n.length > 0)
          .join(' ');
        names.push(name.length > 0 ? name : `student ${uid}`);
      }
    } catch {
      for (const uid of chunk) names.push(`student ${uid}`);
    }
  }

  return { received: attended.length, ineligible, eligibleWithoutRow: names };
}
