import type { AppConfig, SignoffConfig } from '../config/schema.js';
import { type DriveClient, driveQueryString as q, SPREADSHEET_MIME } from '../google/drive.js';
import type {
  Rgb,
  SheetCell,
  SheetsClient,
  SheetTab,
  SpreadsheetInfo,
  TabLayout,
} from '../google/sheets.js';
import type { SmtpClient } from '../notify/smtp.js';
import type { SupabaseClient } from '../supabase/client.js';
import { buildPrefillUrl, formatLessonDate, formatLessonTime } from './lesson-signoff.js';
import { LESSON_TAG, missingSignoffFileSettings, monthFolderName } from './lesson-signoff-file.js';
import {
  fieldsOf,
  monthLabel,
  readMonth,
  type ReportLesson,
  sendDueMonthReports,
  SKIP_TEXT,
  sheetMonths,
  type UnmatchedSubmission,
  wallClockMs,
} from './lesson-signoff-remind.js';

/**
 * Lesson sign-off, task 040: the monthly report as a Google Sheet.
 *
 * ONE SPREADSHEET, ONE TAB PER MONTH. "Lesson sign-offs" in the root folder (beside
 * the month folders), with a tab per lesson month named as the folders are spelled:
 * "NOVEMBER 2026", newest first. The sync finds it by its appProperties tag, or
 * creates it - nobody configures an id.
 *
 * REWRITTEN EVERY HOUR, FROM THE DATABASE. Each run writes the current month's tab
 * and the previous month's (late signatures still change it) from lesson_signoff.
 * The database is the source of truth: an edit made in the sheet is overwritten.
 * Agreed with the user 30 Nov 2026, as were the two choices below.
 *
 * EVERY LESSON, WITH A STATUS - Signed / Unsigned / Not sent - not only the
 * unsigned ones, so the tab is the month's whole record. Submissions that did not
 * sign a lesson are listed under the lessons, as the email listed them.
 *
 * LAID OUT AS A REPORT, NOT A DUMP. Each tab opens with a title, the month's counts
 * and when it was last updated; then the lesson table with a styled, frozen header
 * and filter buttons, its Status cell coloured (green signed, amber unsigned, red
 * not sent), and "Open PDF" / "Open form" links instead of long addresses; then,
 * set apart, the submissions that did not sign a lesson. Column widths are fixed so
 * the table reads the same every hour.
 *
 * THE MONTH-END EMAIL LINKS HERE (sendDueMonthReports): counts and this tab's link,
 * instead of the long list - which it falls back to when the sheet is unavailable.
 */

/** The appProperties key that marks the report spreadsheet. */
export const REPORT_TAG = 'lessonSignoffReport';
export const REPORT_FILE_NAME = 'Lesson sign-offs';

export const SHEET_HEADER = [
  'Lesson date',
  'Time',
  'Student',
  'Teacher',
  'Course code',
  'FI',
  'Status',
  'Reason',
  'Form emailed',
  'Reminders sent',
  'Signed',
  'Signed PDF',
  'Form link',
] as const;

/** Tab titles this module manages: "NOVEMBER 2026". */
const MONTH_TAB = /^[A-Z]+ \d{4}$/;

const OUTCOME_TEXT: Readonly<Record<string, string>> = {
  mismatch: 'Details on the form were changed',
  'unknown-lesson': 'Not linked to a lesson',
  'no-signature': 'No signature',
};

/** The sheet's settings: all of phase 3's Google settings, and the Sheets host. */
export function missingSheetSettings(config: Pick<AppConfig, 'signoff' | 'smtp'>): string[] {
  const missing = missingSignoffFileSettings(config);
  if (config.signoff.drive.sheetsApiHost === null) missing.push('GOOGLE_SHEETS_API_HOST');
  return missing;
}

/** `2026-11-01` -> "NOVEMBER 2026", the tab title. */
export function monthTabTitle(month: string): string {
  return monthFolderName(`${month}T00:00:00`) ?? month;
}

/**
 * A lesson's status in the sheet. 'Not attended' (1 Dec 2026): the form went out
 * but WL no longer marks the lesson attended, so it is not waiting for a
 * signature any more - reminders have stopped. A SIGNED lesson stays 'Signed'
 * either way (a signature happened); its Reason column carries the warning.
 */
export function statusOf(
  l: Pick<ReportLesson, 'status' | 'no_longer_attended' | 'approved_at'>,
  requireApproval: boolean,
): 'Signed' | 'Unsigned' | 'Not sent' | 'Not attended' | 'Awaiting approval' {
  if (l.status === 'signed') return 'Signed';
  if (l.status === 'skipped') return 'Not sent';
  if (l.no_longer_attended === true) return 'Not attended';
  // AFTER the three above and BEFORE 'Unsigned'. A lesson WL has un-attended is
  // not waiting for anybody, whatever its approval says; and a held lesson has
  // not been emailed, so calling it 'Unsigned' would put it in the column the
  // studio reads as "chase the parent".
  //
  // The gate is a parameter because it cannot be derived from the row: with
  // approval off, a pending row with no approval is a send that failed, which is
  // what 'Unsigned' has always meant here.
  if (requireApproval && l.status === 'pending' && l.approved_at === null) {
    return 'Awaiting approval';
  }
  return 'Unsigned';
}

/** An instant as studio date and time: "Nov 25, 2026, 3:14 PM". */
export function studioTime(iso: string | null, timeZone: string): string {
  if (iso === null) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(t));
}

/** Why a lesson is not (yet) signed, in words. Empty for a signed lesson. */
function reasonOf(l: ReportLesson, requireApproval: boolean): string {
  if (l.no_longer_attended === true) {
    return l.status === 'signed'
      ? 'Signed, but WellnessLiving no longer marks this lesson attended - check with the studio'
      : 'WellnessLiving no longer marks this lesson attended - reminders stopped';
  }
  if (l.status === 'skipped') return SKIP_TEXT[l.skip_reason ?? ''] ?? l.skip_reason ?? 'unknown';
  if (requireApproval && l.status === 'pending' && l.approved_at === null) {
    return 'Waiting for an admin to release it - portal, Admin → Approvals. Nothing has been emailed.';
  }
  if (l.status === 'pending') return 'Form email not sent yet - retried automatically';
  return '';
}

const rgb = (hex: string): Rgb => ({
  red: parseInt(hex.slice(0, 2), 16) / 255,
  green: parseInt(hex.slice(2, 4), 16) / 255,
  blue: parseInt(hex.slice(4, 6), 16) / 255,
});

/** Google Sheets' own palette, so the tab looks native. */
export const COLORS = {
  headerBg: rgb('3c78d8'),
  headerText: rgb('ffffff'),
  subHeaderBg: rgb('efefef'),
  quiet: { red: 0.4, green: 0.4, blue: 0.4 },
  signedBg: rgb('d9ead3'),
  signedText: rgb('274e13'),
  unsignedBg: rgb('fff2cc'),
  unsignedText: rgb('7f6000'),
  notSentBg: rgb('f4cccc'),
  notSentText: { red: 0.6, green: 0, blue: 0 },
  // Task 044. Blue rather than the unsigned amber: a held lesson is waiting on
  // the STUDIO, and nothing has gone wrong with it. Amber here would read as a
  // problem to fix in WellnessLiving, which is what the amber rows are.
  awaitingBg: rgb('cfe2f3'),
  awaitingText: rgb('0b4f6c'),
} as const;

const STATUS_STYLE: Readonly<Record<string, { background: Rgb; color: Rgb }>> = {
  Signed: { background: COLORS.signedBg, color: COLORS.signedText },
  Unsigned: { background: COLORS.unsignedBg, color: COLORS.unsignedText },
  'Not sent': { background: COLORS.notSentBg, color: COLORS.notSentText },
  'Not attended': { background: COLORS.subHeaderBg, color: COLORS.quiet },
  'Awaiting approval': { background: COLORS.awaitingBg, color: COLORS.awaitingText },
};

/** Pixel widths, column A onwards, matching SHEET_HEADER. */
export const COLUMN_WIDTHS = [200, 80, 160, 160, 300, 140, 95, 240, 165, 95, 165, 95, 95] as const;

/** Rows above the lesson table: title, counts, note, a gap. The header is the 5th row. */
export const HEADER_ROW = 4;

const plain = (text: string): SheetCell => ({ text });

/** One lesson as a table row. */
function lessonRow(
  signoff: Pick<SignoffConfig, 'formHost' | 'formId' | 'timeZone' | 'requireApproval'>,
  l: ReportLesson,
  pdfLinks: ReadonlyMap<string, string>,
): SheetCell[] {
  const status = statusOf(l, signoff.requireApproval);
  // No form link for a lesson WL no longer marks attended: nobody should sign it.
  // A HELD lesson keeps its link, and it is the same link the parent will get -
  // being able to open and read it is the whole point of a review gate.
  const fields = status === 'Unsigned' || status === 'Awaiting approval' ? fieldsOf(l) : null;
  const pdfLink = l.status === 'signed' ? pdfLinks.get(l.id) : undefined;
  let pdf: SheetCell = plain('');
  if (pdfLink !== undefined) pdf = { text: 'Open PDF', link: pdfLink };
  else if (l.status === 'signed' && l.drive_file_id === null) {
    pdf = { text: 'Not filed yet', italic: true, color: COLORS.quiet };
  }
  return [
    plain(formatLessonDate(l.dtl_start_local) ?? l.dtl_start_local),
    plain(formatLessonTime(l.dtl_start_local) ?? ''),
    plain(l.student_name ?? ''),
    plain(l.teacher_name ?? ''),
    { text: l.course_code, fit: 'wrap' },
    plain(l.fi_title ?? ''),
    { text: status, bold: true, ...STATUS_STYLE[status] },
    { text: reasonOf(l, signoff.requireApproval), fit: 'wrap' },
    plain(studioTime(l.sent_at, signoff.timeZone)),
    plain(l.status === 'skipped' ? '' : String(l.reminder_count)),
    plain(studioTime(l.signed_at, signoff.timeZone)),
    pdf,
    fields === null ? plain('') : { text: 'Open form', link: buildPrefillUrl(signoff, fields) },
  ];
}

/**
 * One month's tab, cell by cell with its formatting. Pure, so every column and
 * every style is tested without Google. `pdfLinks` maps a lesson id to its filed
 * PDF's link; `nowMs` is when this run wrote it, shown in studio time.
 */
export function monthTabLayout(
  signoff: Pick<SignoffConfig, 'formHost' | 'formId' | 'timeZone' | 'requireApproval'>,
  month: string,
  lessons: readonly ReportLesson[],
  unmatched: readonly UnmatchedSubmission[],
  pdfLinks: ReadonlyMap<string, string>,
  nowMs: number,
): TabLayout {
  const count = (s: string) =>
    lessons.filter((l) => statusOf(l, signoff.requireApproval) === s).length;
  const flagged = lessons.filter((l) => l.no_longer_attended === true).length;
  const rows: SheetCell[][] = [
    [
      {
        text: `Lesson sign-offs - ${monthLabel(month)}`,
        bold: true,
        fontSize: 14,
        fit: 'overflow',
      },
    ],
    [
      {
        text:
          `Lessons: ${String(lessons.length)}    Signed: ${String(count('Signed'))}    ` +
          `Unsigned: ${String(count('Unsigned'))}    Not sent: ${String(count('Not sent'))}` +
          // Shown whenever the gate is on, at zero as well: a backlog must be
          // visible here rather than merely absent, and "0" is what says the
          // queue is clear.
          (signoff.requireApproval
            ? `    Awaiting approval: ${String(count('Awaiting approval'))}`
            : '') +
          (flagged > 0 ? `    No longer attended in WL - check: ${String(flagged)}` : ''),
        bold: true,
        fit: 'overflow',
      },
    ],
    [
      {
        text:
          `Updated ${studioTime(new Date(nowMs).toISOString(), signoff.timeZone)} (studio time). ` +
          'Rewritten every hour from the sign-off system: changes typed into this tab are ' +
          'overwritten. Keep notes in a tab of your own.',
        italic: true,
        color: COLORS.quiet,
        fit: 'overflow',
      },
    ],
    [],
    SHEET_HEADER.map((h) => ({
      text: h,
      bold: true,
      color: COLORS.headerText,
      background: COLORS.headerBg,
      fit: 'wrap' as const,
    })),
  ];
  for (const l of lessons) rows.push(lessonRow(signoff, l, pdfLinks));
  if (lessons.length === 0) {
    rows.push([
      {
        text: 'No sign-off lessons this month yet.',
        italic: true,
        color: COLORS.quiet,
        fit: 'overflow',
      },
    ]);
  }
  const lastLessonRow = rows.length - 1;
  if (unmatched.length > 0) {
    rows.push([]);
    rows.push([
      { text: 'Submissions that did not sign a lesson', bold: true, fontSize: 12, fit: 'overflow' },
    ]);
    rows.push(
      ['Jotform submission', 'Result', 'Detail'].map((h) => ({
        text: h,
        bold: true,
        background: COLORS.subHeaderBg,
      })),
    );
    for (const u of unmatched) {
      rows.push([
        plain(u.submission_id),
        plain(OUTCOME_TEXT[u.outcome] ?? u.outcome),
        { text: u.detail ?? '', fit: 'overflow' },
      ]);
    }
  }
  return {
    rows,
    frozenRows: HEADER_ROW + 1,
    columnWidths: COLUMN_WIDTHS,
    filter:
      lessons.length === 0
        ? null
        : { headerRow: HEADER_ROW, lastRow: lastLessonRow, columns: SHEET_HEADER.length },
  };
}

type Drive = Pick<DriveClient, 'listFiles' | 'createSpreadsheet'>;
type Sheets = Pick<SheetsClient, 'getSpreadsheet' | 'addTab' | 'renameTab' | 'writeTab'>;

/** Folders listed in one Drive query - a long `or` chain stays well inside Google's limit. */
const FOLDERS_PER_QUERY = 20;

/**
 * Each filed lesson's PDF link, by lesson id. One Drive listing per 20 FI folders
 * (the folders filing recorded), matched on the lessonSignoffId tag - not one
 * request per lesson. The link is Google's own `webViewLink`, never built here.
 */
export async function pdfLinks(
  drive: Pick<DriveClient, 'listFiles'>,
  lessons: readonly ReportLesson[],
): Promise<Map<string, string>> {
  const filed = lessons.filter((l) => l.status === 'signed' && l.drive_file_id !== null);
  const folders = [
    ...new Set(filed.map((l) => l.drive_folder_id).filter((f): f is string => f !== null)),
  ].sort();
  const wanted = new Set(filed.map((l) => l.id));
  const out = new Map<string, string>();
  for (let i = 0; i < folders.length; i += FOLDERS_PER_QUERY) {
    const chunk = folders.slice(i, i + FOLDERS_PER_QUERY);
    const files = await drive.listFiles(
      `(${chunk.map((f) => `${q(f)} in parents`).join(' or ')}) and trashed = false`,
    );
    for (const f of files) {
      const lessonId = f.appProperties?.[LESSON_TAG];
      if (lessonId !== undefined && wanted.has(lessonId) && f.webViewLink !== undefined) {
        out.set(lessonId, f.webViewLink);
      }
    }
  }
  return out;
}

/**
 * The report spreadsheet: found by its tag in the root folder (oldest wins, so a
 * copy made by hand never takes over), or created there.
 */
export async function findOrCreateReport(
  drive: Drive,
  sheets: Pick<SheetsClient, 'getSpreadsheet'>,
  rootFolderId: string,
): Promise<SpreadsheetInfo> {
  const found = await drive.listFiles(
    `${q(rootFolderId)} in parents and appProperties has { key=${q(REPORT_TAG)} and value=${q('1')} }` +
      ` and mimeType = ${q(SPREADSHEET_MIME)} and trashed = false`,
  );
  const id =
    found[0]?.id ??
    (await drive.createSpreadsheet(REPORT_FILE_NAME, rootFolderId, { [REPORT_TAG]: '1' })).id;
  return sheets.getSpreadsheet(id);
}

/**
 * The month's tab, made if missing. A spreadsheet whose ONLY tab is not a month
 * tab is a new one (Google gives it "Sheet1"): that tab is renamed rather than left
 * empty beside the month. A tab someone added beside month tabs is never touched.
 */
export async function ensureTab(
  sheets: Pick<SheetsClient, 'addTab' | 'renameTab'>,
  info: SpreadsheetInfo,
  title: string,
): Promise<SheetTab> {
  const existing = info.sheets.find((s) => s.title === title);
  if (existing !== undefined) return existing;
  const only = info.sheets.length === 1 ? info.sheets[0] : undefined;
  if (only !== undefined && !MONTH_TAB.test(only.title)) {
    return sheets.renameTab(info.spreadsheetId, only, title);
  }
  return sheets.addTab(info.spreadsheetId, title);
}

/** A tab's own link: the spreadsheet's link, opened on that tab. */
export function tabLink(info: SpreadsheetInfo, tab: SheetTab): string {
  return `${info.spreadsheetUrl.split('#')[0] ?? info.spreadsheetUrl}#gid=${String(tab.sheetId)}`;
}

/**
 * Rewrites the current and previous month's tabs and returns each month's link.
 * Throws on the first Google or database failure; the caller then sends the
 * month-end email with the text list instead.
 */
export async function updateReportSheet(
  deps: {
    readonly db: SupabaseClient;
    readonly drive: Drive;
    readonly sheets: Sheets;
    readonly signoff: SignoffConfig;
    readonly kBusiness: string;
  },
  nowMs: number,
): Promise<Map<string, string>> {
  const { db, drive, sheets, signoff, kBusiness } = deps;
  const links = new Map<string, string>();
  if (signoff.startDate === null || signoff.drive.rootFolderId === null) return links;
  const months = sheetMonths(wallClockMs(nowMs, signoff.timeZone), signoff.startDate);
  if (months.length === 0) return links;

  let info = await findOrCreateReport(drive, sheets, signoff.drive.rootFolderId);
  // Oldest first, and each new tab goes first: the newest month ends up leftmost.
  for (const month of months) {
    const { lessons, unmatched } = await readMonth(db, kBusiness, month);
    const tab = await ensureTab(sheets, info, monthTabTitle(month));
    info = { ...info, sheets: [...info.sheets.filter((s) => s.sheetId !== tab.sheetId), tab] };
    const layout = monthTabLayout(
      signoff,
      month,
      lessons,
      unmatched,
      await pdfLinks(drive, lessons),
      nowMs,
    );
    await sheets.writeTab(info.spreadsheetId, tab, layout);
    links.set(month, tabLink(info, tab));
  }
  return links;
}

/**
 * One run of lesson_signoff_report: update the sheet (when `google` is given),
 * then send any due month-end email - with the tab's link when the sheet was
 * written, with the full list when it was not. A sheet failure never stops the
 * email; it is returned so the pass can mark the run failed AFTER sending.
 */
export async function runMonthReport(
  deps: {
    readonly db: SupabaseClient;
    readonly smtp: SmtpClient;
    readonly signoff: SignoffConfig;
    readonly kBusiness: string;
    /** The Google clients, or null when the sheet is not configured. */
    readonly google: (() => { drive: Drive; sheets: Sheets }) | null;
  },
  nowMs: number,
): Promise<{ sent: string[]; failed: string[]; sheetError: string | null }> {
  const { db, smtp, signoff, kBusiness } = deps;
  let links = new Map<string, string>();
  let sheetError: string | null = null;
  if (deps.google !== null) {
    try {
      const { drive, sheets } = deps.google();
      links = await updateReportSheet({ db, drive, sheets, signoff, kBusiness }, nowMs);
    } catch (error) {
      sheetError = error instanceof Error ? error.message : 'unknown error';
    }
  }
  const reports = await sendDueMonthReports(
    db,
    smtp,
    signoff,
    kBusiness,
    nowMs,
    (month) => links.get(month) ?? null,
  );
  return { ...reports, sheetError };
}
