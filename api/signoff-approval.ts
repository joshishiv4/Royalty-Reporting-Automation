import { ConfigValidationError, loadConfig } from '../src/config/index.js';
import { isAuthorizedByAny } from '../src/http/bearer.js';
import type { HttpRequest, HttpResponse } from '../src/http/types.js';
import { studioSmtpClient } from '../src/notify/smtp.js';
import { MissingSecretsError, SecretsProviderError } from '../src/secrets/types.js';
import { SupabaseClient } from '../src/supabase/client.js';
import {
  awaitingApproval,
  awaitingApprovalSummary,
  awaitingMapping,
  releaseApprovedLesson,
  studioToday,
} from '../src/sync/lesson-signoff-approval.js';
import { missingSignoffSettings } from '../src/sync/lesson-signoff.js';
import { withFormOptions } from '../src/sync/lesson-signoff-options.js';

/**
 * The approval queue, and the immediate send (task 044, HRRAFEBAV-183).
 *
 *   GET  /api/signoff-approval          → the lessons awaiting an admin, and
 *                                         those held back for want of a parent
 *   GET  /api/signoff-approval?page=N&limit=M
 *                                       → one page of the first list (limit 25,
 *                                         at most 100), plus total, page,
 *                                         page_size and oldest_lesson_date_iso
 *   POST /api/signoff-approval?id=<id>  → send that one now
 *
 * THE GET ANSWERS WITH TWO LISTS, and only the first can be acted on. `lessons`
 * is the queue; `unmapped` is every lesson `no-parent` stopped AND still stops,
 * which an admin clears by mapping a parent in the portal, never by sending from
 * here. They are separate fields because they are separate sets with separate
 * remedies - merged, the page would offer a Send button that can only fail.
 *
 * Lessons whose student has been mapped since are in NEITHER list: they move to
 * the queue on the next sync run with nobody doing anything, so there is nothing
 * for this route's caller to show about them.
 *
 * THE RECIPIENT IS NOT A PARAMETER HERE. An admin who chose an address instead
 * of the mapped parent had it stored with the approval (0087, task 045), so
 * this route sends one lesson and the row says where. Passing it in the call
 * would put it outside the stored approval that `lesson_signoff_release` falls
 * back on - and a timed-out call would then be released to the PARENT by that
 * backstop, which is the failure the whole feature exists to prevent.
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

/**
 * PAGED, WHEN ASKED (16 Dec 2026). `?page=N` returns one page of the queue,
 * the way /admin pages its roster, with the whole queue's `total` and oldest
 * date beside it. Without `page` the read is the one it always was - the first
 * QUEUE_LIMIT rows - because the portal deploys separately, and a portal that
 * has not learned to ask for pages must keep getting the queue it understands.
 */
const PAGE_SIZE_DEFAULT = 25;
/** The largest page a caller may ask for; more is the old unbounded read again. */
const PAGE_SIZE_MAX = 100;

interface Paging {
  readonly page: number;
  readonly limit: number;
}

/** A positive whole number, or null. "2", not "2.5", "-1", "0" or "abc". */
function positiveInt(raw: string | null): number | null {
  if (raw === null || !/^\d{1,6}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 ? n : null;
}

/**
 * The page asked for, or null for the old unpaged read. Lenient on purpose: a
 * page number that is not one reads as page 1, and a size is held to
 * 1..PAGE_SIZE_MAX - a typo in a URL should show the queue, not an error.
 */
export function readPaging(page: string | null, limit: string | null): Paging | null {
  if (page === null) return null;
  return {
    page: positiveInt(page) ?? 1,
    limit: Math.min(positiveInt(limit) ?? PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX),
  };
}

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
  const sending = req.method === 'POST';

  if (sending && (id === null || !UUID.test(id))) {
    res.status(400).json({ ok: false, error: 'a lesson id is required' });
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
    // The studio form's dropdown options (HRRAFEBAV-190): the queue's links and
    // the send name each teacher, course and FI as the form spells it. One
    // Jotform read per request; a failed read leaves WL's text, as before.
    const { signoff } = await withFormOptions(config);

    if (!sending) {
      const paging = readPaging(readParam(req, 'page'), readParam(req, 'limit'));
      // The page and the whole queue's summary are independent reads, so they
      // go together. The summary costs no parent lookups; the page resolves only
      // its own students.
      const [lessons, summary] = await Promise.all([
        paging === null
          ? awaitingApproval(db, config.wl.kBusiness, signoff, QUEUE_LIMIT)
          : awaitingApproval(
              db,
              config.wl.kBusiness,
              signoff,
              paging.limit,
              (paging.page - 1) * paging.limit,
            ),
        paging === null ? null : awaitingApprovalSummary(db, config.wl.kBusiness),
      ]);
      // THE SECOND LIST IS ADDITIVE, and deliberately its own field rather than
      // more rows in `lessons`. A portal deployed before this service keeps
      // working and simply does not draw the section; one deployed after an
      // older service reads an absent field as an empty list. The two halves
      // live in two repositories and cannot land in one commit, so every change
      // to this payload has to survive the gap between the two deploys.
      const unmapped = await awaitingMapping(db, config.wl.kBusiness, QUEUE_LIMIT);
      res.status(200).json({
        ok: true,
        require_approval: config.signoff.requireApproval,
        // The portal renders its address field from this. Hiding the field is
        // all the portal does about it - the refusal below is what enforces it.
        allow_test_recipient: config.signoff.allowTestRecipient,
        count: lessons.length,
        lessons,
        // ONLY ON A PAGED READ, and absent otherwise rather than guessed: a total
        // made up from the rows in hand is the very number that was wrong.
        ...(paging === null || summary === null
          ? {}
          : {
              total: summary.total,
              page: paging.page,
              page_size: paging.limit,
              oldest_lesson_date_iso: summary.oldestDateIso,
            }),
        // The date every age on the page is counted from, in the STUDIO's
        // timezone rather than this server's. See `studioToday`.
        as_of: studioToday(config.signoff.timeZone),
        unmapped_count: unmapped.length,
        unmapped,
      });
      return;
    }

    const smtp = studioSmtpClient(config);
    const result = await releaseApprovedLesson(
      db,
      smtp,
      signoff,
      id as string,
      new Date().toISOString(),
    );

    // A SEND THAT DID NOT HAPPEN IS NOT A SERVER ERROR, except for 'send-failed'.
    // 'not-due', 'not-attended', 'no-parent', 'missing-detail' and
    // 'override-not-allowed' are answers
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
