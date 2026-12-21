import { randomUUID } from 'node:crypto';
import type { AppConfig, SignoffConfig } from '../config/schema.js';
import { studioSmtpClient, type SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';
import { WlClient, type WlResponse } from '../wl/client.js';
import { WL_PATHS } from '../wl/endpoint.js';
import {
  parseVisitElement,
  parseVisitPointers,
  type VisitPointer,
  writeClientSession,
} from './client-sessions.js';
import { acquireJobLock, releaseJobLock } from './job-state.js';
import { withFormOptions } from './lesson-signoff-options.js';
import {
  ID_VISIT_ATTENDED,
  isEligibleMember,
  isSignoffCandidate,
  processLessonSignoff,
  type SignoffResult,
} from './lesson-signoff.js';
import { wallClockMs } from './lesson-signoff-remind.js';
import { wlDateTime } from './visit-window.js';

/**
 * WellnessLiving webhook, STAGE 2 (task 041): an appointment event -> the visit
 * re-read -> the sign-off email, seconds after the lesson is marked attended
 * instead of at the next hourly pass. The route (api/wellnessliving-webhook.ts)
 * has already verified the signature and answered 200; this runs after.
 *
 * THE DELIVERY IS A TRIGGER, NEVER THE TRUTH. WL retries for up to three days,
 * and the first real deliveries arrived on 30 Nov carrying events generated on
 * 27 Nov. Trusting a body's status would let an old "attended" overwrite a newer
 * "cancelled". So the body supplies two ids (and the lesson's time, as a hint
 * for where to look first - never stored, never believed), and the visit is
 * read fresh from WL (`/v1/schedule/page/element`) - the same call, and the same
 * writer (writeClientSession), the hourly client-session pass uses. The database
 * ends up with exactly what the hourly sync would write, only sooner.
 *
 * WHICH VISIT (measured 30 Nov 2026). Deliveries carry `k_appointment` and the
 * client's `uid`, not a `k_visit`. For an appointment, `session.k_period` IS the
 * `k_appointment`, so the stored attendance row - and its `k_visit` - is found
 * by those two.
 *
 * NOT STORED YET IS ASKED OF WL, NOT LEFT TO THE SYNC (21 Dec 2026). An
 * appointment booked since the last sync has no attendance row, and this used to
 * stop there - making the parent wait for the very sync the webhook exists to
 * beat, which was then starting every 4 to 7 hours, not hourly. Now the client's
 * own visits are listed from WL and the one whose element carries this
 * `k_appointment` is stored and handled like any other (findVisitInWl). A booking delivery takes
 * the same path, so a new lesson is normally stored when it is BOOKED.
 *
 * NEVER TWICE (task 041, trap 2). lesson_signoff's unique k_visit stops a second
 * ROW, not a second EMAIL: the webhook and the hourly pass, or two deliveries,
 * could both see 'pending' and both send. The send runs under the
 * lesson_signoff_sync job lock. Busy = the hourly pass is running and sends it.
 *
 * ELIGIBILITY (task 041, trap 1) is isSignoffCandidate, the same rules the hourly
 * candidate query applies, asked before processLessonSignoff - which on its own
 * would email a non-SDC student, an excluded class or an old lesson.
 *
 * Only the appointment topics are acted on. Classes are 11 of 4,423 sessions
 * here, and their topic has not been seen yet.
 */

/**
 * The topics an appointment delivery is acted on under.
 *
 * TWO, NOT ONE (3 Dec 2026). Task 041 measured `...schedule.updated` on 30 Nov
 * and gated on that one string. Marking a lesson ATTENDED - the event this whole
 * path exists for - fires `...schedule.status_updated` instead, so every
 * attendance change was answered 200, logged `wl_webhook_received`, and
 * silently dropped. The lesson marked attended at 12:50 UTC on 3 Dec never
 * reached stage 2.
 *
 * WIDENING THIS CANNOT SEND A WRONG EMAIL. The body is a trigger and supplies
 * two ids; the visit is re-read from WL and judged by isSignoffCandidate, the
 * hourly pass's own rules. A topic that carries no appointment ids is logged
 * `wl_webhook_not_acted` with reason 'no-appointment-ids' and does nothing.
 */
export const WL_APPOINTMENT_TOPICS: readonly string[] = [
  'client.appointment.schedule.updated',
  'client.appointment.schedule.status_updated',
];

/** Whether a delivery's `x-topic` is one stage 2 acts on. */
export function isAppointmentTopic(topic: string | null): boolean {
  return topic !== null && WL_APPOINTMENT_TOPICS.includes(topic);
}

/** The sign-off job's lock, held by the webhook only around one send. */
const SIGNOFF_JOB = 'lesson_signoff_sync';
/** Long enough for one send; short, so a crash frees the job within a minute. */
export const SIGNOFF_LOCK_MS = 60_000;

/** WL keys are decimal strings. Anything else never reaches a database filter. */
const WL_KEY = /^\d{1,20}$/;

/** WL's local lesson time, `YYYY-MM-DD HH:MM:SS`. */
const WL_LOCAL_TIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/;

export interface AppointmentRef {
  readonly kAppointment: string;
  readonly uid: string;
  /**
   * The lesson's local time as the body gave it. ONLY orders which of the
   * client's unstored visits is read first; a stale one costs a read or two and
   * can never pick the wrong visit, because the k_appointment must match.
   */
  readonly startsLocal?: string;
}

/**
 * The two ids a delivery is acted on by, or null. Every other field in the body
 * is out of date by the time a retry arrives, so nothing else decides anything;
 * the lesson's time is taken along as a search hint only.
 */
export function appointmentRef(rawBody: Uint8Array): AppointmentRef | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  const kAppointment = body.k_appointment;
  const uid = body.uid;
  if (typeof kAppointment !== 'string' || !WL_KEY.test(kAppointment)) return null;
  if (typeof uid !== 'string' || !WL_KEY.test(uid)) return null;
  const startsLocal = body.dt_date_local;
  return {
    kAppointment,
    uid,
    ...(typeof startsLocal === 'string' && WL_LOCAL_TIME.test(startsLocal) ? { startsLocal } : {}),
  };
}

export interface SignoffLock {
  acquire(): Promise<boolean>;
  release(): Promise<void>;
}

/** The lesson_signoff_sync job lock, under a run id of this delivery's own. */
export function signoffJobLock(
  db: SupabaseClient,
  kBusiness: string,
  now: () => number = Date.now,
): SignoffLock {
  const runId = `wl-webhook-${randomUUID()}`;
  return {
    acquire: () =>
      acquireJobLock(
        db,
        SIGNOFF_JOB,
        kBusiness,
        runId,
        new Date(now()).toISOString(),
        SIGNOFF_LOCK_MS,
      ),
    release: () => releaseJobLock(db, SIGNOFF_JOB, kBusiness, runId),
  };
}

export interface AppointmentEventDeps {
  readonly db: SupabaseClient;
  readonly wl: Pick<WlClient, 'request'>;
  readonly smtp: SmtpClient;
  readonly signoff: SignoffConfig;
  readonly kBusiness: string;
  readonly lock: SignoffLock;
  readonly now?: () => number;
  /**
   * The sign-off config with the form's dropdown options read in
   * (HRRAFEBAV-190), asked for only once a lesson is about to be processed - an
   * event that goes nowhere costs no Jotform call. Absent means `signoff` as it is.
   */
  readonly signoffForLinks?: () => Promise<SignoffConfig>;
}

/** Why an appointment we have never stored could not be picked up from WL either. */
export type NotStoredReason =
  /** Not in the eligible group as last synced: no sign-off, so no WL call is spent. */
  | 'not-eligible-member'
  /** The person is not stored, and attendance.uid references person. */
  | 'student-not-stored'
  /** WL's list for this client has no unstored visit carrying this appointment. */
  | 'not-in-wl-list';

export type AppointmentEventResult =
  /** No attendance row, and WL could not supply it: the hourly sync stores and sends it. */
  | { readonly kind: 'not-stored-yet'; readonly reason: NotStoredReason }
  /** Re-read from WL, and WL does not say attended (or the payload was unreadable). */
  | { readonly kind: 'not-attended'; readonly idVisit: string | null }
  /** Attended, but not a sign-off lesson: not SDC, an excluded class, too old, or done. */
  | { readonly kind: 'not-eligible' }
  /** The hourly sign-off pass holds the job: it will send this lesson itself. */
  | { readonly kind: 'lock-busy' }
  /** processLessonSignoff ran: sent, skipped (no FI), already done, or send failed. */
  | { readonly kind: 'signoff'; readonly result: SignoffResult };

/**
 * How far back the client's past visits are listed. A delivery is retried for up
 * to 3 days and staff may mark attendance late; anything older is the sync's.
 */
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
/** Past the present, so a lesson under way or marked early is not cut off. */
const LOOKAHEAD_MS = 24 * 60 * 60 * 1000;
/**
 * Most unstored visits read for one delivery. Booking a term of lessons fires a
 * delivery for EACH, all at once, each seeing all the others unstored: without a
 * cap, 20 bookings could cost 400 reads. The time hint makes the first read the
 * right one in the normal case.
 */
export const MAX_VISIT_READS = 10;

interface VisitRead {
  readonly kVisit: string;
  readonly response: WlResponse<unknown>;
}

/** The client's unstored visits, the likeliest to be this appointment first. */
function likeliestFirst(
  visits: readonly VisitPointer[],
  ref: AppointmentRef,
  timeZone: string,
  nowMs: number,
): VisitPointer[] {
  // The hint is a wall-clock time with no zone, so everything is compared as the
  // studio's wall clock. No hint: a lesson being marked is near now.
  const hinted = ref.startsLocal === undefined ? null : WL_LOCAL_TIME.exec(ref.startsLocal);
  const parsed = hinted === null ? Number.NaN : Date.parse(`${hinted[1]}T${hinted[2]}Z`);
  const target = Number.isFinite(parsed) ? parsed : wallClockMs(nowMs, timeZone);
  const distance = (v: VisitPointer): number =>
    v.startsAtMs === null
      ? Number.MAX_SAFE_INTEGER
      : Math.abs(wallClockMs(v.startsAtMs, timeZone) - target);
  return [...visits].sort((a, b) => distance(a) - distance(b));
}

/**
 * Finds an appointment we have never stored in WL's own list of the client's
 * visits. The list gives k_visit and a time but NO k_appointment, so a visit is
 * only accepted once its element says it is this appointment.
 *
 * Measured 21 Dec 2026 over 50 SDC students: upcoming + past listed 322 visits,
 * no overlap, all 322 already stored; list and element agreed on status and time
 * for 15 of 15 recent ones. So normally the only unstored visit is the new one.
 */
async function findVisitInWl(
  deps: AppointmentEventDeps,
  ref: AppointmentRef,
  nowMs: number,
): Promise<VisitRead | null> {
  // Two calls because the endpoint has two modes - see visit-window.ts.
  const [upcoming, past] = await Promise.all([
    deps.wl.request(WL_PATHS.schedulePageList, { query: { uid: ref.uid } }),
    deps.wl.request(WL_PATHS.schedulePageList, {
      query: {
        uid: ref.uid,
        is_past: 1,
        dtu_start: wlDateTime(nowMs - LOOKBACK_MS),
        dtu_end: wlDateTime(nowMs + LOOKAHEAD_MS),
      },
    }),
  ]);
  const listed = new Map(
    [...parseVisitPointers(upcoming.body), ...parseVisitPointers(past.body)].map((v) => [
      v.kVisit,
      v,
    ]),
  );
  if (listed.size === 0) return null;

  // By uid, not by the listed keys: one client's visits, against a URL that could
  // otherwise carry hundreds of keys.
  const known = await deps.db.selectAll<{ k_visit: string }>(
    'attendance',
    `k_business=eq.${deps.kBusiness}&uid=eq.${ref.uid}&k_visit=not.is.null` +
      `&order=k_visit.asc&select=k_visit`,
  );
  for (const row of known) listed.delete(row.k_visit);

  const candidates = likeliestFirst([...listed.values()], ref, deps.signoff.timeZone, nowMs);
  for (const { kVisit } of candidates.slice(0, MAX_VISIT_READS)) {
    const response = await deps.wl.request(WL_PATHS.schedulePageElement, {
      query: { k_visit: kVisit },
    });
    const visit = parseVisitElement(response.body, deps.kBusiness);
    if (visit?.session.k_appointment === ref.kAppointment) return { kVisit, response };
  }
  return null;
}

/** The visit read fresh from WL: by its stored key, or found in WL when not stored. */
async function readVisit(
  deps: AppointmentEventDeps,
  ref: AppointmentRef,
  nowMs: number,
): Promise<VisitRead | NotStoredReason> {
  const stored = await deps.db.select<{ k_visit: string }>(
    'attendance',
    `k_business=eq.${deps.kBusiness}&k_period=eq.${ref.kAppointment}&uid=eq.${ref.uid}` +
      `&k_visit=not.is.null&select=k_visit&limit=1`,
  );
  const kVisit = stored[0]?.k_visit;
  if (kVisit !== undefined) {
    const response = await deps.wl.request(WL_PATHS.schedulePageElement, {
      query: { k_visit: kVisit },
    });
    return { kVisit, response };
  }

  // Both asked before any WL call: neither can end in a sign-off.
  if (!(await isEligibleMember(deps.db, deps.kBusiness, deps.signoff, ref.uid))) {
    return 'not-eligible-member';
  }
  const person = await deps.db.select<{ uid: string }>(
    'person',
    `uid=eq.${ref.uid}&select=uid&limit=1`,
  );
  if (person.length === 0) return 'student-not-stored';

  return (await findVisitInWl(deps, ref, nowMs)) ?? 'not-in-wl-list';
}

/**
 * Acts on one appointment delivery. Throws only on a WL or database failure;
 * the hourly sync then does the same work at its next run.
 */
export async function processAppointmentEvent(
  deps: AppointmentEventDeps,
  ref: AppointmentRef,
): Promise<AppointmentEventResult> {
  const now = deps.now ?? Date.now;
  const iso = (): string => new Date(now()).toISOString();

  const visit = await readVisit(deps, ref, now());
  if (typeof visit === 'string') return { kind: 'not-stored-yet', reason: visit };
  const { kVisit, response } = visit;

  // Fresh from WL, written by the hourly pass's own writer. No fetch count is
  // passed, so PRD 7.3's two-reads bookkeeping is the hourly pass's alone.
  await writeClientSession(deps.db, {
    kBusiness: deps.kBusiness,
    uid: ref.uid,
    kVisit,
    response,
    runId: `wl-webhook-${randomUUID()}`,
  });

  const idVisit = parseVisitElement(response.body, deps.kBusiness)?.session.id_visit ?? null;
  if (idVisit !== ID_VISIT_ATTENDED) return { kind: 'not-attended', idVisit };

  if (!(await isSignoffCandidate(deps.db, deps.kBusiness, deps.signoff, kVisit))) {
    return { kind: 'not-eligible' };
  }

  if (!(await deps.lock.acquire())) return { kind: 'lock-busy' };
  try {
    const signoff =
      deps.signoffForLinks === undefined ? deps.signoff : await deps.signoffForLinks();
    const result = await processLessonSignoff(
      deps.db,
      deps.smtp,
      signoff,
      deps.kBusiness,
      kVisit,
      iso(),
    );
    return { kind: 'signoff', result };
  } finally {
    await deps.lock.release();
  }
}

/** The real clients and lock, built from config the way the hourly passes build theirs. */
export function appointmentEventDepsFor(
  config: AppConfig,
  db: SupabaseClient,
): AppointmentEventDeps {
  return {
    db,
    wl: new WlClient(config.wl, { env: config.env, timeoutMs: config.runtime.httpTimeoutMs }),
    smtp: studioSmtpClient(config),
    signoff: config.signoff,
    kBusiness: config.wl.kBusiness,
    lock: signoffJobLock(db, config.wl.kBusiness),
    signoffForLinks: async () => (await withFormOptions(config)).signoff,
  };
}
