import type { AppConfig, SignoffConfig } from '../config/schema.js';
import type { JotformClient, JotformSubmission } from '../jotform/client.js';
import type { SupabaseClient } from '../supabase/client.js';
import { formatLessonDate, formatLessonTime, JOTFORM_FIELDS } from './lesson-signoff.js';
import {
  DROPDOWN_FIELDS,
  optionKey,
  type OptionAliases,
  withAlias,
} from './lesson-signoff-options.js';

/**
 * Lesson sign-off, phase 2: notice when a lesson's form comes back signed.
 *
 * HOW A SUBMISSION FINDS ITS LESSON. Every link carries the lesson_signoff row's
 * `id` in the form's HIDDEN `lessonId` field, and Jotform returns it with the
 * submission. Nothing else can do the job: the form shows no time, so two
 * lessons on one day with the same student, teacher, class and FI produce
 * identical visible forms (measured: one SDC student, 30 Oct 2026, 5:30 and
 * 7:30 PM). Matching on the visible fields would sign the wrong one of the two.
 *
 * WHY THE VISIBLE FIELDS ARE STILL CHECKED. The fields are read-only on screen,
 * but the link is a URL and anyone holding it can edit the query. A submission
 * is accepted only if student, date, teacher, course code, FI and lesson time
 * equal what was sent - dates and times as a date and a time, everything else
 * ignoring case and spacing (see `canonical`); otherwise it is recorded as
 * 'mismatch' and the lesson stays unsigned.
 *
 * PUSHED, WITH A POLL BEHIND IT. Jotform's webhook (task 039,
 * lesson-signoff-webhook.ts) stores and checks one submission the moment it
 * arrives, through storeOneSubmission and the same processSubmission. The hourly
 * poll stays as the backstop: one GET per hour, newest first, stopping at the
 * first page holding a submission already stored - so a missed webhook costs an
 * hour, never a signature.
 */

/** Rows per page when reading submissions. One page an hour is the normal case. */
const PAGE_SIZE = 100;
/** A backlog guard: 50 pages is 5,000 submissions, ten months of this studio. */
const MAX_PAGES = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The visible fields a submission must repeat, by form unique name. */
const VISIBLE_FIELDS = [
  JOTFORM_FIELDS.student,
  JOTFORM_FIELDS.date,
  JOTFORM_FIELDS.teacher,
  JOTFORM_FIELDS.courseCode,
  JOTFORM_FIELDS.fi,
  JOTFORM_FIELDS.lessonTime,
] as const;

export type SubmissionOutcome =
  'signed' | 'mismatch' | 'unknown-lesson' | 'no-signature' | 'duplicate';

/** The settings signature detection needs, named when missing. */
export function missingSignoffCheckSettings(config: Pick<AppConfig, 'signoff'>): string[] {
  const s = config.signoff;
  const missing: string[] = [];
  if (s.apiHost === null) missing.push('JOTFORM_API_HOST');
  if (s.apiKey === null) missing.push('JOTFORM_API_KEY');
  if (s.formId === null) missing.push('JOTFORM_FORM_ID');
  return missing;
}

export interface ParsedSubmission {
  readonly submissionId: string;
  readonly formId: string;
  readonly status: string;
  readonly jotformCreatedAt: string | null;
  /** The hidden lessonId as received - anything at all, until checked. */
  readonly lessonId: string | null;
  /** Visible text fields by unique name. */
  readonly answers: Readonly<Record<string, string>>;
  readonly hasSignature: boolean;
}

/**
 * The text of one answer, as the studio would read it.
 *
 * Text boxes and dropdowns answer a string - for a dropdown, the chosen option's
 * text. The studio's form (16 Dec 2026) also has three fields that answer an
 * OBJECT, and each is turned into the text its own field shows:
 *   Full Name   {first, last}               -> "First Last"
 *   Date Picker {month, day, year}          -> "12/15/2026"
 *   Time        {hourSelect, minuteSelect,  -> "03:30 PM"
 *                ampm} or {timeInput, ampm}
 * The parts are read first because they do not depend on the field's display
 * setting; Jotform's own `prettyFormat` is the fallback, and anything else is
 * blank. What is stored is this text - the comparison (`canonical`) is what
 * forgives the different ways one date or time can be written.
 */
function answerText(a: { answer?: unknown; prettyFormat?: unknown }): string {
  if (typeof a.answer === 'string') return a.answer;
  if (typeof a.answer === 'object' && a.answer !== null) {
    const o = a.answer as Record<string, unknown>;
    const text = (k: string): string => {
      const v = o[k];
      return typeof v === 'string' ? v.trim() : '';
    };
    if ('first' in o || 'last' in o) {
      return [text('first'), text('last')].filter((p) => p.length > 0).join(' ');
    }
    if (text('month') !== '' && text('day') !== '' && text('year') !== '') {
      return `${text('month').padStart(2, '0')}/${text('day').padStart(2, '0')}/${text('year')}`;
    }
    const clock =
      text('timeInput') !== ''
        ? text('timeInput')
        : text('hourSelect') !== '' && text('minuteSelect') !== ''
          ? `${text('hourSelect')}:${text('minuteSelect')}`
          : '';
    if (clock !== '') return `${clock} ${text('ampm')}`.trim();
  }
  if (typeof a.prettyFormat === 'string') return a.prettyFormat;
  return '';
}

/**
 * The parts of a Jotform submission matching needs. The signature's answer is a
 * URL on Jotform's host - it is reduced to "present or not" here, so the URL
 * never reaches a stored record.
 */
export function parseSubmission(sub: JotformSubmission, formId: string): ParsedSubmission {
  const answers: Record<string, string> = {};
  let lessonId: string | null = null;
  let hasSignature = false;
  for (const a of Object.values(sub.answers ?? {})) {
    const name = a.name ?? '';
    if (a.type === 'control_signature') {
      hasSignature = hasSignature || answerText(a).trim().length > 0;
      continue;
    }
    if (name === JOTFORM_FIELDS.lessonId) {
      const v = answerText(a).trim();
      lessonId = v.length > 0 ? v : null;
      continue;
    }
    if ((VISIBLE_FIELDS as readonly string[]).includes(name)) answers[name] = answerText(a);
  }
  return {
    submissionId: sub.id,
    formId: sub.form_id ?? formId,
    status: sub.status ?? 'ACTIVE',
    jotformCreatedAt: sub.created_at ?? null,
    lessonId,
    answers,
    hasSignature,
  };
}

/** The lesson_signoff columns a submission is checked against. */
export interface SignoffForCheck {
  readonly id: string;
  readonly status: 'pending' | 'sent' | 'skipped' | 'signed';
  readonly student_name: string | null;
  readonly teacher_name: string | null;
  readonly course_code: string;
  readonly fi_title: string | null;
  readonly dtl_start_local: string;
  readonly jotform_submission_id: string | null;
}

/** What the form should have said for this lesson, by unique name. */
export function expectedAnswers(row: SignoffForCheck): Record<string, string> {
  return {
    [JOTFORM_FIELDS.student]: row.student_name ?? '',
    [JOTFORM_FIELDS.date]: formatLessonDate(row.dtl_start_local) ?? '',
    [JOTFORM_FIELDS.teacher]: row.teacher_name ?? '',
    [JOTFORM_FIELDS.courseCode]: row.course_code,
    [JOTFORM_FIELDS.fi]: row.fi_title ?? '',
    [JOTFORM_FIELDS.lessonTime]: formatLessonTime(row.dtl_start_local) ?? '',
  };
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

const MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

const p2 = (n: string | number): string => String(n).padStart(2, '0');

/**
 * A date written any of the ways this flow meets one, as YYYY-MM-DD; null if
 * it is none of them.
 *   "12/15/2026", "12-15-2026", "12.15.2026"  - the Date Picker (month first)
 *   "2026-12-15"                              - ISO
 *   "Tuesday, December 15, 2026", "Dec 15, 2026" - what the old text-box form sent
 */
export function canonicalDate(text: string): string | null {
  const t = norm(text);
  const mdy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (mdy !== null) return `${mdy[3]}-${p2(mdy[1] as string)}-${p2(mdy[2] as string)}`;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (iso !== null) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const long = /([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(t);
  if (long !== null) {
    const word = (long[1] as string).toLowerCase();
    const month = MONTH_NAMES.findIndex((m) => word.length >= 3 && m.startsWith(word));
    if (month !== -1) return `${long[3]}-${p2(month + 1)}-${p2(long[2] as string)}`;
  }
  return null;
}

/** "3:30 PM", "03:30 PM", "3:30pm" -> "3:30 PM"; null when it is not a 12-hour time. */
export function canonicalTime(text: string): string | null {
  const m = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(norm(text));
  if (m === null) return null;
  const hour = Number(m[1]);
  if (hour < 1 || hour > 12) return null;
  return `${String(hour)}:${m[2] as string} ${(m[3] as string).toUpperCase()}M`;
}

/**
 * What a field's answer must equal, once the ways of writing it are set aside.
 *
 * Date and Lesson Time compare as a calendar date and a clock time, so the Date
 * Picker's "12/15/2026" equals the lesson's "Tuesday, December 15, 2026" and the
 * Time field's "03:30 PM" equals "3:30 PM". Text that is not a date or time at
 * all falls through to the plain rule, and so cannot equal a real one.
 *
 * EVERYTHING ELSE IGNORES CASE AND SPACING. The dropdowns return their option's
 * text, and the studio's options are upper-cased where WellnessLiving is not
 * ("SELF PAY" against "Self Pay", measured 16 Dec 2026). A parent who has to pick
 * the FI by hand because the prefill missed picks the form's spelling of the
 * same thing; refusing that would hold a real signature over capital letters,
 * while a different name, course or FI still fails.
 *
 * THE DROPDOWNS GO FURTHER (HRRAFEBAV-190): the link names the FORM's option, so
 * a correct submission answers in the form's spelling while lesson_signoff keeps
 * WL's. Both sides are therefore read through the same aliases and the same
 * `optionKey` the link used - "IN-HOME" equals "IN HOME", "Robert Sewall" equals
 * "Rob Sewall" - and nothing looser than that.
 */
function canonical(field: string, value: string, aliases: OptionAliases): string {
  if (field === JOTFORM_FIELDS.date) {
    const d = canonicalDate(value);
    if (d !== null) return d;
  }
  if (field === JOTFORM_FIELDS.lessonTime) {
    const t = canonicalTime(value);
    if (t !== null) return t;
  }
  if ((DROPDOWN_FIELDS as readonly string[]).includes(field)) {
    return optionKey(withAlias(value, aliases));
  }
  return norm(value).toLowerCase();
}

/**
 * The verdict for one submission against the lesson its lessonId names (or null
 * when it names none). Pure, so every rule is tested without a database.
 */
export function judgeSubmission(
  sub: Pick<ParsedSubmission, 'submissionId' | 'answers' | 'hasSignature'>,
  row: SignoffForCheck | null,
  /** SignoffConfig.optionAliases - the same pairs the link was built with. */
  aliases: OptionAliases = [],
): { outcome: SubmissionOutcome; detail: string | null } {
  if (row === null) {
    return { outcome: 'unknown-lesson', detail: 'lessonId names no sign-off' };
  }
  if (row.status === 'signed') {
    return row.jotform_submission_id === sub.submissionId
      ? { outcome: 'signed', detail: null }
      : { outcome: 'duplicate', detail: `already signed by ${row.jotform_submission_id ?? '?'}` };
  }
  if (!sub.hasSignature) return { outcome: 'no-signature', detail: null };
  if (row.status === 'skipped') {
    return { outcome: 'mismatch', detail: 'the lesson was skipped - no link was sent for it' };
  }
  const expected = expectedAnswers(row);
  // Lesson Time is compared only when the submission carries the field. A
  // submission from the earlier text-box form, which had no time, is stored with
  // no lessonTime answer at all and would otherwise fail on a field it never
  // had; one from the studio's form always carries it - blank if untouched -
  // and a blank time is then a mismatch like any other blank field.
  const wrong = VISIBLE_FIELDS.filter(
    (f) =>
      (f !== JOTFORM_FIELDS.lessonTime || f in sub.answers) &&
      canonical(f, sub.answers[f] ?? '', aliases) !== canonical(f, expected[f] ?? '', aliases),
  );
  if (wrong.length > 0) {
    return {
      outcome: 'mismatch',
      detail: wrong
        .map((f) => `${f}: sent "${expected[f] ?? ''}", got "${sub.answers[f] ?? ''}"`)
        .join('; '),
    };
  }
  return { outcome: 'signed', detail: null };
}

// ---------------------------------------------------------------------------
// Database side
// ---------------------------------------------------------------------------

/**
 * Reads new submissions from Jotform and stores them unchecked (outcome null).
 * Newest first; stops at the first page that holds one already stored.
 * Deleted submissions are not stored. Returns how many were new.
 */
export async function storeNewSubmissions(
  db: SupabaseClient,
  jotform: Pick<JotformClient, 'listSubmissions'>,
  signoff: Pick<SignoffConfig, 'formId'>,
  kBusiness: string,
): Promise<number> {
  const formId = signoff.formId;
  if (formId === null) return 0;
  let stored = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const subs = await jotform.listSubmissions(formId, {
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
    });
    if (subs.length === 0) break;

    const ids = subs.map((s) => s.id);
    const known = await db.select<{ submission_id: string }>(
      'jotform_submission',
      `submission_id=in.(${ids.join(',')})&select=submission_id&limit=${String(PAGE_SIZE)}`,
    );
    const seen = new Set(known.map((k) => k.submission_id));
    const fresh = subs
      .filter((s) => !seen.has(s.id))
      .map((s) => parseSubmission(s, formId))
      .filter((p) => p.status !== 'DELETED');
    if (fresh.length > 0) {
      await db.upsert(
        'jotform_submission',
        fresh.map((p) => submissionRow(p, kBusiness)),
        { onConflict: 'submission_id' },
      );
      stored += fresh.length;
    }
    if (seen.size > 0 || subs.length < PAGE_SIZE) break;
  }
  return stored;
}

/** A parsed submission as a jotform_submission row, unchecked (no outcome). */
function submissionRow(p: ParsedSubmission, kBusiness: string): Record<string, unknown> {
  return {
    submission_id: p.submissionId,
    k_business: kBusiness,
    form_id: p.formId,
    jotform_created_at: p.jotformCreatedAt,
    lesson_id_received: p.lessonId,
    answers: p.answers,
    has_signature: p.hasSignature,
  };
}

export type StoreOneResult = 'stored' | 'known' | 'deleted' | 'other-form';

/**
 * Stores ONE submission unchecked, as storeNewSubmissions stores each of a page
 * (task 039, the webhook path). The same row, so processSubmission cannot tell
 * which path stored it.
 *
 * A submission already stored is left alone - the hourly pass may have stored
 * and even checked it first, and its verdict must not be disturbed. One for
 * another form is refused: the route answers for the configured form only.
 */
export async function storeOneSubmission(
  db: SupabaseClient,
  sub: JotformSubmission,
  formId: string,
  kBusiness: string,
): Promise<StoreOneResult> {
  const p = parseSubmission(sub, formId);
  if (p.formId !== formId) return 'other-form';
  if (p.status === 'DELETED') return 'deleted';
  const known = await db.select<{ submission_id: string }>(
    'jotform_submission',
    `submission_id=eq.${p.submissionId}&select=submission_id&limit=1`,
  );
  if (known.length > 0) return 'known';
  await db.upsert('jotform_submission', [submissionRow(p, kBusiness)], {
    onConflict: 'submission_id',
  });
  return 'stored';
}

/** Stored submissions not yet checked - the queue seed. */
export async function uncheckedSubmissions(
  db: SupabaseClient,
  kBusiness: string,
): Promise<string[]> {
  const rows = await db.selectAll<{ submission_id: string }>(
    'jotform_submission',
    `k_business=eq.${kBusiness}&outcome=is.null&select=submission_id&order=submission_id.asc`,
  );
  return rows.map((r) => r.submission_id);
}

/** A stored jotform_submission, as processSubmission reads it. */
type StoredSubmission = {
  submission_id: string;
  lesson_id_received: string | null;
  answers: Record<string, string> | null;
  has_signature: boolean;
  outcome: SubmissionOutcome | null;
};

const SIGNOFF_CHECK_COLUMNS =
  'id,status,student_name,teacher_name,course_code,fi_title,dtl_start_local,jotform_submission_id';

/**
 * Checks one stored submission and records the verdict. A 'signed' verdict
 * flips the lesson to signed - only from pending or sent, so a race with a
 * second submission for the same lesson leaves one winner and one 'duplicate'.
 */
export async function processSubmission(
  db: SupabaseClient,
  submissionId: string,
  nowIso: string,
  /** SignoffConfig.optionAliases, for the dropdown comparison. */
  aliases: OptionAliases = [],
): Promise<SubmissionOutcome | 'already-checked' | 'gone'> {
  const stored = await db.select<StoredSubmission>(
    'jotform_submission',
    `submission_id=eq.${submissionId}` +
      `&select=submission_id,lesson_id_received,answers,has_signature,outcome&limit=1`,
  );
  const s = stored[0];
  if (s === undefined) return 'gone';
  if (s.outcome !== null) return 'already-checked';

  // A non-uuid would make PostgREST reject the id filter: it names no lesson.
  const lessonId = s.lesson_id_received;
  const rows =
    lessonId !== null && UUID.test(lessonId)
      ? await db.select<SignoffForCheck>(
          'lesson_signoff',
          `id=eq.${lessonId}&select=${SIGNOFF_CHECK_COLUMNS}&limit=1`,
        )
      : [];
  const row = rows[0] ?? null;

  let verdict = judgeSubmission(
    { submissionId, answers: s.answers ?? {}, hasSignature: s.has_signature },
    row,
    aliases,
  );

  if (verdict.outcome === 'signed' && row !== null && row.status !== 'signed') {
    const flipped = await db.update(
      'lesson_signoff',
      { status: 'signed', signed_at: nowIso, jotform_submission_id: submissionId },
      `id=eq.${row.id}&status=in.(pending,sent)`,
    );
    if (flipped.length === 0) {
      // Lost a race: another submission signed it between the read and the write.
      verdict = { outcome: 'duplicate', detail: 'signed by another submission meanwhile' };
    }
  }

  await db.update(
    'jotform_submission',
    {
      outcome: verdict.outcome,
      detail: verdict.detail,
      lesson_signoff_id: row?.id ?? null,
      checked_at: nowIso,
    },
    `submission_id=eq.${submissionId}&outcome=is.null`,
  );
  return verdict.outcome;
}
