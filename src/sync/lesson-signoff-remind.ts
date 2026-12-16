import type { AppConfig, SignoffConfig } from '../config/schema.js';
import type { SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';
import { missingSignoffCheckSettings } from './lesson-signoff-check.js';
import {
  buildPrefillUrl,
  chooseRecipient,
  formatLessonDate,
  formatLessonTime,
  localDate,
  missingSignoffSettings,
  noLongerAttended,
  parentMapping,
  signoffEmail,
  type SignoffFields,
} from './lesson-signoff.js';

/**
 * Lesson sign-off, phase 2: reminders until a lesson is signed, and one list of
 * what is still unsigned the day before month end.
 *
 * THE SCHEDULE (agreed with the user 25 Nov 2026). The same link is sent again
 * +3 days and +7 days after the first email, and 3 days before the lesson's
 * month end (the deadline). The day before month end the admin gets one list of
 * everything that month still unsigned.
 *
 * STEPS TOO CLOSE TOGETHER ARE DROPPED. A lesson emailed on the 26th would get
 * "3 days before month end" the next morning and "+3 days" a day later - two
 * reminders inside two days. A step closer than REMINDER_MIN_GAP_MS to the one
 * before it (or to the first email) is dropped.
 *
 * OVERDUE STEPS ARE SENT AS ONE. If the sync stops for a week, the next run sends
 * one reminder and counts every step that fell due, rather than a burst.
 *
 * NEVER WITHOUT DETECTION. Reminders need to know what is signed, so this pass
 * runs only when the Jotform API is configured too; and a lesson with a submission
 * not yet checked waits for the check rather than being reminded.
 *
 * STUDIO TIME. Every date here is the studio's wall clock (SIGNOFF_TIMEZONE), not
 * the runner's UTC one: "month end" is the studio's month end.
 */

const DAY_MS = 86_400_000;
/** Month-end steps fall at 09:00 studio time, not at midnight. */
const SEND_HOUR = 9;
/** Two reminders are never closer than this. */
export const REMINDER_MIN_GAP_MS = 2 * DAY_MS;
/** The most steps a lesson can have: +3 days, +7 days, month end - 3. */
export const MAX_REMINDERS = 3;

/** Both phase 1's settings and the Jotform API's: no reminders without detection. */
export function missingSignoffRemindSettings(
  config: Pick<AppConfig, 'signoff' | 'smtp'>,
): string[] {
  return [...new Set([...missingSignoffSettings(config), ...missingSignoffCheckSettings(config)])];
}

/**
 * An instant as the studio's wall clock, encoded as a UTC epoch (so ordinary
 * Date.UTC arithmetic works on it). Not an instant - only compare it with others
 * made the same way.
 */
export function wallClockMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? Number.NaN);
  return Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
}

/** Wall-clock ms of the last day of a month (1-based), at midnight. */
function lastDayOfMonth(year: number, month: number): number {
  return Date.UTC(year, month, 0);
}

/**
 * When a lesson's reminders fall due, as wall-clock ms, in order.
 *
 * @param sentWall  the first email, as studio wall clock
 * @param year      the lesson's year
 * @param month     the lesson's month, 1-12
 */
export function reminderSchedule(sentWall: number, year: number, month: number): number[] {
  const monthEndStep = lastDayOfMonth(year, month) - 3 * DAY_MS + SEND_HOUR * 3_600_000;
  const steps = [sentWall + 3 * DAY_MS, sentWall + 7 * DAY_MS, monthEndStep]
    .filter((t) => t > sentWall)
    .sort((a, b) => a - b);
  const kept: number[] = [];
  for (const t of steps) {
    const previous = kept.length === 0 ? sentWall : (kept[kept.length - 1] as number);
    if (t - previous >= REMINDER_MIN_GAP_MS) kept.push(t);
  }
  return kept;
}

/** How many of a lesson's reminder steps are due at `nowMs`, and how many it has in all. */
export function remindersDue(
  row: { readonly sent_at: string; readonly dtl_start_local: string },
  timeZone: string,
  nowMs: number,
): { due: number; total: number } {
  const date = localDate(row.dtl_start_local);
  if (date === null) return { due: 0, total: 0 };
  const [year, month] = date.split('-').map(Number) as [number, number];
  const schedule = reminderSchedule(wallClockMs(Date.parse(row.sent_at), timeZone), year, month);
  const now = wallClockMs(nowMs, timeZone);
  return { due: schedule.filter((t) => t <= now).length, total: schedule.length };
}

/** `YYYY-MM-01` of a wall-clock month. */
function monthKey(year: number, month: number): string {
  return `${String(year)}-${String(month).padStart(2, '0')}-01`;
}

/**
 * The months whose unsigned list is due: the current one from 09:00 on the day
 * before its last day, and always the previous one (so a list missed while the
 * sync was down still goes out). Never a month before SIGNOFF_START_DATE's.
 * The caller skips months already reported.
 */
export function reportMonthsDue(nowWall: number, startDate: string): string[] {
  const d = new Date(nowWall);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const previous = month === 1 ? monthKey(year - 1, 12) : monthKey(year, month - 1);
  const due = [previous];
  const currentDueAt = lastDayOfMonth(year, month) - DAY_MS + SEND_HOUR * 3_600_000;
  if (nowWall >= currentDueAt) due.push(monthKey(year, month));
  const first = `${startDate.slice(0, 7)}-01`;
  return due.filter((m) => m >= first);
}

/** `2026-11-01` -> `2026-12-01`. */
export function nextMonthKey(key: string): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return m === 12 ? monthKey(y + 1, 1) : monthKey(y, m + 1);
}

/**
 * The months the report sheet keeps current (task 040): the studio's current month
 * and the one before it, which still changes while late signatures arrive. Oldest
 * first. Never a month before SIGNOFF_START_DATE's.
 */
export function sheetMonths(nowWall: number, startDate: string): string[] {
  const d = new Date(nowWall);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const previous = month === 1 ? monthKey(year - 1, 12) : monthKey(year, month - 1);
  const first = `${startDate.slice(0, 7)}-01`;
  return [previous, monthKey(year, month)].filter((m) => m >= first);
}

/** `2026-11-01` -> "November 2026". */
export function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

// ---------------------------------------------------------------------------
// Reminders, one lesson at a time
// ---------------------------------------------------------------------------

export interface ReminderRow {
  readonly id: string;
  readonly k_visit: string;
  readonly uid: string | null;
  readonly status: 'pending' | 'sent' | 'skipped' | 'signed';
  readonly sent_at: string | null;
  readonly reminder_count: number;
  readonly dtl_start_local: string;
  readonly student_name: string | null;
  readonly teacher_name: string | null;
  readonly course_code: string;
  readonly fi_title: string | null;
  /**
   * The address the form actually went to, when an admin overrode it (0087).
   * Null - the ordinary case - means "the mapped parent", resolved fresh.
   */
  readonly sent_to: string | null;
}

const REMINDER_COLUMNS =
  'id,k_visit,uid,status,sent_at,reminder_count,dtl_start_local,student_name,teacher_name,course_code,fi_title,sent_to';

type DueRow = { id: string; sent_at: string; dtl_start_local: string; reminder_count: number };

/** The lessons with a reminder due now - the queue seed. */
export async function remindersDueNow(
  db: SupabaseClient,
  kBusiness: string,
  timeZone: string,
  nowMs: number,
): Promise<string[]> {
  const rows = await db.selectAll<DueRow>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&status=eq.sent&sent_at=not.is.null` +
      `&reminder_count=lt.${String(MAX_REMINDERS)}` +
      `&select=id,sent_at,dtl_start_local,reminder_count&order=id.asc`,
  );
  return rows
    .filter((r) => remindersDue(r, timeZone, nowMs).due > r.reminder_count)
    .map((r) => r.id);
}

export type ReminderResult =
  | { readonly kind: 'sent'; readonly step: number }
  | { readonly kind: 'not-needed' }
  /** WL no longer marks the lesson attended: no reminder, and the count is kept. */
  | { readonly kind: 'not-attended' }
  | { readonly kind: 'wait-for-check' }
  /**
   * Nobody the form may be sent to: unmapped, or a relationship that cannot
   * sign. No reminder, and the count is KEPT - mapping the parent in the portal
   * resumes the ladder where it stopped rather than restarting it.
   */
  | { readonly kind: 'no-parent' }
  /**
   * SIGNOFF_PAUSE_REMINDERS is on. No reminder, and the count is KEPT: the flag
   * pauses the ladder rather than spending a step of it, so turning the flag off
   * resumes where it stopped.
   */
  | { readonly kind: 'paused' }
  | { readonly kind: 'send-failed'; readonly detail: string };

/** The form fields of a sent lesson, or null if any is missing. */
export function fieldsOf(row: ReminderRow): SignoffFields | null {
  const lessonDate = formatLessonDate(row.dtl_start_local);
  if (
    row.student_name === null ||
    row.teacher_name === null ||
    row.fi_title === null ||
    lessonDate === null
  ) {
    return null;
  }
  return {
    studentName: row.student_name,
    lessonDate,
    teacherName: row.teacher_name,
    courseCode: row.course_code,
    fiTitle: row.fi_title,
    lessonStartLocal: row.dtl_start_local,
    lessonId: row.id,
  };
}

/** Sends one lesson's due reminder, with the SAME link (same lessonId) as the first email. */
export async function processReminder(
  db: SupabaseClient,
  smtp: SmtpClient,
  signoff: SignoffConfig,
  lessonId: string,
  nowMs: number,
): Promise<ReminderResult> {
  // THE SECOND GUARD, AND NOT A REDUNDANT ONE. The pass refuses first and more
  // cheaply, so nothing reaches here while the flag is on by the route that
  // exists today. This one is for every route that does not exist yet: a
  // one-off script, an endpoint, a retry written in a hurry at 2am. Two guards
  // is duplication; two guards for the rule whose failure emails a child's
  // parent is the same trade chooseRecipient already makes for NEVER_A_SIGNER.
  if (signoff.pauseReminders) return { kind: 'paused' };
  const rows = await db.select<ReminderRow>(
    'lesson_signoff',
    `id=eq.${lessonId}&select=${REMINDER_COLUMNS}&limit=1`,
  );
  const row = rows[0];
  if (row === undefined || row.status !== 'sent' || row.sent_at === null) {
    return { kind: 'not-needed' };
  }
  const { due, total } = remindersDue(
    { sent_at: row.sent_at, dtl_start_local: row.dtl_start_local },
    signoff.timeZone,
    nowMs,
  );
  if (due <= row.reminder_count) return { kind: 'not-needed' };

  // NOT FOR A LESSON THAT NO LONGER COUNTS (1 Dec 2026). WL's status went back
  // from Attended after the form was emailed: chasing the signature would ask the
  // admin to sign off a lesson that did not happen. reminder_count is NOT moved,
  // so if the lesson is marked attended again the due reminder goes out then.
  if ((await noLongerAttended(db, [row.k_visit])).has(row.k_visit)) {
    return { kind: 'not-attended' };
  }

  // A submission for this lesson is waiting to be checked: it may be the
  // signature. Reminding now would ask a parent who has already signed.
  const unchecked = await db.select<{ submission_id: string }>(
    'jotform_submission',
    `lesson_id_received=eq.${lessonId}&outcome=is.null&select=submission_id&limit=1`,
  );
  if (unchecked.length > 0) return { kind: 'wait-for-check' };

  const fields = fieldsOf(row);
  if (fields === null) return { kind: 'not-needed' };

  // WHERE A REMINDER GOES.
  //
  // Normally re-resolved on EVERY reminder rather than trusted from the original
  // send. A mapping can be corrected after the first email went out - that is
  // exactly what an admin does on noticing a form went to the wrong household -
  // and the reminder must follow the correction, not repeat the mistake three
  // more times.
  //
  // UNLESS THE SEND WAS OVERRIDDEN (task 045). `sent_to` is set only when an
  // admin deliberately pointed one send at an address of their own, and no
  // mapping correction applies to a choice a human made on purpose. Without
  // this, the form would go to the chosen address and the +3-day reminder would
  // go to the real parent - chasing a signature for a form they never received,
  // which is worse than the problem the override solves. The mapping is not
  // consulted at all here: whoever received the form is who is being chased.
  let to: string;
  // The greeting comes with the address, from the same mapping read. An
  // overridden send has no mapping read at all, so its reminder opens "Hello," -
  // correct, since the recipient is a tester and not the parent.
  let firstName: string | null = null;
  if (row.sent_to !== null) {
    to = row.sent_to;
  } else {
    const recipient = chooseRecipient(row.uid === null ? null : await parentMapping(db, row.uid));
    if ('skip' in recipient) return { kind: 'no-parent' };
    to = recipient.email;
    firstName = recipient.firstName;
  }

  const first = signoffEmail({
    ...fields,
    lessonTime: formatLessonTime(row.dtl_start_local) ?? '',
    kVisit: row.k_visit,
    url: buildPrefillUrl(signoff, fields),
    firstName,
    prefix: 'REMINDER - this lesson is still waiting for a signature.',
  });
  const result = await smtp.send({
    to,
    subject: `Reminder ${String(due)} of ${String(total)}: ${first.subject}`,
    text: first.text,
    html: first.html,
  });
  if (!result.ok) return { kind: 'send-failed', detail: result.detail ?? 'unknown error' };

  // Counts every step now due, so overdue steps are not sent one after another.
  await db.update(
    'lesson_signoff',
    { reminder_count: due, last_reminded_at: new Date(nowMs).toISOString() },
    `id=eq.${lessonId}&status=eq.sent&reminder_count=eq.${String(row.reminder_count)}`,
  );
  return { kind: 'sent', step: due };
}

// ---------------------------------------------------------------------------
// The month-end list
// ---------------------------------------------------------------------------

export const SKIP_TEXT: Readonly<Record<string, string>> = {
  'no-fi': 'no FI group in WellnessLiving',
  'multiple-fi': 'two FI groups in WellnessLiving',
  'missing-detail': 'student or teacher name missing',
  'no-parent': 'no parent mapped in the portal - map one to release this lesson',
};

export interface ReportLesson extends ReminderRow {
  readonly skip_reason: string | null;
  /**
   * When an admin released this lesson (task 044). NULL on a pending row, WITH
   * the gate on, is what "awaiting approval" is - there is no status value for
   * it, deliberately (0086), so the report derives the label from this pair.
   */
  readonly approved_at: string | null;
  readonly signed_at: string | null;
  readonly drive_file_id: string | null;
  readonly drive_folder_id: string | null;
  /**
   * Sent or signed, but WL no longer marks the lesson attended (its status went
   * back after the form was emailed). Shown, never acted on: the studio decides.
   * Set by readMonth; absent reads as false.
   */
  readonly no_longer_attended?: boolean;
}

/**
 * Waiting for an admin to release it (task 044): pending, nobody has approved
 * it, and the gate is on.
 *
 * `requireApproval` IS NOT OPTIONAL AND CANNOT BE DERIVED FROM THE ROW. With the
 * gate OFF, a pending row with no approval is what it has always been - a send
 * that failed and is retried every hour. Reading those as "awaiting approval"
 * would tell the studio to go and press a button on a screen that is not holding
 * anything, which is worse than not reporting the status at all.
 */
export const isAwaitingApproval = (l: ReportLesson, requireApproval: boolean): boolean =>
  requireApproval &&
  l.status === 'pending' &&
  l.approved_at === null &&
  l.no_longer_attended !== true;

/**
 * An unsigned lesson still waiting for its signature - not one WL has since
 * un-attended, and not one still waiting for an admin.
 *
 * THE SECOND EXCLUSION IS WHY THIS TAKES THE FLAG. A lesson held behind the gate
 * has not been emailed to anybody, so counting it as "still unsigned" puts it
 * under a heading that asks the studio to chase a parent who has never been
 * written to. It also double-counts it against its own new line.
 */
const isUnsigned = (l: ReportLesson, requireApproval: boolean): boolean =>
  (l.status === 'pending' || l.status === 'sent') &&
  l.no_longer_attended !== true &&
  !isAwaitingApproval(l, requireApproval);

/** Sent or signed, and WL no longer says attended. */
const isNoLongerAttended = (l: ReportLesson): boolean => l.no_longer_attended === true;

/** A Jotform submission that did not sign a lesson - listed in the report. */
export interface UnmatchedSubmission {
  readonly submission_id: string;
  readonly outcome: string;
  readonly detail: string | null;
}

/**
 * One month of the report: every lesson by its LOCAL date, and the submissions
 * that did not sign one. The email and the report sheet (task 040) both read it
 * here, so they can never disagree about what a month holds.
 */
export async function readMonth(
  db: SupabaseClient,
  kBusiness: string,
  month: string,
): Promise<{ lessons: ReportLesson[]; unmatched: UnmatchedSubmission[] }> {
  const next = nextMonthKey(month);
  const stored = await db.selectAll<ReportLesson>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}` +
      `&dtl_start_local=gte.${month}T00:00:00&dtl_start_local=lt.${next}T00:00:00` +
      `&select=${REMINDER_COLUMNS},skip_reason,approved_at,signed_at,drive_file_id,drive_folder_id` +
      `&order=dtl_start_local.asc,id.asc`,
  );
  // Only a form that went out can be at odds with WL's attendance.
  const flagged = await noLongerAttended(
    db,
    stored.filter((l) => l.status === 'sent' || l.status === 'signed').map((l) => l.k_visit),
  );
  const lessons = stored.map((l) =>
    flagged.has(l.k_visit) ? { ...l, no_longer_attended: true } : l,
  );
  const unmatched = await db.selectAll<UnmatchedSubmission>(
    'jotform_submission',
    `k_business=eq.${kBusiness}&outcome=in.(mismatch,unknown-lesson,no-signature)` +
      `&first_seen_at=gte.${month}&first_seen_at=lt.${next}` +
      `&select=submission_id,outcome,detail&order=submission_id.asc`,
  );
  return { lessons, unmatched };
}

/**
 * The SHORT month-end email (task 040): counts and the link to the month's tab in
 * the report sheet, which holds the detail and stays current every hour.
 */
export function monthReportLinkEmail(
  signoff: Pick<SignoffConfig, 'requireApproval'>,
  month: string,
  lessons: readonly ReportLesson[],
  unmatched: readonly UnmatchedSubmission[],
  link: string,
): { subject: string; text: string; unsigned: number; skipped: number; awaiting: number } {
  const label = monthLabel(month);
  const gate = signoff.requireApproval;
  const unsigned = lessons.filter((l) => isUnsigned(l, gate)).length;
  const awaiting = lessons.filter((l) => isAwaitingApproval(l, gate)).length;
  const skipped = lessons.filter((l) => l.status === 'skipped').length;
  const signed = lessons.filter((l) => l.status === 'signed').length;
  const notAttended = lessons.filter(isNoLongerAttended).length;
  const text = [
    `Lesson sign-offs for ${label}. Every lesson must be signed by month end.`,
    '',
    `Signed: ${String(signed)}`,
    `Still unsigned: ${String(unsigned)}`,
    // ALWAYS SHOWN WHILE THE GATE IS ON, even at zero. Approval on every lesson
    // means a backlog is otherwise ABSENT from this email rather than visibly
    // piling up - and "0 awaiting" is the sentence that tells the studio the
    // queue is clear, which is the thing they would otherwise have to go and
    // check.
    ...(gate ? [`Awaiting your approval - nothing sent yet: ${String(awaiting)}`] : []),
    `Not sent - fix in WellnessLiving: ${String(skipped)}`,
    ...(notAttended > 0
      ? [`Form sent, but no longer attended in WellnessLiving - check: ${String(notAttended)}`]
      : []),
    ...(unmatched.length > 0
      ? [`Submissions that did not sign a lesson: ${String(unmatched.length)}`]
      : []),
    '',
    'Every lesson, with its status, form link and signed PDF, is in the sheet below.',
    'It is updated every hour, so it stays current after this email:',
    link,
    '',
    'Sent automatically by the lesson sign-off sync.',
  ].join('\n');
  return {
    // The subject names the approval backlog FIRST when there is one: it is the
    // only figure in this email that somebody has to act on today, and the
    // subject line is the part that gets read on a phone.
    subject:
      awaiting > 0
        ? `Lesson sign-offs - ${label}: ${String(awaiting)} awaiting approval, ${String(unsigned)} unsigned`
        : `Unsigned lessons - ${label}: ${String(unsigned)} unsigned, ${String(skipped)} not sent`,
    text,
    unsigned,
    skipped,
    awaiting,
  };
}

/** The unsigned-list email for one month - the full list, used when there is no sheet link. Pure. */
export function monthReportEmail(
  signoff: Pick<SignoffConfig, 'formHost' | 'formId' | 'requireApproval'>,
  month: string,
  lessons: readonly ReportLesson[],
  unmatched: readonly UnmatchedSubmission[],
): { subject: string; text: string; unsigned: number; skipped: number; awaiting: number } {
  const label = monthLabel(month);
  const when = (r: ReminderRow): string =>
    `${formatLessonDate(r.dtl_start_local) ?? r.dtl_start_local}, ${formatLessonTime(r.dtl_start_local) ?? ''}`;
  const gate = signoff.requireApproval;
  const unsigned = lessons.filter((l) => isUnsigned(l, gate));
  const awaiting = lessons.filter((l) => isAwaitingApproval(l, gate));
  const skipped = lessons.filter((l) => l.status === 'skipped');
  const notAttended = lessons.filter(isNoLongerAttended);

  const lines = [`Lesson sign-offs for ${label}. Every lesson must be signed by month end.`, ''];
  // FIRST, when the gate is on: nothing on this list has been emailed to anybody
  // yet, so it is the only section the studio can unblock today.
  if (gate) {
    lines.push(`Awaiting your approval - nothing sent yet (${String(awaiting.length)}):`);
    if (awaiting.length === 0) lines.push('- none');
    for (const l of awaiting) {
      lines.push(
        `- ${when(l)} - ${l.student_name ?? '?'} - ${l.teacher_name ?? '?'} - ${l.fi_title ?? '?'}`,
      );
    }
    lines.push('', 'Release them in the portal: Admin \u2192 Approvals.', '');
  }
  lines.push(`Still unsigned (${String(unsigned.length)}):`);
  if (unsigned.length === 0) lines.push('- none');
  for (const l of unsigned) {
    lines.push(
      `- ${when(l)} - ${l.student_name ?? '?'} - ${l.teacher_name ?? '?'} - ${l.fi_title ?? '?'}`,
    );
    const fields = fieldsOf(l);
    if (fields !== null) lines.push(`  ${buildPrefillUrl(signoff, fields)}`);
  }
  lines.push('', `Not sent - fix in WellnessLiving (${String(skipped.length)}):`);
  if (skipped.length === 0) lines.push('- none');
  for (const l of skipped) {
    const reason = SKIP_TEXT[l.skip_reason ?? ''] ?? l.skip_reason ?? 'unknown';
    lines.push(`- ${when(l)} - ${l.student_name ?? '?'} - ${reason}`);
  }
  if (notAttended.length > 0) {
    lines.push(
      '',
      `Form sent, but no longer attended in WellnessLiving - check (${String(notAttended.length)}):`,
    );
    for (const l of notAttended) {
      lines.push(
        `- ${when(l)} - ${l.student_name ?? '?'} - ${l.teacher_name ?? '?'} - ` +
          (l.status === 'signed' ? 'signed' : 'not signed, reminders stopped'),
      );
    }
  }
  if (unmatched.length > 0) {
    lines.push('', `Submissions that did not sign a lesson (${String(unmatched.length)}):`);
    for (const u of unmatched) {
      lines.push(
        `- Jotform submission ${u.submission_id}: ${u.outcome}${u.detail === null ? '' : ` - ${u.detail}`}`,
      );
    }
  }
  lines.push('', 'Sent automatically by the lesson sign-off sync.');
  return {
    subject:
      awaiting.length > 0
        ? `Lesson sign-offs - ${label}: ${String(awaiting.length)} awaiting approval, ${String(unsigned.length)} unsigned`
        : `Unsigned lessons - ${label}: ${String(unsigned.length)} unsigned, ${String(skipped.length)} not sent`,
    text: lines.join('\n'),
    unsigned: unsigned.length,
    skipped: skipped.length,
    awaiting: awaiting.length,
  };
}

/**
 * Sends each due month's report once. A month is recorded in
 * lesson_signoff_report only after its email went out, so a failed send is
 * retried next hour. Returns the months sent and the months that failed.
 *
 * WITH A SHEET LINK for the month (task 040), the email is short: counts and the
 * link. WITHOUT one - the sheet is not configured, or could not be written this
 * run - it is the full text list, so the report never goes missing.
 */
export async function sendDueMonthReports(
  db: SupabaseClient,
  smtp: SmtpClient,
  signoff: SignoffConfig,
  kBusiness: string,
  nowMs: number,
  sheetLink: (month: string) => string | null = () => null,
): Promise<{ sent: string[]; failed: string[] }> {
  const out = { sent: [] as string[], failed: [] as string[] };
  if (signoff.startDate === null) return out;
  for (const month of reportMonthsDue(wallClockMs(nowMs, signoff.timeZone), signoff.startDate)) {
    const done = await db.select<{ month: string }>(
      'lesson_signoff_report',
      `k_business=eq.${kBusiness}&month=eq.${month}&select=month&limit=1`,
    );
    if (done.length > 0) continue;

    const { lessons, unmatched } = await readMonth(db, kBusiness, month);
    const link = sheetLink(month);
    const mail =
      link === null
        ? monthReportEmail(signoff, month, lessons, unmatched)
        : monthReportLinkEmail(signoff, month, lessons, unmatched, link);
    const result = await smtp.send({
      to: signoff.to ?? '',
      subject: mail.subject,
      text: mail.text,
    });
    if (!result.ok) {
      out.failed.push(month);
      continue;
    }
    await db.upsert(
      'lesson_signoff_report',
      [
        {
          k_business: kBusiness,
          month,
          sent_at: new Date(nowMs).toISOString(),
          unsigned_count: mail.unsigned,
          skipped_count: mail.skipped,
        },
      ],
      { onConflict: 'k_business,month' },
    );
    out.sent.push(month);
  }
  return out;
}
