import type { AppConfig, SignoffConfig } from '../config/schema.js';
import { htmlEmail, htmlLink, type SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';
import { formOption, unmatchedDropdowns } from './lesson-signoff-options.js';

/**
 * Lesson sign-off (task 038, phase 1): an attended SDC lesson -> one
 * lesson_signoff row -> one email to THE STUDENT'S PARENT with a prefilled
 * Jotform link.
 *
 * WHO RECEIVES IT (task 042, 2 Dec 2026). Until then every link went to the one
 * SIGNOFF_TO address and the admin forwarded it by hand - the last manual step
 * in an otherwise automatic flow. The parent is now recorded once, by an admin
 * in the portal, because WellnessLiving has NO relationships API (WL Support,
 * Nov 2026): the Relationships section is UI-only and seven candidate paths
 * 404. See migration 0075.
 *
 * SIGNOFF_TO still receives the ADMIN mail - the month-end report, the
 * missing-PDF alert, the no-longer-attended flag - and no longer receives a
 * single sign-off link or reminder.
 *
 * THE MANUAL PROCESS THIS REPLACES. After every lesson the studio admin built a
 * Jotform "Student Lesson Confirmation Form" by hand (Student, Date, Teacher
 * Name, Course Code, FI, Signature) and sent it for signature. One master form
 * plus a prefilled link per lesson removes the building; the hourly sync removes
 * the noticing.
 *
 * WHO. Members of the WL client group SIGNOFF_GROUP ("SDC Clients"). Their FI is
 * the one OTHER group they belong to - "Self Pay" included, because the studio's
 * merged files are named "... - SELF PAY" too. No other group: skipped
 * 'no-fi'. Two: skipped 'multiple-fi' - the studio decides, this never guesses.
 * A skipped lesson is re-evaluated every run, so tagging the FI in WL lets it
 * through without anyone touching this database. 'no-parent' works the same way:
 * mapping the parent in the portal releases every held lesson on the next pass.
 *
 * WHICH LESSONS. Attended only (`id_visit = 3`), on or after SIGNOFF_START_DATE
 * (local lesson date), and only classes whose WL title starts with one of
 * SIGNOFF_CLASSES: the seven families on the studio's reimbursement price sheet
 * (Music, DJ, Music Production, Media, Podcasting and Video Production For
 * Everyone, and A Joyful Noise). Private and Group Institutional classes - DJ
 * Private most of all, which shares a first word with DJ For Everyone - do not.
 *
 * NEVER TWICE. lesson_signoff is unique on k_visit, a sent or signed row is
 * never touched again, and the email is sent only from status 'pending'. If the
 * mail goes out and the status write then fails, the next run sends it again -
 * a duplicate is the chosen failure, because a lost form costs a signature and a
 * repeated one costs a delete.
 */

/** Attended - WlVisitSid ATTEND. See visit-outcome.ts. */
export const ID_VISIT_ATTENDED = '3';

/**
 * The master form's field unique names. The go-live form must use exactly these
 * (docs/RUNBOOK.md) - Jotform ignores a prefill parameter it does not know,
 * silently, so a renamed field shows up only as an empty box on the parent's
 * screen.
 *
 * THE FIELD TYPES CHANGED ON 16 DEC 2026 (HRRAFEBAV-190), from the test form's
 * read-only text boxes to the studio's form: Student is a Full Name field
 * (first/last), Date a Date Picker, Teacher Name / Course Code / FI dropdowns, and
 * Lesson Time a Time field. Each is prefilled in its own shape - see
 * buildPrefillUrl, whose parameter forms were verified against the live form.
 */
export const JOTFORM_FIELDS = {
  student: 'student',
  date: 'date',
  teacher: 'teacherName',
  courseCode: 'courseCode',
  fi: 'fi',
  lessonTime: 'lessonTime',
  lessonId: 'lessonId',
} as const;

/**
 * Why a lesson was not sent.
 *
 * A RUNTIME ARRAY WITH THE TYPE DERIVED FROM IT, not a bare union, and 0085 is
 * the reason. This was a union; the same list also lived in
 * lesson_signoff_skip_reason_check, written once in 0070 and never updated. When
 * 042 added 'no-parent' here, the database went on rejecting it, so the first
 * lesson for an unmapped student failed its upsert instead of being recorded as
 * held - the row never landed, nothing showed in the report, and the hourly pass
 * retried it forever.
 *
 * A union type vanishes at compile time, so nothing could compare it with the
 * SQL. This array survives into the test that does exactly that
 * (tests/lesson-signoff-skip-reasons.test.ts), and SkipReason is derived from it
 * so the two cannot disagree.
 *
 * The same failure app.signoff_can_sign() exists to prevent for the SIGNER list,
 * where the rule lives in the database because two repositories need it.
 */
export const SKIP_REASONS = ['no-fi', 'multiple-fi', 'missing-detail', 'no-parent'] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

/**
 * One student's parent mapping, as public.signoff_parent_recipient() returns it.
 * NULL from SQL arrives as null here: nobody has mapped this student.
 */
export interface ParentMapping {
  readonly uid: string;
  readonly parent_uid: string | null;
  readonly relationship_type: string;
  readonly parent_email: string | null;
  /**
   * The parent's first name, for the email's greeting (0088). NULL for a
   * typed-address mapping - WL has no profile to read a name from - and for a
   * person whose first_name is unset. The greeting falls back to a plain
   * "Hello," rather than inventing one.
   */
  readonly parent_first_name?: string | null;
  readonly can_sign: boolean;
}

/**
 * Who, if anyone, may receive this student's sign-off form.
 *
 * FOUR WAYS TO HAVE NO RECIPIENT, AND THEY ARE DELIBERATELY ONE OUTCOME. No
 * mapping at all; a mapping whose relationship may not sign; a mapped parent
 * whose person row carries no email; a blank address. Each stops the send, each
 * is waiting on a human, and each shows in the report as 'no-parent'. Splitting
 * them into separate skip reasons would multiply the report's statuses without
 * changing what anybody does next - the admin opens the mapping either way.
 *
 * WHY THE ELIGIBILITY IS NOT DECIDED HERE. `can_sign` comes from
 * app.signoff_can_sign() in the database, because the portal (a different
 * repository) must give the admin the same answer when they save. A copy of the
 * rule in this file is a copy that will drift. This function trusts the flag and
 * never second-guesses the relationship type - with ONE exception below, which
 * is there because the cost of that particular mistake is not symmetrical.
 *
 * THE EXCEPTION. `child`, `dependent` and `care_receiver` describe someone who
 * depends on the STUDENT - WL names the same relationship from both ends, so
 * these are read from the student's side. Emailing a student's lesson details to
 * their own child is a privacy incident rather than a misconfiguration, so it is
 * refused here as well as in SQL. Two guards for one rule is duplication; two
 * guards for the rule with a victim is the point.
 */
export const NEVER_A_SIGNER: ReadonlyArray<string> = ['child', 'dependent', 'care_receiver'];

export function chooseRecipient(
  mapping: ParentMapping | null,
): { email: string; firstName: string | null } | { skip: 'no-parent' } {
  if (mapping === null) return { skip: 'no-parent' };
  if (NEVER_A_SIGNER.includes(mapping.relationship_type)) return { skip: 'no-parent' };
  if (!mapping.can_sign) return { skip: 'no-parent' };
  const email = mapping.parent_email?.trim() ?? '';
  if (email.length === 0) return { skip: 'no-parent' };
  // Blank is the same as absent. 0088 already returns NULL for a blank name,
  // but this is the boundary the sender trusts, so it does not rely on that.
  const name = mapping.parent_first_name?.trim() ?? '';
  return { email, firstName: name.length === 0 ? null : name };
}

/**
 * The mapping for one student, or null.
 *
 * Read through a function, not a table: app.student_parent lives in the portal's
 * `app` schema (0047's separation) and this client addresses `public` only.
 */
export async function parentMapping(
  db: SupabaseClient,
  uid: string,
): Promise<ParentMapping | null> {
  const row = await db.rpc<ParentMapping | null | unknown[]>('signoff_parent_recipient', {
    p_uid: uid,
  });
  // A SQL NULL comes back as null; an empty PostgREST body parses to [].
  if (row === null || Array.isArray(row)) return null;
  return row;
}

/** The settings that must all be present before anything is created or sent. */
export function missingSignoffSettings(config: Pick<AppConfig, 'signoff' | 'smtp'>): string[] {
  const s = config.signoff;
  const missing: string[] = [];
  if (s.to === null) missing.push('SIGNOFF_TO');
  if (s.startDate === null) missing.push('SIGNOFF_START_DATE');
  if (s.formHost === null) missing.push('JOTFORM_FORM_HOST');
  if (s.formId === null) missing.push('JOTFORM_FORM_ID');
  if (s.classes.length === 0) missing.push('SIGNOFF_CLASSES');
  if (config.smtp.host === null) missing.push('SMTP_HOST');
  return missing;
}

/** The part of a WL class title before the first "|", e.g. "Music For Everyone". */
export function classFamily(title: string): string {
  return (title.split('|')[0] ?? '').trim();
}

/** Whether a lesson's class is one the studio collects sign-offs for. Case-insensitive. */
export function isSignoffClass(title: string, classes: readonly string[]): boolean {
  const family = classFamily(title).toLowerCase();
  return family.length > 0 && classes.some((c) => c.trim().toLowerCase() === family);
}

/**
 * The studio's Course Code: the WL title upper-cased with each " | " as " - ".
 * "Music For Everyone | Live Performance Instruction | 60 Minutes" ->
 * "MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES", exactly as
 * on the studio's signed sample.
 */
export function courseCode(title: string): string {
  return title
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(' - ')
    .toUpperCase();
}

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

/** Reads a WL/Postgres local timestamp ("2026-10-30T17:30:00" or with a space). */
function localParts(dtlLocal: string): LocalParts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(dtlLocal);
  if (m === null) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
  };
}

/** `YYYY-MM-DD` of a local timestamp, or null when it does not parse. */
export function localDate(dtlLocal: string): string | null {
  const p = localParts(dtlLocal);
  if (p === null) return null;
  return `${String(p.year)}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * "Friday, October 30, 2026" - the Date line on the studio's form.
 *
 * The timestamp is already LOCAL (session.dtl_start_local), so it is formatted
 * as a calendar value pinned to UTC: no timezone conversion may move the date.
 */
export function formatLessonDate(dtlLocal: string): string | null {
  const p = localParts(dtlLocal);
  if (p === null) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(Date.UTC(p.year, p.month - 1, p.day)));
}

/**
 * "5:30 PM". For the email, the file name and the sign-off check's expected
 * Lesson Time; the form's own field is prefilled from the parts instead
 * ("05:30" + "PM", see buildPrefillUrl), and the check reads both as one time.
 */
export function formatLessonTime(dtlLocal: string): string | null {
  const p = localParts(dtlLocal);
  if (p === null) return null;
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${String(hour12)}:${pad(p.minute)} ${p.hour < 12 ? 'AM' : 'PM'}`;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export interface SignoffFields {
  readonly studentName: string;
  /** "Friday, October 30, 2026" - for the email's wording, not for the form. */
  readonly lessonDate: string;
  readonly teacherName: string;
  readonly courseCode: string;
  readonly fiTitle: string;
  /**
   * The lesson's studio-local start (session.dtl_start_local), from which the
   * form's Date and Lesson Time parts are built. Carried as the raw timestamp so
   * the link never re-parses a sentence written for a human.
   */
  readonly lessonStartLocal: string;
  /** lesson_signoff.id - goes in the form's HIDDEN lessonId field. */
  readonly lessonId: string;
}

/**
 * A full name as the form's two boxes: the first word, then the rest.
 *
 * lesson_signoff keeps one joined name (`personName`), so the split is made
 * here. It is cosmetic only: Jotform hands the two boxes back joined with a
 * space, which is the stored name again, so where the line falls cannot make a
 * signature fail to match. A two-word FIRST name lands with its second word in
 * the Last box - visible, harmless, and the reason to store first and last
 * separately if the studio minds.
 */
export function splitStudentName(name: string): { first: string; last: string } {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return { first: words[0] ?? '', last: words.slice(1).join(' ') };
}

/**
 * The prefilled link to the master form. Host and id are configuration; the
 * field names are the form's own unique names (JOTFORM_FIELDS). Encoded with
 * %20 rather than "+", and with the brackets percent-encoded, as Jotform's
 * prefill was verified live.
 *
 * EACH FIELD IN ITS OWN SHAPE, verified against the studio's form on 16 Dec 2026
 * by opening prefilled links (nothing submitted):
 *   student[first], student[last]          - the Full Name field's two boxes
 *   date[month], date[day], date[year]     - the Date Picker, zero-padded
 *   lessonTime[timeInput], lessonTime[ampm] - "03:30" and "PM"
 *   teacherName, courseCode, fi            - the dropdowns: the option's TEXT
 *
 * A DROPDOWN IS PREFILLED ONLY BY AN EXACT, CASE-SENSITIVE MATCH with one of its
 * options: "Self Pay" left an FI dropdown whose option is "SELF PAY" on "Please
 * Select". So each dropdown value is written as THE FORM'S OPTION for it
 * (`formOption`, lesson-signoff-options.ts): an alias first, then the form's own
 * spelling of the same text. With no option list read, WL's text goes as it is;
 * with one read and no option found, WL's text goes too - the senders hold such
 * a lesson before a link is ever built (`unmatchedDropdowns`).
 *
 * WHY lessonId. Two lessons on one day with the same student, teacher and class
 * were identical forms until Lesson Time was added, and a mistyped time can still
 * make them so; the hidden lessonId is what tells submissions apart. It is
 * lesson_signoff.id (a random UUID), not k_visit: the link sits in an email and
 * its query can be edited, and a sequential WL key is one digit away from another
 * student's lesson.
 */
export function buildPrefillUrl(
  signoff: Pick<SignoffConfig, 'formHost' | 'formId' | 'formOptions' | 'optionAliases'>,
  fields: SignoffFields,
): string {
  if (signoff.formHost === null || signoff.formId === null) {
    throw new Error('buildPrefillUrl: JOTFORM_FORM_HOST and JOTFORM_FORM_ID must be set');
  }
  if (fields.lessonId.trim().length === 0) {
    throw new Error(
      'buildPrefillUrl: lessonId is required - without it a submission cannot be matched',
    );
  }
  const start = localParts(fields.lessonStartLocal);
  if (start === null) {
    throw new Error('buildPrefillUrl: lessonStartLocal is not a local timestamp');
  }
  const name = splitStudentName(fields.studentName);
  const hour12 = start.hour % 12 === 0 ? 12 : start.hour % 12;
  const s = JOTFORM_FIELDS.student;
  const d = JOTFORM_FIELDS.date;
  const t = JOTFORM_FIELDS.lessonTime;
  const option = (field: string, value: string): string =>
    formOption(value, signoff.formOptions?.[field], signoff.optionAliases) ?? value;
  const params: ReadonlyArray<readonly [string, string]> = [
    [`${s}[first]`, name.first],
    [`${s}[last]`, name.last],
    [`${d}[month]`, pad(start.month)],
    [`${d}[day]`, pad(start.day)],
    [`${d}[year]`, String(start.year)],
    [JOTFORM_FIELDS.teacher, option(JOTFORM_FIELDS.teacher, fields.teacherName)],
    [JOTFORM_FIELDS.courseCode, option(JOTFORM_FIELDS.courseCode, fields.courseCode)],
    [JOTFORM_FIELDS.fi, option(JOTFORM_FIELDS.fi, fields.fiTitle)],
    [`${t}[timeInput]`, `${pad(hour12)}:${pad(start.minute)}`],
    [`${t}[ampm]`, start.hour < 12 ? 'AM' : 'PM'],
    [JOTFORM_FIELDS.lessonId, fields.lessonId],
  ];
  const query = params
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `https://${signoff.formHost}/${encodeURIComponent(signoff.formId)}?${query}`;
}

/**
 * The student's FI: their one group other than the eligible group.
 * Titles compare case-insensitively; the eligible group itself is never an FI.
 */
export function chooseFi(
  groups: ReadonlyArray<{ readonly k_member_group: string; readonly title: string }>,
  eligibleGroup: string,
): { fi: { k_member_group: string; title: string } } | { skip: 'no-fi' | 'multiple-fi' } {
  const eligible = eligibleGroup.trim().toLowerCase();
  const others = groups.filter((g) => g.title.trim().toLowerCase() !== eligible);
  if (others.length === 0) return { skip: 'no-fi' };
  if (others.length > 1) return { skip: 'multiple-fi' };
  const only = others[0] as { k_member_group: string; title: string };
  return { fi: { k_member_group: only.k_member_group, title: only.title } };
}

export interface SignoffEmailInput extends SignoffFields {
  readonly lessonTime: string;
  readonly kVisit: string;
  readonly url: string;
  /** The parent's first name, or null/absent: the greeting degrades to "Hello,". */
  readonly firstName?: string | null;
  /**
   * A line placed above the greeting, for the reminder ladder's "still waiting
   * for a signature". Here rather than prepended by the caller because `html`
   * is a whole document - a caller cannot prepend a paragraph to it without
   * rebuilding it, and a second builder is a second thing to drift.
   */
  readonly prefix?: string;
}

/** The anchor text the studio asked for on the form link. */
export const SIGNOFF_LINK_LABEL = 'Review & Sign Form';

/**
 * One email per lesson, to the student's parent.
 *
 * THE STUDIO WROTE THIS TEXT (3 Dec 2026) and it is reproduced as given. Task
 * 042's version listed the lesson's details - Student, Date, Time, Teacher,
 * Course Code, FI - so a parent reading it cold could see what they were
 * confirming. This one does not; those details now appear only inside the form.
 * That was the studio's call, made after the trade-off was put to them.
 *
 * "BEFORE THE SCHEDULED START TIME" IS THE STUDIO'S WORDING, AND IT DOES NOT
 * MATCH WHEN THIS SENDS. The sign-off fires once WL marks the lesson ATTENDED,
 * so the email reaches the parent AFTER the lesson. The studio was told, and
 * chose to keep both the wording and the attendance trigger. Do not "fix" the
 * copy to match the trigger, or the trigger to match the copy, without asking
 * them - this paragraph is here so the next reader does not take it for a bug.
 *
 * TWO BODIES, ONE SOURCE. `text` is what a plain-text client shows, and it
 * carries the bare URL, because an anchor is invisible there. `html` is the same
 * words with the URL behind the label. Both are built here, from the same
 * strings, so they cannot drift - and the mailer sends `html` as given rather
 * than reconstructing it from `text`.
 */
export function signoffEmail(input: SignoffEmailInput): {
  subject: string;
  text: string;
  html: string;
} {
  // A nameless parent is greeted plainly. Never "Hello ," and never the
  // placeholder: see 0088 for the two mappings that have no name to give.
  const name = input.firstName?.trim() ?? '';
  const greeting = name.length === 0 ? 'Hello,' : 'Hello ' + name + ',';

  const ask =
    'Please review and sign the Jotform for ' +
    input.studentName +
    "'s lesson on " +
    input.lessonDate +
    ' before the scheduled start time.';
  const closing =
    'We must receive the signed form before the lesson can begin. If any ' +
    'details look incorrect, please reply to this email before signing so we ' +
    'can help.';
  const sender = 'Thank you!\nMusic for Everyone & The SPIN DJ Academy';

  const lead = input.prefix === undefined ? [] : [input.prefix];
  return {
    subject: 'Please confirm ' + input.studentName + "'s lesson - " + input.lessonDate,
    text: [...lead, greeting, ask, SIGNOFF_LINK_LABEL + ': ' + input.url, closing, sender].join(
      '\n\n',
    ),
    html: htmlEmail([
      ...lead,
      greeting,
      ask,
      htmlLink(input.url, SIGNOFF_LINK_LABEL),
      closing,
      sender,
    ]),
  };
}

// ---------------------------------------------------------------------------
// Database side
// ---------------------------------------------------------------------------

interface AttendanceRef {
  readonly k_visit: string;
  readonly uid: string;
  readonly k_period: string;
  readonly dt_start_utc: string;
}

interface SessionRow {
  readonly k_period: string;
  readonly dt_start_utc: string;
  readonly text_title: string | null;
  readonly dtl_start_local: string | null;
}

/** One attended-or-not visit at the date WellnessLiving has for it now. */
export interface CurrentVisit extends AttendanceRef {
  readonly id_visit: string | null;
}

interface VisitRow extends CurrentVisit {
  readonly session?: { readonly updated_at: string | null } | null;
}

const VISIT_COLUMNS = 'k_visit,uid,k_period,dt_start_utc,id_visit,session(updated_at)';

/** When a row's session was last written, for choosing between a visit's dates. */
function writtenAt(updatedAt: string | null | undefined): number {
  const at = Date.parse(updatedAt ?? '');
  return Number.isFinite(at) ? at : 0;
}

/**
 * A RESCHEDULED LESSON HAS TWO ROWS, AND ONLY ONE IS TRUE (21 Dec 2026).
 * `attendance` is keyed on (k_period, dt_start_utc, uid), so moving an
 * appointment writes a second row under the same k_visit and leaves the first.
 * Reading "the" row with limit=1 returned either: of 11 rescheduled lessons with
 * a sign-off, 6 carried a date WL no longer has, and 3 of those were emailed.
 *
 * THE TRUE ROW IS THE ONE WHOSE SESSION WAS WRITTEN LAST. A visit is always
 * written under the date WL gives at that moment, so the old date's session is
 * never touched again. Measured against WL on 36 rescheduled visits: right 36 of
 * 36. attendance.updated_at is NOT usable - right 25 of 36 - and
 * session.detail_fetched_at was right on 31.
 */
function latestVisits(rows: readonly VisitRow[]): Map<string, CurrentVisit> {
  const best = new Map<string, VisitRow>();
  for (const row of rows) {
    const held = best.get(row.k_visit);
    if (
      held === undefined ||
      writtenAt(row.session?.updated_at) > writtenAt(held.session?.updated_at)
    ) {
      best.set(row.k_visit, row);
    }
  }
  return best;
}

/** The visit at its current date, or undefined when it is not stored. One row per date it had. */
export async function currentVisit(
  db: SupabaseClient,
  kVisit: string,
): Promise<CurrentVisit | undefined> {
  const rows = await db.select<VisitRow>(
    'attendance',
    `k_visit=eq.${kVisit}&select=${VISIT_COLUMNS}&limit=50`,
  );
  return latestVisits(rows).get(kVisit);
}

/** currentVisit for many visits at once. A visit not stored is simply absent. */
export async function currentVisits(
  db: SupabaseClient,
  kVisits: readonly string[],
): Promise<Map<string, CurrentVisit>> {
  const unique = [...new Set(kVisits)];
  const rows: VisitRow[] = [];
  for (let i = 0; i < unique.length; i += 100) {
    rows.push(
      ...(await db.selectAll<VisitRow>(
        'attendance',
        `k_visit=in.(${unique.slice(i, i + 100).join(',')})&select=${VISIT_COLUMNS}` +
          `&order=k_visit.asc,dt_start_utc.asc`,
      )),
    );
  }
  return latestVisits(rows);
}

/** WL session keys arrive as text; PostgREST returns the timestamp in its own format. */
function sessionKey(kPeriod: string, dtStartUtc: string): string {
  return `${kPeriod}|${new Date(dtStartUtc).toISOString()}`;
}

/** The day before the start date, in UTC: a safe lower bound for a LOCAL date filter. */
function utcFloor(startDate: string): string {
  const d = new Date(`${startDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString();
}

/**
 * The k_visits that need (re)processing: attended, on or after the start date,
 * an eligible-group member's, a sign-off class, and not already sent or signed.
 * Skipped and pending rows ARE returned - a skip may have been fixed in WL, and
 * a pending row is a send that failed.
 */
export async function lessonSignoffCandidates(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
): Promise<string[]> {
  if (signoff.startDate === null) return [];
  const groupKey = await eligibleGroupKey(db, kBusiness, signoff);
  if (groupKey === null) return [];

  const members = await db.selectAll<{ uid: string }>(
    'member_group_member',
    `k_member_group=eq.${groupKey}&select=uid&order=uid.asc`,
  );
  const eligible = new Set(members.map((m) => m.uid));
  if (eligible.size === 0) return [];

  const attended = await db.selectAll<AttendanceRef>(
    'attendance',
    `k_business=eq.${kBusiness}&id_visit=eq.${ID_VISIT_ATTENDED}&k_visit=not.is.null` +
      `&dt_start_utc=gte.${encodeURIComponent(utcFloor(signoff.startDate))}` +
      `&select=k_visit,uid,k_period,dt_start_utc&order=k_period.asc,dt_start_utc.asc,uid.asc`,
  );
  const mine = attended.filter((a) => eligible.has(a.uid));
  if (mine.length === 0) return [];

  const sessions = new Map<string, SessionRow & { updated_at?: string | null }>();
  const periods = [...new Set(mine.map((a) => a.k_period))];
  for (let i = 0; i < periods.length; i += 100) {
    const chunk = periods.slice(i, i + 100);
    const rows = await db.selectAll<SessionRow & { updated_at?: string | null }>(
      'session',
      `k_period=in.(${chunk.join(',')})` +
        `&select=k_period,dt_start_utc,text_title,dtl_start_local,updated_at` +
        `&order=k_period.asc,dt_start_utc.asc`,
    );
    for (const s of rows) sessions.set(sessionKey(s.k_period, s.dt_start_utc), s);
  }

  const finished = await db.selectAll<{ k_visit: string }>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&status=in.(sent,signed)&select=k_visit&order=k_visit.asc`,
  );
  const done = new Set(finished.map((f) => f.k_visit));

  // A rescheduled visit is judged on its current date only - see latestVisits.
  const current = latestVisits(
    mine.map((a) => ({
      ...a,
      id_visit: ID_VISIT_ATTENDED,
      session: {
        updated_at: sessions.get(sessionKey(a.k_period, a.dt_start_utc))?.updated_at ?? null,
      },
    })),
  );
  const out = new Set<string>();
  for (const a of current.values()) {
    if (done.has(a.k_visit)) continue;
    if (!sessionQualifies(sessions.get(sessionKey(a.k_period, a.dt_start_utc)), signoff)) continue;
    out.add(a.k_visit);
  }
  return [...out];
}

/**
 * Which of these lessons WellnessLiving NO LONGER marks attended: a stored
 * attendance row exists for the k_visit and none of its rows says attended.
 *
 * WHY (1 Dec 2026). A lesson's status can be changed back in WL - Attended to
 * Booked or Confirmed - after its form was emailed, or even signed and filed.
 * Nothing is undone then: the form, the signature and the Drive PDF are real
 * records and stay. But reminders must stop chasing a signature for a lesson
 * that no longer counts, and the report must show the mismatch so the studio can
 * decide. Both ask here.
 *
 * A k_visit with NO attendance row is not flagged: absence is not evidence (it
 * may not be stored yet), and only an explicit "not attended" stops anything.
 * Several rows can share a k_visit after a reschedule; any attended one counts.
 */
export async function noLongerAttended(
  db: SupabaseClient,
  kVisits: readonly string[],
): Promise<Set<string>> {
  const seen = new Map<string, boolean>();
  const unique = [...new Set(kVisits)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const rows = await db.selectAll<{ k_visit: string; id_visit: string | null }>(
      'attendance',
      `k_visit=in.(${chunk.join(',')})&select=k_visit,id_visit&order=k_visit.asc`,
    );
    for (const r of rows) {
      seen.set(r.k_visit, (seen.get(r.k_visit) ?? false) || r.id_visit === ID_VISIT_ATTENDED);
    }
  }
  return new Set([...seen].filter(([, attended]) => !attended).map(([k]) => k));
}

/** The eligible group's key (SIGNOFF_GROUP, "SDC Clients"), or null when not stored. */
export async function eligibleGroupKey(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
): Promise<string | null> {
  const groupRows = await db.select<{ k_member_group: string }>(
    'member_group',
    `k_business=eq.${kBusiness}&title=eq.${encodeURIComponent(signoff.eligibleGroup)}` +
      `&select=k_member_group&limit=1`,
  );
  return groupRows[0]?.k_member_group ?? null;
}

/**
 * Is this student in the eligible group, as last synced? Shared by
 * isSignoffCandidate and the webhook, which asks it BEFORE spending WL calls on
 * an appointment that is not stored yet.
 */
export async function isEligibleMember(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
  uid: string,
): Promise<boolean> {
  const groupKey = await eligibleGroupKey(db, kBusiness, signoff);
  if (groupKey === null) return false;
  // Checked in code as well as in the query: the row must be THIS group's.
  const membership = await db.select<{ k_member_group: string }>(
    'member_group_member',
    `k_member_group=eq.${groupKey}&uid=eq.${uid}&select=k_member_group&limit=1`,
  );
  return membership.some((m) => m.k_member_group === groupKey);
}

/**
 * THE DATE AND CLASS RULES, WRITTEN ONCE. Both the hourly pass
 * (lessonSignoffCandidates) and the WellnessLiving webhook (isSignoffCandidate)
 * decide through this, so the two paths cannot drift apart (task 041, trap 1).
 * The start date is judged on the LOCAL lesson date.
 */
function sessionQualifies(s: SessionRow | undefined, signoff: SignoffConfig): boolean {
  if (signoff.startDate === null) return false;
  if (s === undefined || s.text_title === null || s.dtl_start_local === null) return false;
  const date = localDate(s.dtl_start_local);
  if (date === null || date < signoff.startDate) return false;
  return isSignoffClass(s.text_title, signoff.classes);
}

/**
 * Does ONE visit need a sign-off? The same answer lessonSignoffCandidates would
 * give for it - attended, an eligible-group member's, on or after the start date,
 * a sign-off class, not already sent or signed - for one k_visit instead of the
 * whole business.
 *
 * WHY IT EXISTS (task 041, trap 1). processLessonSignoff checks only "not already
 * sent" and "attended". The group, class and start-date rules live in the
 * candidate query. The WellnessLiving webhook sends one visit at a time, and
 * calling processLessonSignoff alone would email a form for a non-SDC student,
 * an excluded class or an old lesson. It must ask this first.
 */
export async function isSignoffCandidate(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
  kVisit: string,
): Promise<boolean> {
  if (signoff.startDate === null) return false;

  const a = await currentVisit(db, kVisit);
  if (a === undefined || a.id_visit !== ID_VISIT_ATTENDED) return false;

  if (!(await isEligibleMember(db, kBusiness, signoff, a.uid))) return false;

  const existing = await db.select<{ status: string }>(
    'lesson_signoff',
    `k_visit=eq.${kVisit}&select=status&limit=1`,
  );
  const status = existing[0]?.status;
  if (status === 'sent' || status === 'signed') return false;

  const sessions = await db.select<SessionRow>(
    'session',
    `k_period=eq.${a.k_period}&dt_start_utc=eq.${encodeURIComponent(a.dt_start_utc)}` +
      `&select=k_period,dt_start_utc,text_title,dtl_start_local&limit=1`,
  );
  const want = sessionKey(a.k_period, a.dt_start_utc);
  return sessionQualifies(
    sessions.find((s) => sessionKey(s.k_period, s.dt_start_utc) === want),
    signoff,
  );
}

export type SignoffResult =
  | { readonly kind: 'sent' }
  /**
   * The row is written and pending, and SIGNOFF_REQUIRE_APPROVAL is on: an
   * admin must release it before anything is emailed. A terminal outcome for
   * this pass, not a failure - lesson-signoff-approval.ts sends it once the
   * approval is recorded.
   */
  | { readonly kind: 'awaiting-approval' }
  | { readonly kind: 'skipped'; readonly reason: SkipReason }
  | { readonly kind: 'already-done' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'send-failed'; readonly detail: string };

interface ExistingSignoff {
  readonly status: 'pending' | 'sent' | 'skipped' | 'signed';
}

/**
 * Processes one attended visit: snapshot the form fields, decide skip or send,
 * write lesson_signoff, email the admin, mark it sent.
 */
export async function processLessonSignoff(
  db: SupabaseClient,
  smtp: SmtpClient,
  signoff: SignoffConfig,
  kBusiness: string,
  kVisit: string,
  nowIso: string,
): Promise<SignoffResult> {
  const existing = await db.select<ExistingSignoff>(
    'lesson_signoff',
    `k_visit=eq.${kVisit}&select=status&limit=1`,
  );
  const status = existing[0]?.status;
  if (status === 'sent' || status === 'signed') return { kind: 'already-done' };

  // At its CURRENT date: the form prints this lesson's date and time.
  const a = await currentVisit(db, kVisit);
  // No longer attended (WL changed the outcome) or no longer there: nothing to send.
  if (a === undefined || a.id_visit !== ID_VISIT_ATTENDED) return { kind: 'gone' };

  const startFilter = `k_period=eq.${a.k_period}&dt_start_utc=eq.${encodeURIComponent(a.dt_start_utc)}`;
  const sessions = await db.select<SessionRow>(
    'session',
    `${startFilter}&select=k_period,dt_start_utc,text_title,dtl_start_local&limit=1`,
  );
  const s = sessions[0];
  if (s === undefined || s.text_title === null || s.dtl_start_local === null)
    return { kind: 'gone' };

  const student = await personName(db, `uid=eq.${a.uid}`);
  const staff = await db.select<{
    k_staff: string;
    uid: string | null;
    is_substitute: boolean;
  }>(
    'session_staff',
    `${startFilter}&select=k_staff,uid,is_substitute&order=is_substitute.asc&limit=5`,
  );
  const teacher = await teacherName(db, staff[0]);

  const memberships = await db.select<{ k_member_group: string }>(
    'member_group_member',
    `uid=eq.${a.uid}&select=k_member_group&limit=50`,
  );
  const groupKeys = memberships.map((m) => m.k_member_group);
  const groups =
    groupKeys.length === 0
      ? []
      : await db.select<{ k_member_group: string; title: string }>(
          'member_group',
          `k_member_group=in.(${groupKeys.join(',')})&select=k_member_group,title&limit=50`,
        );
  const fiChoice = chooseFi(groups, signoff.eligibleGroup);

  const lessonDate = formatLessonDate(s.dtl_start_local);
  const lessonTime = formatLessonTime(s.dtl_start_local);
  const code = courseCode(s.text_title);
  const fi = 'fi' in fiChoice ? fiChoice.fi : null;

  let skip: SkipReason | null = 'skip' in fiChoice ? fiChoice.skip : null;
  if (skip === null && (student === null || teacher === null || lessonDate === null)) {
    skip = 'missing-detail';
  }
  // A VALUE THE FORM HAS NO OPTION FOR is a missing detail too (HRRAFEBAV-190):
  // the parent would meet a required dropdown on "Please Select". Held, not
  // sent, and re-evaluated every run, so adding the option on the form (or an
  // alias) releases it. Only when the form's options were read this run.
  if (
    skip === null &&
    teacher !== null &&
    fi !== null &&
    unmatchedDropdowns({ teacherName: teacher, courseCode: code, fi: fi.title }, signoff).length > 0
  ) {
    skip = 'missing-detail';
  }

  // The recipient is resolved BEFORE the row is written, so a lesson nobody can
  // be sent is stored as skipped rather than left pending and retried hourly
  // forever. Order matters only for which reason is recorded when more than one
  // applies: an untagged FI is the studio's existing queue and stays first.
  const recipient = skip === null ? chooseRecipient(await parentMapping(db, a.uid)) : null;
  if (skip === null && recipient !== null && 'skip' in recipient) {
    skip = recipient.skip;
  }

  // `id` is not in the payload, so on conflict the row keeps the UUID it was
  // created with: a pending lesson re-sent next hour carries the SAME lessonId.
  const written = await db.upsert<{ id?: string }>(
    'lesson_signoff',
    [
      {
        k_business: kBusiness,
        k_visit: kVisit,
        uid: a.uid,
        k_period: a.k_period,
        dt_start_utc: a.dt_start_utc,
        dtl_start_local: s.dtl_start_local,
        class_title: s.text_title,
        student_name: student,
        teacher_name: teacher,
        course_code: code,
        fi_k_member_group: fi?.k_member_group ?? null,
        fi_title: fi?.title ?? null,
        status: skip === null ? 'pending' : 'skipped',
        skip_reason: skip,
      },
    ],
    { onConflict: 'k_visit' },
  );
  if (skip !== null) return { kind: 'skipped', reason: skip };

  // No id back means no way to match the signature later: do not send a form
  // that can never be reconciled. The row stays pending and is retried.
  const lessonId = written[0]?.id;
  if (lessonId === undefined || lessonId.length === 0) {
    return { kind: 'send-failed', detail: 'lesson_signoff id was not returned by the write' };
  }

  // THE APPROVAL GATE (task 044). Held HERE, after the row is written and after
  // the recipient has been resolved, which is what makes the hold meaningful:
  // the queue can show the admin who the form would go to, and a lesson nobody
  // can be sent is already recorded as skipped above rather than sitting in the
  // queue as something to release.
  //
  // Unconditional while the flag is on, even for a lesson that IS approved.
  // Sending approved lessons belongs to one place - the release pass - so there
  // is a single door to re-check attendance and the mapping behind, and no path
  // where the hourly candidate sweep emails something the release pass thought
  // it owned.
  if (signoff.requireApproval) return { kind: 'awaiting-approval' };

  // Narrowed by the missing-detail check above.
  const fields: SignoffFields = {
    studentName: student as string,
    lessonDate: lessonDate as string,
    teacherName: teacher as string,
    courseCode: code,
    fiTitle: (fi as { title: string }).title,
    lessonStartLocal: s.dtl_start_local,
    lessonId,
  };
  // Narrowed by the skip above: a recipient that could not sign became
  // 'no-parent' and returned, so reaching here means an address was resolved.
  const chosen = recipient as { email: string; firstName: string | null };
  const mail = signoffEmail({
    ...fields,
    lessonTime: lessonTime ?? '',
    kVisit,
    url: buildPrefillUrl(signoff, fields),
    firstName: chosen.firstName,
  });
  const result = await smtp.send({
    to: chosen.email,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  if (!result.ok) return { kind: 'send-failed', detail: result.detail ?? 'unknown error' };

  await db.update(
    'lesson_signoff',
    { status: 'sent', sent_at: nowIso },
    `k_visit=eq.${kVisit}&status=eq.pending`,
  );
  return { kind: 'sent' };
}

/**
 * The lesson's teacher, by uid when the staff row has one, else by k_staff.
 *
 * WHY THE FALLBACK. Appointments - nearly every SDC lesson - arrive with
 * `session_staff.uid` NULL and only `k_staff` set; the staff person row carries
 * the same `k_staff`. Measured 25 Nov 2026: all 6 qualifying lessons of 24 Nov
 * had a null uid and a k_staff that resolved. Reading uid alone skipped every one
 * as 'missing-detail' and would have sent nothing at all.
 */
async function teacherName(
  db: SupabaseClient,
  row: { k_staff: string; uid: string | null } | undefined,
): Promise<string | null> {
  if (row === undefined) return null;
  if (row.uid !== null) {
    const byUid = await personName(db, `uid=eq.${row.uid}`);
    if (byUid !== null) return byUid;
  }
  return personName(db, `k_staff=eq.${row.k_staff}`);
}

/**
 * A person's display name from `public.person`, or null.
 *
 * Exported for the approval queue (task 044), which needs the mapped parent's
 * name beside their address: the portal's own signoff_student_relations is
 * gated on app.current_is_admin() and so returns nothing to the service role.
 * A second copy of "first and last, trimmed, empty is null" is a second thing
 * to keep in step.
 */
export async function personName(db: SupabaseClient, filter: string): Promise<string | null> {
  const rows = await db.select<{ first_name: string | null; last_name: string | null }>(
    'person',
    `${filter}&select=first_name,last_name&limit=1`,
  );
  const p = rows[0];
  if (p === undefined) return null;
  const name = [p.first_name, p.last_name]
    .map((n) => (n ?? '').trim())
    .filter((n) => n.length > 0)
    .join(' ');
  return name.length > 0 ? name : null;
}
