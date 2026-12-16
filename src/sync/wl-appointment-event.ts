import { randomUUID } from 'node:crypto';
import type { AppConfig, SignoffConfig } from '../config/schema.js';
import { studioSmtpClient, type SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';
import { WlClient } from '../wl/client.js';
import { WL_PATHS } from '../wl/endpoint.js';
import { parseVisitElement, writeClientSession } from './client-sessions.js';
import { acquireJobLock, releaseJobLock } from './job-state.js';
import { withFormOptions } from './lesson-signoff-options.js';
import {
  ID_VISIT_ATTENDED,
  isSignoffCandidate,
  processLessonSignoff,
  type SignoffResult,
} from './lesson-signoff.js';

/**
 * WellnessLiving webhook, STAGE 2 (task 041): an appointment event -> the visit
 * re-read -> the sign-off email, seconds after the lesson is marked attended
 * instead of at the next hourly pass. The route (api/wellnessliving-webhook.ts)
 * has already verified the signature and answered 200; this runs after.
 *
 * THE DELIVERY IS A TRIGGER, NEVER THE TRUTH. WL retries for up to three days,
 * and the first real deliveries arrived on 30 Nov carrying events generated on
 * 27 Nov. Trusting a body's status would let an old "attended" overwrite a newer
 * "cancelled". So the body supplies two ids and nothing else, and the visit is
 * read fresh from WL (`/v1/schedule/page/element`) - the same call, and the same
 * writer (writeClientSession), the hourly client-session pass uses. The database
 * ends up with exactly what the hourly sync would write, only sooner.
 *
 * WHICH VISIT (measured 30 Nov 2026). Deliveries carry `k_appointment` and the
 * client's `uid`, not a `k_visit`. For an appointment, `session.k_period` IS the
 * `k_appointment`, so the stored attendance row - and its `k_visit` - is found
 * by those two. An appointment booked AND attended between two syncs is not
 * stored yet; that one is left to the hourly sync, which stores and sends it.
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

export interface AppointmentRef {
  readonly kAppointment: string;
  readonly uid: string;
}

/**
 * The two ids a delivery is acted on by, or null. Only the ids are read: every
 * other field in the body is out of date by the time a retry arrives.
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
  return { kAppointment, uid };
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

export type AppointmentEventResult =
  /** No attendance row for this appointment yet: the hourly sync stores and sends it. */
  | { readonly kind: 'not-stored-yet' }
  /** Re-read from WL, and WL does not say attended (or the payload was unreadable). */
  | { readonly kind: 'not-attended'; readonly idVisit: string | null }
  /** Attended, but not a sign-off lesson: not SDC, an excluded class, too old, or done. */
  | { readonly kind: 'not-eligible' }
  /** The hourly sign-off pass holds the job: it will send this lesson itself. */
  | { readonly kind: 'lock-busy' }
  /** processLessonSignoff ran: sent, skipped (no FI), already done, or send failed. */
  | { readonly kind: 'signoff'; readonly result: SignoffResult };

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

  const stored = await deps.db.select<{ k_visit: string }>(
    'attendance',
    `k_business=eq.${deps.kBusiness}&k_period=eq.${ref.kAppointment}&uid=eq.${ref.uid}` +
      `&k_visit=not.is.null&select=k_visit&limit=1`,
  );
  const kVisit = stored[0]?.k_visit;
  if (kVisit === undefined) return { kind: 'not-stored-yet' };

  // Fresh from WL, written by the hourly pass's own writer. No fetch count is
  // passed, so PRD 7.3's two-reads bookkeeping is the hourly pass's alone.
  const response = await deps.wl.request(WL_PATHS.schedulePageElement, {
    query: { k_visit: kVisit },
  });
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
