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
  formatLessonTime,
  parentMapping,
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
  'id,k_visit,uid,status,sent_at,reminder_count,dtl_start_local,student_name,teacher_name,course_code,fi_title';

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

  const fields = fieldsOf(row);
  if (fields === null) return { kind: 'missing-detail' };

  const mail = signoffEmail({
    ...fields,
    lessonTime: formatLessonTime(row.dtl_start_local) ?? '',
    kVisit: row.k_visit,
    url: buildPrefillUrl(signoff, fields),
  });
  const result = await smtp.send({ to: recipient.email, subject: mail.subject, text: mail.text });
  if (!result.ok) return { kind: 'send-failed', detail: result.detail ?? 'unknown error' };

  // `status=eq.pending` in the filter, so two runs racing each other cannot
  // both claim the send - the second update matches nothing.
  await db.update(
    'lesson_signoff',
    { status: 'sent', sent_at: nowIso },
    `id=eq.${lessonId}&status=eq.pending`,
  );
  return { kind: 'sent' };
}
