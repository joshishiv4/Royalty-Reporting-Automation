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
    `id=eq.${lessonId}&select=${RELEASE_COLUMNS},approved_at&limit=1`,
  );
  const row = rows[0];
  // Gone, never approved, or already past pending. All one answer on purpose:
  // the caller's next move is the same, and this pass must be safe to run twice.
  if (row === undefined || row.approved_at === null || row.status !== 'pending') {
    return { kind: 'not-due' };
  }

  // RE-CHECK 1: is it still attended? WL changes visit outcomes after the fact,
  // and a lesson that did not happen must not have a form sent about it.
  const attendance = await db.select<{ id_visit: string | null }>(
    'attendance',
    `k_visit=eq.${row.k_visit}&select=id_visit&limit=1`,
  );
  const a = attendance[0];
  if (a === undefined || a.id_visit !== ID_VISIT_ATTENDED) return { kind: 'not-attended' };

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
 * Every lesson waiting for an admin: `status = 'pending' and approved_at is
 * null`, oldest first.
 *
 * THE MIRROR OF `approvedUnsent`, and the two conditions are opposites on
 * purpose - a lesson is in exactly one of the two sets, so nothing can be both
 * waiting to be approved and waiting to be sent.
 *
 * The parent is resolved per row rather than joined, because the mapping lives
 * in the portal's `app` schema and this client addresses `public` only - the
 * same constraint that shaped task 042's reads. One extra call per row, on a
 * list an admin reads by hand; if that ever matters, the answer is a view in
 * `public`, not a copy of the mapping here.
 */
export async function awaitingApproval(
  db: SupabaseClient,
  kBusiness: string,
  signoff: SignoffConfig,
  limit = 200,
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
  const rows = await db.select<ApprovalRow>(
    'lesson_signoff',
    `k_business=eq.${kBusiness}&status=eq.pending&approved_at=is.null` +
      `&select=${RELEASE_COLUMNS},approved_at&order=dt_start_utc.asc&limit=${String(limit)}`,
  );

  const out: AwaitingLesson[] = [];
  for (const row of rows) {
    const mapping = row.uid === null ? null : await parentMapping(db, row.uid);
    const recipient = chooseRecipient(mapping);
    const fields = fieldsOf(row);
    out.push({
      id: row.id,
      k_visit: row.k_visit,
      lesson_date: formatLessonDate(row.dtl_start_local),
      lesson_time: formatLessonTime(row.dtl_start_local),
      student_name: row.student_name,
      teacher_name: row.teacher_name,
      course_code: row.course_code,
      fi_title: row.fi_title,
      parent_name:
        mapping?.parent_uid === null || mapping?.parent_uid === undefined
          ? null
          : await personName(db, `uid=eq.${mapping.parent_uid}`),
      // The address the send would use, not the one stored on the mapping: they
      // differ when the parent has a person row, and the admin must be shown
      // what will actually be emailed.
      parent_email: 'email' in recipient ? recipient.email : null,
      relationship_type: mapping?.relationship_type ?? null,
      // Null rather than a broken link when a snapshotted field is missing. The
      // row still appears, because a lesson the admin cannot release is still
      // something they need to see.
      url: fields === null ? null : buildPrefillUrl(signoff, fields),
      approved_at: row.approved_at,
    });
  }
  return out;
}
