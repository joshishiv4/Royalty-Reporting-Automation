import { ConfigValidationError, loadConfig } from '../src/config/index.js';
import { isAuthorizedByAny } from '../src/http/bearer.js';
import type { HttpRequest, HttpResponse } from '../src/http/types.js';
import { createSmtpClient } from '../src/notify/smtp.js';
import { MissingSecretsError, SecretsProviderError } from '../src/secrets/types.js';
import { SupabaseClient } from '../src/supabase/client.js';
import { awaitingApproval, releaseApprovedLesson } from '../src/sync/lesson-signoff-approval.js';
import { missingSignoffSettings } from '../src/sync/lesson-signoff.js';

/**
 * The approval queue, and the immediate send (task 044, HRRAFEBAV-183).
 *
 *   GET  /api/signoff-approval                  → the lessons awaiting an admin
 *   POST /api/signoff-approval?id=<id>          → send that one now
 *   POST /api/signoff-approval?id=<id>&to=<addr> → send it to <addr> instead
 *
 * WHY THE SERVICE OWNS THIS AND NOT THE PORTAL. SMTP, the email body and the
 * prefilled Jotform link all live here. A second link builder in the portal
 * could drift from the one that actually sends - and then the admin approves a
 * link that looks right while a different one is emailed, which is the one
 * failure a review gate must not have. The portal→service channel exists anyway
 * for the immediate send, so reading the queue over it costs one more method
 * rather than a new mechanism. It also keeps the Jotform host in one service's
 * configuration, where every host in this project belongs.
 *
 * WHY ONE ROUTE FOR BOTH. The same reason sync-job.ts is one route for six jobs:
 * two files would be two copies of the same auth and the same error handling,
 * and the day one drifts is the day the send-now endpoint refuses a caller the
 * queue accepts. GET and POST are already two endpoints.
 *
 * THE PORTAL ANSWERS "IS THIS AN ADMIN", NOT THIS ROUTE. The service knows a
 * token, not a human: this bearer check says "the portal is calling", and the
 * portal's own session check says "an admin asked it to". Putting the admin
 * check here would need this service to understand the portal's sessions, which
 * is the coupling the two-repository split exists to avoid.
 *
 * AND THE APPROVAL IS NOT RECORDED HERE EITHER. The portal writes it through
 * `public.signoff_approve` before calling this route, so a failure of this call
 * loses nothing - `lesson_signoff_release` sends the lesson on its next pass.
 * This endpoint is the optimisation, not the record.
 *
 * Requires: Authorization: Bearer <PORTAL_SERVICE_TOKEN | SYNC_TRIGGER_TOKEN>
 */

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST']);

/** A queue an admin reads by hand. Far more than this is a backlog, not a page. */
const QUEUE_LIMIT = 200;

function isConfigError(error: unknown): boolean {
  return (
    error instanceof ConfigValidationError ||
    error instanceof MissingSecretsError ||
    error instanceof SecretsProviderError
  );
}

/** A query parameter, falling back to the URL for a bare Node handler. */
function readParam(req: HttpRequest, name: string): string | null {
  const q = (req as { query?: Record<string, unknown> }).query;
  const raw = q?.[name] ?? null;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  const url = (req as { url?: string }).url;
  if (typeof url === 'string') {
    const m = new RegExp(`[?&]${name}=([^&]+)`).exec(url);
    if (m?.[1] !== undefined) return decodeURIComponent(m[1]);
  }
  return null;
}

/**
 * A lesson id must look like a UUID before it reaches a filter.
 *
 * Not politeness: `id` goes into a PostgREST query string, and a value carrying
 * `&` or `=` would add conditions of its own. The column is a uuid, so anything
 * that is not one cannot match a row anyway.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An override address must look like an address, for the same reason: it is
 * written into a PostgREST payload and read by SMTP. Deliberately the same
 * shape SIGNOFF_TO is checked against in the config schema - one definition of
 * "looks like an email" in this service, not two that can disagree.
 */
const EMAIL = /^[^\s@]+@[^\s@]+$/;

export default async function handler(req: HttpRequest, res: HttpResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== undefined && !ALLOWED_METHODS.has(req.method)) {
    res.status(405).json({ error: 'method not allowed' });
    return;
  }

  if (
    !isAuthorizedByAny(req.headers.authorization, [
      process.env.PORTAL_SERVICE_TOKEN,
      process.env.SYNC_TRIGGER_TOKEN,
    ])
  ) {
    // Identical whether the token is wrong or unconfigured: the endpoint reveals
    // nothing about its own setup.
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const id = readParam(req, 'id');
  const overrideTo = readParam(req, 'to');
  const sending = req.method === 'POST';

  if (sending && (id === null || !UUID.test(id))) {
    res.status(400).json({ ok: false, error: 'a lesson id is required' });
    return;
  }

  if (sending && overrideTo !== null && !EMAIL.test(overrideTo)) {
    res.status(400).json({ ok: false, error: 'the address to send to is not an email address' });
    return;
  }

  try {
    const config = await loadConfig();
    const missing = missingSignoffSettings(config);
    if (missing.length > 0) {
      // 503, not 500: nothing is broken, the feature is not configured. The
      // portal shows the admin which settings are missing rather than an error.
      res.status(503).json({
        ok: false,
        error: 'lesson sign-off is not configured',
        missing,
      });
      return;
    }

    const db = new SupabaseClient(config.supabase);

    if (!sending) {
      const lessons = await awaitingApproval(db, config.wl.kBusiness, config.signoff, QUEUE_LIMIT);
      res.status(200).json({
        ok: true,
        require_approval: config.signoff.requireApproval,
        // The portal renders its address field from this. Hiding the field is
        // all the portal does about it - the refusal below is what enforces it.
        allow_test_recipient: config.signoff.allowTestRecipient,
        count: lessons.length,
        lessons,
      });
      return;
    }

    // REFUSED, NEVER QUIETLY IGNORED. Dropping the parameter and sending to the
    // parent instead would be the one unacceptable failure here: the admin
    // believes they are testing, and a real family receives the form. So a
    // caller that asks for something this deployment does not allow is told so,
    // and NOTHING is sent - the lesson stays in the queue, still releasable.
    if (overrideTo !== null && !config.signoff.allowTestRecipient) {
      res.status(403).json({
        ok: false,
        error: 'sending to a chosen address is not enabled on this deployment',
        setting: 'SIGNOFF_ALLOW_TEST_RECIPIENT',
      });
      return;
    }

    const smtp = createSmtpClient(config.smtp);
    const result = await releaseApprovedLesson(
      db,
      smtp,
      config.signoff,
      id as string,
      new Date().toISOString(),
      overrideTo,
    );

    // A SEND THAT DID NOT HAPPEN IS NOT A SERVER ERROR, except for 'send-failed'.
    // 'not-due', 'not-attended', 'no-parent' and 'missing-detail' are answers
    // about the lesson, and the portal shows each one to the admin as itself -
    // 500 for all of them would turn "this lesson is no longer attended" into
    // "something went wrong", which is the message that gets ignored.
    res.status(result.kind === 'send-failed' ? 502 : 200).json({
      ok: result.kind === 'sent',
      ...result,
    });
  } catch (error) {
    const safe = isConfigError(error);
    res.status(500).json({
      ok: false,
      error: safe ? 'configuration could not be resolved' : 'the request could not be handled',
      // Config errors name the offending KEYS, never their values. Anything else
      // may carry a host in its message, so it is reduced to its class name.
      detail: safe
        ? error instanceof Error
          ? error.message
          : 'unknown error'
        : error instanceof Error
          ? error.name
          : 'unknown error',
    });
  }
}
