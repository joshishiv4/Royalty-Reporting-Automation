import { waitUntil } from '@vercel/functions';
import { loadConfig } from '../src/config/index.js';
import type { AppConfig } from '../src/config/schema.js';
import {
  diagnoseWlRejection,
  summariseWlDelivery,
  wlSignatureScheme,
} from '../src/http/wl-webhook.js';
import { createLogger } from '../src/logging/logger.js';
import { credentialValues } from '../src/logging/redact.js';

/**
 * WellnessLiving's webhook (task 041). STAGE 1: LISTEN AND LOG ONLY.
 *
 * Nothing here writes to the database or sends anything. It exists to learn,
 * from real deliveries, what the webhook carries before any matching is written
 * against a guess: the topic of a visit status change, whether appointments fire
 * at all, which ids the body holds, and that the subscription is V2.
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
 * with a diagnosis (which alternative signing scheme, if any, would have matched)
 * so a wrong key can be told apart from WL signing differently.
 *
 * WEB-STANDARD HANDLER, NOT (req, res), for the raw body: the signature is over
 * the exact bytes, and a parsed body serialised again would not match. The body
 * is read once, as bytes, verified, and only then parsed.
 *
 * ANSWERS AT ONCE. WellnessLiving times out after 5 seconds; the log line is
 * written under Vercel's waitUntil, after the answer.
 *
 * Requires: WL_WEBHOOK_KEY (the webhook_key WellnessLiving issued). Unset = 401
 * to everyone, the same answer as a wrong signature.
 */

export interface WlWebhookRouteDeps {
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly loadConfig: () => Promise<AppConfig>;
  /** Where log lines go; the logger's default (stderr, which Vercel keeps) when absent. */
  readonly write?: (line: string) => void;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

export function makeWlWebhookRoute(deps: WlWebhookRouteDeps) {
  return async function POST(request: Request): Promise<Response> {
    const key = process.env.WL_WEBHOOK_KEY;
    const rawBody = new Uint8Array(await request.arrayBuffer());

    const headers = request.headers;
    const presented = headers.get('x-signature-256');

    /** One line, written after the answer, never costing it. */
    const logLater = (
      level: 'info' | 'warn',
      message: string,
      fields: Record<string, unknown>,
    ): void => {
      deps.waitUntil(
        (async () => {
          // Config is wanted only to say whether the delivery is for OUR business,
          // and for the credential list to redact. A config that cannot be read
          // must not cost the log line - that line is the whole point of stage 1.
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
          log[level](message, {
            stage: 'listen-only',
            configRead: config !== null,
            ...fields,
            ...summariseWlDelivery(headers, rawBody, config?.wl.kBusiness ?? null),
          });
        })(),
      );
    };

    const scheme = wlSignatureScheme(rawBody, presented, key);
    if (scheme === null) {
      // A REFUSAL IS LOGGED TOO (30 Nov 2026). ~30 deliveries were refused right
      // after deploy and the log said nothing, so "wrong key" could not be told
      // apart from "WL signs differently". The diagnosis carries booleans and
      // lengths only. The answer is still 401, so WL retries.
      logLater('warn', 'wl_webhook_rejected', {
        userAgentIsWl: /^wellnessliving\.webhook/i.test(headers.get('user-agent')?.trim() ?? ''),
        ...diagnoseWlRejection(rawBody, presented, key),
      });
      return json(401, { error: 'unauthorized' });
    }

    // WHICH scheme matched (30 Nov 2026): WL's real signatures do not follow its
    // guide, so several candidates are accepted. This field says which one WL
    // uses, and then the list in wlSignatureScheme is narrowed to it.
    logLater('info', 'wl_webhook_received', { scheme });
    return json(200, { ok: true });
  };
}

export const POST = makeWlWebhookRoute({
  waitUntil: (p) => {
    waitUntil(p);
  },
  loadConfig: () => loadConfig(),
});
