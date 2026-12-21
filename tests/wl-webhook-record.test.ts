import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '../src/supabase/client.js';
import type { AppointmentEventResult } from '../src/sync/wl-appointment-event.js';
import { closeDelivery, deliveryResultOf, openDelivery } from '../src/sync/wl-webhook-record.js';

/** What `wl_webhook_delivery` (0092) keeps of a delivery, for the daily digest. */
describe('recording a webhook delivery', () => {
  it('stores ids only, with no outcome until the work is over', async () => {
    const insert = vi.fn(() => Promise.resolve([{ id: 'd1' }]));
    const update = vi.fn(() => Promise.resolve([]));
    const db = { insert, update } as unknown as SupabaseClient;
    const id = await openDelivery(db, '111111', { topic: 't', kAppointment: '1', uid: '2' });
    expect(insert).toHaveBeenCalledWith('wl_webhook_delivery', [
      { k_business: '111111', topic: 't', k_appointment: '1', uid: '2' },
    ]);
    await closeDelivery(db, id, { outcome: 'held', reason: 'no-parent' });
    expect(update).toHaveBeenCalledWith(
      'wl_webhook_delivery',
      { outcome: 'held', reason: 'no-parent' },
      'id=eq.d1',
    );
  });

  it('names every result, with the reason where there is one', () => {
    const cases: Array<[AppointmentEventResult, string, string | null]> = [
      [{ kind: 'signoff', result: { kind: 'sent' } }, 'sent', null],
      [{ kind: 'signoff', result: { kind: 'awaiting-approval' } }, 'awaiting-approval', null],
      [{ kind: 'signoff', result: { kind: 'skipped', reason: 'no-parent' } }, 'held', 'no-parent'],
      [{ kind: 'not-attended', idVisit: '6' }, 'not-attended', '6'],
      [{ kind: 'not-stored-yet', reason: 'not-in-wl-list' }, 'not-stored-yet', 'not-in-wl-list'],
      [{ kind: 'not-eligible' }, 'not-eligible', null],
      [{ kind: 'lock-busy' }, 'lock-busy', null],
    ];
    for (const [event, outcome, reason] of cases) {
      expect(deliveryResultOf(event)).toEqual({ outcome, reason });
    }
  });

  // The detail is the mail server's own text: log material, not a record.
  it('does not store what the mail server said', () => {
    expect(
      deliveryResultOf({ kind: 'signoff', result: { kind: 'send-failed', detail: 'smtp x' } }),
    ).toEqual({ outcome: 'send-failed', reason: null });
  });
});
