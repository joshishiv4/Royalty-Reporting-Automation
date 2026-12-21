import type { SupabaseClient } from '../supabase/client.js';
import type { AppointmentEventResult } from './wl-appointment-event.js';

/**
 * Records each verified WellnessLiving delivery in `wl_webhook_delivery` (0092),
 * so the end-of-day digest can say which lessons WL told us about.
 *
 * TWO WRITES: the row before the work, its outcome after. A function killed half
 * way leaves the outcome null - "did not finish" - instead of leaving nothing,
 * which would read as a delivery WL never sent.
 *
 * THE RECORD NEVER COSTS THE WORK. The caller carries on when a write here fails:
 * a sign-off matters more than the note saying it happened.
 */

const TABLE = 'wl_webhook_delivery';

/** What the webhook did with a delivery. The digest words each one. */
export type DeliveryOutcome =
  /** The form was emailed. */
  | 'sent'
  | 'awaiting-approval'
  /** Not sendable; reason is the skip reason. */
  | 'held'
  | 'already-done'
  | 'gone'
  | 'send-failed'
  /** WL does not say attended; reason is WL's status code. */
  | 'not-attended'
  | 'not-eligible'
  /** Left to the sync; reason is a NotStoredReason. */
  | 'not-stored-yet'
  | 'lock-busy'
  /** Never looked at; reason says why. */
  | 'not-acted'
  /** A WL or database call threw. */
  | 'failed';

export interface DeliveryResult {
  readonly outcome: DeliveryOutcome;
  readonly reason: string | null;
}

export interface Delivery {
  readonly topic: string | null;
  readonly kAppointment: string | null;
  readonly uid: string | null;
}

/** Inserts the delivery and returns its id. */
export async function openDelivery(
  db: SupabaseClient,
  kBusiness: string,
  delivery: Delivery,
): Promise<string> {
  const rows = await db.insert<{ id?: string }>(TABLE, [
    {
      k_business: kBusiness,
      topic: delivery.topic,
      k_appointment: delivery.kAppointment,
      uid: delivery.uid,
    },
  ]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('wl_webhook_delivery returned no id');
  return id;
}

export async function closeDelivery(
  db: SupabaseClient,
  id: string,
  result: DeliveryResult,
): Promise<void> {
  await db.update(TABLE, { outcome: result.outcome, reason: result.reason }, `id=eq.${id}`);
}

/** The recorded form of what processAppointmentEvent returned. */
export function deliveryResultOf(event: AppointmentEventResult): DeliveryResult {
  switch (event.kind) {
    case 'not-stored-yet':
      return { outcome: 'not-stored-yet', reason: event.reason };
    case 'not-attended':
      return { outcome: 'not-attended', reason: event.idVisit };
    case 'not-eligible':
    case 'lock-busy':
      return { outcome: event.kind, reason: null };
    case 'signoff':
      // `send-failed` carries mail-server text in `detail`; it stays in the log.
      return event.result.kind === 'skipped'
        ? { outcome: 'held', reason: event.result.reason }
        : { outcome: event.result.kind, reason: null };
  }
}
