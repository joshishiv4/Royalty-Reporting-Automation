import { describe, expect, it } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { DriveFile } from '../src/google/drive.js';
import { SPREADSHEET_MIME } from '../src/google/drive.js';
import type { SheetCell, SheetTab, SpreadsheetInfo, TabLayout } from '../src/google/sheets.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import { LESSON_TAG } from '../src/sync/lesson-signoff-file.js';
import type { ReportLesson } from '../src/sync/lesson-signoff-remind.js';
import {
  COLORS,
  COLUMN_WIDTHS,
  ensureTab,
  HEADER_ROW,
  missingSheetSettings,
  monthTabLayout,
  monthTabTitle,
  pdfLinks,
  REPORT_TAG,
  runMonthReport,
  SHEET_HEADER,
  statusOf,
  updateReportSheet,
} from '../src/sync/lesson-signoff-sheet.js';
import { fakePostgrest, type Row } from './helpers/fake-postgrest.js';

/**
 * Task 040: the monthly report as a Google Sheet. Pinned here: one row per
 * lesson with the right status; the sheet rewritten, not appended to, each hour;
 * one spreadsheet and one tab per month however often it runs; and the month-end
 * email still going out when the sheet cannot be written.
 */

const K_BUSINESS = '111111';
const ROOT = 'root-folder';
const TZ = 'America/New_York';

const SIGNOFF: SignoffConfig = {
  to: 'admin@example.test',
  startDate: '2026-11-24',
  classes: ['Music For Everyone'],
  eligibleGroup: 'SDC Clients',
  formHost: 'form.example.test',
  formId: '42',
  apiHost: 'api.example.test',
  apiKey: 'test-jotform-key',
  timeZone: TZ,
  // THE FLAG OFF IS TASK 042's BEHAVIOUR, and every assertion in this file was
  // written against it. Setting it false here rather than reaching for a new
  // fixture is deliberate: the whole existing suite then stands as the proof
  // that turning the gate off restores what 042 did, which is one of task
  // 044's acceptance criteria. The gate ON is covered in
  // lesson-signoff-approval.test.ts.
  requireApproval: false,
  allowTestRecipient: false,
  pauseReminders: false,
  digestTo: null,
  drive: {
    oauthHost: 'oauth.example.test',
    apiHost: 'drive.example.test',
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'token',
    inboxFolderId: 'inbox',
    rootFolderId: ROOT,
    sheetsApiHost: 'sheets.example.test',
  },
};

const SIGNED = 'aaaaaaaa-0000-4000-8000-000000000001';
const UNSIGNED = 'bbbbbbbb-0000-4000-8000-000000000002';
const SKIPPED = 'cccccccc-0000-4000-8000-000000000003';
const UNFILED = 'dddddddd-0000-4000-8000-000000000004';

function lesson(id: string, over: Partial<ReportLesson> = {}): ReportLesson & Row {
  return {
    id,
    k_business: K_BUSINESS,
    k_visit: `visit-${id.slice(0, 4)}`,
    uid: 'student-uid',
    status: 'sent',
    sent_at: '2026-11-25T15:00:00+00:00',
    reminder_count: 1,
    dtl_start_local: '2026-11-24T17:30:00',
    student_name: 'Test Student',
    teacher_name: 'Test Teacher',
    course_code: 'MUSIC FOR EVERYONE - 60 MINUTES',
    fi_title: 'ISS',
    sent_to: null,
    skip_reason: null,
    signed_at: null,
    drive_file_id: null,
    drive_folder_id: null,
    approved_at: null,
    ...over,
  };
}

const novemberLessons = (): Row[] => [
  lesson(SIGNED, {
    status: 'signed',
    signed_at: '2026-11-26T14:39:16+00:00',
    drive_file_id: 'pdf-1',
    drive_folder_id: 'fi-iss',
  }),
  lesson(UNSIGNED, { dtl_start_local: '2026-11-25T10:00:00' }),
  lesson(SKIPPED, {
    status: 'skipped',
    skip_reason: 'no-fi',
    fi_title: null,
    sent_to: null,
    sent_at: null,
    reminder_count: 0,
    dtl_start_local: '2026-11-26T09:00:00',
  }),
];

const col = (name: (typeof SHEET_HEADER)[number]) => SHEET_HEADER.indexOf(name);

// ---------------------------------------------------------------------------
// In-memory Google: a Drive that knows the two queries this module sends, and
// a Sheets that keeps each tab's values.
// ---------------------------------------------------------------------------

interface FakeFile extends DriveFile {
  mimeType?: string;
  parents: string[];
}

function fakeGoogle(initialFiles: FakeFile[] = []) {
  const files: FakeFile[] = [...initialFiles];
  const books = new Map<
    string,
    Array<{
      sheetId: number;
      title: string;
      rowCount: number;
      values: string[][];
      layout?: TabLayout;
    }>
  >();
  const calls = { create: 0, addTab: 0, rename: 0, writes: 0, folderQueries: 0 };
  let nextSheetId = 100;
  const quoted = (query: string) => [...query.matchAll(/'([^']*)'/g)].map((m) => m[1] ?? '');

  const drive = {
    listFiles(query: string): Promise<DriveFile[]> {
      if (query.includes(REPORT_TAG)) {
        const [root] = quoted(query);
        return Promise.resolve(
          files.filter(
            (f) =>
              f.parents.includes(root ?? '') &&
              f.mimeType === SPREADSHEET_MIME &&
              f.appProperties?.[REPORT_TAG] === '1',
          ),
        );
      }
      calls.folderQueries += 1;
      const folders = new Set(quoted(query));
      return Promise.resolve(files.filter((f) => f.parents.some((p) => folders.has(p))));
    },
    createSpreadsheet(
      name: string,
      parentId: string,
      appProperties: Record<string, string>,
    ): Promise<DriveFile> {
      calls.create += 1;
      const f: FakeFile = {
        id: `book-${String(calls.create)}`,
        name,
        mimeType: SPREADSHEET_MIME,
        parents: [parentId],
        appProperties,
      };
      files.push(f);
      // Google gives a new spreadsheet one tab, "Sheet1".
      books.set(f.id, [{ sheetId: 0, title: 'Sheet1', rowCount: 1000, values: [] }]);
      return Promise.resolve(f);
    },
  };

  const book = (id: string) => {
    const b = books.get(id);
    if (b === undefined) throw new Error(`no spreadsheet ${id}`);
    return b;
  };
  const sheets = {
    getSpreadsheet(id: string): Promise<SpreadsheetInfo> {
      return Promise.resolve({
        spreadsheetId: id,
        spreadsheetUrl: `https://sheets.example.test/d/${id}/edit`,
        sheets: book(id).map(({ sheetId, title, rowCount }) => ({ sheetId, title, rowCount })),
      });
    },
    addTab(id: string, title: string): Promise<SheetTab> {
      calls.addTab += 1;
      const tab = { sheetId: nextSheetId++, title, rowCount: 1000, values: [] };
      book(id).unshift(tab);
      return Promise.resolve({ sheetId: tab.sheetId, title, rowCount: 1000 });
    },
    renameTab(id: string, t: SheetTab, title: string): Promise<SheetTab> {
      calls.rename += 1;
      const tab = book(id).find((x) => x.sheetId === t.sheetId);
      if (tab === undefined) throw new Error('no tab');
      tab.title = title;
      return Promise.resolve({ ...t, title });
    },
    writeTab(id: string, t: SheetTab, layout: TabLayout) {
      calls.writes += 1;
      const tab = book(id).find((x) => x.sheetId === t.sheetId);
      if (tab === undefined) throw new Error(`no tab ${t.title}`);
      tab.values = layout.rows.map((r) => r.map((c) => c.text));
      tab.layout = layout;
      return Promise.resolve();
    },
  };
  return { drive, sheets, files, books, calls };
}

function fakeSmtp() {
  const sent: MailEnvelope[] = [];
  const smtp: SmtpClient = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ ok: true });
    },
  };
  return { smtp, sent };
}

const db = (lessons: Row[] = novemberLessons(), unmatched: Row[] = []) =>
  fakePostgrest({
    lesson_signoff: lessons,
    jotform_submission: unmatched,
    lesson_signoff_report: [],
  });

// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-11-30T19:51:00Z'); // 2:51 PM in New York
const layoutOf = (
  lessons: ReportLesson[],
  unmatched: Parameters<typeof monthTabLayout>[3] = [],
  links: ReadonlyMap<string, string> = new Map(),
) => monthTabLayout(SIGNOFF, '2026-11-01', lessons, unmatched, links, NOW);
const text = (r: readonly SheetCell[] | undefined) => (r ?? []).map((c) => c.text);

describe('monthTabLayout - a month tab laid out as a report', () => {
  const layout = layoutOf(
    novemberLessons() as unknown as ReportLesson[],
    [],
    new Map([[SIGNED, 'https://drive.example.test/file/pdf-1']]),
  );
  const lessonRows = layout.rows.slice(HEADER_ROW + 1);
  const row = (date: string) =>
    lessonRows.find((r) => r[col('Lesson date')]?.text.includes(date)) ?? [];
  const cell = (r: readonly SheetCell[], name: (typeof SHEET_HEADER)[number]) =>
    r[col(name)] ?? { text: '(missing)' };

  it('opens with a title, the month counts and when it was updated', () => {
    expect(layout.rows[0]?.[0]).toMatchObject({
      text: 'Lesson sign-offs - November 2026',
      bold: true,
      fontSize: 14,
    });
    expect(layout.rows[1]?.[0]?.text).toBe('Lessons: 3    Signed: 1    Unsigned: 1    Not sent: 1');
    expect(layout.rows[2]?.[0]?.text).toContain('Updated Nov 30, 2026, 2:51 PM (studio time).');
    expect(layout.rows[2]?.[0]?.text).toContain('overwritten');
  });

  it('a styled header row, frozen with everything above it, filter buttons on the table', () => {
    const header = layout.rows[HEADER_ROW] ?? [];
    expect(text(header)).toEqual([...SHEET_HEADER]);
    expect(header.every((c) => c.bold === true && c.background === COLORS.headerBg)).toBe(true);
    expect(layout.frozenRows).toBe(HEADER_ROW + 1);
    expect(layout.filter).toEqual({
      headerRow: HEADER_ROW,
      lastRow: HEADER_ROW + 3,
      columns: SHEET_HEADER.length,
    });
    expect(layout.columnWidths).toEqual(COLUMN_WIDTHS);
    expect(COLUMN_WIDTHS).toHaveLength(SHEET_HEADER.length);
  });

  it('one row per lesson, in date order', () => {
    expect(lessonRows).toHaveLength(3);
    expect(lessonRows.map((r) => r[col('Lesson date')]?.text)).toEqual([
      'Tuesday, November 24, 2026',
      'Wednesday, November 25, 2026',
      'Thursday, November 26, 2026',
    ]);
  });

  it('a signed lesson: green Signed, signed time in studio time, an "Open PDF" link', () => {
    const r = row('November 24');
    expect(cell(r, 'Status')).toMatchObject({
      text: 'Signed',
      background: COLORS.signedBg,
      color: COLORS.signedText,
    });
    // 14:39 UTC is 9:39 AM in New York.
    expect(cell(r, 'Signed').text).toBe('Nov 26, 2026, 9:39 AM');
    expect(cell(r, 'Signed PDF')).toEqual({
      text: 'Open PDF',
      link: 'https://drive.example.test/file/pdf-1',
    });
    expect(cell(r, 'Form link').text).toBe('');
  });

  it('an unsigned lesson: amber Unsigned, reminders counted, "Open form" with the SAME link', () => {
    const r = row('November 25');
    expect(cell(r, 'Status')).toMatchObject({ text: 'Unsigned', background: COLORS.unsignedBg });
    expect(cell(r, 'Reminders sent').text).toBe('1');
    expect(cell(r, 'Form emailed').text).toBe('Nov 25, 2026, 10:00 AM');
    expect(cell(r, 'Form link').text).toBe('Open form');
    expect(cell(r, 'Form link').link).toContain(`lessonId=${UNSIGNED}`);
    expect(cell(r, 'Signed PDF').text).toBe('');
  });

  it('a lesson never sent: red Not sent, with the reason to fix in WellnessLiving', () => {
    const r = row('November 26');
    expect(cell(r, 'Status')).toMatchObject({ text: 'Not sent', background: COLORS.notSentBg });
    expect(cell(r, 'Reason')).toMatchObject({ text: 'no FI group in WellnessLiving', fit: 'wrap' });
    expect(cell(r, 'Reminders sent').text).toBe('');
    expect(cell(r, 'Form link').text).toBe('');
  });

  it('signed but not filed yet says so, instead of an empty PDF cell', () => {
    const l = layoutOf([
      lesson(UNFILED, { status: 'signed', signed_at: '2026-11-26T14:39:16+00:00' }),
    ]);
    expect(l.rows[HEADER_ROW + 1]?.[col('Signed PDF')]?.text).toBe('Not filed yet');
  });

  it('a pending lesson (its email failed) is Unsigned, with why', () => {
    const l = layoutOf([lesson(UNSIGNED, { status: 'pending' })]);
    const r = l.rows[HEADER_ROW + 1] ?? [];
    expect(r[col('Status')]?.text).toBe('Unsigned');
    expect(r[col('Reason')]?.text).toContain('not sent yet');
  });

  it('submissions that did not sign a lesson: their own section under the table', () => {
    const l = layoutOf(
      [],
      [{ submission_id: '9001', outcome: 'mismatch', detail: 'student: sent "A", got "B"' }],
    );
    const texts = l.rows.map(text);
    expect(texts[HEADER_ROW + 1]).toEqual(['No sign-off lessons this month yet.']);
    expect(texts).toContainEqual(['Submissions that did not sign a lesson']);
    expect(texts).toContainEqual(['Jotform submission', 'Result', 'Detail']);
    expect(texts).toContainEqual([
      '9001',
      'Details on the form were changed',
      'student: sent "A", got "B"',
    ]);
    // No lessons, no table to filter.
    expect(l.filter).toBeNull();
  });

  // The filter covers the lessons only, never the submissions below them.
  it('the filter stops at the last lesson', () => {
    const l = layoutOf(novemberLessons() as unknown as ReportLesson[], [
      { submission_id: '9001', outcome: 'no-signature', detail: null },
    ]);
    expect(l.filter?.lastRow).toBe(HEADER_ROW + 3);
    expect(l.rows.length).toBeGreaterThan(HEADER_ROW + 4);
  });
});

describe('pdfLinks', () => {
  it('one Drive listing per 20 FI folders, matched on the lesson tag', async () => {
    const g = fakeGoogle(
      Array.from({ length: 25 }, (_, i) => ({
        id: `pdf-${String(i)}`,
        name: `x${String(i)}.pdf`,
        parents: [`fi-${String(i)}`],
        appProperties: { [LESSON_TAG]: `lesson-${String(i)}` },
        webViewLink: `https://drive.example.test/file/pdf-${String(i)}`,
      })),
    );
    // A file in a listed folder that is not one of these lessons is ignored.
    g.files.push({ id: 'stray', name: 's.pdf', parents: ['fi-0'], webViewLink: 'nope' });
    const lessons = Array.from({ length: 25 }, (_, i) =>
      lesson(`lesson-${String(i)}`, {
        status: 'signed',
        drive_file_id: `pdf-${String(i)}`,
        drive_folder_id: `fi-${String(i)}`,
      }),
    );
    const links = await pdfLinks(g.drive, lessons);
    expect(g.calls.folderQueries).toBe(2);
    expect(links.size).toBe(25);
    expect(links.get('lesson-24')).toBe('https://drive.example.test/file/pdf-24');
  });
});

describe('ensureTab', () => {
  const info = (titles: string[]): SpreadsheetInfo => ({
    spreadsheetId: 'book-1',
    spreadsheetUrl: 'u',
    sheets: titles.map((title, i) => ({ sheetId: i, title, rowCount: 1000 })),
  });

  it("a new spreadsheet's lone default tab is renamed, not left empty beside the month", async () => {
    const g = fakeGoogle();
    await g.drive.createSpreadsheet('x', ROOT, {});
    await ensureTab(g.sheets, info(['Sheet1']), 'NOVEMBER 2026');
    expect(g.calls).toMatchObject({ rename: 1, addTab: 0 });
  });

  it('a tab someone added beside the month tabs is never touched', async () => {
    const g = fakeGoogle();
    await g.drive.createSpreadsheet('x', ROOT, {});
    await g.sheets.renameTab(
      'book-1',
      { sheetId: 0, title: 'Sheet1', rowCount: 1000 },
      'NOVEMBER 2026',
    );
    await g.sheets.addTab('book-1', 'Notes');
    await ensureTab(g.sheets, info(['NOVEMBER 2026', 'Notes']), 'DECEMBER 2026');
    expect(g.calls).toMatchObject({ rename: 1, addTab: 2 });
  });
});

describe('updateReportSheet', () => {
  // 3 Dec 2026, 10:00 New York: November (late signatures) and December.
  const DEC_3 = Date.parse('2026-12-03T15:00:00Z');

  it('one spreadsheet in the root folder, a tab per month, newest first, with links', async () => {
    const g = fakeGoogle();
    const f = db([
      ...novemberLessons(),
      lesson('eeeeeeee-0000-4000-8000-000000000005', { dtl_start_local: '2026-12-02T10:00:00' }),
    ]);
    const links = await updateReportSheet(
      { db: f.db, drive: g.drive, sheets: g.sheets, signoff: SIGNOFF, kBusiness: K_BUSINESS },
      DEC_3,
    );

    expect(g.files.filter((x) => x.mimeType === SPREADSHEET_MIME)).toHaveLength(1);
    expect(g.files[0]).toMatchObject({ parents: [ROOT], appProperties: { [REPORT_TAG]: '1' } });
    const tabs = g.books.get('book-1') ?? [];
    expect(tabs.map((t) => t.title)).toEqual(['DECEMBER 2026', 'NOVEMBER 2026']);
    // Title, counts, note, gap, header - then one row per lesson.
    expect(tabs.find((t) => t.title === 'NOVEMBER 2026')?.values).toHaveLength(HEADER_ROW + 1 + 3);
    expect(tabs.find((t) => t.title === 'DECEMBER 2026')?.values).toHaveLength(HEADER_ROW + 1 + 1);
    expect(tabs.find((t) => t.title === 'NOVEMBER 2026')?.layout?.filter).not.toBeNull();
    expect(links.get('2026-11-01')).toBe('https://sheets.example.test/d/book-1/edit#gid=0');
    expect(links.get('2026-12-01')).toMatch(/#gid=100$/);
  });

  // Every hour: the same spreadsheet, the same tabs, rewritten - never appended to.
  it('running again changes nothing but the values: no new spreadsheet, tab or row', async () => {
    const g = fakeGoogle();
    const f = db();
    const run = () =>
      updateReportSheet(
        { db: f.db, drive: g.drive, sheets: g.sheets, signoff: SIGNOFF, kBusiness: K_BUSINESS },
        DEC_3,
      );
    await run();
    const before = JSON.stringify([...g.books]);
    await run();
    expect(JSON.stringify([...g.books])).toBe(before);
    expect(g.calls.create).toBe(1);
    expect(g.calls.addTab + g.calls.rename).toBe(2);
  });

  // A lesson signed after the month ends shows as Signed on the next run.
  it('a late signature is picked up on the previous month tab', async () => {
    const g = fakeGoogle();
    const f = db();
    const deps = {
      db: f.db,
      drive: g.drive,
      sheets: g.sheets,
      signoff: SIGNOFF,
      kBusiness: K_BUSINESS,
    };
    await updateReportSheet(deps, DEC_3);
    const row = (l: Row | undefined) => l;
    const target = row(f.tables.lesson_signoff?.find((l) => l.id === UNSIGNED));
    if (target === undefined) throw new Error('fixture');
    Object.assign(target, { status: 'signed', signed_at: '2026-12-02T15:00:00+00:00' });
    await updateReportSheet(deps, DEC_3 + 3_600_000);
    const nov = g.books.get('book-1')?.find((t) => t.title === 'NOVEMBER 2026')?.values ?? [];
    const statuses = nov.slice(HEADER_ROW + 1).map((r) => r[col('Status')]);
    expect(statuses).toEqual(['Signed', 'Signed', 'Not sent']);
  });

  it('finds the existing spreadsheet by its tag instead of making another', async () => {
    const g = fakeGoogle();
    await g.drive.createSpreadsheet('Lesson sign-offs', ROOT, { [REPORT_TAG]: '1' });
    await updateReportSheet(
      { db: db().db, drive: g.drive, sheets: g.sheets, signoff: SIGNOFF, kBusiness: K_BUSINESS },
      DEC_3,
    );
    expect(g.calls.create).toBe(1);
  });
});

describe('runMonthReport - the month-end email never depends on the sheet', () => {
  // 29 Nov, 10:00 New York: November's report is due.
  const NOV_29 = Date.parse('2026-11-29T15:00:00Z');

  it('sheet written: the email is short and links to the month tab', async () => {
    const g = fakeGoogle();
    const { smtp, sent } = fakeSmtp();
    const r = await runMonthReport(
      {
        db: db().db,
        smtp,
        signoff: SIGNOFF,
        kBusiness: K_BUSINESS,
        google: () => ({ drive: g.drive, sheets: g.sheets }),
      },
      NOV_29,
    );
    expect(r).toEqual({ sent: ['2026-11-01'], failed: [], sheetError: null });
    expect(sent[0]?.text).toContain('https://sheets.example.test/d/book-1/edit#gid=0');
    expect(sent[0]?.text).not.toContain('lessonId=');
  });

  it('sheet fails: the email still goes, with the full list, and the failure is returned', async () => {
    const g = fakeGoogle();
    const broken = {
      ...g.sheets,
      getSpreadsheet: () => Promise.reject(new Error('Sheets error 403: API not enabled')),
    };
    const { smtp, sent } = fakeSmtp();
    const r = await runMonthReport(
      {
        db: db().db,
        smtp,
        signoff: SIGNOFF,
        kBusiness: K_BUSINESS,
        google: () => ({ drive: g.drive, sheets: broken }),
      },
      NOV_29,
    );
    expect(r).toEqual({
      sent: ['2026-11-01'],
      failed: [],
      sheetError: 'Sheets error 403: API not enabled',
    });
    expect(sent[0]?.text).toContain(`lessonId=${UNSIGNED}`);
  });

  it('no sheet configured: the full list, and no error', async () => {
    const { smtp, sent } = fakeSmtp();
    const r = await runMonthReport(
      { db: db().db, smtp, signoff: SIGNOFF, kBusiness: K_BUSINESS, google: null },
      NOV_29,
    );
    expect(r.sheetError).toBeNull();
    expect(sent[0]?.text).toContain('Still unsigned (1):');
  });
});

describe('settings', () => {
  it('the sheet needs the Drive settings and GOOGLE_SHEETS_API_HOST', () => {
    const missing = missingSheetSettings({
      signoff: { ...SIGNOFF, drive: { ...SIGNOFF.drive, sheetsApiHost: null } },
      smtp: { host: 'smtp.example.test' },
    } as never);
    expect(missing).toEqual(['GOOGLE_SHEETS_API_HOST']);
  });

  it('tab titles are spelled like the month folders', () => {
    expect(monthTabTitle('2026-11-01')).toBe('NOVEMBER 2026');
  });
});

/**
 * 1 Dec 2026: a lesson whose form went out, but which WellnessLiving no longer
 * marks attended (its status went back). Shown, never acted on.
 */
describe('monthTabLayout - a form sent for a lesson WL no longer marks attended', () => {
  const flaggedSent = lesson(UNFILED, {
    dtl_start_local: '2026-11-27T17:30:00',
    no_longer_attended: true,
  });
  const flaggedSigned = lesson(SIGNED, {
    status: 'signed',
    signed_at: '2026-11-26T14:39:16+00:00',
    drive_file_id: 'pdf-1',
    drive_folder_id: 'fi-iss',
    no_longer_attended: true,
  });
  const layout = layoutOf([flaggedSigned, flaggedSent]);
  const rows = layout.rows.slice(HEADER_ROW + 1);
  const at = (r: readonly SheetCell[] | undefined, name: (typeof SHEET_HEADER)[number]) =>
    r?.[col(name)] ?? { text: '(missing)' };

  it('an unsigned one is "Not attended", grey, with no form link to sign it by', () => {
    const r = rows[1];
    expect(at(r, 'Status')).toMatchObject({ text: 'Not attended', background: COLORS.subHeaderBg });
    expect(at(r, 'Reason').text).toBe(
      'WellnessLiving no longer marks this lesson attended - reminders stopped',
    );
    expect(at(r, 'Form link').text).toBe('');
  });

  it('a signed one stays Signed - a signature happened - and its reason warns', () => {
    const r = rows[0];
    expect(at(r, 'Status').text).toBe('Signed');
    expect(at(r, 'Reason').text).toContain('no longer marks this lesson attended');
  });

  it('the counts line names them, and they are not counted as Unsigned', () => {
    expect(layout.rows[1]?.[0]?.text).toBe(
      'Lessons: 2    Signed: 1    Unsigned: 0    Not sent: 0    No longer attended in WL - check: 2',
    );
  });
});

// ---------------------------------------------------------------------------
// Task 042 - a lesson held because nobody is mapped to sign it
// ---------------------------------------------------------------------------

describe('a lesson held with no parent mapped', () => {
  const held = layoutOf([
    lesson(SKIPPED, {
      status: 'skipped',
      skip_reason: 'no-parent',
      sent_at: null,
      reminder_count: 0,
      dtl_start_local: '2026-11-26T09:00:00',
    }),
  ]);
  const r = held.rows.slice(HEADER_ROW + 1)[0] ?? [];
  const cell = (name: (typeof SHEET_HEADER)[number]) =>
    r[SHEET_HEADER.indexOf(name)] ?? { text: '(missing)' };

  // It reads as "Not sent" like every other hold, rather than inventing a
  // fourth status: what the admin does next is the same in all of them - open
  // the thing that is missing - and the Reason column is what says which.
  it('shows as Not sent, with the hold named in Reason', () => {
    expect(cell('Status')).toMatchObject({ text: 'Not sent' });
    expect(cell('Reason').text).toContain('no parent mapped');
  });

  // No form link. The link is the thing that must not be forwarded by hand -
  // offering it here would quietly recreate the manual step task 042 removed.
  it('offers no form link to send on', () => {
    expect(cell('Form link').text).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Task 044, subtask 184 - the sheet is where the studio looks at the whole
// month, so a lesson held behind the approval gate has to be legible AS held.
// "Unsigned" is the column they read as "chase the parent", and nobody has
// been written to yet.
// ---------------------------------------------------------------------------

const GATED: SignoffConfig = { ...SIGNOFF, requireApproval: true };
const HELD = 'eeeeeeee-0000-4000-8000-000000000005';

describe('statusOf with the approval gate', () => {
  const held = { status: 'pending' as const, approved_at: null, no_longer_attended: false };

  it('reads a pending, unapproved lesson as Awaiting approval - only while the gate is on', () => {
    expect(statusOf(held, true)).toBe('Awaiting approval');
    // The gate off is what 042 shipped: a pending row is a send that failed.
    expect(statusOf(held, false)).toBe('Unsigned');
  });

  it('goes back to Unsigned once an admin releases it', () => {
    expect(statusOf({ ...held, approved_at: '2026-11-25T12:00:00+00:00' }, true)).toBe('Unsigned');
  });

  // ORDER MATTERS. A lesson WL has un-attended is not waiting for anybody,
  // whatever its approval column says, and a signature already happened.
  it('never reports Awaiting approval for a lesson WL has un-attended, or a signed one', () => {
    expect(statusOf({ ...held, no_longer_attended: true }, true)).toBe('Not attended');
    expect(statusOf({ status: 'signed', approved_at: null }, true)).toBe('Signed');
    expect(statusOf({ status: 'skipped', approved_at: null }, true)).toBe('Not sent');
  });
});

describe('monthTabLayout with the approval gate on', () => {
  const lessons = () =>
    [
      ...novemberLessons(),
      lesson(HELD, {
        status: 'pending',
        sent_at: null,
        reminder_count: 0,
        approved_at: null,
        dtl_start_local: '2026-11-27T16:00:00',
        student_name: 'Held Student',
      }),
    ] as unknown as ReportLesson[];

  const gatedLayout = (rows: ReportLesson[] = lessons()) =>
    monthTabLayout(GATED, '2026-11-01', rows, [], new Map(), NOW);

  const heldRow = (layout: ReturnType<typeof gatedLayout>) =>
    layout.rows.slice(HEADER_ROW + 1).find((r) => r[col('Student')]?.text === 'Held Student') ?? [];

  it('labels the held lesson Awaiting approval, in its own colour', () => {
    const r = heldRow(gatedLayout());
    expect(r[col('Status')]).toMatchObject({
      text: 'Awaiting approval',
      bold: true,
      background: COLORS.awaitingBg,
      color: COLORS.awaitingText,
    });
    expect(r[col('Reason')]?.text).toBe(
      'Waiting for an admin to release it - portal, Admin → Approvals. Nothing has been emailed.',
    );
    // No form email has gone out, so there is nothing in that column and no
    // reminder has been counted.
    expect(r[col('Form emailed')]?.text).toBe('');
  });

  // The admin is being asked to approve something: they have to be able to read
  // the form the parent will get. It is the same prefilled link, deliberately.
  it('keeps the form link on a held lesson', () => {
    const r = heldRow(gatedLayout());
    expect(r[col('Form link')]?.text).toBe('Open form');
    expect(r[col('Form link')]?.link).toContain('form.example.test');
  });

  it('counts the backlog in the header, and keeps it out of Unsigned', () => {
    expect(gatedLayout().rows[1]?.[0]?.text).toBe(
      'Lessons: 4    Signed: 1    Unsigned: 1    Not sent: 1    Awaiting approval: 1',
    );
  });

  // The zero is the point: with approval on every lesson, a cleared queue
  // would otherwise be indistinguishable from a feature that is not running.
  it('still shows the count at zero while the gate is on', () => {
    const released = lessons().map((l) =>
      l.status === 'pending' ? { ...l, approved_at: '2026-11-25T12:00:00+00:00' } : l,
    );
    expect(gatedLayout(released).rows[1]?.[0]?.text).toBe(
      'Lessons: 4    Signed: 1    Unsigned: 2    Not sent: 1    Awaiting approval: 0',
    );
  });

  // The other half of the 044 criterion: the flag off is exactly task 042.
  it('says nothing about approval with the gate off, and the held row reads Unsigned', () => {
    const layout = monthTabLayout(SIGNOFF, '2026-11-01', lessons(), [], new Map(), NOW);
    expect(layout.rows[1]?.[0]?.text).toBe('Lessons: 4    Signed: 1    Unsigned: 2    Not sent: 1');
    const r =
      layout.rows.slice(HEADER_ROW + 1).find((x) => x[col('Student')]?.text === 'Held Student') ??
      [];
    expect(r[col('Status')]?.text).toBe('Unsigned');
    expect(r[col('Reason')]?.text).toBe('Form email not sent yet - retried automatically');
  });
});
