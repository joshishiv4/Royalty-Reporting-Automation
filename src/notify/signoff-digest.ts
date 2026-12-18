/**
 * The end-of-day sign-off digest (task 049): one email saying what happened to
 * each of today's lessons, and what did not.
 *
 * WHY THIS EXISTS. On 18 Dec 2026 the database held 259 `pending` lessons that
 * had never been emailed, and the last genuine send to a mapped parent was
 * fifteen days earlier. Every existing channel stayed quiet, correctly: the
 * watchdog reports jobs overdue against their cadence and the parked backlog,
 * and the dead-letter digest reports failures whose retries are spent. Neither
 * asks the question a studio admin actually has - "did every parent who should
 * have got a form today get one?" - so nobody was told for fifteen days.
 *
 * A REPORT, NOT AN ALARM, AND THEREFORE ITS OWN CHANNEL. alerts.yml is built on
 * the rule that it mails ONLY when something is wrong, because a channel that
 * mails on healthy days stops being read. That rule is right and this is not an
 * exception to it: a daily digest is a different KIND of message, and mixing the
 * two would teach the reader to skim both. Hence SIGNOFF_DIGEST_TO, separate
 * from the alert recipient and unset by default.
 *
 * "NOT SENT" AND "SEND FAILED" ARE NOT THE SAME THING, and separating them is
 * the whole point. A failed send returns `send-failed` and leaves the row
 * `pending` with `sent_at` null (lesson-signoff.ts), so on the lesson row alone
 * a bounced email is indistinguishable from one never attempted. The queue knows
 * the difference - it requeued the item with a reason - so the reader joins it
 * in and this module reports three distinct states where the row has one.
 *
 * NO SIDS, STATUS CODES OR TRACE IDS IN THE BODY, following failure-digest.ts:
 * they mean nothing to somebody reading their inbox, and they live on the queue
 * row for whoever opens the database.
 *
 * IT NEVER CLAIMS DELIVERY. `sent_at` records that the SMTP server accepted the
 * message. A mail in a spam folder and one read on arrival are identical here,
 * because nothing in this system tracks bounces. The wording says "sent", never
 * "received", and the footer says so outright - a digest that implies delivery
 * is worse than no digest, because it answers the question wrongly rather than
 * leaving it open.
 */

/** One lesson's queue state, or null when the queue has no row for it. */
export interface DigestQueueState {
  readonly state: string;
  readonly attempt_count: number;
}

/** One sign-off row, with whatever the queue knows about it. */
export interface DigestLesson {
  readonly student_name: string | null;
  readonly dtl_start_local: string;
  readonly fi_title: string | null;
  readonly status: string;
  readonly skip_reason: string | null;
  readonly sent_at: string | null;
  readonly reminder_count: number;
  /** Null while an admin has not released it. See `requireApproval`. */
  readonly approved_at: string | null;
  readonly queue: DigestQueueState | null;
}

/**
 * What the day's attendance looked like, as two honest numbers.
 *
 * `received` is attendance rows WellnessLiving sent for the day, whether or not
 * a sign-off followed. `withoutRow` splits into students outside the eligible
 * group - no sign-off is expected and none is a fault - and eligible students
 * whose lesson produced no row at all, which is the real blind spot: a lesson
 * the sync dropped creates nothing, so a digest built from lesson_signoff alone
 * would omit exactly the failure worth catching.
 *
 * `received: null` means the figure could not be read. It is then reported as
 * not available rather than silently replaced by the number of sign-off rows,
 * which would be a lie that looks like a fact.
 */
export interface DigestAttendance {
  readonly received: number | null;
  readonly ineligible: number;
  readonly eligibleWithoutRow: readonly string[];
}

export interface DigestDay {
  /** `YYYY-MM-DD`, the studio's local day. */
  readonly day: string;
  readonly attendance: DigestAttendance;
  readonly lessons: readonly DigestLesson[];
  /**
   * Whether the admin approval gate is on (`SIGNOFF_REQUIRE_APPROVAL`).
   *
   * IT CHANGES WHAT A `pending` ROW MEANS, which is why the digest has to be
   * told. With the gate ON, a pending row with no `approved_at` is waiting for a
   * human in the portal and nothing is wrong. With it OFF, the same row means
   * nothing tried to send it. Reported the wrong way round, an admin either
   * hunts a fault that does not exist or never learns the queue needs working.
   */
  readonly requireApproval: boolean;
}

export interface SignoffDigest {
  /** False when there is nothing worth mailing. */
  readonly send: boolean;
  readonly subject: string;
  readonly text: string;
  readonly counts: DigestCounts;
}

export interface DigestCounts {
  readonly signed: number;
  readonly awaitingSignature: number;
  readonly held: number;
  /** Attempted and failed - the queue gave up. */
  readonly failed: number;
  /** Attempted, failed, and the queue will try again. */
  readonly retrying: number;
  /** Never attempted: no queue row, no send. */
  readonly notSent: number;
  /** Held by the admin approval gate, waiting for a human in the portal. */
  readonly awaitingApproval: number;
  readonly eligibleWithoutRow: number;
}

/**
 * What became of one lesson.
 *
 * THE FOUR WAYS A FORM DOES NOT REACH A PARENT are deliberately distinct
 * outcomes rather than one "not sent" bucket, because they need four different
 * responses: `awaiting-approval` needs an admin in the portal, `failed` needs
 * an engineer, `retrying` needs patience, and `not-sent` means nothing has
 * tried at all - which on a day when the sync is switched off is every lesson.
 *
 * `awaiting-approval` WAS THE FIRST VERSION'S BUG. Every pending row read as
 * "nothing has tried to send this, the sync is probably not running", and on 18
 * Dec 2026 all 259 of them were in fact approved-gate holds waiting for a human
 * in the portal - a working system reported as a broken one. The gate is the
 * commonest reason a form has not gone out, so it is the one that must not be
 * guessed.
 */
export type LessonOutcome =
  | 'signed'
  | 'awaiting-signature'
  | 'held'
  | 'awaiting-approval'
  | 'failed'
  | 'retrying'
  | 'not-sent';

/**
 * A queue row in `dead` has spent its retry ladder: it will not be tried again
 * without a human. Any other state with at least one attempt behind it is still
 * on the ladder.
 *
 * THE GATE IS ASKED BEFORE THE QUEUE, because a lesson can be both queued and
 * unapproved: `processLessonSignoff` returns `awaiting-approval` from inside the
 * queue item (lesson-signoff.ts), so the item completes successfully without
 * sending anything. Reading the queue first would call that a clean send.
 */
export function outcomeOf(lesson: DigestLesson, requireApproval: boolean): LessonOutcome {
  if (lesson.status === 'signed') return 'signed';
  if (lesson.status === 'skipped') return 'held';
  if (lesson.status === 'sent') return 'awaiting-signature';
  // status is 'pending' from here: the row alone says nothing about why.
  if (requireApproval && lesson.approved_at === null) return 'awaiting-approval';
  if (lesson.queue === null) return 'not-sent';
  if (lesson.queue.state === 'dead') return 'failed';
  if (lesson.queue.attempt_count > 0) return 'retrying';
  return 'not-sent';
}

/** Plain-English names for the reasons a lesson is held. */
const HOLD_REASONS: Record<string, string> = {
  'no-parent': 'no parent is mapped to the student',
  'multiple-fi': 'the student is in more than one FI group',
  'no-fi': 'the student is in no FI group',
  'missing-detail': 'the lesson is missing a detail the form needs',
};

function holdLabel(reason: string | null): string {
  return reason === null ? 'reason not recorded' : (HOLD_REASONS[reason] ?? reason);
}

/** "4:30 PM" from a local timestamp, for a line a human reads. */
function timeOf(dtlLocal: string): string {
  const m = /T(\d{2}):(\d{2})/.exec(dtlLocal);
  if (m === null) return dtlLocal;
  const hour = Number(m[1]);
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(hour12)}:${m[2]} ${hour < 12 ? 'AM' : 'PM'}`;
}

function lessonLine(lesson: DigestLesson): string {
  const who = lesson.student_name ?? 'name not recorded';
  const fi = lesson.fi_title === null ? '' : ` (${lesson.fi_title})`;
  return `  - ${who}${fi}, ${timeOf(lesson.dtl_start_local)}`;
}

/** Groups held lessons by reason, so the email reads once per reason. */
function heldSection(held: readonly DigestLesson[]): string[] {
  if (held.length === 0) return [];
  const byReason = new Map<string, DigestLesson[]>();
  for (const lesson of held) {
    const key = holdLabel(lesson.skip_reason);
    const list = byReason.get(key);
    if (list === undefined) byReason.set(key, [lesson]);
    else list.push(lesson);
  }
  const lines = [`HELD - no form was sent (${String(held.length)})`, ''];
  for (const [reason, list] of byReason) {
    lines.push(`${reason} - ${String(list.length)}:`);
    for (const lesson of list) lines.push(lessonLine(lesson));
    lines.push('');
  }
  return lines;
}

/**
 * Builds the day's digest.
 *
 * WHEN IT SENDS. Every day there was something to report - which includes a
 * clean day with lessons on it, because "all 23 forms went out" is the answer
 * the reader opens this for. A day with no lessons at all and nothing
 * outstanding sends nothing: a studio holiday should not mail anybody.
 */
export function buildSignoffDigest(day: DigestDay): SignoffDigest {
  const by = new Map<LessonOutcome, DigestLesson[]>();
  for (const lesson of day.lessons) {
    const outcome = outcomeOf(lesson, day.requireApproval);
    const list = by.get(outcome);
    if (list === undefined) by.set(outcome, [lesson]);
    else list.push(lesson);
  }
  const of = (outcome: LessonOutcome): DigestLesson[] => by.get(outcome) ?? [];

  const counts: DigestCounts = {
    signed: of('signed').length,
    awaitingSignature: of('awaiting-signature').length,
    held: of('held').length,
    failed: of('failed').length,
    retrying: of('retrying').length,
    notSent: of('not-sent').length,
    awaitingApproval: of('awaiting-approval').length,
    eligibleWithoutRow: day.attendance.eligibleWithoutRow.length,
  };

  const nothingHappened =
    day.lessons.length === 0 &&
    counts.eligibleWithoutRow === 0 &&
    (day.attendance.received ?? 0) === 0;

  // APPROVAL HOLDS ARE NOT PROBLEMS. They are the gate doing its job, and while
  // it is on they are the commonest state a lesson is in - counting them here
  // would put "need attention" on the subject line of every single day until the
  // reader stopped seeing it. They still get their own section in the body, and
  // the queue is still work somebody has to do.
  const problems = counts.failed + counts.notSent + counts.eligibleWithoutRow;
  const subject =
    problems > 0
      ? `Sign-offs ${day.day}: ${String(problems)} need attention`
      : counts.awaitingApproval > 0
        ? `Sign-offs ${day.day}: ${String(counts.awaitingApproval)} waiting for approval`
        : `Sign-offs ${day.day}: all clear`;

  const lines: string[] = [`Lesson sign-offs for ${day.day} (studio time).`, ''];

  lines.push(
    day.attendance.received === null
      ? 'Attendance received from WellnessLiving: not available (the figure could not be read).'
      : `Attendance received from WellnessLiving: ${String(day.attendance.received)}`,
  );
  lines.push(`Lessons needing a sign-off: ${String(day.lessons.length)}`);
  if (day.attendance.ineligible > 0) {
    lines.push(
      `Not eligible for a sign-off: ${String(day.attendance.ineligible)} ` +
        '(the student is not in the sign-off group - this is normal)',
    );
  }
  lines.push('');
  lines.push(`Signed: ${String(counts.signed)}`);
  lines.push(`Sent, waiting for a signature: ${String(counts.awaitingSignature)}`);
  lines.push(`Held: ${String(counts.held)}`);
  lines.push(`Could not be sent: ${String(counts.failed)}`);
  lines.push(`Still being retried: ${String(counts.retrying)}`);
  lines.push(`Waiting for approval: ${String(counts.awaitingApproval)}`);
  lines.push(`Not sent yet: ${String(counts.notSent)}`);
  lines.push('');

  if (counts.failed > 0) {
    lines.push(`COULD NOT BE SENT (${String(counts.failed)})`);
    lines.push('');
    lines.push(
      'These were attempted and failed, and will not be tried again without ' +
        'someone looking at them.',
    );
    for (const lesson of of('failed')) lines.push(lessonLine(lesson));
    lines.push('');
  }

  if (counts.awaitingApproval > 0) {
    lines.push(`WAITING FOR APPROVAL (${String(counts.awaitingApproval)})`);
    lines.push('');
    lines.push(
      'These are held until somebody approves them on the approvals page. ' +
        'Nothing is wrong - but no parent receives a form until they are ' +
        'released, and reminders only start once the first email has gone.',
    );
    for (const lesson of of('awaiting-approval').slice(0, 20)) lines.push(lessonLine(lesson));
    if (counts.awaitingApproval > 20) {
      lines.push(`  ... and ${String(counts.awaitingApproval - 20)} more`);
    }
    lines.push('');
  }

  if (counts.notSent > 0) {
    lines.push(`NOT SENT YET (${String(counts.notSent)})`);
    lines.push('');
    lines.push(
      'Nothing has tried to send these. If this number is large or does not ' +
        'fall over the next day, the hourly sync is probably not running.',
    );
    for (const lesson of of('not-sent').slice(0, 20)) lines.push(lessonLine(lesson));
    if (counts.notSent > 20) lines.push(`  ... and ${String(counts.notSent - 20)} more`);
    lines.push('');
  }

  if (counts.eligibleWithoutRow > 0) {
    lines.push(`NO SIGN-OFF WAS CREATED (${String(counts.eligibleWithoutRow)})`);
    lines.push('');
    lines.push(
      'WellnessLiving sent these lessons for students who should get a form, ' +
        'but no sign-off record exists for them. Please forward this email to ' +
        'the engineering team.',
    );
    for (const name of day.attendance.eligibleWithoutRow.slice(0, 20)) lines.push(`  - ${name}`);
    lines.push('');
  }

  lines.push(...heldSection(of('held')));

  if (counts.retrying > 0) {
    lines.push(`STILL BEING RETRIED (${String(counts.retrying)})`);
    lines.push('');
    lines.push('These failed and will be tried again automatically. No action needed yet.');
    for (const lesson of of('retrying')) lines.push(lessonLine(lesson));
    lines.push('');
  }

  if (counts.awaitingSignature > 0) {
    lines.push(`WAITING FOR A SIGNATURE (${String(counts.awaitingSignature)})`);
    lines.push('');
    for (const lesson of of('awaiting-signature').slice(0, 20)) {
      const chased =
        lesson.reminder_count === 0
          ? ''
          : ` - ${String(lesson.reminder_count)} reminder${lesson.reminder_count === 1 ? '' : 's'} sent`;
      lines.push(`${lessonLine(lesson)}${chased}`);
    }
    if (counts.awaitingSignature > 20) {
      lines.push(`  ... and ${String(counts.awaitingSignature - 20)} more`);
    }
    lines.push('');
  }

  lines.push(
    '"Sent" means the email was accepted by the mail server. It does not ' +
      'confirm the parent received it - nothing here tracks bounces or spam ' +
      'folders.',
  );

  return { send: !nothingHappened, subject, text: lines.join('\n'), counts };
}
