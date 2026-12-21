/**
 * The pass that sends lessons an admin has approved (task 044, HRRAFEBAV-182).
 *
 * WHY SENDING IS A SEPARATE PASS AND NOT PART OF THE APPROVAL. The portal
 * records the approval in the database first and calls the service second.
 * That order is the point: if the HTTP call fails - a cold start, a network
 * blip - nothing is lost, because the approval is already stored and this pass
 * picks the lesson up on the next run. An implementation where the admin's
 * click only fires an HTTP request LOSES THE CLICK when the request fails, and
 * the admin has no way to tell that from a slow one.
 *
 * So the stored approval is authoritative and the immediate send is an
 * optimisation. This file is the authoritative half.
 *
 * WHY IT RE-CHECKS WHAT THE QUEUE ALREADY SHOWED. An approval says "this was
 * right when I looked at it", not "send this whatever happens afterwards".
 * Between the click and the send, WellnessLiving can unmark the attendance, an
 * admin can remove the mapping, and a relationship can be changed to one that
 * may not sign. The same re-check protects the send-now endpoint, which must
 * not trust that its caller checked.
 */

import {
  currentVisit,
  ID_VISIT_ATTENDED,
  buildPrefillUrl,
  chooseRecipient,
  formatLessonDate,
  formatLessonTime,
  parentMapping,
  personName,
  signoffEmail,
} from './lesson-signoff.js';
import { fieldsOf, type ReminderRow } from './lesson-signoff-remind.js';
import { dropdownValues, unmatchedDropdowns } from './lesson-signoff-options.js';
import type { SignoffConfig } from '../config/schema.js';
import type { SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';

/**
 * The columns a release needs - the SAME set the reminder ladder reads, and
 * `fieldsOf` below is the reminder's own mapper.
 *
 * Deliberately not a second interface with its own column list. The form fields
 * are snapshotted on the row and three places now rebuild a link from them
 * (first send, reminder, release); a third copy of "which columns and how they
 * map" is a third thing to keep in step, and the link the admin approved
 * differing from the link that is emailed is the one failure a review gate must
 * not have.
 */
const RELEASE_COLUMNS =
  'id,k_visit,uid,status,sent_at,reminder_count,dtl_start_local,student_name,teacher_name,course_code,fi_title,sent_to';

/** `status = 'pending' and approved_at is not null` - approved, not yet sent. */
export async function approvedUnsent(db: SupabaseClient, kBusiness: string): Promise<string[]> {
  const rows = await db.selectAll<{ id: string }>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&status=eq.pending&approved_at=not.is.null` +
      `&select=id&order=dt_start_utc.asc`,
  );
  return rows.map((r) => r.id);
}

export type ReleaseResult =
  | { readonly kind: 'sent' }
  /** Not approved, or already sent: another run or the send-now endpoint got there first. */
  | { readonly kind: 'not-due' }
  /** WL no longer marks the lesson attended. Nothing sent, nothing rewritten. */
  | { readonly kind: 'not-attended' }
  /**
   * The lesson was rescheduled after this row was written, so the form would
   * print a date WL no longer has. Nothing sent; the next sign-off pass rewrites
   * the row with the current date and it can go out then.
   */
  | { readonly kind: 'date-changed' }
  /** The mapping went away, or became a relationship that may not sign. */
  | { readonly kind: 'no-parent' }
  /** A snapshotted field the form needs is missing. */
  | { readonly kind: 'missing-detail' }
  /**
   * The approval chose an address instead of the mapped parent, and this
   * deployment does not allow that (task 045). NOTHING IS SENT - not to the
   * chosen address, and emphatically not to the parent instead, which would be
   * the form going somewhere the admin did not choose.
   */
  | { readonly kind: 'override-not-allowed' }
  | { readonly kind: 'send-failed'; readonly detail: string };

interface ApprovalRow extends ReminderRow {
  readonly approved_at: string | null;
  readonly dt_start_utc: string;
}

/**
 * Sends one approved lesson, re-checking at send time.
 *
 * Shared by this pass and the send-now endpoint, so an approval can never be
 * acted on without the checks below - whichever door it comes through.
 */
export async function releaseApprovedLesson(
  db: SupabaseClient,
  smtp: SmtpClient,
  signoff: SignoffConfig,
  lessonId: string,
  nowIso: string,
): Promise<ReleaseResult> {
  const rows = await db.select<ApprovalRow>(
    'lesson_signoff',
    `id=eq.${lessonId}&select=${RELEASE_COLUMNS},approved_at,dt_start_utc&limit=1`,
  );
  const row = rows[0];
  // Gone, never approved, or already past pending. All one answer on purpose:
  // the caller's next move is the same, and this pass must be safe to run twice.
  if (row === undefined || row.approved_at === null || row.status !== 'pending') {
    return { kind: 'not-due' };
  }

  // RE-CHECK 1: is it still attended? WL changes visit outcomes after the fact,
  // and a lesson that did not happen must not have a form sent about it.
  const a = await currentVisit(db, row.k_visit);
  if (a === undefined || a.id_visit !== ID_VISIT_ATTENDED) return { kind: 'not-attended' };
  // And is it still on the day the form would say?
  if (Date.parse(a.dt_start_utc) !== Date.parse(row.dt_start_utc)) return { kind: 'date-changed' };

  // RE-CHECK 2: is there still somebody who may sign? Resolved fresh rather
  // than taken from the approval, because the mapping is exactly what an admin
  // may have been fixing in the meantime.
  if (row.uid === null) return { kind: 'no-parent' };
  const recipient = chooseRecipient(await parentMapping(db, row.uid));
  if ('skip' in recipient) {
    // Recorded as skipped, not left pending, so it stops appearing in the queue
    // as something the admin can release. The approval is KEPT: re-mapping the
    // parent makes it sendable again without a second click, and
    // processLessonSignoff re-evaluates skipped rows every run.
    await db.update(
      'lesson_signoff',
      { status: 'skipped', skip_reason: 'no-parent' },
      `id=eq.${lessonId}&status=eq.pending`,
    );
    return { kind: 'no-parent' };
  }

  // RE-CHECK 4: may this deployment send anywhere but the mapped parent?
  //
  // Enforced HERE rather than at the endpoint, so it covers the hourly release
  // pass as well as the immediate send. A deployment with the flag off refuses
  // the lesson outright - it does NOT quietly send to the parent instead, which
  // would be the form going somewhere the admin did not choose, through the
  // backstop that exists to make their click safe.
  if (row.sent_to !== null && !signoff.allowTestRecipient) {
    return { kind: 'override-not-allowed' };
  }

  const fields = fieldsOf(row);
  if (fields === null) return { kind: 'missing-detail' };
  // A teacher, course or FI the form has no option for: the parent would meet
  // a blank required dropdown. Refused like a missing detail, nothing written -
  // once the studio adds the option, the next release pass sends it.
  if (unmatchedDropdowns(dropdownValues(fields), signoff).length > 0) {
    return { kind: 'missing-detail' };
  }

  // The greeting names the PARENT even when `sent_to` redirects the delivery:
  // task 045's whole point is that a test send is the real email, with only the
  // destination changed. A tester wants to read what the family would read.
  const mail = signoffEmail({
    ...fields,
    lessonTime: formatLessonTime(row.dtl_start_local) ?? '',
    kVisit: row.k_visit,
    url: buildPrefillUrl(signoff, fields),
    firstName: recipient.firstName,
  });
  // WHERE IT GOES. `sent_to` is set only when an admin chose an address at
  // approval time (0087); the parent is STILL resolved above in that case,
  // because re-check 2 asks whether anybody may sign for this student and a
  // chosen address does not answer that. Only the destination changes.
  //
  // Read from the ROW rather than passed in, so the hourly pass and the
  // send-now endpoint cannot disagree about where one approval was addressed.
  const result = await smtp.send({
    to: row.sent_to ?? recipient.email,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  if (!result.ok) return { kind: 'send-failed', detail: result.detail ?? 'unknown error' };

  // `status=eq.pending` in the filter, so two runs racing each other cannot
  // both claim the send - the second update matches nothing.
  // `sent_to` is not written here - the approval already put it there, or left
  // it null. Null keeps meaning "the mapped parent, resolved fresh", which is
  // what the reminder ladder then does, and why a corrected mapping still
  // redirects it.
  await db.update(
    'lesson_signoff',
    { status: 'sent', sent_at: nowIso },
    `id=eq.${lessonId}&status=eq.pending`,
  );
  return { kind: 'sent' };
}

/** A local stamp opens with its date; anything else is not one. */
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}/;

/**
 * Today, as the STUDIO's calendar reads it: `YYYY-MM-DD`.
 *
 * WHY THE PORTAL IS NOT ALLOWED TO ASK ITS OWN CLOCK. The portal renders these
 * queues on a server whose clock is UTC, and the studio is five hours behind
 * it. Between 7pm and midnight local, a UTC "today" is already tomorrow - so
 * every row on the page would read a day older than it is, every evening, and
 * a lesson taught this afternoon would be announced as waiting since
 * yesterday. The timezone is configuration (`SIGNOFF_TIMEZONE`) and it is
 * configured HERE, so the answer is computed here and sent as a date.
 *
 * ONE DATE FOR THE WHOLE PAYLOAD, not an age per row: ages are a subtraction,
 * and the reader that draws them can do it. What it cannot do is know which
 * midnight to count from.
 */
export function studioToday(timeZone: string, now: Date = new Date()): string {
  // Assembled from parts rather than from a locale's format string: a locale
  // that prints 09/12/2026 would be a silent off-by-three-months.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const at = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${at('year')}-${at('month')}-${at('day')}`;
}

/**
 * One row of the approval queue, as the portal renders it.
 *
 * `url` IS THE LINK THAT WILL BE EMAILED, built here by the same
 * `buildPrefillUrl` the send uses, from the same row. The portal is given the
 * finished link and never assembles one: a second builder in the other
 * repository could drift from this one, and then the admin approves a link that
 * looks right while a different link is emailed. That is the one failure a
 * review gate must not have, so the builder stays in the service that sends.
 */
export interface AwaitingLesson {
  readonly id: string;
  readonly k_visit: string;
  /** "Tuesday, November 24, 2026" - the local lesson date, never shifted. */
  readonly lesson_date: string | null;
  /**
   * The same local date as `YYYY-MM-DD`, so the portal can say how long this
   * row has been waiting.
   *
   * CARRIED FOR THE SAME REASON `UnmappedLesson` carries one: an age in days
   * is today minus the lesson's date, and "Tuesday, November 24, 2026" cannot
   * be subtracted from anything without parsing English back into a date in
   * the other repository. One slice here is cheaper and cannot be got wrong.
   */
  readonly lesson_date_iso: string | null;
  /** "5:30 PM". */
  readonly lesson_time: string | null;
  readonly student_name: string | null;
  readonly teacher_name: string | null;
  readonly course_code: string;
  readonly fi_title: string | null;
  /** The mapped parent's name, or null when the mapping is an address only. */
  readonly parent_name: string | null;
  readonly parent_email: string | null;
  readonly relationship_type: string | null;
  readonly url: string | null;
  readonly approved_at: string | null;
}

/**
 * How many student lookups run at once in the two queue readers.
 *
 * NOT ONE, and not all of them. Serially, 64 students took **18-20 seconds**
 * and blew the portal's timeout, so the approvals page said "the royalty
 * service did not answer" while the service was busy answering. All at once
 * would mean up to 200 simultaneous requests to render one page.
 *
 * Measured against the dev database, same 64 students:
 *
 * | width |  time |
 * |-------|-------|
 * |     8 |  4.2s |
 * |    16 |  3.1s |
 * |    24 |  2.3s |
 * |    32 |  1.6s |
 *
 * 24 is where the curve has flattened enough that the next doubling buys less
 * than a second. At the 200-lesson cap that is nine waves, still inside the
 * read's budget.
 *
 * THE REAL FIX IS FEWER ROUND TRIPS, and it is not available: the mapping lives
 * in the portal's `app` schema, this client addresses `public`, and the only
 * door is `signoff_parent_recipient`, one student at a time.
 * `signoff_admin_roster` would answer for all of them in one call and is
 * granted to `service_role`, but it returned **0 rows** when called that way
 * on 10 Dec 2026 - it is written for the portal's own session. A bulk recipient
 * function in `public` is the answer if this ever gets slow again.
 */
const MAPPING_LOOKUPS_AT_ONCE = 24;

/**
 * Resolve one answer per key, in waves of `MAPPING_LOOKUPS_AT_ONCE`.
 *
 * SHARED BY BOTH READERS SINCE 16 DEC 2026, and the reason is a bug: the
 * batching was written for `awaitingMapping` on 10 Dec and the queue's own loop
 * was left awaiting one lookup per LESSON. It did not show while the queue was
 * short. With 200 lessons waiting behind the approval gate it took **23.3
 * seconds** measured against production - past the portal's 20-second abort, so
 * every load of the approvals page logged `unreachable` and the studio saw a
 * red banner instead of its queue. One loop in two places is how one of them
 * gets fixed.
 *
 * KEYED, so the caller indexes by uid rather than by position: the rows are
 * lessons and the keys are the distinct students behind them, and nothing
 * should have to hold those two lists in step.
 */
async function resolveInBatches<T>(
  keys: readonly string[],
  resolve: (key: string) => Promise<T>,
): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  for (let i = 0; i < keys.length; i += MAPPING_LOOKUPS_AT_ONCE) {
    const batch = keys.slice(i, i + MAPPING_LOOKUPS_AT_ONCE);
    // Paired with its key inside the wave rather than zipped by index
    // afterwards: Promise.all preserves order, but a reader should not have to
    // know that to believe the map.
    const answers = await Promise.all(batch.map(async (key) => [key, await resolve(key)] as const));
    for (const [key, value] of answers) out.set(key, value);
  }
  return out;
}

/** The queue's rows: pending, not yet approved, for this business. */
function awaitingFilter(kBusiness: string): string {
  return `k_business=eq.${kBusiness}&status=eq.pending&approved_at=is.null`;
}

/** What one page of the queue cannot say about the whole of it. */
export interface QueueSummary {
  /** Every lesson waiting, not only the page's - the figure the tile shows. */
  readonly total: number;
  /** The oldest waiting lesson's local date, `YYYY-MM-DD`, or null when none. */
  readonly oldestDateIso: string | null;
}

/**
 * The queue's true size and its oldest lesson, for a paged read.
 *
 * WHY IT IS ITS OWN READ. A page knows only its own rows: counting them told
 * the portal "200 lessons" while 221 waited (the read's cap), and "oldest
 * waiting" taken from page 3 is not the oldest. Both are asked of the whole
 * set - a count and a one-row read in the queue's own order - and cost no
 * parent lookups at all.
 */
export async function awaitingApprovalSummary(
  db: SupabaseClient,
  kBusiness: string,
): Promise<QueueSummary> {
  const filter = awaitingFilter(kBusiness);
  const [total, oldest] = await Promise.all([
    db.count('lesson_signoff', filter),
    db.select<{ dtl_start_local: string }>(
      'lesson_signoff',
      `${filter}&select=dtl_start_local&order=dt_start_utc.asc,id.asc&limit=1`,
    ),
  ]);
  const first = oldest[0]?.dtl_start_local;
  return {
    total,
    oldestDateIso: first !== undefined && LOCAL_DATE.test(first) ? first.slice(0, 10) : null,
  };
}

/**
 * Every lesson waiting for an admin: `status = 'pending' and approved_at is
 * null`, oldest first.
 *
 * THE MIRROR OF `approvedUnsent`, and the two conditions are opposites on
 * purpose - a lesson is in exactly one of the two sets, so nothing can be both
 * waiting to be approved and waiting to be sent.
 *
 * The parent is resolved per STUDENT rather than joined, because the mapping
 * lives in the portal's `app` schema and this client addresses `public` only -
 * the same constraint that shaped task 042's reads. If that ever stops being
 * enough, the answer is a view in `public`, not a copy of the mapping here.
 *
 * PER STUDENT, NOT PER LESSON, AND IN WAVES. Until 16 Dec 2026 this awaited one
 * mapping lookup per row and then one name lookup per row inside the same loop:
 * 200 lessons meant up to 400 round trips, one after another, measured at
 * **23.3 seconds** against production while the portal gives up at 20. The 200
 * lessons waiting that day belonged to **75 students**, so the lesson count was
 * never the right unit - a student's mapping is one answer however many lessons
 * they are holding.
 */
export async function awaitingApproval(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
  limit = 200,
  offset = 0,
): Promise<AwaitingLesson[]> {
  // `select`, NOT `selectAll`. selectAll pages until a short page comes back
  // and sets its own limit and offset to do it, so it REFUSES a query that
  // carries a limit of its own - a bounded queue is the one thing it cannot
  // express. Calling it with `limit=` threw a SupabaseError before a single
  // request left the process, which the route turned into a 500 and the portal
  // showed as "the royalty service refused this portal's request".
  //
  // One request with a limit is also what this read actually wants: the queue
  // is a page an admin reads by hand, and far more than `limit` rows is a
  // backlog to be counted, not a list to be rendered.
  //
  // PAGED BY OFFSET (16 Dec 2026), the way /admin pages its roster: the portal
  // asks for one page of the queue at a time, and only that page's students
  // are resolved. `id` breaks ties in the order - lessons share a start time
  // (every 5:30 PM slot), and an order with ties may hand the same row to two
  // pages and none to another.
  const rows = await db.select<ApprovalRow>(
    'lesson_signoff',
    `${awaitingFilter(kBusiness)}&select=${RELEASE_COLUMNS},approved_at` +
      `&order=dt_start_utc.asc,id.asc&limit=${String(limit)}` +
      (offset > 0 ? `&offset=${String(offset)}` : ''),
  );

  // Every distinct student behind these lessons, resolved before the rows are
  // built rather than during. `filter` before `Set` so a queue of rows with no
  // uid asks for nothing at all.
  const mappings = await resolveInBatches(
    [...new Set(rows.map((r) => r.uid).filter((u): u is string => u !== null))],
    (uid) => parentMapping(db, uid),
  );

  // THE NAME IS A SECOND ROUND TRIP, and it used to sit inside the row loop,
  // awaited in the middle of an object literal where it did not look like one.
  // Keyed by the PARENT's uid, which several students can share - a guardian
  // mapped to three children is one lookup, not three.
  const parentNames = await resolveInBatches(
    [
      ...new Set(
        [...mappings.values()]
          .map((m) => m?.parent_uid ?? null)
          .filter((u): u is string => u !== null),
      ),
    ],
    (uid) => personName(db, `uid=eq.${uid}`),
  );

  const out: AwaitingLesson[] = [];
  for (const row of rows) {
    const mapping = row.uid === null ? null : (mappings.get(row.uid) ?? null);
    const recipient = chooseRecipient(mapping);
    const fields = fieldsOf(row);
    out.push({
      id: row.id,
      k_visit: row.k_visit,
      lesson_date: formatLessonDate(row.dtl_start_local),
      // A slice, not a Date: reading the local stamp as UTC moves an evening
      // lesson to the following day, which would age it wrongly by one.
      lesson_date_iso: LOCAL_DATE.test(row.dtl_start_local)
        ? row.dtl_start_local.slice(0, 10)
        : null,
      lesson_time: formatLessonTime(row.dtl_start_local),
      student_name: row.student_name,
      teacher_name: row.teacher_name,
      course_code: row.course_code,
      fi_title: row.fi_title,
      parent_name:
        mapping?.parent_uid === null || mapping?.parent_uid === undefined
          ? null
          : (parentNames.get(mapping.parent_uid) ?? null),
      // The address the send would use, not the one stored on the mapping: they
      // differ when the parent has a person row, and the admin must be shown
      // what will actually be emailed.
      parent_email: 'email' in recipient ? recipient.email : null,
      relationship_type: mapping?.relationship_type ?? null,
      // Null rather than a broken link when a snapshotted field is missing, or
      // when the form has no option for one of its dropdowns (the send would
      // refuse it as missing-detail). The row still appears, because a lesson
      // the admin cannot release is still something they need to see.
      url:
        fields === null || unmatchedDropdowns(dropdownValues(fields), signoff).length > 0
          ? null
          : buildPrefillUrl(signoff, fields),
      approved_at: row.approved_at,
    });
  }
  return out;
}

/**
 * One lesson that cannot be sent because nobody is mapped to sign for it.
 *
 * NO `url` AND NO PARENT FIELDS, and the absence is the type's whole point.
 * `AwaitingLesson` carries a prefilled link because an admin is about to
 * release it; there is nothing to release here, so building a link would invite
 * a Send button that can only fail. The address is missing by definition - that
 * is why the row is in this list.
 *
 * `uid` IS CARRIED so the reader can group by the student rather than by the
 * name. Two children can share a name, and merging their lessons under one
 * heading would send an admin to map a parent for the wrong one.
 */
export interface UnmappedLesson {
  readonly id: string;
  readonly k_visit: string;
  readonly uid: string | null;
  /** "Tuesday, November 24, 2026" - the local lesson date, never shifted. */
  readonly lesson_date: string | null;
  /**
   * The same local date as `YYYY-MM-DD`, for sorting and for a short range.
   *
   * Carried BECAUSE `lesson_date` cannot be ordered. A reader grouping these
   * by student wants "1-9 Dec" across the group, and deriving that from
   * "Tuesday, December 1, 2026" means parsing English back into a date. The
   * local date is sliced off `dtl_start_local` and never shifted into UTC.
   */
  readonly lesson_date_iso: string | null;
  /** "5:30 PM". */
  readonly lesson_time: string | null;
  readonly student_name: string | null;
  readonly teacher_name: string | null;
  readonly course_code: string;
  readonly fi_title: string | null;
}

/**
 * Every lesson held back for want of a parent - `status = 'skipped'` with
 * `skip_reason = 'no-parent'` - SPLIT BY WHETHER THAT IS STILL TRUE.
 *
 * WHY THE STORED REASON IS NOT TRUSTED, which is the whole point of this
 * function. `skip_reason` records what was true when the lesson was processed,
 * not what is true now. An admin maps the parent afterwards and the row is not
 * rewritten until `processLessonSignoff` next runs - and with the `sync`
 * workflow switched off, that is never.
 *
 * MEASURED on the dev database, 10 Dec 2026, with the workflow off since 9 Dec:
 * of 64 students in this set, **57 were already mapped** - 103 lessons of 115.
 * A list built from the stored column alone was wrong about 89% of its rows,
 * and wrong in the way that destroys a worklist: it sent an admin to map a
 * parent who was already mapped, on a page headed "Waiting on a parent
 * mapping". The first student checked by hand, William O'Brien, read **Ready**
 * on the roster while five of his lessons sat here.
 *
 * So the mapping is resolved LIVE, per student, exactly as `awaitingApproval`
 * does for the queue - and through `chooseRecipient`, the same predicate the
 * sync itself applies, so "may this person sign" is not written twice.
 *
 * THE OTHER HALF IS SIMPLY NOT HERE. A lesson whose student has been mapped
 * since is not waiting on an admin; it is waiting on a sync run, and nothing
 * anyone could click would hurry it. It was briefly reported as a count beside
 * this list and taken out again - a line saying "nothing to do about these"
 * earns no room on a page whose whole job is to show what needs doing.
 *
 * ONE LOOKUP PER STUDENT, not per lesson: the five lessons behind one missing
 * mapping share one answer, and this set is lessons-per-student by nature.
 */
export async function awaitingMapping(
  db: SupabaseClient,
  kBusiness: string,
  limit = 200,
): Promise<UnmappedLesson[]> {
  // `select` with a limit, not `selectAll` - see the note in `awaitingApproval`.
  //
  // Typed `ReminderRow`, not `ApprovalRow`: `approved_at` is not in the column
  // list, and a type that claims a column the query never asked for is how a
  // reader ends up trusting an undefined.
  const rows = await db.select<ReminderRow>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&status=eq.skipped&skip_reason=eq.no-parent` +
      `&select=${RELEASE_COLUMNS}&order=dt_start_utc.asc&limit=${String(limit)}`,
  );

  // ONE LOOKUP PER STUDENT, AND THEY GO AT ONCE.
  //
  // Serially this was measured at 18-20 SECONDS against the dev database - 64
  // students behind 115 lessons, each a round trip of its own. The portal gives
  // this route 8 seconds, so the page it feeds showed "the royalty service did
  // not answer" while the service was busy answering. A read an admin waits on
  // cannot be a loop of round trips.
  //
  // Bounded rather than all at once: 200 lessons is up to 200 students, and
  // firing 200 simultaneous requests at PostgREST to render one page trades a
  // slow read for an unkind one.
  const students = [...new Set(rows.map((r) => r.uid).filter((u): u is string => u !== null))];
  const signable = await resolveInBatches(
    students,
    async (uid) => !('skip' in chooseRecipient(await parentMapping(db, uid))),
  );

  const lessons: UnmappedLesson[] = [];

  for (const row of rows) {
    // A row with no uid can never be resolved, so it stays in the actionable
    // list: it is at least a lesson somebody has to look at.
    if (row.uid !== null && signable.get(row.uid) === true) continue;

    lessons.push({
      id: row.id,
      k_visit: row.k_visit,
      uid: row.uid,
      lesson_date: formatLessonDate(row.dtl_start_local),
      // A slice, not a Date: `new Date(...).toISOString()` would read the local
      // stamp as UTC and move a 20:30 lesson to the following day. Null rather
      // than a malformed slice when the stamp is not a date at all, so a reader
      // sorting on this never compares "nnel" against a real one.
      lesson_date_iso: LOCAL_DATE.test(row.dtl_start_local)
        ? row.dtl_start_local.slice(0, 10)
        : null,
      lesson_time: formatLessonTime(row.dtl_start_local),
      student_name: row.student_name,
      teacher_name: row.teacher_name,
      course_code: row.course_code,
      fi_title: row.fi_title,
    });
  }
  return lessons;
}
