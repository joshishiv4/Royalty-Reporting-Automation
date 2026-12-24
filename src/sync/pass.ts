import { scrubMessage } from '../logging/redact.js';
import type { AppConfig, SignoffConfig } from '../config/schema.js';
import type { GhlSearchResponse } from '../ghl/client.js';
import { GhlRequestError } from '../ghl/client.js';
import { GHL_PATHS } from '../ghl/endpoint.js';
import { SupabaseClient } from '../supabase/client.js';
import { WlClient } from '../wl/client.js';
import { WL_PATHS } from '../wl/endpoint.js';
import {
  MEMBER_STATUS_ACTIVATED,
  pollReport,
  pollReportBuild,
  readAllReportRows,
  readReportBuildPage,
  REPORT_TRANSACTION_ITEM,
  REPORT_TRANSACTION_PAYMENT,
  requestReport,
  requestReportBuild,
  transactionReportSpec,
} from '../wl/report.js';
import { WlTokenClient } from '../wl/token.js';
import { recordingGhl, storeRawGhl, upsertGhlContact } from './ghl-writer.js';
import { contactSnapshot } from '../ghl/snapshot.js';
import {
  advanceReportPage,
  bumpReportPoll,
  clearReportState,
  acquireJobLock,
  closeJobState,
  openJobState,
  releaseJobLock,
  renewJobLock,
  readReportState,
  saveReportBuildRequested,
  saveReportRequested,
  readWindowState,
  setWindowOverride,
} from './job-state.js';
import { decodeWindow, encodeWindow, transactionWindow } from './tx-window.js';
import { type TransactionReport, writeTransactionPage } from './transactions.js';
import { writeClientList } from './clients.js';
import { writeLocationList } from './locations.js';
import { writeLoginTypeList } from './login-types.js';
import { writeMemberGroupList } from './member-groups.js';
import {
  lessonSignoffCandidates,
  missingSignoffSettings,
  processLessonSignoff,
} from './lesson-signoff.js';
import { approvedUnsent, releaseApprovedLesson } from './lesson-signoff-approval.js';
import { type FormOptions, withFormOptions } from './lesson-signoff-options.js';
import {
  missingSignoffCheckSettings,
  processSubmission,
  storeNewSubmissions,
  uncheckedSubmissions,
} from './lesson-signoff-check.js';
import {
  missingSignoffRemindSettings,
  processReminder,
  remindersDueNow,
} from './lesson-signoff-remind.js';
import {
  FolderResolver,
  missingSignoffFileSettings,
  processFiling,
  reportMissingPdfs,
  unfiledSignedLessons,
} from './lesson-signoff-file.js';
import { GoogleHttp } from '../google/auth.js';
import { DriveClient } from '../google/drive.js';
import { SheetsClient } from '../google/sheets.js';
import { missingSheetSettings, runMonthReport } from './lesson-signoff-sheet.js';
import { JotformClient } from '../jotform/client.js';
import { studioSmtpClient, type SmtpClient } from '../notify/smtp.js';
import { writeMembership } from './memberships.js';
import { writePromotionList } from './promotions.js';
import { writePurchaseList } from './purchases.js';
import {
  afterRowFilter,
  enqueue,
  type FailureInfo,
  type Outcome,
  outcomeFromError,
  outcomeFromGhlError,
  type QueueHandler,
  runQueue,
} from './queue.js';
import { writeProfile } from './profiles.js';
import { writeRecipient } from './recipients.js';
import { writeReceipt } from './receipts.js';
import { writeServiceCategoryList, writeServiceList } from './services.js';
import { GhlClient } from '../ghl/client.js';
import { matchPerson } from '../ghl/matcher.js';
import { writeAttendanceList } from './attendance.js';
import { parseVisitList, writeClientSessions } from './client-sessions.js';
import { writeSessionList } from './sessions.js';
import { writeShopCategoryList } from './shop-categories.js';
import { writeStaffList } from './writer.js';
import { visitWindow } from './visit-window.js';
import type { VisitWindow } from './visit-window.js';
import { runBatch } from '../wl/batch.js';

/**
 * One bounded sync pass, the shape the cron route runs.
 *
 * A pass opens a `sync_run` row, seeds and drains the queue within a time budget,
 * and closes the row with an honest verdict. `partial` - the budget ran out with
 * work still eligible - is the NORMAL way a long run ends, not a failure: the next
 * invocation resumes from the queue, because the queue is the durable cursor.
 *
 * NOT here yet: the `sync_job_state` page cursor. It only matters for a paginated
 * fetch, and the jobs so far are single calls (a staff list, a per-uid purchase
 * list). It lands with paginated work; until then the queue resumes BETWEEN calls.
 */

export interface SyncPassDeps {
  /** Share one WL client per pass so every call carries the same run id. */
  wl?: WlClient;
  db?: SupabaseClient;
  now?: () => number;
  /** Stop STARTING new queue batches once this many ms have passed. */
  budgetMs?: number;
  /** Items claimed per batch. */
  limit?: number;
  /** How many claimed items to claim and process at once. Defaults to DEFAULT_QUEUE_CONCURRENCY. */
  concurrency?: number;
  /** Claim lease length, kept above the step budget. */
  leaseMs?: number;
  /** How the pass waits for a deferred item. Tests pass one that advances a fake clock. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected GoHighLevel client. Tests pass a fake; production builds one. */
  ghl?: Pick<GhlClient, 'searchContacts'>;
  /**
   * Re-search clients already searched for whose verdict is not 'matched'.
   * DELIBERATE ONLY - nothing on a schedule sets this. A retry can only produce
   * a different answer after someone has added contacts to GoHighLevel.
   */
  retryUnresolved?: boolean;
  /** Injected mailer for lesson_signoff_sync. Tests pass a fake; production builds one. */
  smtp?: SmtpClient;
  /** Injected Jotform client for lesson_signoff_check. Tests pass a fake; production builds one. */
  jotform?: Pick<JotformClient, 'listSubmissions'>;
  /**
   * The form's dropdown options for the sign-off passes that build links
   * (HRRAFEBAV-190). Tests pass them, or null for "not read"; production reads
   * them from Jotform once per pass, and only when the pass first builds a link.
   */
  formOptions?: FormOptions | null;
  /** Injected Drive client for lesson_signoff_file and _report. Tests pass a fake; production builds one. */
  drive?: Pick<DriveClient, 'listFiles' | 'createFolder' | 'moveFile' | 'createSpreadsheet'>;
  /** Injected Sheets client for lesson_signoff_report (task 040). Tests pass a fake. */
  sheets?: Pick<SheetsClient, 'getSpreadsheet' | 'addTab' | 'renameTab' | 'writeTab'>;
}

export interface SyncPassSummary {
  readonly runId: string;
  readonly state: 'ok' | 'partial' | 'failed' | 'skipped';
  readonly claimed: number;
  readonly done: number;
  readonly requeued: number;
  readonly dead: number;
  readonly itemsRemaining: number;
  readonly error?: string;
}

// THERE IS NO DEFAULT BUDGET, AND THAT IS THE SECOND TIME THIS LESSON LANDED.
//
// `DEFAULT_BUDGET_MS` was 50 seconds - not a general default, but the Vercel
// Hobby cap of 60 with a margin. Every caller that gave no budget silently
// inherited a serverless deadline, whatever it was actually running on. The CLI
// and the GitHub Actions runner have no such cap, so a pass invoked there would
// stop after 50 seconds, leave the rest queued, and report a clean finish. Work
// not done looked exactly like work done.
//
// `runFullSyncPass` already learned this - see the comment on its own budget,
// where DEFAULT_FULL_BUDGET_MS was removed because "a default deadline made
// every run stop". The same guess was still sitting one level down.
//
// So: no budget means NO DEADLINE. The pass runs until the queue drains. A
// caller that IS on a clock says so - all three Vercel routes pass
// FUNCTION_BUDGET_MS explicitly, which is where a platform limit belongs: with
// the platform, not with the work.
// Claim a big batch so the pool has plenty to chew on and claim round-trips are
// amortised; process DEFAULT_QUEUE_CONCURRENCY of them at once. Raised from 10
// after the serial loop measured ~2.35s/item on receipt_sync (27 Aug 2026).
const DEFAULT_LIMIT = 50;
const DEFAULT_QUEUE_CONCURRENCY = 8;
const DEFAULT_LEASE_MS = 55_000;

/**
 * The longest a pass will sleep for one of its own deferred items before giving
 * the rest to the next invocation.
 *
 * A pass used to end the moment nothing was claimable. For a report pass that is
 * the moment after it asks WL for a build: the item is deferred 5 s, the next
 * batch claims nothing, and the pass closes. So each scheduled run did ONE step
 * - request, or one poll - and the next step waited for the next run. Actions
 * ran the sync every 4-8 hours, not hourly (measured 1-8 Oct 2026), so the
 * 3-hour handle had always expired by then and the step was "request" again.
 * `tx_payment_sync` and `tx_item_sync` did that from 2 Oct to 8 Oct without
 * reading a row, every run `partial`, nothing failed. `client_list_sync` only
 * escaped it because its two report requests take longer than the 5 s defer,
 * so its item happened to be claimable again when the pass looked.
 *
 * So a pass that deferred something now waits for it, inside its own budget.
 * The poll backoff tops out at 30 s; one minute covers every rung with room,
 * and anything deferred further than that is not a poll worth sleeping for.
 */
const MAX_DEFERRED_WAIT_MS = 60_000;

/** What the passes share; only the job name, work type, seeding and handler differ. */
interface PassContext {
  readonly wl: WlClient;
  readonly db: SupabaseClient;
  readonly kBusiness: string;
  readonly runId: string;
  /** The pass clock as an ISO string - the same clock the claim filters on. */
  readonly nowIso: () => string;
}

interface JobSpec {
  readonly jobName: string;
  /** The queue work_type this pass owns; it claims only these items. */
  readonly workType: string;
  /** Enqueues the work this pass should drain. */
  readonly seed: (ctx: PassContext) => Promise<void>;
  /** Builds the handler that processes one claimed item. */
  readonly makeHandler: (ctx: PassContext) => QueueHandler;
}

const CLIENT_LIST_JOB = 'client_list_sync';
/** The client-list report's two filters: the activated set, and everyone. */
const CLIENT_LIST_ACTIVATED = { memberStatuses: [MEMBER_STATUS_ACTIVATED] } as const;
const CLIENT_LIST_ALL = { memberStatuses: [] } as const;
/**
 * Wait between polls: 5, 10, 20, then 30 seconds, holding at 30. Each is a SEPARATE
 * queue invocation, so the worker is free in between - it never sits sleeping.
 */
const REPORT_POLL_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000] as const;
/** Give up on a build that never finishes and start a fresh one. */
/**
 * How long a requested report build stays claimable before it is abandoned.
 *
 * THIS MUST EXCEED THE GAP BETWEEN INVOCATIONS, AND THAT IS NOT A STYLE RULE -
 * it is the bug that silently emptied two tables.
 *
 * The report steps resume across invocations: one asks WL to build and saves a
 * handle, a later one polls it, a later one reads pages. At 10 minutes that
 * worked, because the schedule was a Vercel cron re-entering in seconds and the
 * backoff rungs below are written in seconds.
 *
 * On 18 Sep 2026 the schedule moved to a GitHub Actions workflow at `0 * * * *`.
 * From that point every handle was already expired when the next invocation
 * picked it up, so the step took the timeout branch, cleared, and the one after
 * requested a fresh build - request, clear, request, clear, for ever. Measured
 * 23 Sep: `tx_payment_sync` and `tx_item_sync` had run hourly since the day they
 * were created and had `last_clean_completion_at` NULL - never once completed,
 * `pay_transaction` empty - and `client_list_sync` had not completed since 19
 * Sep, which is why `person.synced_at` was 4.5 days old.
 *
 * Three hours, not one: the hourly schedule is best-effort and GitHub drops runs
 * under load - gaps of five hours were measured on 22 Sep. The cost of setting
 * this too LONG is only that a genuinely dead build is abandoned later, and the
 * timeout branch now restarts within the same invocation, so an expired handle
 * costs no cycle at all. The cost of setting it too SHORT is that the job never
 * finishes and nothing says so.
 *
 * `tests/report-handle-ttl.test.ts` asserts this against the cron that broke it.
 */
export const REPORT_HARD_TIMEOUT_MS = 3 * 60 * 60_000;

/**
 * Runs the client-list sync: the report that enumerates every client.
 *
 * This is the pass that closes the enumeration blocker - the one job that asks WL
 * who exists rather than learning about a client from a purchase or a staff list.
 *
 * EVERY STATUS, TAGGED. `o_member_status: []` returns all 1,285 clients, against
 * 517 for [3]; we store all and tag `is_active` from membership of the activated
 * set, because the report row carries no per-row status (clients.ts / 0027).
 *
 * ASYNCHRONOUS, AND POLLED WITHOUT TYING UP A WORKER. The report is built on WL's
 * side and is not ready when requested. A worker must NOT sit in a sleep loop
 * waiting - that burns the 60s function budget and a slow build takes the run down
 * with it. So this is a state machine across queue invocations, its state in
 * sync_job_state:
 *
 *   1. handle null      -> request BOTH builds (is_refresh=1), save the handle
 *                          BEFORE polling, defer 5s.
 *   2. past the deadline-> abandon the build, clear the handle, restart clean.
 *   3. handle set        -> poll BOTH (is_refresh=0, no restart). Not ready: bump
 *                          the attempt, defer on the 5/10/20/30s backoff. Ready:
 *                          read every page and write, clear the handle, done.
 *
 * A crash mid-poll resumes from the saved handle - the next invocation polls the
 * same build instead of paying to generate it again.
 */
export function runClientListSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: CLIENT_LIST_JOB,
    workType: 'client_list',
    seed: ({ db, kBusiness, nowIso }) =>
      enqueue(
        db,
        [{ work_type: 'client_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      ).then(() => undefined),
    makeHandler:
      ({ wl, db, kBusiness, runId, nowIso }) =>
      async (item) => {
        try {
          return await clientListReportStep({
            wl,
            db,
            kBusiness,
            runId,
            nowIso,
            priorAttempt: item.attempt_count,
          });
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

export interface ClientListStepDeps {
  readonly wl: Pick<WlClient, 'request'>;
  readonly db: SupabaseClient;
  readonly kBusiness: string;
  readonly runId: string;
  readonly nowIso: () => string;
  readonly priorAttempt: number;
}

/**
 * ONE step of the client-list report state machine (see runClientListSyncPass).
 * Extracted so the phases - request/save, timeout, poll/backoff, read/write - can
 * be tested directly without standing up the whole queue.
 */
export async function clientListReportStep(deps: ClientListStepDeps): Promise<Outcome> {
  const { wl, db, kBusiness, runId, nowIso, priorAttempt } = deps;
  const at = { priorAttempt };
  const st = await readReportState(db, CLIENT_LIST_JOB, kBusiness);

  // 1. Not requested yet, or past its deadline: start both builds and save the
  // handle BEFORE any poll, so a crash resumes into polling instead of
  // regenerating. See REPORT_HARD_TIMEOUT_MS for why the expired case restarts
  // here instead of spending an invocation on the clearing alone.
  const expired = st.expiresAt !== null && nowIso() > st.expiresAt;
  if (expired) {
    await clearReportState(db, CLIENT_LIST_JOB, kBusiness, nowIso());
  }

  if (st.handle === null || expired) {
    await requestReport(wl, kBusiness, CLIENT_LIST_ACTIVATED, at);
    await requestReport(wl, kBusiness, CLIENT_LIST_ALL, at);
    const nowStr = nowIso();
    const expiresAt = new Date(Date.parse(nowStr) + REPORT_HARD_TIMEOUT_MS).toISOString();
    await saveReportRequested(db, CLIENT_LIST_JOB, kBusiness, nowStr, expiresAt, nowStr);
    return { kind: 'defer', requeueAfterMs: REPORT_POLL_BACKOFF_MS[0] };
  }

  // 2. Poll both builds - is_refresh=0, so this reads them, never restarts.
  const activated = await pollReport(wl, kBusiness, CLIENT_LIST_ACTIVATED, at);
  const all = await pollReport(wl, kBusiness, CLIENT_LIST_ALL, at);
  if (!(activated.complete && all.complete)) {
    const attempt = st.pollAttempt + 1;
    await bumpReportPoll(db, CLIENT_LIST_JOB, kBusiness, attempt, nowIso());
    const rung = Math.min(attempt, REPORT_POLL_BACKOFF_MS.length - 1);
    return { kind: 'defer', requeueAfterMs: REPORT_POLL_BACKOFF_MS[rung]! };
  }

  // Both ready: read every page (fast now) and write, tagging is_active.
  const activatedRows = await readAllReportRows(wl, kBusiness, CLIENT_LIST_ACTIVATED);
  const activatedUids = collectUids(activatedRows.fields, activatedRows.pages);
  const { fields, pages } = await readAllReportRows(wl, kBusiness, CLIENT_LIST_ALL);
  for (const page of pages) {
    await writeClientList(db, {
      kBusiness,
      runId,
      page,
      fields,
      syncedAt: nowIso(),
      activatedUids,
    });
  }
  await clearReportState(db, CLIENT_LIST_JOB, kBusiness, nowIso());
  return { kind: 'done' };
}

/** The set of uids across every page, read by the `uid` column's name. */
function collectUids(
  fields: readonly string[],
  pages: ReadonlyArray<{ readonly rows: ReadonlyArray<readonly unknown[]> }>,
): ReadonlySet<string> {
  const uidIdx = fields.indexOf('uid');
  const uids = new Set<string>();
  if (uidIdx === -1) return uids;
  for (const page of pages) {
    for (const row of page.rows) {
      const uid = row[uidIdx];
      if (typeof uid === 'string' && uid.length > 0) uids.add(uid);
      else if (typeof uid === 'number' && Number.isFinite(uid)) uids.add(String(uid));
    }
  }
  return uids;
}

const TX_ITEM_JOB = 'tx_item_sync';
const TX_PAYMENT_JOB = 'tx_payment_sync';
/**
 * How long one invocation may keep READING pages before it hands the rest to the
 * next one.
 *
 * Reading is not free on these reports: measured 17 Sep 2026, a page of 1000
 * took 2-4 seconds on the item view and 8-11 on the payment view, so eleven
 * pages of the payment view is ~95 seconds - longer than the function lives. A
 * page loop that assumed it could finish would therefore never finish once, and
 * the run would die mid-page every night. 25 seconds leaves room inside the 50s
 * step budget for the poll call that precedes it and the writes that follow.
 */
const REPORT_PAGE_BUDGET_MS = 25_000;

export interface TransactionStepDeps {
  readonly wl: Pick<WlClient, 'request'>;
  readonly db: SupabaseClient;
  readonly kBusiness: string;
  readonly runId: string;
  readonly nowIso: () => string;
  readonly priorAttempt: number;
  readonly jobName: string;
  readonly report: TransactionReport;
  readonly cid: number;
  /** `config.sync.historyStart` - the floor for the very first read. */
  readonly historyStart: string;
  /** `config.sync.dailyLookbackDays` - the overlap re-read after a clean drain. */
  readonly lookbackDays: number;
  /** Overridable so a test does not have to burn 25 seconds proving resumption. */
  readonly pageBudgetMs?: number;
}

/**
 * ONE step of a transaction report's state machine.
 *
 * The client-list pass established this shape and the header of
 * runClientListSyncPass explains why a worker must not sleep through a build.
 * Two things are genuinely different here, and both were measured rather than
 * assumed:
 *
 * 1. THE WINDOW IS FROZEN IN sync_job_state, not recomputed. These reports are
 *    filtered by a date range, WL caches a build by its filter, and
 *    `is_refresh: 1` resets a build in flight. A window recomputed per
 *    invocation is a new filter, so the build restarts and the poll never
 *    converges. See tx-window.ts.
 *
 * 2. PAGE READING IS RESUMABLE, via page_number. Eleven pages of the payment
 *    view take about 95 seconds; the function has 60. So the loop stops on a
 *    budget and the next invocation continues at the saved offset.
 *
 * And one trap that is not the client list's: a QUEUED build on these reports
 * returns ROWS - fifty of them, from the previous build - where the client list
 * returns an empty list. `readReportBuildPage` refuses rows from an unfinished
 * build for exactly that reason; nothing here may treat "we got rows" as "the
 * report is ready".
 */
export async function transactionReportStep(deps: TransactionStepDeps): Promise<Outcome> {
  const { wl, db, kBusiness, runId, nowIso, priorAttempt, jobName, report, cid } = deps;
  const at = { priorAttempt };
  const st = await readReportState(db, jobName, kBusiness);
  const frozen = decodeWindow(st.window);

  // 1. Nothing in flight, a cursor we cannot trust, or a build that is not
  // coming: choose the window ONCE, ask WL to build it, and save both before
  // polling anything.
  //
  // THE EXPIRED CASE RESTARTS HERE RATHER THAN RETURNING. It used to clear and
  // defer, which spent a whole invocation doing nothing but forgetting - cheap
  // when the next one arrived in seconds, and half of an infinite loop once the
  // schedule became hourly. Clearing and immediately re-requesting costs the
  // same one WL call either way.
  const expired = st.expiresAt !== null && nowIso() > st.expiresAt;
  if (expired) {
    await clearReportState(db, jobName, kBusiness, nowIso());
  }

  if (st.handle === null || frozen === null || expired) {
    const windowState = await readWindowState(db, jobName, kBusiness);
    const window = transactionWindow({
      historyStart: deps.historyStart,
      lookbackDays: deps.lookbackDays,
      lastCleanCompletionAt: windowState.lastCleanCompletionAt,
      startOverride: windowState.startOverride,
      endOverride: windowState.endOverride,
      now: Date.parse(nowIso()),
    });
    const spec = transactionReportSpec(cid, window);
    const { handle } = await requestReportBuild(wl, kBusiness, spec, at);
    const nowStr = nowIso();
    await saveReportBuildRequested(
      db,
      jobName,
      kBusiness,
      {
        // WL has always answered with s_report; the literal is a fallback so the
        // handle is never null, because null means "not requested" and would
        // send the next invocation round to request the build a second time.
        handle: handle ?? 'requested',
        window: encodeWindow(window),
        expiresAt: new Date(Date.parse(nowStr) + REPORT_HARD_TIMEOUT_MS).toISOString(),
      },
      nowStr,
    );
    return { kind: 'defer', requeueAfterMs: REPORT_POLL_BACKOFF_MS[0] };
  }

  const spec = transactionReportSpec(cid, frozen);

  // 3. Poll the FROZEN window - is_refresh=0, so this reads the build, never
  // restarts it.
  const { complete } = await pollReportBuild(wl, kBusiness, spec, at);
  if (!complete) {
    const attempt = st.pollAttempt + 1;
    await bumpReportPoll(db, jobName, kBusiness, attempt, nowIso());
    const rung = Math.min(attempt, REPORT_POLL_BACKOFF_MS.length - 1);
    return { kind: 'defer', requeueAfterMs: REPORT_POLL_BACKOFF_MS[rung]! };
  }

  // 4. Built: read pages from wherever the last invocation stopped.
  //
  // `seen` numbers repeated rows and is per invocation, which is the one
  // documented cost of resuming: an interrupted read restarts the count, so two
  // identical rows can merge. It can undercount a repeat, never double-count one
  // (0038's header).
  const seen = new Map<string, number>();
  const budget = deps.pageBudgetMs ?? REPORT_PAGE_BUDGET_MS;
  const readingUntil = Date.parse(nowIso()) + budget;
  let offset = st.pageNumber;

  for (;;) {
    const page = await readReportBuildPage(wl, kBusiness, spec, offset, at);
    await writeTransactionPage(db, {
      kBusiness,
      runId,
      report,
      page,
      fields: page.fields,
      syncedAt: nowIso(),
      seen,
    });
    // A SHORT PAGE IS THE END. WL sends no total on this response, so there is
    // nothing else to stop on - which is also why the offset advances by the page
    // SIZE and not by the row count: a partial page never becomes a new offset.
    if (page.rows.length < spec.pageSize) {
      await clearReportState(db, jobName, kBusiness, nowIso());
      return { kind: 'done' };
    }
    offset += spec.pageSize;
    await advanceReportPage(db, jobName, kBusiness, offset, nowIso());
    if (Date.parse(nowIso()) >= readingUntil) {
      return { kind: 'defer', requeueAfterMs: 1_000 };
    }
  }
}

function runTransactionPass(
  config: AppConfig,
  deps: SyncPassDeps,
  jobName: string,
  report: TransactionReport,
  cid: number,
): Promise<SyncPassSummary> {
  const workType = `${jobName}_window`;
  return runPass(config, deps, {
    jobName,
    workType,
    seed: ({ db, kBusiness, nowIso }) =>
      enqueue(
        db,
        [{ work_type: workType, target_key: 'all', k_business: kBusiness }],
        nowIso(),
      ).then(() => undefined),
    makeHandler:
      ({ wl, db, kBusiness, runId, nowIso }) =>
      async (item) => {
        try {
          return await transactionReportStep({
            wl,
            db,
            kBusiness,
            runId,
            nowIso,
            priorAttempt: item.attempt_count,
            jobName,
            report,
            cid,
            historyStart: config.sync.historyStart,
            lookbackDays: config.sync.dailyLookbackDays,
          });
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the item-view transaction sync: every item money touched, business-wide.
 *
 * This is the first pass that reads the studio's money WITHOUT walking one
 * client at a time - two report calls and eleven pages cover the whole history,
 * against roughly twenty thousand receipt calls for the same period. It does not
 * replace the purchase path: the report only lists items a transaction touched
 * (10,913 of 20,561 purchase items), so the two are overlapping witnesses and
 * 0038 keeps them in separate tables.
 *
 * What it adds that nothing else has: the revenue category a royalty is likely
 * grouped by, and a refund as its own dated row.
 */
export function runTransactionItemSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runTransactionPass(config, deps, TX_ITEM_JOB, 'item', REPORT_TRANSACTION_ITEM);
}

/**
 * Runs the payment-view transaction sync: every payment, with the processor
 * detail - batch number, order id, processor reference and decline reason -
 * that reconciling a studio's statement needs and that no other endpoint
 * returns.
 */
export function runTransactionPaymentSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runTransactionPass(config, deps, TX_PAYMENT_JOB, 'payment', REPORT_TRANSACTION_PAYMENT);
}

/** Runs the staff sync: one job that lists staff and writes them as people. */
export function runStaffSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'staff_sync',
    workType: 'staff_list',
    seed: ({ db, kBusiness, nowIso }) =>
      enqueue(
        db,
        [{ work_type: 'staff_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      ).then(() => undefined),
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.staffList, {
            priorAttempt: item.attempt_count,
          });
          await writeStaffList(db, { kBusiness, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the location sync: one job that lists locations and enriches their detail
 * (title, timezone) over the stubs the purchase writer left. One WL call.
 */
export function runLocationSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'location_sync',
    workType: 'location_list',
    seed: ({ db, kBusiness, nowIso }) =>
      enqueue(
        db,
        [{ work_type: 'location_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      ).then(() => undefined),
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.locationList, {
            priorAttempt: item.attempt_count,
          });
          await writeLocationList(db, { kBusiness, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the purchase sync: one job PER person, each listing that uid's purchases.
 *
 * Seeded from `person.uid`, so coverage is exactly the people already synced
 * (staff today). The uid is the payer and already a person row, so the FK holds;
 * completeness grows as `person` does. Money is not here - it needs the receipt
 * (task 015).
 */
export function runPurchaseSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'purchase_sync',
    workType: 'purchase_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      // selectAll, not select: person crossed PostgREST's 1,000-row cap the
      // moment the client list started storing every status (1,285 on live dev),
      // and an unpaged read seeded 1,000 of them while reporting a clean run.
      const people = await db.selectAll<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&order=uid.asc&select=uid`,
      );
      await enqueue(
        db,
        people.map((p) => ({
          work_type: 'purchase_list',
          target_key: p.uid,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.profilePurchaseList, {
            query: { uid: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writePurchaseList(db, {
            kBusiness,
            uidPayer: item.target_key,
            response,
            runId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the receipt sync: one job PER purchase still missing its total, each
 * fetching /v1/purchase/receipt to fill money and the payment breakdown (task 015).
 * Seeded from purchases with a null m_total, so a re-run enriches only the unpriced.
 */
export function runReceiptSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'receipt_sync',
    workType: 'purchase_receipt',
    seed: async ({ db, kBusiness, nowIso }) => {
      // PAGINATED. PostgREST caps a select at 1000 rows by default. On live
      // dev the unpriced set grew to 14,148 purchases (of 20,347 total); an
      // unpaged read seeded only the first 1,000, and the remaining ~13,148
      // silently never entered the queue - receipt_sync then reported 'ok'
      // with nothing left to do while the pricing coverage stalled at ~30%.
      // Loop until a short page returns so the full unpriced list is seeded
      // no matter how deep it gets.
      //
      // KEYSET, NOT OFFSET (16 Dec 2026). Each page starts AFTER the last
      // k_purchase of the one before, so it is a walk of
      // purchase_unpriced_idx (0091) from a known key. An offset page makes
      // Postgres find and throw away every row before it, so page n costs n
      // pages - and with no index at all the first page alone took 4.9 s on an
      // idle database, and crossed the statement timeout (57014) inside a
      // scheduled run, failing the hourly sync on 14 and 16 Dec.
      const PAGE = 1000;
      const unpriced: Array<{ k_purchase: string }> = [];
      for (let after: string | null = null; ;) {
        const page: Array<{ k_purchase: string }> = await db.select<{ k_purchase: string }>(
          'purchase',
          `k_business=eq.${kBusiness}&m_total=is.null` +
            (after === null ? '' : `&k_purchase=gt.${encodeURIComponent(after)}`) +
            `&order=k_purchase.asc&limit=${PAGE}&select=k_purchase`,
        );
        unpriced.push(...page);
        const last = page[page.length - 1];
        if (page.length < PAGE || last === undefined) break;
        after = last.k_purchase;
      }
      await enqueue(
        db,
        unpriced.map((p) => ({
          work_type: 'purchase_receipt',
          target_key: p.k_purchase,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.purchaseReceipt, {
            query: { k_purchase: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writeReceipt(db, { kBusiness, kPurchase: item.target_key, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the purchase-element sync: one job PER purchase item, each fetching
 * /v1/profile/purchase/list/element and taking TWO things from the one payload -
 * the recipient (task 021) and the membership/refund detail (PRD 6.2, task 023).
 *
 * Payer lands with the purchase list; the recipient (a parent buys for a child)
 * only exists on the element endpoint. Disagreement between two items of one
 * purchase parks a sync_conflict (see recipients.ts).
 *
 * SEEDS EVERY ITEM, not just unattributed ones. Until 6.2 this pass seeded only
 * items whose purchase had a null uid_recipient, because a recipient never
 * changes. Membership state does - a hold starts, a cancellation goes pending, a
 * renewal counter ticks - so the detail needs refresh semantics or it is captured
 * once and silently rots. Re-fetching an attributed item is safe: the recipient
 * write is fill-only and treats an agreeing item as a no-op.
 *
 * ONE PAYLOAD, ONE RAW ROW. writeRecipient stores it and returns the raw_wl id;
 * writeMembership is handed that id rather than storing the same body twice.
 */
export function runPurchaseElementSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'purchase_element_sync',
    workType: 'purchase_item_element',
    seed: async ({ db, kBusiness, nowIso }) => {
      // PAGINATED. Same 1000-row PostgREST cap as receipt_sync's seed above:
      // 20,558 purchase_item rows on live dev, only 1,000 were being seeded
      // per invocation.
      const PAGE = 1000;
      const items: Array<{ k_purchase_item: string }> = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await db.select<{ k_purchase_item: string }>(
          'purchase_item',
          `k_business=eq.${kBusiness}&order=k_purchase_item.asc` +
            `&limit=${PAGE}&offset=${offset}&select=k_purchase_item`,
        );
        items.push(...page);
        if (page.length < PAGE) break;
      }
      await enqueue(
        db,
        items.map((i) => ({
          work_type: 'purchase_item_element',
          target_key: i.k_purchase_item,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.profilePurchaseListElement, {
            query: { k_purchase_item: item.target_key },
            priorAttempt: item.attempt_count,
          });
          const { rawWlId } = await writeRecipient(db, {
            kBusiness,
            kPurchaseItem: item.target_key,
            response,
            runId,
          });
          // Same payload, second typed write - see the header.
          await writeMembership(db, {
            kBusiness,
            kPurchaseItem: item.target_key,
            response,
            rawWlId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the profile sync: one job PER person, each fetching /v1/user to merge the
 * client's contact detail - crucially the PRIMARY email - onto their person row
 * (PRD 6.1). /v1/user is the only place the primary email appears, so this is the
 * enrichment GoHighLevel matching waits for.
 *
 * Seeded from `person.uid`, so coverage is exactly the people already synced. That
 * is bounded today by who we can enumerate (staff, plus purchase payers/recipients)
 * - the wider client base needs the client-list unblock (STATUS blocker 1). The
 * pull, merge, park-on-failure and idempotent re-run all work now over whatever
 * person rows exist. A failed profile call parks in the queue (dead-letter) without
 * stopping the others, like every pass. Merge never clobbers (see profiles.ts).
 */
export function runProfileSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'profile_sync',
    workType: 'user_profile',
    seed: async ({ db, kBusiness, nowIso }) => {
      // selectAll, not select: person crossed PostgREST's 1,000-row cap the
      // moment the client list started storing every status (1,285 on live dev),
      // and an unpaged read seeded 1,000 of them while reporting a clean run.
      const people = await db.selectAll<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&order=uid.asc&select=uid`,
      );
      await enqueue(
        db,
        people.map((p) => ({
          work_type: 'user_profile',
          target_key: p.uid,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.user, {
            query: { uid: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writeProfile(db, { kBusiness, uid: item.target_key, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the login-type sync: one job that lists the business's client types.
 *
 * Business-wide - the endpoint answers with no k_location - so it is seeded as a
 * single 'all' item, like staff and locations. Thirteen rows,
 * which is exactly the Client Types filter the WL "All Clients" report offers.
 *
 * Runs EARLY, before the person-creating passes: `login_type.is_teacher_type` is
 * what the `teacher` view joins on (migration 0014), so without these rows there
 * are no teachers, whatever else synced. Upsert on k_login_type, and the payload
 * deliberately omits is_teacher_type so a re-sync never overwrites the studio's
 * decision (see login-types.ts).
 */
export function runLoginTypeSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'login_type_sync',
    workType: 'login_type_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      await enqueue(
        db,
        [{ work_type: 'login_type_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.loginType, {
            priorAttempt: item.attempt_count,
          });
          await writeLoginTypeList(db, { kBusiness, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the client-group sync: every WL client group and its members, in one call.
 *
 * For this studio a group is a student's Fiscal Intermediary, and "SDC Clients"
 * marks who needs a lesson sign-off - lesson_signoff_sync reads both from the
 * tables this fills (see member-groups.ts, migration 0070).
 */
export function runMemberGroupSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'member_group_sync',
    workType: 'member_group_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      await enqueue(
        db,
        [{ work_type: 'member_group_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId, nowIso }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.memberGroupList, {
            query: { is_return_members: 1 },
            priorAttempt: item.attempt_count,
          });
          await writeMemberGroupList(db, { kBusiness, response, runId, syncedAt: nowIso() });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/** How long a failed sign-off email waits before the next try. */
const SIGNOFF_SEND_RETRY_MS = 15 * 60_000;

/**
 * The sign-off config with the studio form's dropdown options read in
 * (HRRAFEBAV-190), for a pass that builds prefilled links.
 *
 * READ AT MOST ONCE PER PASS, and only when the pass first needs it: a pass with
 * nothing to send makes no Jotform call, and one with forty lessons makes one.
 * Injected options (tests) are used as they are. A failed read leaves the
 * options null and the pass carries on with WL's text - see `withFormOptions`
 * for why that fails open.
 */
function signoffForLinks(config: AppConfig, deps: SyncPassDeps): () => Promise<SignoffConfig> {
  let loaded: Promise<SignoffConfig> | null = null;
  return () => {
    if (deps.formOptions !== undefined) {
      return Promise.resolve({ ...config.signoff, formOptions: deps.formOptions });
    }
    loaded ??= withFormOptions(config).then((r) => r.signoff);
    return loaded;
  };
}

/**
 * Runs the lesson sign-off pass (task 038, phase 1): every attended SDC lesson in
 * a sign-off class gets one lesson_signoff row and one email to SIGNOFF_TO with a
 * prefilled Jotform link. Reads only this database and sends mail - no WL call.
 *
 * NOT CONFIGURED IS 'skipped', SAID OUT LOUD. Until SIGNOFF_TO, SIGNOFF_START_DATE,
 * JOTFORM_FORM_HOST, JOTFORM_FORM_ID and SMTP_HOST are all set, the pass opens no
 * run, creates nothing, and names what is missing in its summary - a half-set
 * config must not email the admin links to a form that does not exist.
 *
 * In the parallel full sync it starts after attendance_sync and member_group_sync
 * have finished (`after` in FULL_SYNC_WAVES), so a lesson whose attendance that run
 * stores is emailed in the same run. The k_visit key keeps any re-run safe.
 */
export function runLessonSignoffSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffSettings(config);
  if (missing.length > 0) {
    return Promise.resolve({
      runId: 'none',
      state: 'skipped',
      claimed: 0,
      done: 0,
      requeued: 0,
      dead: 0,
      itemsRemaining: 0,
      error: `lesson sign-off is not configured: ${missing.join(', ')} unset`,
    });
  }
  const smtp = deps.smtp ?? studioSmtpClient(config);
  const signoff = signoffForLinks(config, deps);
  return runPass(config, deps, {
    jobName: 'lesson_signoff_sync',
    workType: 'lesson_signoff',
    seed: async ({ db, kBusiness, nowIso }) => {
      const visits = await lessonSignoffCandidates(db, kBusiness, config.signoff);
      await enqueue(
        db,
        visits.map((k) => ({ work_type: 'lesson_signoff', target_key: k, k_business: kBusiness })),
        nowIso(),
      );
    },
    makeHandler:
      ({ db, kBusiness, runId, nowIso }) =>
      async (item) => {
        const result = await processLessonSignoff(
          db,
          smtp,
          await signoff(),
          kBusiness,
          item.target_key,
          nowIso(),
        );
        if (result.kind !== 'send-failed') return { kind: 'done' };
        return {
          kind: 'requeue',
          requeueAfterMs: SIGNOFF_SEND_RETRY_MS,
          failure: internalFailure(runId, `sign-off email not sent: ${result.detail}`),
        };
      },
  });
}

/**
 * Lesson sign-off, task 044: send the lessons an admin has approved.
 *
 * Runs WHETHER OR NOT the gate is on. With SIGNOFF_REQUIRE_APPROVAL off it
 * finds nothing on a normal day and costs one indexed query - but a lesson
 * approved while the gate WAS on still goes out, instead of sitting pending
 * forever because the setting changed under it. Switching the phase off must
 * not strand the work the phase created.
 *
 * Its own pass rather than part of the sync sweep, because the approval is
 * stored and authoritative: the portal's immediate send is allowed to fail, and
 * this is what makes that safe. See lesson-signoff-approval.ts.
 */
export function runLessonSignoffReleasePass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffSettings(config);
  if (missing.length > 0) {
    return Promise.resolve(notConfigured('lesson sign-off release', missing));
  }
  const smtp = deps.smtp ?? studioSmtpClient(config);
  const signoff = signoffForLinks(config, deps);
  return runPass(config, deps, {
    jobName: 'lesson_signoff_release',
    workType: 'lesson_signoff_release',
    seed: async ({ db, kBusiness, nowIso }) => {
      const ids = await approvedUnsent(db, kBusiness);
      await enqueue(
        db,
        ids.map((id) => ({
          work_type: 'lesson_signoff_release',
          target_key: id,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ db, runId, nowIso }) =>
      async (item) => {
        const result = await releaseApprovedLesson(
          db,
          smtp,
          await signoff(),
          item.target_key,
          nowIso(),
        );
        if (result.kind !== 'send-failed') return { kind: 'done' };
        return {
          kind: 'requeue',
          requeueAfterMs: SIGNOFF_SEND_RETRY_MS,
          failure: internalFailure(runId, `approved sign-off not sent: ${result.detail}`),
        };
      },
  });
}

/**
 * The summary the reminder pass returns when SIGNOFF_PAUSE_REMINDERS is on.
 *
 * 'skipped' AND SAID OUT LOUD, the same shape as `notConfigured`. A pass that
 * quietly reported success while sending nothing would read, in queue-status
 * and in the run history, exactly like a pass with no reminders due - and the
 * two need telling apart, because one of them means a flag somebody set in
 * October is still silently holding back every reminder in December.
 */
function paused(what: string, flag: string): SyncPassSummary {
  return {
    runId: 'none',
    state: 'skipped',
    claimed: 0,
    done: 0,
    requeued: 0,
    dead: 0,
    itemsRemaining: 0,
    error: `${what} is paused: ${flag} is on`,
  };
}

/** The summary a sign-off pass returns when its settings are incomplete. */
function notConfigured(what: string, missing: readonly string[]): SyncPassSummary {
  return {
    runId: 'none',
    state: 'skipped',
    claimed: 0,
    done: 0,
    requeued: 0,
    dead: 0,
    itemsRemaining: 0,
    error: `${what} is not configured: ${missing.join(', ')} unset`,
  };
}

/**
 * Lesson sign-off, phase 2: read new Jotform submissions and match each to its
 * lesson by the hidden lessonId (see lesson-signoff-check.ts). The seed reads
 * Jotform - one GET an hour normally - and stores new submissions unchecked; each
 * is then a queue item, so one that fails to check is retried on its own.
 */
export function runLessonSignoffCheckPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffCheckSettings(config);
  if (missing.length > 0) {
    return Promise.resolve(notConfigured('lesson sign-off detection', missing));
  }
  const jotform =
    deps.jotform ??
    new JotformClient(
      { apiHost: config.signoff.apiHost ?? '', apiKey: config.signoff.apiKey ?? '' },
      { timeoutMs: config.runtime.httpTimeoutMs },
    );
  return runPass(config, deps, {
    jobName: 'lesson_signoff_check',
    workType: 'jotform_submission',
    seed: async ({ db, kBusiness, nowIso }) => {
      await storeNewSubmissions(db, jotform, config.signoff, kBusiness);
      const ids = await uncheckedSubmissions(db, kBusiness);
      await enqueue(
        db,
        ids.map((id) => ({
          work_type: 'jotform_submission',
          target_key: id,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ db, nowIso }) =>
      async (item) => {
        await processSubmission(db, item.target_key, nowIso(), config.signoff.optionAliases);
        return { kind: 'done' };
      },
  });
}

/**
 * Lesson sign-off, phase 2: per-lesson reminders (+3 days, +7 days, 3 days
 * before month end), to SIGNOFF_TO for now. The month-end list is
 * lesson_signoff_report's (task 040), which runs after this pass.
 * Needs phase 1's settings AND the Jotform API's: reminding without detection
 * would remind for lessons already signed. See lesson-signoff-remind.ts.
 */
export function runLessonSignoffRemindPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffRemindSettings(config);
  if (missing.length > 0) {
    return Promise.resolve(notConfigured('lesson sign-off reminders', missing));
  }
  // BEFORE THE CLIENT AND BEFORE THE SEED. Nothing is read, nothing is
  // enqueued, no address is resolved and no SMTP connection exists - the pass
  // is not armed rather than armed and declining to fire. processReminder
  // refuses as well (lesson-signoff-remind.ts); this one makes the refusal free.
  if (config.signoff.pauseReminders) {
    return Promise.resolve(paused('lesson sign-off reminders', 'SIGNOFF_PAUSE_REMINDERS'));
  }
  const smtp = deps.smtp ?? studioSmtpClient(config);
  const signoff = signoffForLinks(config, deps);
  return runPass(config, deps, {
    jobName: 'lesson_signoff_remind',
    workType: 'lesson_signoff_reminder',
    seed: async ({ db, kBusiness, nowIso }) => {
      const nowMs = Date.parse(nowIso());
      const ids = await remindersDueNow(db, kBusiness, config.signoff.timeZone, nowMs);
      await enqueue(
        db,
        ids.map((id) => ({
          work_type: 'lesson_signoff_reminder',
          target_key: id,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ db, runId, nowIso }) =>
      async (item) => {
        const result = await processReminder(
          db,
          smtp,
          await signoff(),
          item.target_key,
          Date.parse(nowIso()),
        );
        if (result.kind === 'wait-for-check') {
          return { kind: 'defer', requeueAfterMs: SIGNOFF_SEND_RETRY_MS };
        }
        if (result.kind !== 'send-failed') return { kind: 'done' };
        return {
          kind: 'requeue',
          requeueAfterMs: SIGNOFF_SEND_RETRY_MS,
          failure: internalFailure(runId, `sign-off reminder not sent: ${result.detail}`),
        };
      },
  });
}

/**
 * Lesson sign-off, task 040: the monthly report. Rewrites this month's and last
 * month's tab of the "Lesson sign-offs" Google Sheet, then sends any due
 * month-end email - short, with the tab's link (see lesson-signoff-sheet.ts).
 *
 * The SHEET IS OPTIONAL; the email is not. Needs only the reminder pass's
 * settings to run. Without the Google settings (or GOOGLE_SHEETS_API_HOST) there
 * is no sheet and the email carries the full text list, as before task 040. A
 * sheet that fails to update does not stop the email: it goes out with the list,
 * and the run is then marked failed so the sheet failure is seen.
 *
 * Starts after the other sign-off passes (`after` in FULL_SYNC_WAVES), so the
 * sheet shows what this run emailed, signed and filed. No queue items: the seed
 * does it all, as the month-end list always did.
 */
export function runLessonSignoffReportPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffRemindSettings(config);
  if (missing.length > 0) {
    return Promise.resolve(notConfigured('lesson sign-off month report', missing));
  }
  const smtp = deps.smtp ?? studioSmtpClient(config);
  const signoff = signoffForLinks(config, deps);
  const d = config.signoff.drive;
  const sheetOn = missingSheetSettings(config).length === 0;
  const google = (): {
    drive: NonNullable<SyncPassDeps['drive']>;
    sheets: NonNullable<SyncPassDeps['sheets']>;
  } => {
    // One GoogleHttp for both, so the run asks Google for one access token.
    const http = new GoogleHttp(
      {
        oauthHost: d.oauthHost ?? '',
        clientId: d.clientId ?? '',
        clientSecret: d.clientSecret ?? '',
        refreshToken: d.refreshToken ?? '',
      },
      { timeoutMs: config.runtime.httpTimeoutMs },
    );
    return {
      drive:
        deps.drive ??
        new DriveClient(
          {
            oauthHost: d.oauthHost ?? '',
            apiHost: d.apiHost ?? '',
            clientId: d.clientId ?? '',
            clientSecret: d.clientSecret ?? '',
            refreshToken: d.refreshToken ?? '',
          },
          { http },
        ),
      sheets: deps.sheets ?? new SheetsClient({ apiHost: d.sheetsApiHost ?? '' }, http),
    };
  };
  return runPass(config, deps, {
    jobName: 'lesson_signoff_report',
    workType: 'lesson_signoff_report',
    seed: async ({ db, kBusiness, nowIso }) => {
      const reports = await runMonthReport(
        { db, smtp, signoff: await signoff(), kBusiness, google: sheetOn ? google : null },
        Date.parse(nowIso()),
      );
      if (reports.failed.length > 0) {
        // Thrown so the run is marked failed and visible; nothing was recorded,
        // so next hour tries the list again.
        throw new Error(`month-end unsigned list not sent for ${reports.failed.join(', ')}`);
      }
      if (reports.sheetError !== null) {
        // After the emails, so a broken sheet never holds back the month-end list.
        throw new Error(`sign-off report sheet not updated: ${reports.sheetError}`);
      }
    },
    makeHandler: () => () => Promise.resolve({ kind: 'done' }),
  });
}

/**
 * Lesson sign-off, phase 3: move each signed lesson's PDF from Jotform's Drive
 * drop folder into "Full Year <YYYY> / <MONTH> / <MONTH> - UNMERGED / <FI> - <MONTH>", renamed
 * First-Last-MM-DD-YYYY.pdf (see lesson-signoff-file.ts).
 *
 * RE-SEEDED EVERY HOUR. A lesson whose PDF has not arrived yet is 'done' for this
 * run, so the 24-hour fresh-done window would hide it until tomorrow; the window
 * is switched off here. The set is small - signed and not yet filed.
 *
 * The seed also emails the admin, once per lesson, about signed lessons still
 * without a PDF 24 hours on. A failed send throws (the run shows failed, nothing
 * is recorded, next hour tries again), as the month-end list does.
 */
export function runLessonSignoffFilePass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  const missing = missingSignoffFileSettings(config);
  if (missing.length > 0) {
    return Promise.resolve(notConfigured('lesson sign-off Drive filing', missing));
  }
  const d = config.signoff.drive;
  const drive =
    deps.drive ??
    new DriveClient(
      {
        oauthHost: d.oauthHost ?? '',
        apiHost: d.apiHost ?? '',
        clientId: d.clientId ?? '',
        clientSecret: d.clientSecret ?? '',
        refreshToken: d.refreshToken ?? '',
      },
      { timeoutMs: config.runtime.httpTimeoutMs },
    );
  const smtp = deps.smtp ?? studioSmtpClient(config);
  return runPass(config, deps, {
    jobName: 'lesson_signoff_file',
    workType: 'lesson_signoff_file',
    seed: async ({ db, kBusiness, nowIso }) => {
      const ids = await unfiledSignedLessons(db, kBusiness);
      await enqueue(
        db,
        ids.map((id) => ({
          work_type: 'lesson_signoff_file',
          target_key: id,
          k_business: kBusiness,
        })),
        nowIso(),
        { freshDoneWindowMs: 0 },
      );
      await reportMissingPdfs(db, smtp, config.signoff, kBusiness, Date.parse(nowIso()));
    },
    makeHandler: ({ db, nowIso }) => {
      // One resolver per run, shared by every item: see FolderResolver.
      const folders = new FolderResolver(drive);
      return async (item) => {
        await processFiling(db, drive, folders, d, item.target_key, nowIso());
        return { kind: 'done' };
      };
    },
  });
}

/**
 * A failure that is ours, not WL's - the request never went out. Shaped like a
 * WL failure so sync_queue records it the same way; the WL-specific fields are
 * null precisely because there was no response.
 */
function internalFailure(runId: string, message: string): FailureInfo {
  return { message, sid: null, httpStatus: null, traceId: runId, kLog: null };
}

/** The rolling schedule window: seven days back, thirty forward. */
const SCHEDULE_LOOKBACK_DAYS = 7;
const SCHEDULE_LOOKAHEAD_DAYS = 30;

/** WL wants BARE dates here - "YYYY-MM-DD 00:00:00" is rejected. See sessions.ts. */
function scheduleDay(now: number, offsetDays: number): string {
  return new Date(now + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Splits a date range into month-bounded chunks the historical schedule loop
 * enumerates one queue item per.
 *
 * A chunk is (ymKey, dtStart, dtEnd) where dtStart/dtEnd are the bare dates WL
 * accepts. Boundary rules:
 *
 *   - The first chunk starts at the caller's `start` and ends on the last day
 *     of that month.
 *   - Every middle chunk covers a full calendar month, 1st to last day.
 *   - The last chunk starts on the 1st of its month and ends on the caller's
 *     `end` - so a range that ends mid-month doesn't over-read.
 *
 * NO GAPS AND NO DUPLICATES BY CONSTRUCTION. The first-of-next-month is the day
 * AFTER the previous chunk's dtEnd, and sessions upsert on
 * (k_period, dt_start_utc) so even an accidental overlap converges rather than
 * duplicates.
 *
 * @param start `YYYY-MM-DD`
 * @param end   `YYYY-MM-DD`
 */
export interface MonthChunk {
  readonly ymKey: string;
  readonly dtStart: string;
  readonly dtEnd: string;
}

/**
 * The range the MONTHLY run re-reads when nobody has asked for a specific one.
 *
 * WHAT "2 MONTHS" MEANS, PRECISELY. The window starts on the FIRST day of the
 * month `months - 1` months before the current one, and ends today. Firing on
 * the 1st at the default of 2, that is the whole of last month plus the first
 * day of this one - so every calendar month is re-read exactly once, in full,
 * shortly after it has finished. Counting whole months rather than "sixty days"
 * is what makes that guarantee hold: a day-count window would cut a month in
 * half and re-read the same half twice while never covering the other one.
 *
 * Returns null when the behaviour is switched off (0), which the caller reads as
 * "seed nothing" - the same as having no request pending.
 */
export function monthlyLookbackWindow(
  now: number,
  months: number,
): { readonly start: string; readonly end: string } | null {
  if (months <= 0) return null;
  const today = new Date(now);
  // Date.UTC normalises a negative month index into the previous year, so
  // January minus two months is November without a special case.
  const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (months - 1), 1));
  return { start: first.toISOString().slice(0, 10), end: today.toISOString().slice(0, 10) };
}

export function monthlyChunks(start: string, end: string): MonthChunk[] {
  const startDate = start.slice(0, 10);
  const endDate = end.slice(0, 10);
  if (endDate < startDate) return [];

  const [sY, sM] = startDate.slice(0, 7).split('-').map(Number);
  const [eY, eM] = endDate.slice(0, 7).split('-').map(Number);
  if (sY === undefined || sM === undefined || eY === undefined || eM === undefined) return [];

  const chunks: MonthChunk[] = [];
  let y = sY;
  let m = sM;
  for (;;) {
    const ym = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
    const firstOfMonth = `${ym}-01`;
    // day 0 of the next month is the last day of this one (JS Date UTC math)
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const lastOfMonth = `${ym}-${String(lastDay).padStart(2, '0')}`;
    const dtStart = ym === startDate.slice(0, 7) ? startDate : firstOfMonth;
    const dtEnd = ym === endDate.slice(0, 7) ? endDate : lastOfMonth;
    chunks.push({ ymKey: ym, dtStart, dtEnd });
    if (y === eY && m === eM) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return chunks;
}

/**
 * The historical class-schedule loop. Reads a date range from the pass's
 * `sync_job_state` window override, cuts it into month-bounded chunks, and
 * enqueues one queue item per chunk. The handler pulls that month's schedule
 * with the same WL call the daily rolling pass uses.
 *
 * WHY THIS IS SEPARATE FROM runScheduleSyncPass. The daily pass covers a rolling
 * -7 / +30 day window: what happened recently plus what is coming. That is the
 * cron's shape and it is bounded by wall clock rather than by history. A
 * historical backfill needs the OPPOSITE shape - a fixed range far in the past,
 * cut into pieces small enough that a killed run resumes on the same month
 * rather than restarting the whole range. Both use the same WL endpoint and
 * both upsert on (k_period, dt_start_utc), so the writes converge and there is
 * no correctness cost to running one after the other.
 *
 * TWO SOURCES FOR THE RANGE, AND THE HUMAN'S WINS. An explicit ask lives in
 * sync_job_state.window_start_override / window_end_override on this job; it is
 * honoured exactly as set, and cleared on the clean drain. With no ask pending
 * the pass derives its own range - the last SYNC_MONTHLY_LOOKBACK_MONTHS
 * calendar months, default 2.
 *
 * WHY A DERIVED RANGE WAS ADDED. This pass used to do nothing at all unless
 * somebody had recorded an ask, which made a deliberate backfill easy and a
 * routine re-check impossible. The gap that left is narrow but permanent: the
 * daily windows are short on purpose - three days for appointments, seven back
 * for the schedule - so a session edited retroactively weeks after it ran falls
 * outside every one of them and is never looked at again. Nothing else in the
 * system has this problem, because nothing else is windowed: purchases, people,
 * money, reference lists and attendance are enumerated in full every night.
 * Re-reading whole months on a cadence closes it, and costs only upserts that
 * converge.
 *
 * IT ALSO WIDENS THE VISIT WINDOW, on the derived path only. Appointments are
 * the other half of the same gap and have their own three-day window, so the
 * pass sets client_session_sync's override to the same range and lets the next
 * daily run do the wide read. A human's explicit historical ask does NOT do
 * this - backfilling schedules from 1980 should not silently re-list every
 * appointment ever recorded - and an override already sitting on the visit job
 * is left alone.
 *
 * NOT IN FULL_SYNC_WAVES. Its own cron. The daily pass ignores it.
 */
export function runHistoricalScheduleSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'historical_schedule_sync',
    workType: 'historical_month_window',
    seed: async ({ db, kBusiness, nowIso }) => {
      // Range comes from the persisted override, so a killed run resumes on
      // whatever the human previously asked for rather than losing the ask.
      const state = await readWindowState(db, 'historical_schedule_sync', kBusiness);

      // TWO WAYS TO GET A RANGE, AND THE HUMAN'S WINS.
      //
      // An explicit request is honoured exactly as asked. With none pending the
      // run derives its own window - the last SYNC_MONTHLY_LOOKBACK_MONTHS
      // calendar months - so the schedule is re-read on a cadence rather than
      // only when somebody remembers to ask. That closes the one gap the daily
      // windows cannot: a session edited retroactively, weeks after it ran,
      // falls outside every daily window and would otherwise never be re-read.
      const asked = state.startOverride !== null && state.endOverride !== null;
      const derived = asked
        ? null
        : monthlyLookbackWindow(Date.parse(nowIso()), config.sync.monthlyLookbackMonths);
      const range = asked ? { start: state.startOverride, end: state.endOverride } : derived;
      // Nothing asked for and the cadence switched off (0) -> nothing to do.
      if (range === null) return;
      // Same uid-anchor trick the daily pass uses: WL demands a uid, the
      // schedule returned is the business's.
      const people = await db.select<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&select=uid&limit=1`,
      );
      const uid = people[0]?.uid;
      if (uid === undefined) return;
      const chunks = monthlyChunks(range.start, range.end);
      await enqueue(
        db,
        chunks.map((c) => ({
          work_type: 'historical_month_window',
          // target_key is "uid|YYYY-MM" so the handler can rebuild dt_date/dt_end
          // from the chunk key and recover the anchor uid without touching state.
          target_key: `${uid}|${c.ymKey}`,
          k_business: kBusiness,
        })),
        nowIso(),
      );

      // APPOINTMENTS OVER THE SAME MONTHS, via the window the daily visit pass
      // already obeys. Class schedules are only half the picture: appointments
      // are the other half and their daily window is three days, so the same
      // retroactive edit hides there too. Setting the override hands the wide
      // read to the next daily run, which clears it on its clean drain - no
      // second scheduler and no duplicate of the visit pass.
      //
      // DERIVED RANGES ONLY. A human backfilling the schedule from 1980 asked
      // for schedules, not for every appointment ever recorded to be re-listed
      // in the same breath. And an override already sitting on the visit job is
      // somebody else's ask: it is left alone rather than overwritten.
      if (!asked) {
        const visitState = await readWindowState(db, 'client_session_sync', kBusiness);
        if (visitState.startOverride === null && visitState.endOverride === null) {
          await setWindowOverride(
            db,
            'client_session_sync',
            kBusiness,
            `${range.start} 00:00:00`,
            null,
            nowIso(),
          );
        }

        // THE MONEY OVER THE SAME MONTHS. The transaction reports are windowed
        // exactly like the visit pass - a daily run reads the last few days - so
        // a payment corrected or refunded weeks after the fact falls outside
        // every daily window too. Handing them the same monthly range through
        // the same one-shot override mechanism re-reads those months once a
        // month, and their clean drain clears it.
        //
        // WHY THE END IS SET HERE AND NOT LEFT NULL. The visit override above
        // means "from there to now" because the visit window's end is always
        // now. A transaction window is a report FILTER and therefore a cache
        // key: naming both ends makes the monthly filter a fixed string, so WL
        // serves one build per month instead of starting a new one every time
        // the clock moves.
        for (const job of [TX_ITEM_JOB, TX_PAYMENT_JOB]) {
          const txState = await readWindowState(db, job, kBusiness);
          if (txState.startOverride === null && txState.endOverride === null) {
            await setWindowOverride(
              db,
              job,
              kBusiness,
              `${range.start} 00:00:00`,
              `${range.end} 23:59:59`,
              nowIso(),
            );
          }
        }
      }
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const [uid, ymKey] = item.target_key.split('|');
          if (uid === undefined || ymKey === undefined || !/^\d{4}-\d{2}$/.test(ymKey)) {
            return {
              kind: 'dead',
              failure: internalFailure(
                runId,
                `historical schedule key is not uid|YYYY-MM: ${item.target_key}`,
              ),
            };
          }
          // We recomputed range from the persisted override to avoid drift if
          // it was widened between seeding and claiming. The chunk key names
          // the month; the override supplies the endpoints of the whole load
          // so the first/last chunks stay honest to what the caller asked for.
          const state = await readWindowState(db, 'historical_schedule_sync', kBusiness);
          const start = state.startOverride ?? `${ymKey}-01`;
          const end = state.endOverride ?? `${ymKey}-01`;
          const chunk =
            monthlyChunks(start, end).find((c) => c.ymKey === ymKey) ??
            monthlyChunks(`${ymKey}-01`, `${ymKey}-01`)[0]!;
          const response = await wl.request(WL_PATHS.scheduleClassList, {
            query: { uid, dt_date: chunk.dtStart, dt_end: chunk.dtEnd, is_tab_all: 'true' },
            priorAttempt: item.attempt_count,
          });
          await writeSessionList(db, {
            kBusiness,
            response,
            runId,
            windowKey: `${chunk.dtStart}|${chunk.dtEnd}`,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the schedule sync: one job that pulls the class schedule for a rolling
 * window of -7 to +30 days.
 *
 * Seven days back catches sessions that have just finished (a royalty is owed on
 * those); thirty forward is what the portal shows a student.
 *
 * ONE CALL FOR THE WHOLE STUDIO. The endpoint demands a `uid`, but the schedule
 * it returns is the business's, not that person's - four uids were probed live
 * and all four returned identical sessions. So this is seeded as a single 'all'
 * item and its cost does not grow with the client base. Any person will do; the
 * first uid we hold is used.
 *
 * RE-RUNNING CHANGES NOTHING. Occurrences upsert on (k_period, dt_start_utc), so
 * the same window fetched twice refreshes booking counts in place. That key is
 * the whole point: a class id repeats weekly (see sessions.ts).
 */
export function runScheduleSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'schedule_sync',
    workType: 'schedule_window',
    // The uid the call needs is decided HERE, not in the handler: with no person
    // row there is nothing to hang the call on, and the honest response is to
    // enqueue nothing rather than claim work and quietly mark it done. The staff
    // pass runs first, so by the next pass there will be one.
    seed: async ({ db, kBusiness, nowIso }) => {
      const people = await db.select<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&select=uid&limit=1`,
      );
      const uid = people[0]?.uid;
      if (uid === undefined) return;
      await enqueue(
        db,
        [{ work_type: 'schedule_window', target_key: uid, k_business: kBusiness }],
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId, nowIso }) =>
      async (item) => {
        try {
          // The uid rides on the queue item - see the seed.
          const uid = item.target_key;

          // The pass clock, not Date.now(): tests inject it, and every claim
          // in this run filters on the same one.
          const at = Date.parse(nowIso());
          const from = scheduleDay(at, -SCHEDULE_LOOKBACK_DAYS);
          const to = scheduleDay(at, SCHEDULE_LOOKAHEAD_DAYS);
          const response = await wl.request(WL_PATHS.scheduleClassList, {
            query: { uid, dt_date: from, dt_end: to, is_tab_all: 'true' },
            priorAttempt: item.attempt_count,
          });
          await writeSessionList(db, {
            kBusiness,
            response,
            runId,
            windowKey: `${from}|${to}`,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the attendance sync: one job PER stored session occurrence, each fetching
 * /v1/login/attendance/list for who booked and who turned up.
 *
 * Seeded from `session`, so it can only ever cover occurrences the schedule pass
 * already brought in - which is why it runs after it. Sessions with no attendees
 * simply return an empty list; that is a real answer, not a failure.
 *
 * The endpoint wants the occurrence's LOCAL start time under `dt_date_local`
 * (the parameter name that had this recorded as blocked - see attendance.ts), so
 * the seed carries the composite key and the handler reads the local time back
 * off the session row.
 *
 * Attendees are ordinary clients we usually do not otherwise hold, so this pass
 * is currently the ONLY route to people outside the staff list. It does not
 * enumerate them - it finds the ones who booked a class we can see.
 */
/** How many session keys one read of attendance_sync's seed returns. */
const SESSION_KEY_PAGE = 1000;

/**
 * Every session of the business, as the keys attendance_sync queues: one page
 * at a time, each starting AFTER the last (k_period, dt_start_utc) of the one
 * before - the table's primary key, so no row can repeat or be skipped.
 *
 * KEYSET, NOT OFFSET (17 Dec 2026). This was `selectAll`, which pages by
 * offset: page n made Postgres find and discard every row before it, 2.8 s at
 * offset 45,000 on an idle database. Inside a scheduled run, with every other
 * pass starting at the same moment, it crossed the statement timeout (57014,
 * `[table=session]`, runs #335 and #343). Each page is now a walk of the primary
 * key from a known row. The query also sent two `order=` parameters; it sends
 * one. Measured against the dev database: 50,054 keys either way, none missing,
 * none extra.
 */
export async function sessionKeysByKey(
  db: SupabaseClient,
  kBusiness: string,
): Promise<Array<{ k_period: string; dt_start_utc: string }>> {
  const out: Array<{ k_period: string; dt_start_utc: string }> = [];
  for (let last: { k_period: string; dt_start_utc: string } | null = null; ;) {
    const after =
      last === null
        ? ''
        : afterRowFilter(['k_period', 'dt_start_utc'], [last.k_period, last.dt_start_utc]);
    const page: Array<{ k_period: string; dt_start_utc: string }> = await db.select<{
      k_period: string;
      dt_start_utc: string;
    }>(
      'session',
      `k_business=eq.${kBusiness}${after}` +
        `&order=k_period.asc,dt_start_utc.asc&limit=${String(SESSION_KEY_PAGE)}` +
        `&select=k_period,dt_start_utc`,
    );
    out.push(...page);
    const tail = page[page.length - 1];
    if (page.length < SESSION_KEY_PAGE || tail === undefined) return out;
    last = tail;
  }
}

export function runAttendanceSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'attendance_sync',
    workType: 'session_attendance',
    seed: async ({ db, kBusiness, nowIso }) => {
      // CLASSES *AND* APPOINTMENTS. This used to be classes only, and the
      // reasoning was wrong in a way worth keeping written down.
      //
      // WL answers `id-nx` - "The ID value for k_class_period that you have
      // specified does not exist" - for an appointment key, measured as 681 dead
      // rows out of 1,018. That was read as "the endpoint is class-only". It is
      // not. WL's own spec summarises it as "clients attending a class,
      // APPOINTMENT, or event session" and documents two mutually exclusive
      // parameters: k_class_period ("not used if requesting information for an
      // appointment") and k_appointment ("not used if requesting information for
      // a class"). We only ever sent the appointment key AS k_class_period, so
      // id-nx was a correct answer to a question asked wrongly - the same shape
      // of mistake as dt_date versus dt_date_local (see attendance.ts).
      //
      // Probed live 31 Aug 2026 on one past and one upcoming appointment:
      // k_appointment= is accepted and returns the attendee with id_visit - 3
      // ATTEND on the past one, 1 BOOK on the upcoming one - while the same key
      // as k_class_period still fails with id-nx. So appointment OUTCOMES are
      // reachable, and they were not before.
      //
      // This matters beyond tidiness. 4,412 of 4,423 sessions are appointments,
      // and their only outcome source was page/element, which is read once when a
      // visit is still upcoming and therefore records BOOK forever. That is why
      // the table holds 4,425 BOOK against 3 ATTEND.
      const sessions = await sessionKeysByKey(db, kBusiness);
      await enqueue(
        db,
        sessions.map((s) => ({
          work_type: 'session_attendance',
          target_key: `${s.k_period}|${s.dt_start_utc}`,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          // A target key this pass wrote itself, so a malformed one means the
          // queue row was tampered with or seeded by something else. Dead-letter
          // it rather than guess at a period.
          const [kPeriod, dtStartUtc] = item.target_key.split('|');
          if (kPeriod === undefined || dtStartUtc === undefined || dtStartUtc === '') {
            return {
              kind: 'dead',
              failure: internalFailure(
                runId,
                `attendance key is not period|start: ${item.target_key}`,
              ),
            };
          }

          // The endpoint needs LOCAL time; the session row is where it lives,
          // stored exactly as WL sent it rather than converted from the UTC one.
          const rows = await db.select<{ dtl_start_local: string; session_kind: string }>(
            'session',
            `k_period=eq.${kPeriod}&dt_start_utc=eq.${encodeURIComponent(dtStartUtc)}` +
              `&limit=1&select=dtl_start_local,session_kind`,
          );
          const local = rows[0]?.dtl_start_local;
          const kind = rows[0]?.session_kind;
          if (local === undefined) {
            // The session was deleted between seeding and claiming. Retrying
            // cannot help, and the local start time is the one thing this call
            // cannot be made without.
            return {
              kind: 'dead',
              failure: internalFailure(
                runId,
                `session ${item.target_key} gone before attendance ran`,
              ),
            };
          }

          // THE KEY GOES IN THE PARAMETER THAT MATCHES ITS KIND. WL documents
          // the two as mutually exclusive, and sending an appointment key as
          // k_class_period is what produced 681 dead rows. `session.k_period`
          // holds a k_appointment for appointment rows - see
          // client-sessions.ts - so the kind decides the parameter name.
          const keyParam =
            kind === 'appointment' ? { k_appointment: kPeriod } : { k_class_period: kPeriod };
          const response = await wl.request(WL_PATHS.loginAttendanceList, {
            query: {
              // Kept for appointments too. Measured, it is not required there - a
              // k_appointment names one occurrence, unlike a class period, which
              // repeats weekly - but it is accepted, and sending it keeps one
              // code path instead of two.
              dt_date_local: local.replace('T', ' ').slice(0, 19),
              ...keyParam,
            },
            priorAttempt: item.attempt_count,
          });
          await writeAttendanceList(db, {
            kBusiness,
            kPeriod,
            dtStartUtc,
            response,
            runId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * How long after its start a session stops being worth re-reading (PRD 7.3).
 * Generously wide: WL allows cancellation up to 24h before, so an outcome is
 * settled long before a week is out. A constant, not a column - tuning this
 * should not need a migration.
 */
/**
 * How long to wait before retrying a client after GoHighLevel failed.
 *
 * Five minutes rather than the WL ladder's seconds: an outage at a supplementary
 * service is not worth hammering, and the run that requeues is not blocked by
 * the wait - it moves on and comes back.
 */
const GHL_REQUEUE_AFTER_MS = 300_000;

/**
 * Stores the matched contact's fields and tags, and never throws (PRD M06).
 *
 * WHY IT CANNOT THROW. The enrichment runs after the verdict is already
 * committed. Letting a storage failure out would fail the queue item, and a
 * requeue would send the matcher back to GoHighLevel for a client whose answer
 * is final - breaking the one rule this pass is built on, that a client is
 * searched exactly once. So the failure is absorbed here.
 *
 * NOTHING IS HIDDEN BY ABSORBING IT. A matched client with no `ghl_contact` row
 * is `data_health_issue.missing_ghl_enrichment` by construction - the gap
 * reports itself with no error channel, no log line and no write that could fail
 * in turn. Closing it needs no API call either: migration 0026's backfill parses
 * it out of the payload already stored in `raw_ghl`.
 *
 * WHICH RESPONSE THE SNAPSHOT COMES FROM. Found by contact id rather than by
 * position. Today the deciding search is always the last one stored, because the
 * matcher returns the moment it decides - so `stored[last]` would work and this
 * is belt-and-braces. It is written this way because the position argument
 * depends on the matcher's control flow, and a lookup by id does not: adding a
 * third search route would quietly break the shortcut and not this.
 */
async function storeEnrichment(
  db: SupabaseClient,
  input: {
    contactId: string;
    stored: readonly { response: GhlSearchResponse; rawGhlId: string | null }[];
    locationId: string;
    fetchedAt: string;
  },
): Promise<void> {
  try {
    for (const { response, rawGhlId } of input.stored) {
      const contact = response.contacts.find((c) => c.id === input.contactId);
      if (contact === undefined) continue;

      const snapshot = contactSnapshot(contact);
      if (snapshot === null) return;

      await upsertGhlContact(db, {
        snapshot,
        fetchedAt: input.fetchedAt,
        rawGhlId,
        locationId: input.locationId,
      });
      return;
    }
  } catch {
    // Deliberately swallowed - see the doc comment above. The missing row is
    // the report.
  }
}

const SESSION_IMMUTABLE_AFTER_DAYS = 7;
/** Once on discovery, once after it has happened. A third read learns nothing. */
const MAX_DETAIL_FETCHES = 2;

/**
 * Runs the per-client session sync: one job PER person, fetching that client's
 * upcoming visits and then the detail of each (PRD 7.2).
 *
 * THE ONLY ROUTE TO PRIVATE APPOINTMENTS. The business-wide schedule call
 * returns classes only. Measured live 25 Aug 2026: six class occurrences taught
 * by ONE person, against 115 visits from the per-client call - sixteen of the
 * seventeen teachers had no session we could see. Private lessons are the main
 * revenue line, so without this pass almost nothing is attributable.
 *
 * TWO LIST CALLS PER CLIENT, BECAUSE THE ENDPOINT HAS TWO MODES. `{ uid }` alone
 * answers with UPCOMING visits; `is_past=1` switches it to previous ones, and only
 * then do `dtu_start`/`dtu_end` narrow it. Neither call sees the other's half, so
 * covering a client takes both - see src/sync/visit-window.ts for which window is
 * used and why.
 *
 * This used to send `{ uid }` only, which is why the database began at "now" and
 * held no history whatsoever. Measured against the studio's own portal on
 * 31 Aug 2026, the history it was not asking for is 38,839 appointments and 435
 * classes.
 *
 * A client with nothing booked returns an empty list, which is a real answer:
 * the job completes rather than failing.
 *
 * COST: one list call per person plus one detail call per visit. Live that is
 * 22 + 115 = 137 calls, and the detail half grows with the client base. Task 7.3
 * adds the at-most-twice rule that keeps it bounded; until then this pass
 * re-reads every upcoming visit on every run.
 */
export function runClientSessionSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'client_session_sync',
    workType: 'client_visits',
    seed: async ({ db, kBusiness, nowIso }) => {
      // selectAll, not select: person crossed PostgREST's 1,000-row cap the
      // moment the client list started storing every status (1,285 on live dev),
      // and an unpaged read seeded 1,000 of them while reporting a clean run.
      const people = await db.selectAll<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&order=uid.asc&select=uid`,
      );
      await enqueue(
        db,
        people.map((p) => ({
          work_type: 'client_visits',
          target_key: p.uid,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler: ({ wl, db, kBusiness, runId, nowIso }) => {
      // Read once per pass, not once per client: it is the same answer for every
      // item and it costs a database round trip.
      let cached: Promise<VisitWindow> | null = null;
      // One per pass, so location/service stubs are written once rather than
      // once per visit. Scoped here deliberately - see writeClientSession.
      const stubbed = new Set<string>();
      const visitWindowOnce = (): Promise<VisitWindow> =>
        (cached ??= readWindowState(db, 'client_session_sync', kBusiness).then((state) =>
          visitWindow({
            historyStart: config.sync.historyStart,
            lookbackDays: config.sync.dailyLookbackDays,
            lastCleanCompletionAt: state.lastCleanCompletionAt,
            startOverride: state.startOverride,
            endOverride: state.endOverride,
            now: Date.parse(nowIso()),
          }),
        ));
      return async (item) => {
        try {
          const uid = item.target_key;
          const window = await visitWindowOnce();

          // Upcoming. No date parameters: without is_past the endpoint ignores
          // them and answers the future list regardless.
          const listed = await wl.request(WL_PATHS.schedulePageList, {
            query: { uid },
            priorAttempt: item.attempt_count,
          });
          // Past, narrowed to the window. On the first run that is
          // SYNC_HISTORY_START..now; afterwards it is the daily overlap, which is
          // what stops every historical visit being re-listed each night.
          const past = await wl.request(WL_PATHS.schedulePageList, {
            query: { uid, is_past: 1, dtu_start: window.dtuStart, dtu_end: window.dtuEnd },
            priorAttempt: item.attempt_count,
          });
          // A visit can legitimately land in both halves around the boundary, so
          // the union is deduped on the key rather than concatenated.
          const visits = [
            ...new Set([...parseVisitList(listed.body), ...parseVisitList(past.body)]),
          ];

          // What we already know about these visits, so a settled one is not
          // read again (PRD 7.3). One query for the whole client, not one per
          // visit - the point of this rule is FEWER round trips, not more.
          const known = await db.selectAll<{
            k_visit: string;
            detail_fetch_count: number;
            dt_start_utc: string;
          }>(
            'attendance',
            `k_business=eq.${kBusiness}&uid=eq.${uid}&k_visit=not.is.null` +
              `&order=k_visit.asc` +
              `&select=k_visit,session!inner(detail_fetch_count,dt_start_utc)`,
          );
          const seen = new Map(
            known.map((r) => {
              const s = r as unknown as {
                k_visit: string;
                session: { detail_fetch_count: number; dt_start_utc: string };
              };
              return [String(s.k_visit), s.session];
            }),
          );

          const at = Date.parse(nowIso());
          const settledBefore = at - SESSION_IMMUTABLE_AFTER_DAYS * 86_400_000;
          let skipped = 0;

          // Each visit needs its own detail call - the list carries pointers
          // (k_visit and a date) and nothing else. Decide WHICH first, then fetch
          // them together: the 7.3 rule is pure bookkeeping and does not need to
          // sit between two network calls.
          const wanted: Array<{ kVisit: string; priorCount: number }> = [];
          for (const kVisit of visits) {
            const prior = seen.get(kVisit);
            if (prior !== undefined) {
              const started = Date.parse(prior.dt_start_utc);
              const hasHappened = Number.isFinite(started) && started < at;

              // Two reads is everything there is to learn.
              const spent = prior.detail_fetch_count >= MAX_DETAIL_FETCHES;
              // A week past its start it is settled whatever the count says, so
              // a visit that somehow never reached two is not retried forever.
              const settled = Number.isFinite(started) && started < settledBefore;
              // THE SECOND READ IS ONLY WORTH MAKING ONCE THE SESSION HAS
              // HAPPENED. Spending it while the session is still upcoming burns
              // the quota on an is_checkin that is necessarily still false, and
              // the real outcome then never gets read at all. That is the whole
              // point of "once when discovered, once after its date has passed".
              const tooEarly = prior.detail_fetch_count >= 1 && !hasHappened;

              if (spent || settled || tooEarly) {
                skipped += 1;
                continue;
              }
            }
            wanted.push({ kVisit, priorCount: prior?.detail_fetch_count ?? 0 });
          }

          // FETCH THIS CLIENT'S VISITS TOGETHER, NOT ONE BEHIND ANOTHER. A client
          // with 82 years of history used to serialise 82 round trips to
          // WellnessLiving; the queue's own concurrency only ever overlapped
          // different CLIENTS, so one long history stalled its whole slot.
          const detail = await runBatch(
            wanted,
            async (w) => ({
              kVisit: w.kVisit,
              response: await wl.request(WL_PATHS.schedulePageElement, {
                query: { k_visit: w.kVisit },
                priorAttempt: item.attempt_count,
              }),
              detailFetchCount: w.priorCount + 1,
            }),
            { concurrency: config.runtime.maxConcurrency },
          );

          // ONE WRITE FOR THE WHOLE CLIENT. Seven sequential round trips per
          // visit was the real cost of this pass - 2.18 visits/sec measured, most
          // of it waiting on the database a row at a time.
          await writeClientSessions(db, {
            kBusiness,
            uid,
            runId,
            fetchedAt: nowIso(),
            details: detail.results,
            stubbed,
          });

          // A detail call that failed is the item's failure, not a silent gap:
          // rethrow the first so the queue can classify and requeue it.
          const firstFailure = detail.failures[0];
          if (firstFailure !== undefined) throw firstFailure.error;

          // fetched + skipped is the call-volume story this rule exists for:
          // on a settled client every visit is skipped and the pass costs a
          // single list call. Measured figures are in ARCHITECTURE.md.
          void skipped;
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      };
    },
  });
}

/**
 * Runs the GoHighLevel match: one job PER person, linking them to their contact
 * (PRD M04).
 *
 * RUNS AFTER ENRICHMENT, AND THAT IS THE WHOLE REASON 6.1 EXISTS. A person's
 * phone and primary email only arrive from the profile pass; matching before it
 * would search on nulls and record 'unmatched' for everyone. The order here is
 * load-bearing, not incidental.
 *
 * ONCE PER CLIENT, AND ONLY ONCE. By default this seeds people who have NEVER
 * been searched for - ghl_match_attempted_at is null. A client with a verdict is
 * not touched again by any recurring run, including the weekly full refresh.
 * That is what keeps the ongoing cost of this integration at effectively zero:
 * roughly one GoHighLevel search per client for the life of the system, not that
 * many per run.
 *
 * 'unmatched' ALONE IS NOT ENOUGH TO DECIDE. It is the default state, so a
 * client nobody has searched for and a client who genuinely is not in
 * GoHighLevel look the same. The attempt timestamp (migration 0022) is what
 * separates them, and without it "match new clients automatically" and "retrying
 * unmatched is manual" contradict each other on the same rows.
 *
 * RETRYING IS DELIBERATE. Pass `retryUnresolved` to include clients already
 * searched for whose verdict is not 'matched'. Nothing sets that on a schedule -
 * it exists so a human can re-run after contacts have been added to
 * GoHighLevel, which is the only time a retry can produce a different answer.
 *
 * PHONE FIRST, EMAIL SECOND, NAMES NEVER - see matcher.ts for why each of those
 * is the way round it is.
 *
 * THE ENRICHMENT RIDES ALONG (M06). On a match, the contact's fields and tags
 * are stored from the search response already in hand - no second request, so
 * the once-per-client cost above is unchanged. It is the only moment they are
 * ever read: nothing refreshes them afterwards, which is why `ghl_contact`
 * carries a fetch timestamp and why an aged snapshot is not a health issue.
 */
export function runGhlMatchSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'ghl_match_sync',
    workType: 'ghl_contact_match',
    seed: async ({ db, kBusiness, nowIso }) => {
      // Default: only people nobody has searched for yet. A retry is a separate,
      // deliberate request - see the header.
      const filter =
        deps.retryUnresolved === true
          ? // Everything still unresolved, however long ago it was tried.
            // 'failed' is included with the two the criteria name: it is not
            // resolved either, and excluding it would strand the row forever.
            `ghl_match_state=in.(unmatched,ambiguous,failed)`
          : `ghl_match_attempted_at=is.null`;
      const people = await db.selectAll<{ uid: string }>(
        'person',
        `k_business=eq.${kBusiness}&${filter}&order=uid.asc&select=uid`,
      );
      // retryUnresolved is an explicit human-initiated refresh - it must
      // override the fresh-done skip in enqueue, otherwise clients matched in
      // the last 24 hours would silently be excluded from the retry set the
      // caller specifically asked to re-check.
      await enqueue(
        db,
        people.map((p) => ({
          work_type: 'ghl_contact_match',
          target_key: p.uid,
          k_business: kBusiness,
        })),
        nowIso(),
        { forceReseed: deps.retryUnresolved === true },
      );
    },
    makeHandler:
      ({ db, kBusiness, runId, nowIso }) =>
      async (item) => {
        try {
          const rows = await db.select<{
            uid: string;
            phone: string | null;
            email: string | null;
            ghl_unresolved_since: string | null;
          }>(
            'person',
            `uid=eq.${item.target_key}&limit=1&select=uid,phone,email,ghl_unresolved_since`,
          );
          const row = rows[0];
          if (row === undefined) {
            return {
              kind: 'dead',
              failure: internalFailure(runId, `person ${item.target_key} gone before matching`),
            };
          }

          // A GHL client per pass, not per item: one place that owns the HTTP
          // boundary, and its retry ladder is shared across the batch.
          const ghl = deps.ghl ?? new GhlClient(config.ghl, { env: config.env });
          // Only the three fields the matcher is allowed to see. The unresolved
          // clock is ours, not evidence about who this person is.
          const subject = { uid: row.uid, phone: row.phone, email: row.email };

          // Every search the matcher makes is kept, one raw_ghl row each. It
          // calls once or twice depending on whether phone found anything, and
          // the recorder means it does not have to know that.
          const searches: GhlSearchResponse[] = [];
          const outcome = await matchPerson(
            recordingGhl(ghl, (r) => searches.push(r)),
            subject,
          );

          // Kept paired with its stored row id so the enrichment below can say
          // which payload it was parsed out of.
          const stored: { response: GhlSearchResponse; rawGhlId: string | null }[] = [];
          for (const response of searches) {
            const rawGhlId = await storeRawGhl(db, {
              locationId: config.ghl.locationId,
              sourceEndpoint: GHL_PATHS.contactsSearch,
              response,
              runId,
              personUid: subject.uid,
            });
            stored.push({ response, rawGhlId });
          }

          // Set on the first non-matching outcome and left alone thereafter, so
          // a deliberate retry does not restart the 48-hour clock on a record
          // nobody has actually dealt with. Cleared the moment it matches.
          const unresolvedSince =
            outcome.state === 'matched' ? null : (row.ghl_unresolved_since ?? nowIso());

          await db.update(
            'person',
            {
              ghl_match_state: outcome.state,
              // Only ever set on a real match; a non-match must not leave a
              // stale id behind from an earlier attempt.
              ghl_contact_id: outcome.ghlContactId,
              // Stamped on EVERY outcome, not just a match. "We looked and found
              // nobody" is exactly the fact the automatic seed needs, and it is
              // the one an unmatched row would otherwise be unable to state.
              ghl_match_attempted_at: nowIso(),
              ghl_unresolved_since: unresolvedSince,
            },
            `uid=eq.${subject.uid}&k_business=eq.${kBusiness}`,
          );

          // The enrichment (M06): the agreed fields and tags, parsed out of the
          // search that just decided the match. No second API call - the
          // response is already in hand, which is what makes fetch-once free.
          //
          // AFTER the person update, and swallowed on failure, both on purpose.
          // The verdict is the fact that matters and it must be durable before
          // anything optional is attempted; and a storage problem here must not
          // fail the item, because a requeue would search GoHighLevel again for
          // a client whose verdict is already final. The gap needs no error
          // channel to be noticed - a matched client with no ghl_contact row IS
          // data_health_issue.missing_ghl_enrichment, and migration 0026's
          // backfill closes it from stored payloads with no API call.
          if (outcome.state === 'matched' && outcome.ghlContactId !== null) {
            await storeEnrichment(db, {
              contactId: outcome.ghlContactId,
              stored,
              locationId: config.ghl.locationId,
              fetchedAt: nowIso(),
            });
          }
          return { kind: 'done' };
        } catch (error) {
          // Covers a WL error and a transient DB hiccup (see outcomeFromError).
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          // GoHighLevel is supplementary; WellnessLiving is the system of
          // record. An outage here must degrade to stale data, never take the
          // run down with it - so it becomes an outcome, not a throw.
          if (error instanceof GhlRequestError) {
            return outcomeFromGhlError(error, GHL_REQUEUE_AFTER_MS);
          }
          throw error;
        }
      },
  });
}

/**
 * Runs the shop-category sync: one job that lists storefront categories.
 *
 * Genuinely business-wide - the endpoint answers with no k_location - so it is
 * seeded as a single 'all' item, like staff and locations. Upsert on
 * k_shop_category means a re-run produces no duplicates.
 */
export function runShopCategorySyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'shop_category_sync',
    workType: 'shop_category_list',
    seed: ({ db, kBusiness, nowIso }) =>
      enqueue(
        db,
        [{ work_type: 'shop_category_list', target_key: 'all', k_business: kBusiness }],
        nowIso(),
      ).then(() => undefined),
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.shopCategory, {
            priorAttempt: item.attempt_count,
          });
          await writeShopCategoryList(db, { kBusiness, response, runId });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the promotion sync: one job PER location, each listing that location's
 * promotions.
 *
 * Promotions are per-location (the endpoint needs a k_location), so this seeds
 * from the `location` table - coverage is exactly the locations already synced.
 * A k_promotion is unique across the business, so the same promotion under a
 * second location updates in place; upsert on k_promotion means neither a second
 * location nor a re-run duplicates it.
 */
export function runPromotionSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'promotion_sync',
    workType: 'promotion_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      const locations = await db.selectAll<{ k_location: string }>(
        'location',
        `k_business=eq.${kBusiness}&order=k_location.asc&select=k_location`,
      );
      await enqueue(
        db,
        locations.map((l) => ({
          work_type: 'promotion_list',
          target_key: l.k_location,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.classesPromotion, {
            query: { k_location: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writePromotionList(db, {
            kBusiness,
            kLocation: item.target_key,
            response,
            runId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the service-category sync: one job PER location, each listing that
 * location's bookable-service categories.
 *
 * Per-location (the endpoint needs a k_location), so this seeds from the
 * `location` table - coverage is exactly the locations already synced. A
 * k_service_category is unique business-wide, so upsert on it dedupes a category
 * that repeats across locations, and a re-run changes nothing new.
 */
export function runServiceCategorySyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'service_category_sync',
    workType: 'service_category_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      const locations = await db.selectAll<{ k_location: string }>(
        'location',
        `k_business=eq.${kBusiness}&order=k_location.asc&select=k_location`,
      );
      await enqueue(
        db,
        locations.map((l) => ({
          work_type: 'service_category_list',
          target_key: l.k_location,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.appointmentServiceCategory, {
            query: { k_location: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writeServiceCategoryList(db, {
            kBusiness,
            kLocation: item.target_key,
            response,
            runId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * Runs the service-catalogue sync: one job PER location, each listing that
 * location's bookable services and marking them resolved.
 *
 * Per-location and seeded from the `location` table, like the category pass. A
 * k_service is unique business-wide, so upsert on it enriches the FK stub the
 * purchase writer left (flipping is_resolved to true) and dedupes across
 * locations. Runs AFTER purchases in a full pass so the authoritative catalogue
 * title wins for resolved services, while services only ever seen in a purchase
 * keep their derived title and stay unresolved (a countable gap - see 0012).
 */
export function runServiceSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<SyncPassSummary> {
  return runPass(config, deps, {
    jobName: 'service_sync',
    workType: 'service_list',
    seed: async ({ db, kBusiness, nowIso }) => {
      const locations = await db.selectAll<{ k_location: string }>(
        'location',
        `k_business=eq.${kBusiness}&order=k_location.asc&select=k_location`,
      );
      await enqueue(
        db,
        locations.map((l) => ({
          work_type: 'service_list',
          target_key: l.k_location,
          k_business: kBusiness,
        })),
        nowIso(),
      );
    },
    makeHandler:
      ({ wl, db, kBusiness, runId }) =>
      async (item) => {
        try {
          const response = await wl.request(WL_PATHS.appointmentServiceList, {
            query: { k_location: item.target_key },
            priorAttempt: item.attempt_count,
          });
          await writeServiceList(db, {
            kBusiness,
            kLocation: item.target_key,
            response,
            runId,
          });
          return { kind: 'done' };
        } catch (error) {
          const outcome = outcomeFromError(error);
          if (outcome !== null) return outcome;
          throw error;
        }
      },
  });
}

/**
 * One entry for each pass a full sync runs, in the order it ran.
 *
 * `ran: false` means the global budget was spent before this pass started - its
 * work was never seeded, and the next invocation resumes from here. It is NOT a
 * failure: the earlier passes drain fast on a later call (their queues already
 * empty), so the budget flows down the list over repeated crons.
 */
export interface FullSyncPassResult {
  readonly job: string;
  readonly ran: boolean;
  readonly summary: SyncPassSummary | null;
}

export interface FullSyncSummary {
  readonly runId: string;
  readonly state: 'ok' | 'partial' | 'failed' | 'skipped';
  readonly durationMs: number;
  readonly passes: readonly FullSyncPassResult[];
}

/** The order the passes run in, respecting the FK dependencies between them. */
const FULL_SYNC_ORDER: ReadonlyArray<{
  readonly job: string;
  readonly run: (config: AppConfig, deps: SyncPassDeps) => Promise<SyncPassSummary>;
}> = [
  // reference FIRST: login_type.is_teacher_type is what the teacher view joins
  // on, so without it nobody is a teacher however well everything else synced.
  { job: 'login_type_sync', run: runLoginTypeSyncPass },
  // every activated client, BEFORE anything that derives people from activity:
  // this is the only pass that knows who exists rather than who has transacted.
  { job: 'client_list_sync', run: runClientListSyncPass },
  // person rows next: purchases are seeded from person.uid.
  { job: 'staff_sync', run: runStaffSyncPass },
  // location rows next: promotions and the service catalogue seed from locations.
  { job: 'location_sync', run: runLocationSyncPass },
  // business-wide reference, no dependency.
  { job: 'shop_category_sync', run: runShopCategorySyncPass },
  // per-location: needs the location rows above.
  { job: 'promotion_sync', run: runPromotionSyncPass },
  // per-location: bookable-service categories.
  { job: 'service_category_sync', run: runServiceCategorySyncPass },
  // per-person: needs the person rows above.
  { job: 'purchase_sync', run: runPurchaseSyncPass },
  // per-purchase money: needs the purchase rows above.
  { job: 'receipt_sync', run: runReceiptSyncPass },
  // per-item recipient + membership detail: needs the purchase_item rows above.
  { job: 'purchase_element_sync', run: runPurchaseElementSyncPass },
  // per-person profile enrichment (primary email for GHL): after every pass that
  // creates a person row, so it enriches payers and recipients too, not just staff.
  { job: 'profile_sync', run: runProfileSyncPass },
  // the schedule: business-wide, needs a person row to exist (any one will do).
  { job: 'schedule_sync', run: runScheduleSyncPass },
  // per-client visits: the ONLY route to private appointments. After the
  // schedule pass so a class booking converges onto the row it already wrote.
  { job: 'client_session_sync', run: runClientSessionSyncPass },
  // per-occurrence attendance: needs the session rows the schedule pass wrote.
  { job: 'attendance_sync', run: runAttendanceSyncPass },
  // GoHighLevel matching LAST among the person passes: it needs the phone and
  // primary email that only the profile pass supplies (PRD 6.1).
  { job: 'ghl_match_sync', run: runGhlMatchSyncPass },
  // per-location catalogue LAST: it upserts the authoritative title over any
  // purchase-derived stub and marks resolved services, so it must run after the
  // purchase pass that creates those stubs.
  { job: 'service_sync', run: runServiceSyncPass },
  // lesson sign-off (task 038): groups first, then the sign-offs, which read the
  // attendance, session and person rows every pass above has written.
  { job: 'member_group_sync', run: runMemberGroupSyncPass },
  { job: 'lesson_signoff_sync', run: runLessonSignoffSyncPass },
  { job: 'lesson_signoff_release', run: runLessonSignoffReleasePass },
  // phase 2: read signatures back from Jotform, then remind for the rest.
  { job: 'lesson_signoff_check', run: runLessonSignoffCheckPass },
  { job: 'lesson_signoff_remind', run: runLessonSignoffRemindPass },
  // phase 3: file the signed lessons' PDFs - after the check that signs them.
  { job: 'lesson_signoff_file', run: runLessonSignoffFilePass },
  // task 040: the month report sheet and email - last, so it shows all of the above.
  { job: 'lesson_signoff_report', run: runLessonSignoffReportPass },
];

/**
 * There is deliberately NO default full-sync budget.
 *
 * There used to be one: 50 seconds, for the whole run, shared across every pass.
 * It is a serverless function's ceiling, and it had no business being the
 * default for a sync. The consequence, measured on live dev 31 Aug 2026: a run
 * would do fifty seconds of work, skip the passes it never reached, and report
 * `ok`. 40,333 items sat queued for days while every run looked clean - the same
 * failure shape as the queued report and the 1,000-row read cap, where the run
 * says success and the data is wrong.
 *
 * A caller that has a deadline must now say so. `api/wellness-sync-all.ts` does,
 * because a platform timeout is a real constraint on THAT caller. The CLI does
 * not, because nothing is going to kill it, and a backfill that stops early for
 * no reason is just a backfill that never finishes.
 */

/** Below this, a pass would only seed and immediately stop; skip it instead. */
const MIN_PASS_BUDGET_MS = 3_000;

/**
 * The parallel full sync order. A single wave: every pass runs at the same
 * time, and the sync eventually converges over multiple invocations.
 *
 * FLAT ON PURPOSE. An earlier draft grouped passes into three dependency waves
 * so no pass ever ran before the pass that fills its input tables. That is
 * SAFE in the classical sense, and it is exactly the problem: on live dev with
 * ~thousands of items pending in wave-2 passes (purchase_sync, client_session_sync),
 * wave 3 sat idle for the entire wall-clock of wave 2 - the observation "top row
 * with 5 in_progress, bottom rows both 0 in_progress" is precisely that wait.
 *
 * The FK dependencies still hold, they just resolve OVER RUNS instead of within
 * one:
 *   - receipt_sync seeds from purchase rows that already exist. A run started
 *     while purchase_sync is still adding new purchases simply picks up the ones
 *     that were already there; the newly created purchases become eligible on
 *     the next run's seed.
 *   - purchase_element_sync is the same shape.
 *   - ghl_match_sync ideally reads phone/email that profile_sync fills in - a
 *     first run may match fewer people, and a second run finishes the job. This
 *     is the trade the parallel mode explicitly accepts.
 *
 * Nothing here CORRUPTS state on the first run; the queue is durable and the
 * fresh-done window in enqueue keeps repeated invocations cheap. The daily
 * sequential runFullSyncPass is still what the Vercel cron uses; this mode is
 * for a local backfill that wants every worker busy at once.
 */
export interface WaveEntry {
  readonly job: string;
  readonly run: (config: AppConfig, deps: SyncPassDeps) => Promise<SyncPassSummary>;
  /**
   * Passes EARLIER in the same wave this one waits for: it starts once each of
   * them has settled - ok, partial, skipped or failed alike - and every other
   * pass still starts at once. Not a return to waves: one pass waits on the
   * handful it reads, instead of a whole stage waiting on the slowest pass.
   */
  readonly after?: readonly string[];
}

export const FULL_SYNC_WAVES: ReadonlyArray<ReadonlyArray<WaveEntry>> = [
  [
    { job: 'login_type_sync', run: runLoginTypeSyncPass },
    { job: 'client_list_sync', run: runClientListSyncPass },
    { job: 'staff_sync', run: runStaffSyncPass },
    { job: 'location_sync', run: runLocationSyncPass },
    { job: 'shop_category_sync', run: runShopCategorySyncPass },
    { job: 'promotion_sync', run: runPromotionSyncPass },
    { job: 'service_category_sync', run: runServiceCategorySyncPass },
    { job: 'purchase_sync', run: runPurchaseSyncPass },
    { job: 'profile_sync', run: runProfileSyncPass },
    { job: 'schedule_sync', run: runScheduleSyncPass },
    { job: 'client_session_sync', run: runClientSessionSyncPass },
    { job: 'receipt_sync', run: runReceiptSyncPass },
    { job: 'purchase_element_sync', run: runPurchaseElementSyncPass },
    { job: 'attendance_sync', run: runAttendanceSyncPass },
    { job: 'ghl_match_sync', run: runGhlMatchSyncPass },
    { job: 'service_sync', run: runServiceSyncPass },
    // The two transaction reports. In the wave for the same reason
    // client_list_sync is: a report pass spends most of its time sleeping
    // between polls (MAX_DEFERRED_WAIT_MS), which costs the wave nothing because
    // every pass in it runs concurrently. Keeping them out would mean the money
    // reports advanced only on their own cron, for no saving.
    { job: 'tx_item_sync', run: runTransactionItemSyncPass },
    { job: 'tx_payment_sync', run: runTransactionPaymentSyncPass },
    // Lesson sign-off (task 038). NOT the converge-over-runs trade above: a
    // missed lesson here is an email hours late, because the "next run" is not
    // an hour away - runs take about an hour and never overlap, so on 26 Nov
    // 2026 they started at 03:49, 10:21 and 17:23. In run #298 the sign-off pass
    // looked in its first 5 seconds, found 0, and attendance_sync then stored
    // the day's lessons over the next 58 minutes. So lesson_signoff_sync waits
    // for the two passes it reads (`after`); the rest of the wave does not.
    // Sessions need no wait: attendance_sync seeds FROM stored sessions, so any
    // visit it marks attended already has its session row.
    { job: 'member_group_sync', run: runMemberGroupSyncPass },
    {
      job: 'lesson_signoff_sync',
      run: runLessonSignoffSyncPass,
      after: ['attendance_sync', 'member_group_sync'],
    },
    // Task 044. After the sync, so a lesson approved since the last run is
    // released in the same run that re-reads it - and before the report, so
    // the month's figures count it as sent rather than awaiting.
    {
      job: 'lesson_signoff_release',
      run: runLessonSignoffReleasePass,
      after: ['lesson_signoff_sync'],
    },
    // Phase 2. Concurrent with the check, so a reminder handler re-reads the
    // lesson and waits for any unchecked submission before it sends.
    { job: 'lesson_signoff_check', run: runLessonSignoffCheckPass },
    { job: 'lesson_signoff_remind', run: runLessonSignoffRemindPass },
    // Phase 3. After the check, so a form signed before this run is filed in
    // it. The Jotform webhook (task 039) usually files sooner still.
    {
      job: 'lesson_signoff_file',
      run: runLessonSignoffFilePass,
      after: ['lesson_signoff_check'],
    },
    // Task 040. The report sheet shows what this run emailed, signed, reminded
    // and filed, so it waits for all four; the month-end email it sends then
    // links to a tab that is already current.
    {
      job: 'lesson_signoff_report',
      run: runLessonSignoffReportPass,
      after: [
        'lesson_signoff_sync',
        'lesson_signoff_release',
        'lesson_signoff_check',
        'lesson_signoff_remind',
        'lesson_signoff_file',
      ],
    },
  ],
];

/**
 * Kept, although `runPass` no longer defaults a budget at all.
 *
 * This one is not a platform guess. It bounds ONE pass inside a run of MANY
 * running together, so a single stuck pass cannot hold the whole wave open while
 * the others sit finished. An unbounded pass here would be bounded anyway - by
 * the runner's job timeout - but that bound kills the entire run rather than the
 * one pass that deserved it.
 */
const DEFAULT_PARALLEL_PASS_BUDGET_MS = 90 * 60_000;

/**
 * Runs every sync pass in dependency order within ONE global time budget, the
 * shape the daily cron calls for a full WL -> Supabase pull.
 *
 * ONE token, ONE database. A shared WlTokenClient means the whole run
 * authenticates once (the first request fetches it, the rest read the cache);
 * each pass still gets its OWN WlClient so its `runId` is distinct and its
 * `sync_run` row does not collide with another pass's.
 *
 * BOUNDED, like a single pass. A Vercel function is capped at 60s while a full
 * sync is budgeted in hours, so the global budget is split across the passes:
 * each gets whatever time is left, and once it is spent the remaining passes are
 * reported `ran: false` and picked up by the next invocation. The queue is the
 * durable cursor; the cron calling this repeatedly is what drains it.
 */
export async function runFullSyncPass(
  config: AppConfig,
  deps: SyncPassDeps = {},
): Promise<FullSyncSummary> {
  const now = deps.now ?? (() => Date.now());
  // Unbounded unless the caller has a deadline of its own. See the note above
  // DEFAULT_FULL_BUDGET_MS's removal: a default deadline made every run stop
  // early and still report ok.
  const totalBudgetMs = deps.budgetMs ?? Number.POSITIVE_INFINITY;
  const startedAt = now();

  // One database and one token client for the whole run. The token client is
  // shared so authentication happens once; the DB client carries no per-run
  // state, so sharing it just avoids rebuilding it six times.
  const db = deps.db ?? new SupabaseClient(config.supabase);
  const tokens = new WlTokenClient(config.wl, { env: config.env });

  const passes: FullSyncPassResult[] = [];
  for (const { job, run } of FULL_SYNC_ORDER) {
    const remaining = totalBudgetMs - (now() - startedAt);
    if (remaining < MIN_PASS_BUDGET_MS) {
      passes.push({ job, ran: false, summary: null });
      continue;
    }
    // A fresh WlClient per pass: distinct runId (no sync_run collision), shared
    // token cache (one auth for the whole run). An injected client (tests) is
    // reused across passes instead - there is no real sync_run constraint to
    // collide with behind a fake db.
    const wl =
      deps.wl ??
      new WlClient(config.wl, {
        tokens,
        env: config.env,
        timeoutMs: config.runtime.httpTimeoutMs,
        now,
      });
    const summary = await run(config, { ...deps, wl, db, budgetMs: remaining, now });
    passes.push({ job, ran: true, summary });
  }

  const ran = passes.filter((p) => p.summary !== null).map((p) => p.summary as SyncPassSummary);
  const anyFailed = ran.some((s) => s.state === 'failed');
  const anyIncomplete =
    passes.some((p) => !p.ran) || ran.some((s) => s.state === 'partial' || s.itemsRemaining > 0);
  const state: FullSyncSummary['state'] = anyFailed ? 'failed' : anyIncomplete ? 'partial' : 'ok';

  return {
    // The first pass that ran names the run; every pass's own runId is in its summary.
    runId: ran[0]?.runId ?? 'none',
    state,
    durationMs: now() - startedAt,
    passes,
  };
}

/** The shared shell: open a run, seed, drain within budget, close with a verdict. */
async function runPass(
  config: AppConfig,
  deps: SyncPassDeps,
  spec: JobSpec,
): Promise<SyncPassSummary> {
  const now = deps.now ?? (() => Date.now());
  const budgetMs = deps.budgetMs ?? Number.POSITIVE_INFINITY;
  const limit = deps.limit ?? DEFAULT_LIMIT;
  const concurrency = deps.concurrency ?? DEFAULT_QUEUE_CONCURRENCY;
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = now();

  const wl = deps.wl ?? new WlClient(config.wl, { env: config.env });
  const db = deps.db ?? new SupabaseClient(config.supabase);
  const iso = (): string => new Date(now()).toISOString();
  const ctx: PassContext = {
    wl,
    db,
    kBusiness: config.wl.kBusiness,
    runId: wl.runId,
    nowIso: iso,
  };
  const handler = spec.makeHandler(ctx);

  // Retire anything that stopped beating BEFORE opening this run, so a reader
  // looking at 'running' rows sees only runs that are actually alive - this one
  // included. Sweeping afterwards would leave a window where the table still
  // lies, which is the whole failure being fixed.
  await abandonStaleRuns(db, iso());

  await openRun(db, ctx.runId, ctx.kBusiness, spec.jobName, iso());
  await openJobState(db, spec.jobName, ctx.kBusiness, iso());

  // TAKE THE JOB'S LEASE, OR STAND DOWN.
  //
  // Two runs of one pass overlapped on 31 Aug 2026 - one draining rows while the
  // other paged enqueue's dedupe read - and the collision killed attendance_sync
  // with 32,440 items unqueued. This is what stops the second run starting.
  //
  // Standing down is 'skipped', NOT 'failed'. Nothing is wrong: the job is
  // running, just not here. Reporting failure would page somebody at 3am for a
  // cron overlapping a manual backfill, and would make `state: 'failed'` on the
  // full sync mean two entirely different things.
  const locked = await acquireJobLock(db, spec.jobName, ctx.kBusiness, ctx.runId, iso());
  if (!locked) {
    await closeRun(db, ctx.runId, iso(), {
      state: 'skipped',
      rowsFailed: 0,
      itemsRemaining: 0,
      tokenFetches: 0,
      error: 'another run holds this job',
    });
    return {
      runId: ctx.runId,
      state: 'skipped',
      claimed: 0,
      done: 0,
      requeued: 0,
      dead: 0,
      itemsRemaining: 0,
    };
  }

  const totals = { claimed: 0, done: 0, requeued: 0, dead: 0 };
  let deferred = 0;
  // Whether a deferred item is still pending when the loop ends. Unknown (null)
  // unless the loop ended by looking: a pass stopped by its budget or a failure
  // keeps the old, cautious reading that any deferral means unfinished work.
  let deferredPending: boolean | null = null;
  let failure: string | null = null;
  try {
    await spec.seed(ctx);
    for (;;) {
      // Budget is checked before starting a batch, never mid-item.
      if (now() - startedAt >= budgetMs) break;

      // KEEP OUR OWN LEASE ALIVE. A CLI backfill runs for hours against a
      // five-minute lease; without this it would let the lock expire, the next
      // scheduled run would take the job, and the two would overlap - the exact
      // failure the lock exists to prevent, just arriving later.
      //
      // Renewed per batch, not per item: a batch is seconds and the lease is
      // minutes, so this is cheap and cannot drift close to expiry.
      await renewJobLock(db, spec.jobName, ctx.kBusiness, ctx.runId, iso());
      const s = await runQueue(db, handler, {
        now: iso(),
        workerId: ctx.runId,
        limit,
        concurrency,
        leaseMs,
        workTypes: [spec.workType],
      });
      totals.claimed += s.claimed;
      totals.done += s.done;
      totals.requeued += s.requeued;
      totals.dead += s.dead;
      deferred += s.deferred;
      // Between batches, not inside one: a batch is the smallest unit this loop
      // controls, and a beat per item would be a write per item for nothing.
      await beat(db, ctx.runId, iso());
      if (s.claimed > 0) {
        deferredPending = null;
        continue;
      }

      // Nothing eligible. Drained - unless this pass deferred an item that comes
      // due shortly, in which case wait for it. See MAX_DEFERRED_WAIT_MS.
      if (deferred === 0) break;
      const nextAt = await nextPendingAttemptAt(db, spec.workType);
      deferredPending = nextAt !== null;
      if (nextAt === null) break;
      const waitMs = Math.max(0, nextAt - now());
      if (waitMs > MAX_DEFERRED_WAIT_MS) break;
      if (now() - startedAt + waitMs >= budgetMs) break;
      await sleep(waitMs);
    }
  } catch (error) {
    // NAME *AND* REASON. This recorded only `error.name`, so every failure in
    // every pass read as the bare word "SupabaseError" and the reason was gone -
    // which is how a column sent to a table that lacks it hid for days behind
    // something that looked like an ordinary partial run. scrubMessage keeps the
    // reason and takes out anything host-shaped, which is why the message was
    // being dropped in the first place.
    // The TABLE too, where the error knows it. "which table" is the first
    // question anybody asks, and SupabaseError already carries the answer.
    const where =
      error instanceof Error && 'table' in error && typeof error.table === 'string'
        ? ` [table=${error.table}]`
        : '';
    failure =
      error instanceof Error
        ? `${error.name}: ${scrubMessage(error.message, config)}${where}`
        : 'unknown error';
  }

  // A deferred item sits pending with a future next_attempt_at, so countEligible
  // does not see it - but it IS outstanding work (a report still building), so the
  // pass is 'partial', not a clean 'ok' that would move the completion watermark.
  // A deferral that was waited for and then FINISHED in this pass is not
  // outstanding: counting it made client_list_sync read 'partial' on runs that
  // had written the whole client list.
  //
  // COUNTING IS NOT THE WORK, SO IT CANNOT FAIL THE PASS. This count used to sit
  // outside the catch above, so a statement timeout here threw straight out of
  // runPass: closeRun never ran, the run row read 'running' until the stale
  // sweep found it half an hour later, and a pass that had drained all 399,140
  // purchase elements reported 'failed'. Measured 9 Oct 2026 11:19:08Z on
  // purchase_element_sync, whose queue was at 100% with the drain finished at
  // 11:09:57. Unknown is UNKNOWN_REMAINING, never 0: a zero would read as a
  // clean 'ok' and move the completion watermark on a count that never ran.
  const itemsRemaining = await countEligibleOrUnknown(db, iso(), spec.workType);
  const deferredOutstanding = deferred > 0 && deferredPending !== false;
  const state: SyncPassSummary['state'] =
    failure !== null ? 'failed' : itemsRemaining !== 0 || deferredOutstanding ? 'partial' : 'ok';

  await closeRun(db, ctx.runId, iso(), {
    state,
    rowsFailed: totals.dead,
    itemsRemaining,
    tokenFetches: wl.tokenStatus().fetchCount,
    error: failure,
  });
  await closeJobState(db, spec.jobName, ctx.kBusiness, iso(), state);
  // Released only if we still hold it - see releaseJobLock. A run that overran
  // its lease has been superseded, and clearing the lock then would unlock the
  // job out from under whoever took over.
  await releaseJobLock(db, spec.jobName, ctx.kBusiness, ctx.runId);

  return {
    runId: ctx.runId,
    state,
    ...totals,
    itemsRemaining,
    ...(failure === null ? {} : { error: failure }),
  };
}

async function openRun(
  db: SupabaseClient,
  runId: string,
  kBusiness: string,
  jobName: string,
  startedAt: string,
): Promise<void> {
  await db.insert('sync_run', [
    {
      run_id: runId,
      job_name: jobName,
      k_business: kBusiness,
      started_at: startedAt,
      state: 'running',
      // The heartbeat starts the moment the run does. A row that never beats
      // again is a process that died before its first batch.
      heartbeat_at: startedAt,
    },
  ]);
}

/**
 * How long a run may go without a heartbeat before it is presumed dead.
 *
 * Generous on purpose. The beat lands between batches, and a batch is not
 * bounded: client_session_sync fetches a client's whole history in one item, and
 * a slow WL plus the retry ladder can stretch that. Declaring a working run dead
 * would be worse than noticing a dead one late - the sweep only RECORDS the
 * outcome, but a false positive would put a lie in the table.
 */
const RUN_HEARTBEAT_STALE_MS = 30 * 60 * 1000;

/**
 * Retires runs whose process died without closing them.
 *
 * WHY THIS EXISTS. closeRun() is the only thing that moves a run off 'running',
 * so a process that dies leaves the row saying 'running' forever. Forty such
 * rows had accumulated by 31 Aug 2026, the oldest from the 21st, and they made
 * sync_run unable to answer the one question it exists for: is a sync running
 * right now? It always said yes.
 *
 * That is not cosmetic. Two attendance_sync runs overlapped - one of them a
 * corpse nobody had noticed - and the collision killed the pass with 32,440
 * items unqueued. A wrong answer to "is something already running" is what let
 * the race happen.
 *
 * The same shape as reclaimExpired for queue items: a lease, and a sweep for
 * whatever outlived it.
 */
async function abandonStaleRuns(db: SupabaseClient, now: string): Promise<number> {
  const cutoff = new Date(Date.parse(now) - RUN_HEARTBEAT_STALE_MS).toISOString();
  const rows = await db.update(
    'sync_run',
    {
      state: 'abandoned',
      // The constraint requires a finish time once state leaves 'running'. We
      // know it stopped, not when - the last heartbeat is the closest defensible
      // answer, and inventing a precise one would be worse.
      finished_at: now,
      error: 'no heartbeat: the process died without closing this run',
    },
    `state=eq.running&heartbeat_at=lt.${cutoff}&select=run_id`,
  );
  return rows.length;
}

/** Says the run is still alive. Cheap, and called once per drained batch. */
async function beat(db: SupabaseClient, runId: string, now: string): Promise<void> {
  await db.update('sync_run', { heartbeat_at: now }, `run_id=eq.${runId}`);
}

async function closeRun(
  db: SupabaseClient,
  runId: string,
  finishedAt: string,
  outcome: {
    state: SyncPassSummary['state'];
    rowsFailed: number;
    itemsRemaining: number;
    tokenFetches: number;
    error: string | null;
  },
): Promise<void> {
  await db.update(
    'sync_run',
    {
      state: outcome.state,
      finished_at: finishedAt, // the constraint requires this once state != running
      rows_failed: outcome.rowsFailed,
      items_remaining: outcome.itemsRemaining,
      token_fetches: outcome.tokenFetches,
      ...(outcome.error === null ? {} : { error: outcome.error }),
    },
    `run_id=eq.${runId}`,
  );
}

/** How many of THIS job's items are claimable now - the measure of "work left". */
/**
 * How a parallel run spaces its passes out. OPT-IN: the runner's default is
 * NO_PACING - every pass at once, exactly as before - and only the scheduled
 * `sync:full-parallel` asks for SCHEDULED_PACING.
 *
 * WHY IT EXISTS (17 Dec 2026). Nine of twelve scheduled runs between 11 and 17
 * Dec failed, every one on a database timeout (57014, or the client's 30 s),
 * never on WellnessLiving or the code. All 24 passes started in the same
 * second; most failures landed in the first 0.1-5 minutes, the seeds' paged
 * reads and enqueues colliding, and the rest on sync_queue while several
 * passes claimed and settled at once. Queries of 2-4 s alone crossed the
 * ~8 s statement timeout together.
 */
export interface ParallelPacing {
  /** Wait between one pass starting and the next, in listed order. 0 = none. */
  readonly startGapMs: number;
  /** Most passes from `limitedJobs` running at the same moment. */
  readonly limit: number;
  /**
   * The passes that work sync_queue hardest. A limited pass that waited for
   * its turn is given only what is left of the run's budget once it starts, so
   * pacing can never make a run last longer than an unpaced one could.
   */
  readonly limitedJobs: ReadonlySet<string>;
}

export const NO_PACING: ParallelPacing = {
  startGapMs: 0,
  limit: Number.POSITIVE_INFINITY,
  limitedJobs: new Set(),
};

/**
 * The scheduled run's pacing. 2 s apart spreads the 24 starts over under a
 * minute. The limited five are the queue-heavy passes (medians 9-17 Dec:
 * attendance 55 min, purchase 7.8, purchase_element 5.1, profile 1.8,
 * client_session 0.3), so with three at a time attendance runs beside the
 * short ones and the short ones clear in minutes.
 */
export const SCHEDULED_PACING: ParallelPacing = {
  startGapMs: 2_000,
  limit: 3,
  limitedJobs: new Set([
    'purchase_sync',
    'profile_sync',
    'client_session_sync',
    'purchase_element_sync',
    'attendance_sync',
  ]),
};

/**
 * Runs every sync pass IN PARALLEL WITHIN DEPENDENCY WAVES.
 *
 * The sequential runFullSyncPass is the daily cron's shape - safe, bounded to
 * one Vercel invocation, and correct because every pass sees the previous
 * pass's writes. That is exactly wrong for a backfill: with 517 clients and a
 * few thousand purchases, each per-item pass takes tens of minutes on its own,
 * and running them serially wastes wall clock the WL and Supabase throats can
 * happily handle in parallel.
 *
 * WHAT THIS PROMISES
 *   - Each pass's seed runs EXACTLY ONCE. The pass's own inner loop drains its
 *     queue within the given budget; there is no outer restart, so a done item
 *     is never re-enqueued during a run.
 *   - Passes inside a wave run concurrently - except one that names passes in
 *     `after`, which starts once those have settled (whatever their outcome).
 *     Passes across waves are still sequential, so FK dependencies
 *     (purchase -> receipt, session -> attendance) hold.
 *   - One shared WlTokenClient means the whole run authenticates once. Each
 *     pass still gets its own WlClient so its runId and sync_run row are
 *     distinct.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - No global time budget. The caller decides how long each pass may run;
 *     defaults to 90 minutes per pass, which is far past what any observed
 *     backfill has needed. Aimed at a local/CLI backfill, not a Vercel cron.
 *   - No cross-wave overlap. A pass in wave 2 that has no consumer in wave 3
 *     could in principle start alongside wave 3, but the code stays honest to
 *     the FK graph rather than trying to prove micro-optimisations safe.
 */
export async function runFullSyncPassParallel(
  config: AppConfig,
  deps: SyncPassDeps = {},
  /** The pass list; tests pass their own to exercise the `after` waits. */
  waves: ReadonlyArray<ReadonlyArray<WaveEntry>> = FULL_SYNC_WAVES,
  /** How the passes are spaced out; none unless asked (see ParallelPacing). */
  pacing: ParallelPacing = NO_PACING,
): Promise<FullSyncSummary> {
  const now = deps.now ?? (() => Date.now());
  const passBudgetMs = deps.budgetMs ?? DEFAULT_PARALLEL_PASS_BUDGET_MS;
  const startedAt = now();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Start slots: each pass that asks for one starts `startGapMs` after the
  // previous one did. The first goes at once.
  let lastStart: Promise<void> | null = null;
  const startSlot = (): Promise<void> => {
    const mine: Promise<void> =
      lastStart === null ? Promise.resolve() : lastStart.then(() => sleep(pacing.startGapMs));
    lastStart = mine;
    return mine;
  };
  // Permits for the limited passes, granted in the order they are asked for.
  let limitedRunning = 0;
  const waitingForPermit: Array<() => void> = [];
  const acquirePermit = async (): Promise<void> => {
    if (limitedRunning >= pacing.limit) {
      await new Promise<void>((resolve) => waitingForPermit.push(resolve));
    }
    limitedRunning += 1;
  };
  const releasePermit = (): void => {
    limitedRunning -= 1;
    waitingForPermit.shift()?.();
  };
  const paced = pacing.startGapMs > 0 || pacing.limitedJobs.size > 0;

  const db = deps.db ?? new SupabaseClient(config.supabase);
  const tokens = new WlTokenClient(config.wl, { env: config.env });

  const passes: FullSyncPassResult[] = [];

  for (const wave of waves) {
    // Each pass's result promise, by job, for the `after` waits below. Every one
    // RESOLVES (a throw becomes a 'failed' result), so a waiting pass starts
    // after a failed one too - it reads whatever was stored.
    const started = new Map<string, Promise<FullSyncPassResult>>();
    const runPass = ({ job, run }: WaveEntry, budgetMs: number): Promise<FullSyncPassResult> => {
      // Every pass in this wave gets its own WlClient (distinct runId, shared
      // token cache). An injected wl (tests) is reused: a fake client has no
      // sync_run constraint to collide with.
      const wl =
        deps.wl ??
        new WlClient(config.wl, {
          tokens,
          env: config.env,
          timeoutMs: config.runtime.httpTimeoutMs,
          now,
        });
      return run(config, { ...deps, wl, db, budgetMs, now })
        .then((summary): FullSyncPassResult => ({ job, ran: true, summary }))
        .catch((error: unknown): FullSyncPassResult => ({
          job,
          ran: true,
          summary: {
            runId: 'error',
            state: 'failed',
            claimed: 0,
            done: 0,
            requeued: 0,
            dead: 0,
            itemsRemaining: UNKNOWN_REMAINING,
            error: error instanceof Error ? error.message : String(error),
          },
        }));
    };
    // Unpaced, a pass starts at once with the full budget - today's behaviour,
    // unchanged. Paced, a limited pass first waits for a permit and is then
    // held to the run's deadline; every paced pass takes a start slot.
    const startPass = (entry: WaveEntry): Promise<FullSyncPassResult> => {
      if (!paced) return runPass(entry, passBudgetMs);
      const limited = pacing.limitedJobs.has(entry.job);
      return (async () => {
        if (limited) await acquirePermit();
        try {
          await startSlot();
          const budgetMs = limited
            ? Math.max(0, Math.min(passBudgetMs, startedAt + passBudgetMs - now()))
            : passBudgetMs;
          return await runPass(entry, budgetMs);
        } finally {
          if (limited) releasePermit();
        }
      })();
    };
    for (const entry of wave) {
      const waits = (entry.after ?? []).map((name) => {
        const p = started.get(name);
        // Earlier in the same wave only: a name that is missing or later would
        // either never start this pass or silently not wait - both wrong.
        if (p === undefined) {
          throw new Error(`${entry.job} waits for ${name}, which is not earlier in its wave`);
        }
        return p;
      });
      started.set(
        entry.job,
        waits.length === 0 ? startPass(entry) : Promise.all(waits).then(() => startPass(entry)),
      );
    }
    // Results in the wave's listed order, as before.
    passes.push(
      ...(await Promise.all(wave.map((e) => started.get(e.job) as Promise<FullSyncPassResult>))),
    );
  }

  const ran = passes
    .filter((p): p is FullSyncPassResult & { summary: SyncPassSummary } => p.summary !== null)
    .map((p) => p.summary);
  const anyFailed = ran.some((s) => s.state === 'failed');
  const anyIncomplete = ran.some((s) => s.state === 'partial' || s.itemsRemaining > 0);
  const state: FullSyncSummary['state'] = anyFailed ? 'failed' : anyIncomplete ? 'partial' : 'ok';

  return {
    runId: ran[0]?.runId ?? 'none',
    state,
    durationMs: now() - startedAt,
    passes,
  };
}

/** When the earliest pending item of this work type next comes due, or null if none is pending. */
async function nextPendingAttemptAt(db: SupabaseClient, workType: string): Promise<number | null> {
  const rows = await db.select<{ next_attempt_at: string | null }>(
    'sync_queue',
    `state=eq.pending&work_type=eq.${workType}&order=next_attempt_at&limit=1&select=next_attempt_at`,
  );
  const at = Date.parse(rows[0]?.next_attempt_at ?? '');
  return Number.isFinite(at) ? at : null;
}

/**
 * What `items_remaining` says when the count itself could not be taken.
 *
 * NOT 0, AND NOT A THROW. Zero is the one value that means "drained", and
 * reporting it on a count that failed would close the run 'ok' and move the
 * completion watermark past work nobody has looked at. A throw is what used to
 * happen, and it orphaned the run row. Negative is out of the range a real count
 * can produce, so it cannot be mistaken for one, and the pass reads 'partial' -
 * the cautious verdict the deferral logic already uses for "unknown".
 */
export const UNKNOWN_REMAINING = -1;

/**
 * countEligible, with its failure turned into UNKNOWN_REMAINING.
 *
 * The count runs after the work is done and only decides what the run row says
 * about it. On 9 Oct 2026 a 57014 statement timeout here cost purchase_element_sync
 * a completed pass: 399,140 items drained, reported 'failed', run row left
 * 'running'. The work is not in doubt when this fails - only the number is.
 */
async function countEligibleOrUnknown(
  db: SupabaseClient,
  now: string,
  workType: string,
): Promise<number> {
  try {
    return await countEligible(db, now, workType);
  } catch {
    return UNKNOWN_REMAINING;
  }
}

async function countEligible(db: SupabaseClient, now: string, workType: string): Promise<number> {
  // ponytail: caps the look at 1000; a queue past that is a scaling problem to
  // solve with a PostgREST count header, not a reason to block a pass today.
  const rows = await db.select(
    'sync_queue',
    `state=eq.pending&next_attempt_at=lte.${now}&work_type=eq.${workType}&limit=1000&select=id`,
  );
  return rows.length;
}
