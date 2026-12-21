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
import {
  currentVisits,
  eligibleGroupKey,
  ID_VISIT_ATTENDED,
  isSignoffClass,
} from '../sync/lesson-signoff.js';
import { wallClockMs } from '../sync/lesson-signoff-remind.js';
import {
  buildSignoffDigest,
  type DigestAttendance,
  type DigestCounts,
  type DigestLesson,
  type DigestQueueState,
  type DigestWebhookLesson,
  type DigestWebhooks,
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
  readonly k_period: string;
  readonly dt_start_utc: string;
}

interface SessionInfo {
  readonly k_period: string;
  readonly dt_start_utc: string;
  readonly dtl_start_local: string | null;
  readonly text_title: string | null;
  readonly session_kind: string | null;
  readonly updated_at: string | null;
}

interface SentRow {
  readonly student_name: string | null;
  readonly dtl_start_local: string;
  readonly class_title: string;
  readonly sent_to: string | null;
}

interface DeliveryRow {
  readonly k_appointment: string | null;
  readonly uid: string | null;
  readonly outcome: string | null;
  readonly reason: string | null;
}

/** An attended lesson that needs a form, and how to name it in the email. */
interface NeededLesson {
  readonly kAppointment: string | null;
  readonly uid: string;
  readonly label: string;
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

  // A pending or held lesson WL has since un-attended needs no form. Left unknown
  // when the read fails: the lesson then keeps the outcome its row gives it.
  let unattended = new Set<string>();
  try {
    const open = rows.filter((r) => r.status === 'pending' || r.status === 'skipped');
    const now = await currentVisits(
      db,
      open.map((r) => r.k_visit),
    );
    unattended = new Set(
      [...now.values()].filter((v) => v.id_visit !== ID_VISIT_ATTENDED).map((v) => v.k_visit),
    );
  } catch {
    // Reported as it stands.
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
      noLongerAttended: unattended.has(r.k_visit),
    };
  });

  const window = localDayWindowUtc(day, signoff.timeZone);
  const { attendance, needed } = await readAttendance(db, signoff, {
    day,
    window,
    kBusiness,
    haveVisits: new Set(visits),
  });

  const digest = buildSignoffDigest({
    day,
    attendance,
    lessons,
    webhooks: await readWebhooks(db, { window, kBusiness, needed }),
    formsSent: await readFormsSent(db, { window, kBusiness }),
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

type Window = { readonly from: string; readonly to: string };

/** "2026-12-17 4:30 PM" - a lesson of any day, so the date is always there. */
function whenOf(dtlLocal: string | null): string {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(dtlLocal ?? '');
  if (m === null) return 'time not known';
  const hour = Number(m[2]);
  return `${String(m[1])} ${String(hour % 12 === 0 ? 12 : hour % 12)}:${String(m[3])} ${hour < 12 ? 'AM' : 'PM'}`;
}

/**
 * Names by uid. One that cannot be resolved is still reported, by its id - the
 * lesson is on the list either way.
 */
async function namesOf(db: SupabaseClient, uids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(uids)];
  const out = new Map(unique.map((uid) => [uid, `student ${uid}`]));
  for (let i = 0; i < unique.length; i += KEYS_PER_READ) {
    try {
      const people = await db.select<{
        uid: string;
        first_name: string | null;
        last_name: string | null;
      }>(
        'person',
        `uid=in.(${unique.slice(i, i + KEYS_PER_READ).join(',')})` +
          '&select=uid,first_name,last_name&limit=100',
      );
      for (const p of people) {
        const name = [p.first_name, p.last_name]
          .map((n) => (n ?? '').trim())
          .filter((n) => n.length > 0)
          .join(' ');
        if (name.length > 0) out.set(p.uid, name);
      }
    } catch {
      // The ids stand.
    }
  }
  return out;
}

async function sessionsOf(db: SupabaseClient, kPeriods: readonly string[]): Promise<SessionInfo[]> {
  const unique = [...new Set(kPeriods)];
  const out: SessionInfo[] = [];
  for (let i = 0; i < unique.length; i += KEYS_PER_READ) {
    out.push(
      ...(await db.selectAll<SessionInfo>(
        'session',
        `k_period=in.(${unique.slice(i, i + KEYS_PER_READ).join(',')})` +
          '&select=k_period,dt_start_utc,dtl_start_local,text_title,session_kind,updated_at' +
          '&order=k_period.asc,dt_start_utc.asc',
      )),
    );
  }
  return out;
}

/**
 * Attendance WellnessLiving sent for the day, split into the part that needs a
 * sign-off and the part that does not.
 *
 * NEITHER A STUDENT OUTSIDE THE GROUP NOR A CLASS THAT NEEDS NO FORM IS A FAULT.
 * Reporting the raw difference between "attendance received" and "sign-off rows"
 * as missing work would cry wolf every day. What is a fault is a lesson that
 * needs a form and has no row: nothing else in the system would mention it.
 *
 * A RESCHEDULED LESSON COUNTS ON ITS CURRENT DAY ONLY. Its old date keeps an
 * attended row for ever (see currentVisits), and on 15 and 17 Dec 2026 the first
 * version of this reported two such rows as lessons with no sign-off.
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
    readonly window: Window;
    readonly kBusiness: string;
    readonly haveVisits: ReadonlySet<string>;
  },
): Promise<{ attendance: DigestAttendance; needed: NeededLesson[] | null }> {
  const none = { received: null, ineligible: 0, otherClass: 0, eligibleWithoutRow: [] };
  let received: number | null = null;
  try {
    const stored = await db.selectAll<AttendanceRow>(
      'attendance',
      `k_business=eq.${opts.kBusiness}&id_visit=eq.${ID_VISIT_ATTENDED}` +
        `&dt_start_utc=gte.${opts.window.from}&dt_start_utc=lt.${opts.window.to}` +
        '&select=uid,k_visit,k_period,dt_start_utc&order=dt_start_utc.asc,k_period.asc,uid.asc',
    );
    const current = await currentVisits(
      db,
      stored.flatMap((a) => (a.k_visit === null ? [] : [a.k_visit])),
    );
    const attended = stored.filter((a) => {
      const now = a.k_visit === null ? undefined : current.get(a.k_visit);
      return now === undefined || Date.parse(now.dt_start_utc) === Date.parse(a.dt_start_utc);
    });
    received = attended.length;

    const groupKey = await eligibleGroupKey(db, opts.kBusiness, signoff);
    if (groupKey === null) return { attendance: { ...none, received }, needed: null };
    const members = await db.selectAll<{ uid: string }>(
      'member_group_member',
      `k_member_group=eq.${groupKey}&select=uid&order=uid.asc`,
    );
    const inGroup = new Set(members.map((m) => m.uid));
    const eligible = attended.filter((a) => inGroup.has(a.uid));

    const key = (kPeriod: string, start: string) => `${kPeriod}|${String(Date.parse(start))}`;
    const sessions = new Map(
      (
        await sessionsOf(
          db,
          eligible.map((a) => a.k_period),
        )
      ).map((s) => [key(s.k_period, s.dt_start_utc), s]),
    );
    const sessionOf = (a: AttendanceRow) => sessions.get(key(a.k_period, a.dt_start_utc));
    const started = signoff.startDate !== null && opts.day >= signoff.startDate;
    const needing = eligible.filter((a) => {
      const title = sessionOf(a)?.text_title ?? null;
      // A lesson whose title is not stored cannot be ruled out, so it stays in.
      return started && (title === null || isSignoffClass(title, signoff.classes));
    });

    // Its row may sit under another day, so ask by visit before calling it missing.
    const unmatched = needing.filter((a) => a.k_visit === null || !opts.haveVisits.has(a.k_visit));
    const elsewhere = new Set<string>();
    const ask = unmatched.flatMap((a) => (a.k_visit === null ? [] : [a.k_visit]));
    for (let i = 0; i < ask.length; i += KEYS_PER_READ) {
      const found = await db.select<{ k_visit: string }>(
        'lesson_signoff',
        `k_visit=in.(${ask.slice(i, i + KEYS_PER_READ).join(',')})&select=k_visit&limit=100`,
      );
      for (const f of found) elsewhere.add(f.k_visit);
    }
    const missing = new Set(
      unmatched.filter((a) => a.k_visit === null || !elsewhere.has(a.k_visit)),
    );

    const names = await namesOf(
      db,
      needing.map((a) => a.uid),
    );
    const label = (a: AttendanceRow): string => {
      const s = sessionOf(a);
      const title = s?.text_title ?? 'class not known';
      return `${names.get(a.uid) ?? a.uid}, ${whenOf(s?.dtl_start_local ?? null)}, ${title}`;
    };
    return {
      attendance: {
        received,
        ineligible: attended.length - eligible.length,
        otherClass: eligible.length - needing.length,
        eligibleWithoutRow: [...missing].map(label),
      },
      needed: needing.map((a) => ({
        // Class bookings are not on the webhook topics we act on.
        kAppointment: sessionOf(a)?.session_kind === 'class' ? null : a.k_period,
        uid: a.uid,
        label: label(a),
      })),
    };
  } catch {
    return { attendance: { ...none, received }, needed: null };
  }
}

/**
 * Every form emailed during the day, whatever day its lesson was: an admin
 * approving last week's lessons today sends them today.
 */
async function readFormsSent(
  db: SupabaseClient,
  opts: { readonly window: Window; readonly kBusiness: string },
): Promise<string[] | null> {
  try {
    const rows = await db.selectAll<SentRow>(
      'lesson_signoff',
      `k_business=eq.${opts.kBusiness}` +
        `&sent_at=gte.${opts.window.from}&sent_at=lt.${opts.window.to}` +
        '&select=student_name,dtl_start_local,class_title,sent_to&order=sent_at.asc,id.asc',
    );
    return rows.map(
      (r) =>
        `${r.student_name ?? 'name not recorded'}, ${whenOf(r.dtl_start_local)}, ${r.class_title}` +
        (r.sent_to === null ? '' : ' (sent to a chosen address, not to the parent)'),
    );
  } catch {
    return null;
  }
}

/** Outcomes that say a sign-off exists for the lesson. */
const SIGNOFF_MADE = new Set(['sent', 'awaiting-approval', 'held', 'already-done']);

/**
 * One lesson's outcome from its deliveries, oldest first: the LAST one, because
 * WL sends a delivery per change and the last describes the lesson as it is. One
 * exception: 'not-eligible' after a form was dealt with only means "already
 * done", and would hide what actually happened.
 */
export function standingOutcome<T extends { readonly outcome: string | null }>(
  deliveries: readonly T[],
): T | undefined {
  let standing: T | undefined;
  for (const d of deliveries) {
    const settled = SIGNOFF_MADE.has(standing?.outcome ?? '');
    if (d.outcome === 'not-eligible' && settled) continue;
    standing = d;
  }
  return standing;
}

/**
 * The day's webhook deliveries (0092), one line per lesson.
 *
 * RETURNS NULL WHEN IT CANNOT READ THEM, which includes a database without 0092:
 * the digest then says "not available". Zero would be a claim.
 */
async function readWebhooks(
  db: SupabaseClient,
  opts: {
    readonly window: Window;
    readonly kBusiness: string;
    readonly needed: readonly NeededLesson[] | null;
  },
): Promise<DigestWebhooks | null> {
  const { window, kBusiness, needed } = opts;
  try {
    const rows = await db.selectAll<DeliveryRow>(
      'wl_webhook_delivery',
      `k_business=eq.${kBusiness}&received_at=gte.${window.from}&received_at=lt.${window.to}` +
        '&select=k_appointment,uid,outcome,reason&order=received_at.asc,id.asc',
    );
    const byLesson = new Map<string, DeliveryRow[]>();
    for (const r of rows) {
      if (r.k_appointment === null || r.uid === null) continue;
      const k = `${r.k_appointment}|${r.uid}`;
      byLesson.set(k, [...(byLesson.get(k) ?? []), r]);
    }

    // The appointment's current date, by the rule currentVisits uses.
    const sessions = new Map<string, SessionInfo>();
    const keyed = [...byLesson.values()].flat();
    for (const s of await sessionsOf(
      db,
      keyed.map((r) => r.k_appointment ?? ''),
    )) {
      const held = sessions.get(s.k_period);
      if (
        held === undefined ||
        Date.parse(s.updated_at ?? '') > Date.parse(held.updated_at ?? '')
      ) {
        sessions.set(s.k_period, s);
      }
    }
    const names = await namesOf(
      db,
      keyed.map((r) => r.uid ?? ''),
    );
    const lessons: DigestWebhookLesson[] = [...byLesson.values()].flatMap((deliveries) => {
      const d = standingOutcome(deliveries);
      if (d === undefined) return [];
      const s = sessions.get(d.k_appointment ?? '');
      const lesson =
        s === undefined
          ? `appointment ${String(d.k_appointment)} (not stored yet)`
          : `${whenOf(s.dtl_start_local)}, ${s.text_title ?? 'class not known'}`;
      return [
        {
          label: `${names.get(d.uid ?? '') ?? 'student not known'}, ${lesson}`,
          outcome: d.outcome,
          reason: d.reason,
        },
      ];
    });

    return {
      deliveries: rows.length,
      aboutNoLesson: rows.length - keyed.length,
      lessons,
      attendedWithout:
        needed === null ? null : await attendedWithoutWebhook(db, { window, kBusiness, needed }),
    };
  } catch {
    return null;
  }
}

/**
 * The day's lessons no delivery arrived for, from the start of the day until now:
 * staff may mark a lesson a day late, and a retry can come later still. An earlier
 * delivery is the booking and says nothing about attendance.
 *
 * NULL UNTIL RECORDING COVERS THE WHOLE DAY. On the day 0092 goes live every
 * morning lesson has no record, and calling those "no webhook" would be false.
 */
async function attendedWithoutWebhook(
  db: SupabaseClient,
  opts: {
    readonly window: Window;
    readonly kBusiness: string;
    readonly needed: readonly NeededLesson[];
  },
): Promise<string[] | null> {
  const { window, kBusiness, needed } = opts;
  const first = await db.select<{ received_at: string }>(
    'wl_webhook_delivery',
    `k_business=eq.${kBusiness}&select=received_at&order=received_at.asc&limit=1`,
  );
  const since = first[0]?.received_at;
  if (since === undefined || Date.parse(since) > Date.parse(window.from)) return null;

  const lessons = needed.filter((n) => n.kAppointment !== null);
  const heard = new Set<string>();
  const keys = [...new Set(lessons.map((n) => n.kAppointment ?? ''))];
  for (let i = 0; i < keys.length; i += KEYS_PER_READ) {
    const rows = await db.selectAll<DeliveryRow>(
      'wl_webhook_delivery',
      `k_business=eq.${kBusiness}&received_at=gte.${window.from}` +
        `&k_appointment=in.(${keys.slice(i, i + KEYS_PER_READ).join(',')})` +
        '&select=k_appointment,uid&order=received_at.asc,id.asc',
    );
    for (const r of rows) heard.add(`${String(r.k_appointment)}|${String(r.uid)}`);
  }
  return lessons
    .filter((n) => !heard.has(`${String(n.kAppointment)}|${n.uid}`))
    .map((n) => n.label);
}
