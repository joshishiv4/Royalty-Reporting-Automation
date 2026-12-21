import { waitUntil } from '@vercel/functions';
import { loadConfig } from '../src/config/index.js';
import type { AppConfig } from '../src/config/schema.js';
import {
  diagnoseWlRejection,
  summariseWlDelivery,
  wlSignatureScheme,
} from '../src/http/wl-webhook.js';
import { createLogger, type Logger } from '../src/logging/logger.js';
import { credentialValues, scrubMessage } from '../src/logging/redact.js';
import { SupabaseClient } from '../src/supabase/client.js';
import { missingSignoffSettings } from '../src/sync/lesson-signoff.js';
import {
  type AppointmentEventResult,
  type AppointmentRef,
  appointmentEventDepsFor,
  appointmentRef,
  isAppointmentTopic,
  processAppointmentEvent,
} from '../src/sync/wl-appointment-event.js';
import {
  closeDelivery,
  type Delivery,
  type DeliveryResult,
  deliveryResultOf,
  openDelivery,
} from '../src/sync/wl-webhook-record.js';

/**
 * WellnessLiving's webhook (task 041).
 *
 * STAGE 1, LISTEN: verify the signature and log what arrived. STAGE 2, ACT: an
 * appointment delivery for our business re-reads that visit from WL and, if it
 * is an attended sign-off lesson, sends the sign-off email at once instead of at
 * the next hourly pass. The work is src/sync/wl-appointment-event.ts; this file
 * is the door. The hourly sync stays the backstop: anything not done here - a
 * visit not stored yet, a busy lock, a failure - it does at its next run.
 *
 * HOW A DELIVERY GETS HERE. The URL WellnessLiving holds is the student portal's
 * root (`spin-dj-pathways`). Its proxy.ts passes a `POST /` from
 * `User-Agent: Wellnessliving.Webhook` on to this route with the raw bytes and
 * headers unchanged, and hands our status code back to WellnessLiving.
 *
 * THE STATUS CODE IS THE CONTRACT. WellnessLiving retries any non-2xx with
 * backoff for up to 3 days, and stops on a 2xx. So: a bad or missing signature,
 * or no key configured, answers 401 and the delivery comes back later; only a
 * verified delivery is answered 200. A refusal is logged as `wl_webhook_rejected`
 * with a diagnosis. The work runs AFTER the 200, so its outcome never changes
 * the answer: a failure there is the hourly sync's to recover, not WL's to retry.
 *
 * WEB-STANDARD HANDLER, NOT (req, res), for the raw body: the signature is over
 * the exact bytes, and a parsed body serialised again would not match. The body
 * is read once, as bytes, verified, and only then parsed.
 *
 * EVERY VERIFIED DELIVERY FOR OUR BUSINESS IS RECORDED (wl_webhook_delivery,
 * 0092) before it is acted on, and its outcome after - the end-of-day digest
 * reads them. A record that cannot be written is logged and the work goes on.
 *
 * ANSWERS AT ONCE. WellnessLiving times out after 5 seconds; logging and the
 * work run under Vercel's waitUntil, after the answer.
 *
 * Requires: WL_WEBHOOK_KEY (the webhook_key WellnessLiving issued). Unset = 401
 * to everyone, the same answer as a wrong signature. Acting also needs the
 * sign-off settings (SIGNOFF_*, JOTFORM_*, SMTP_*) on Vercel; without them a
 * delivery is logged `wl_webhook_not_acted` and left to the hourly sync.
 */

/** Stores one delivery's outcome, once it is known. */
type CloseRecord = (result: DeliveryResult) => Promise<void>;

export interface WlWebhookRouteDeps {
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly loadConfig: () => Promise<AppConfig>;
  /** Where log lines go; the logger's default (stderr, which Vercel keeps) when absent. */
  readonly write?: (line: string) => void;
  /** Stage 2's work for one appointment delivery. The real one when absent. */
  readonly act?: (config: AppConfig, ref: AppointmentRef) => Promise<AppointmentEventResult>;
  /** Records a delivery and returns how to record its outcome. The real one when absent. */
  readonly record?: (config: AppConfig, delivery: Delivery) => Promise<CloseRecord>;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

const realAct = (config: AppConfig, ref: AppointmentRef): Promise<AppointmentEventResult> =>
  processAppointmentEvent(
    appointmentEventDepsFor(config, new SupabaseClient(config.supabase)),
    ref,
  );

const realRecord = async (config: AppConfig, delivery: Delivery): Promise<CloseRecord> => {
  const db = new SupabaseClient(config.supabase);
  const id = await openDelivery(db, config.wl.kBusiness, delivery);
  return (result) => closeDelivery(db, id, result);
};

export function makeWlWebhookRoute(deps: WlWebhookRouteDeps) {
  const act = deps.act ?? realAct;
  const record = deps.record ?? realRecord;
  return async function POST(request: Request): Promise<Response> {
    const key = process.env.WL_WEBHOOK_KEY;
    const rawBody = new Uint8Array(await request.arrayBuffer());

    const headers = request.headers;
    const presented = headers.get('x-signature-256');

    /** Work written after the answer, never costing it. */
    const later = (work: (log: Logger, config: AppConfig | null) => Promise<void> | void): void => {
      deps.waitUntil(
        (async () => {
          // A config that cannot be read must not cost the log line: it is the
          // only record that a delivery arrived. Acting does need it.
          let config: AppConfig | null = null;
          try {
            config = await deps.loadConfig();
          } catch {
            config = null;
          }
          const log = createLogger({
            level: 'info',
            secrets: [
              ...(config === null ? [] : credentialValues(config)),
              ...(key === undefined ? [] : [key, key.trim()]),
            ],
            ...(deps.write === undefined ? {} : { write: deps.write }),
          });
          await work(log, config);
        })(),
      );
    };

    const scheme = wlSignatureScheme(rawBody, presented, key);
    if (scheme === null) {
      // A REFUSAL IS LOGGED TOO (30 Nov 2026). ~30 deliveries were refused right
      // after deploy and the log said nothing, so "wrong key" could not be told
      // apart from "WL signs differently". The diagnosis carries booleans and
      // lengths only. The answer is still 401, so WL retries.
      later((log, config) => {
        log.warn('wl_webhook_rejected', {
          configRead: config !== null,
          userAgentIsWl: /^wellnessliving\.webhook/i.test(headers.get('user-agent')?.trim() ?? ''),
          ...diagnoseWlRejection(rawBody, presented, key),
          ...summariseWlDelivery(headers, rawBody, config?.wl.kBusiness ?? null),
        });
      });
      return json(401, { error: 'unauthorized' });
    }

    later(async (log, config) => {
      const summary = summariseWlDelivery(headers, rawBody, config?.wl.kBusiness ?? null);
      // WHICH scheme matched: today WL signs V1 (`sha256-hex-text/without-meta-php`,
      // measured 30 Nov 2026), not the V2 its guide describes. A `sha256/whole`
      // here means the subscription has moved to V2.
      log.info('wl_webhook_received', { configRead: config !== null, scheme, ...summary });

      const ref = appointmentRef(rawBody);
      const recordFailed = (error: unknown): void => {
        const message = error instanceof Error ? error.message : 'unknown error';
        log.warn('wl_webhook_record_failed', {
          error: config === null ? 'unknown error' : scrubMessage(message, config),
        });
      };
      let close: CloseRecord = () => Promise.resolve();
      if (config !== null && summary.business === 'ours') {
        try {
          close = await record(config, {
            topic: summary.topic,
            kAppointment: ref?.kAppointment ?? null,
            uid: ref?.uid ?? null,
          });
        } catch (error: unknown) {
          recordFailed(error);
        }
      }
      const finish = (result: DeliveryResult): Promise<void> => close(result).catch(recordFailed);

      // Stage 2 acts on the appointment topics, for OUR business only.
      //
      // A DROPPED DELIVERY SAYS SO (3 Dec 2026). This used to return with no
      // line of its own, so an attendance change under the unlisted
      // `...status_updated` topic looked identical to a delivery that had been
      // acted on: `wl_webhook_received` and nothing after it. A whole day of
      // attendance changes was lost that way. The reason is now always logged,
      // and the topic with it, so the next unlisted topic is visible the first
      // time it arrives rather than after someone asks why no email was sent.
      if (!isAppointmentTopic(summary.topic) || summary.business !== 'ours') {
        log.info('wl_webhook_not_acted', {
          reason: isAppointmentTopic(summary.topic) ? 'other-business' : 'other-topic',
          topic: summary.topic,
          business: summary.business,
        });
        await finish({ outcome: 'not-acted', reason: 'other-topic' });
        return;
      }
      if (ref === null || config === null) {
        log.warn('wl_webhook_not_acted', {
          reason: config === null ? 'config-unreadable' : 'no-appointment-ids',
        });
        await finish({ outcome: 'not-acted', reason: 'no-appointment-ids' });
        return;
      }
      const missing = missingSignoffSettings(config);
      if (missing.length > 0) {
        // Key NAMES only. The hourly sync sends the lesson once they are set.
        log.warn('wl_webhook_not_acted', { reason: 'signoff-not-configured', missing });
        await finish({ outcome: 'not-acted', reason: 'signoff-not-configured' });
        return;
      }
      try {
        const result = await act(config, ref);
        log.info('wl_webhook_acted', {
          kAppointment: ref.kAppointment,
          uid: ref.uid,
          result,
        });
        await finish(deliveryResultOf(result));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'unknown error';
        log.error('wl_webhook_act_failed', {
          kAppointment: ref.kAppointment,
          uid: ref.uid,
          error: scrubMessage(message, config),
        });
        await finish({ outcome: 'failed', reason: null });
      }
    });
    return json(200, { ok: true });
  };
}

export const POST = makeWlWebhookRoute({
  waitUntil: (p) => {
    waitUntil(p);
  },
  loadConfig: () => loadConfig(),
});
