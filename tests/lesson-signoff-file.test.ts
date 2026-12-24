import { describe, expect, it } from 'vitest';
import { FOLDER_MIME } from '../src/google/drive.js';
import type { SmtpClient } from '../src/notify/smtp.js';
import {
  filedPdfName,
  FolderResolver,
  folderPath,
  isInboxPdfFor,
  LESSON_TAG,
  missingSignoffFileSettings,
  monthFolderName,
  processFiling,
  reportMissingPdfs,
  unfiledSignedLessons,
  yearFolderName,
} from '../src/sync/lesson-signoff-file.js';
import { fakeDrive, type FakeFile } from './helpers/fake-drive.js';
import { fakePostgrest, type Row } from './helpers/fake-postgrest.js';

const K_BUSINESS = '111111';
const NOW = '2026-11-26T15:00:00.000Z';
const INBOX = 'inbox-folder';
const ROOT = 'root-folder';
const SETTINGS = { inboxFolderId: INBOX, rootFolderId: ROOT };

// Two lessons on one day, same student, teacher, class and FI (the 30 Oct case).
const EARLY = 'aaaaaaaa-0000-4000-8000-000000000530';
const LATE = 'bbbbbbbb-0000-4000-8000-000000000730';

function lesson(id: string, time: string, over: Partial<Row> = {}): Row {
  return {
    id,
    k_business: K_BUSINESS,
    status: 'signed',
    student_name: 'Test Student',
    fi_title: 'ISS',
    dtl_start_local: `2026-10-30T${time}:00`,
    jotform_submission_id: id === EARLY ? '9001' : '9002',
    signed_at: '2026-11-26T14:00:00.000Z',
    filed_at: null,
    drive_file_id: null,
    pdf_missing_reported_at: null,
    ...over,
  };
}

/** A PDF as the studio's form names it: "<Name>-<MM-DD-YYYY>-<submission id>.pdf". */
const pdfInInbox = (id: string, submissionId: string): FakeFile => ({
  id,
  name: `Test-Student-10-30-2026-${submissionId}.pdf`,
  parents: [INBOX],
});

/** A PDF as the developer's test form named it: "<submission id>.pdf". */
const testFormPdfInInbox = (id: string, submissionId: string): FakeFile => ({
  id,
  name: `${submissionId}.pdf`,
  parents: [INBOX],
});

/** The folder path a file now sits in, as names from the root down. */
function pathOf(drive: ReturnType<typeof fakeDrive>, fileId: string): string[] {
  const names: string[] = [];
  let at = drive.files.find((f) => f.id === fileId)?.parents[0];
  while (at !== undefined && at !== ROOT) {
    const folder = drive.files.find((f) => f.id === at);
    if (folder === undefined) break;
    names.unshift(folder.name);
    at = folder.parents[0];
  }
  return names;
}

// ---------------------------------------------------------------------------

describe('names, as the studio spells them', () => {
  it('folder path: Full Year, month, month - UNMERGED, FI - month (FI upper-cased)', () => {
    expect(folderPath({ dtl_start_local: '2026-11-24T17:30:00', fi_title: 'Self Pay' })).toEqual([
      'Full Year 2026',
      'NOVEMBER 2026',
      'NOVEMBER 2026 - UNMERGED',
      'SELF PAY - NOVEMBER 2026',
    ]);
    expect(folderPath({ dtl_start_local: '2026-11-24T17:30:00', fi_title: null })).toBeNull();
    expect(folderPath({ dtl_start_local: 'not a date', fi_title: 'ISS' })).toBeNull();
  });

  // Mixed case, alone among the levels, and the resolver matches it exactly: the
  // studio spells it this way, so "FULL YEAR 2026" would be a different folder.
  it('the year folder is "Full Year <YYYY>", not upper-cased (HRRAFEBAV-200)', () => {
    expect(yearFolderName('2026-11-24T17:30:00')).toBe('Full Year 2026');
    expect(yearFolderName('not a date')).toBeNull();
  });

  // Signed in December, it is still a November sign-off.
  it('the month is the LESSON month', () => {
    expect(monthFolderName('2026-11-30 19:00:00')).toBe('NOVEMBER 2026');
    expect(monthFolderName('2027-01-01T09:00:00')).toBe('JANUARY 2027');
  });

  // The year goes with the month, so the last lesson of a year never lands in the
  // next year's folder however late it is signed.
  it('a 31 December lesson is filed under the OLD year', () => {
    expect(folderPath({ dtl_start_local: '2026-12-31T19:00:00', fi_title: 'ISS' })).toEqual([
      'Full Year 2026',
      'DECEMBER 2026',
      'DECEMBER 2026 - UNMERGED',
      'ISS - DECEMBER 2026',
    ]);
    expect(yearFolderName('2027-01-01T09:00:00')).toBe('Full Year 2027');
  });

  // A YEAR THAT CANNOT BE THE YEAR OF THE RUN. Every other fixture here is 2026,
  // which was also the year this was written: taking the year from the clock
  // instead of the lesson passed all of them (measured 24 Dec 2026). A lesson
  // fixed in the past is the only assertion that tells the two apart.
  it('the year is the LESSON year, not the year the pass runs in', () => {
    expect(folderPath({ dtl_start_local: '2025-03-04T17:30:00', fi_title: 'ISS' })).toEqual([
      'Full Year 2025',
      'MARCH 2025',
      'MARCH 2025 - UNMERGED',
      'ISS - MARCH 2025',
    ]);
  });

  it('file name: First-Last-MM-DD-YYYY.pdf, with no start time (HRRAFEBAV-191)', () => {
    expect(
      filedPdfName({ dtl_start_local: '2026-10-30T17:30:00', student_name: 'Test Student' }),
    ).toBe('Test-Student-10-30-2026.pdf');
  });

  // The studio asked for this, knowing it: the time no longer tells them apart.
  it('two lessons on one day now get the SAME file name', () => {
    const name = (t: string) =>
      filedPdfName({ dtl_start_local: `2026-10-30T${t}:00`, student_name: 'Test Student' });
    expect(name('17:30')).toBe(name('19:30'));
  });

  it('zero-padded month and day, a three-part name, and no name at all', () => {
    const name = (t: string, s = 'Mary Ann  Test') =>
      filedPdfName({ dtl_start_local: `2026-01-02T${t}:00`, student_name: s });
    expect(name('00:15')).toBe('Mary-Ann-Test-01-02-2026.pdf');
    expect(name('12:00')).toBe('Mary-Ann-Test-01-02-2026.pdf');
    expect(name('09:05', '  ')).toBeNull();
    expect(
      filedPdfName({ dtl_start_local: 'not a date', student_name: 'Test Student' }),
    ).toBeNull();
  });
});

describe('isInboxPdfFor - which drop-folder file is this submission', () => {
  const ID = '1234567890123456789';

  it("the studio form's name: <Name>-<MM-DD-YYYY>-<submission id>.pdf", () => {
    expect(isInboxPdfFor(`Test-Student-12-15-2026-${ID}.pdf`, ID)).toBe(true);
  });

  it("the test form's name: <submission id>.pdf", () => {
    expect(isInboxPdfFor(`${ID}.pdf`, ID)).toBe(true);
  });

  it('the name without the id (the integration not yet changed) is not a match', () => {
    expect(isInboxPdfFor('Test-Student-12-15-2026.pdf', ID)).toBe(false);
  });

  it('another submission, or an id that only starts or ends the same, is not a match', () => {
    expect(isInboxPdfFor('Test-Student-12-15-2026-1234567890123456780.pdf', ID)).toBe(false);
    expect(isInboxPdfFor(`Test-Student-12-15-2026-${ID}9.pdf`, ID)).toBe(false);
    expect(isInboxPdfFor(`Test-Student-12-15-2026-1${ID}.pdf`, ID)).toBe(false);
    expect(isInboxPdfFor(`Test-Student-12-15-2026-${ID} (1).pdf`, ID)).toBe(false);
    expect(isInboxPdfFor(`Test-Student-12-15-2026-${ID}.pdf.tmp`, ID)).toBe(false);
  });

  it('an empty id matches nothing', () => {
    expect(isInboxPdfFor('-.pdf', '')).toBe(false);
    expect(isInboxPdfFor('.pdf', '')).toBe(false);
  });
});

describe('FolderResolver', () => {
  // The year folder is the one that already exists for eleven months of the year:
  // a second "Full Year 2026" beside it would split the year in two.
  it('uses folders that exist and creates only the missing ones', async () => {
    const drive = fakeDrive([
      { id: 'y', name: 'Full Year 2026', mimeType: FOLDER_MIME, parents: [ROOT] },
      { id: 'm', name: 'NOVEMBER 2026', mimeType: FOLDER_MIME, parents: ['y'] },
    ]);
    const id = await new FolderResolver(drive).resolve(ROOT, [
      'Full Year 2026',
      'NOVEMBER 2026',
      'NOVEMBER 2026 - UNMERGED',
      'ISS - NOVEMBER 2026',
    ]);
    expect(drive.calls.create).toEqual(['NOVEMBER 2026 - UNMERGED', 'ISS - NOVEMBER 2026']);
    expect(drive.files.find((f) => f.id === id)?.name).toBe('ISS - NOVEMBER 2026');
  });

  // Two lessons of a new FI filed at once must not make two "ISS - …" folders.
  it('concurrent lookups of the same path create each folder once', async () => {
    const drive = fakeDrive([]);
    const resolver = new FolderResolver(drive);
    const path = ['NOVEMBER 2026', 'NOVEMBER 2026 - UNMERGED', 'ISS - NOVEMBER 2026'];
    const [a, b] = await Promise.all([resolver.resolve(ROOT, path), resolver.resolve(ROOT, path)]);
    expect(a).toBe(b);
    expect(drive.calls.create).toHaveLength(3);
  });
});

describe('processFiling', () => {
  it('moves the PDF from the drop folder into month/FI, renamed and tagged, and records it', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([pdfInInbox('pdf-2', '9002')]);

    const result = await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW);

    expect(result).toEqual({ kind: 'filed', name: 'Test-Student-10-30-2026.pdf' });
    expect(pathOf(drive, 'pdf-2')).toEqual([
      'Full Year 2026',
      'OCTOBER 2026',
      'OCTOBER 2026 - UNMERGED',
      'ISS - OCTOBER 2026',
    ]);
    const file = drive.files.find((x) => x.id === 'pdf-2');
    expect(file?.parents).not.toContain(INBOX);
    expect(file?.appProperties?.[LESSON_TAG]).toBe(LATE);
    expect(f.tables.lesson_signoff?.[0]).toMatchObject({
      drive_file_id: 'pdf-2',
      drive_file_name: 'Test-Student-10-30-2026.pdf',
      drive_folder_id: file?.parents[0],
      filed_at: NOW,
    });
  });

  // THE CASE THE HIDDEN FIELD EXISTS FOR: each PDF goes to its own lesson. Since
  // HRRAFEBAV-191 the two also share a file name; the tag is what tells them apart.
  it('two identical-looking lessons each file their own PDF, under the same name', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(EARLY, '17:30'), lesson(LATE, '19:30')] });
    const drive = fakeDrive([pdfInInbox('pdf-1', '9001'), pdfInInbox('pdf-2', '9002')]);
    const folders = new FolderResolver(drive);
    await Promise.all([
      processFiling(f.db, drive, folders, SETTINGS, EARLY, NOW),
      processFiling(f.db, drive, folders, SETTINGS, LATE, NOW),
    ]);
    const pdf1 = drive.files.find((x) => x.id === 'pdf-1');
    const pdf2 = drive.files.find((x) => x.id === 'pdf-2');
    expect(pdf1?.name).toBe('Test-Student-10-30-2026.pdf');
    expect(pdf2?.name).toBe('Test-Student-10-30-2026.pdf');
    expect(pdf1?.appProperties?.[LESSON_TAG]).toBe(EARLY);
    expect(pdf2?.appProperties?.[LESSON_TAG]).toBe(LATE);
    expect(pdf1?.parents).toEqual(pdf2?.parents); // both kept, side by side
    expect(f.tables.lesson_signoff?.find((r) => r.id === EARLY)?.drive_file_id).toBe('pdf-1');
    expect(f.tables.lesson_signoff?.find((r) => r.id === LATE)?.drive_file_id).toBe('pdf-2');
    expect(drive.calls.create).toHaveLength(4); // one folder path of four, made once
  });

  it('a lesson that is not signed is never filed - its PDF stays in the drop folder', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30', { status: 'sent' })] });
    const drive = fakeDrive([pdfInInbox('pdf-2', '9002')]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'not-needed' });
    expect(drive.calls.list).toBe(0);
    expect(drive.files[0]?.parents).toEqual([INBOX]);
  });

  it('waits when the PDF has not arrived; nothing is recorded', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([pdfInInbox('pdf-other', '7777')]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'waiting-for-pdf' });
    expect(f.tables.lesson_signoff?.[0]?.filed_at).toBeNull();
    expect(drive.calls.create).toEqual([]);
  });

  // The crash between "moved" and "recorded": the next run records, moves nothing.
  it('a file already moved and tagged by a run that died is recorded, not moved again', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([
      {
        id: 'pdf-2',
        name: 'Test-Student-10-30-2026.pdf',
        parents: ['iss-folder'],
        appProperties: { [LESSON_TAG]: LATE },
      },
    ]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'recovered' });
    expect(drive.calls.move).toEqual([]);
    expect(f.tables.lesson_signoff?.[0]).toMatchObject({
      drive_file_id: 'pdf-2',
      drive_folder_id: 'iss-folder',
      filed_at: NOW,
    });
  });

  // An edited submission makes Jotform upload a second PDF with the same name.
  it('two PDFs for one submission: the newest is filed, the older stays put', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([pdfInInbox('pdf-old', '9002'), pdfInInbox('pdf-new', '9002')]);
    await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW);
    expect(drive.calls.move).toEqual(['pdf-new']);
    expect(drive.files.find((x) => x.id === 'pdf-old')?.parents).toEqual([INBOX]);
  });

  // The developer's test form named PDFs "<submission id>.pdf"; still recognised.
  it("files a PDF named the test form's way, <submission id>.pdf", async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([testFormPdfInInbox('pdf-2', '9002')]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'filed', name: 'Test-Student-10-30-2026.pdf' });
  });

  // What the studio form produced on 16 Dec 2026, before its integration was changed.
  it('waits on a PDF named without the submission id - it cannot be told apart', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([
      { id: 'pdf-2', name: 'Test-Student-10-30-2026.pdf', parents: [INBOX] },
    ]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'waiting-for-pdf' });
    expect(drive.calls.move).toEqual([]);
  });

  // Drive's "name contains" also finds longer words starting with the id.
  it('never takes another submission whose id merely starts with this one', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([pdfInInbox('pdf-other', '90021')]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'waiting-for-pdf' });
    expect(drive.calls.move).toEqual([]);
  });

  // Only the drop folder is a source: a same-named file elsewhere is not this PDF.
  it('ignores a matching name outside the drop folder', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30')] });
    const drive = fakeDrive([
      { ...pdfInInbox('pdf-elsewhere', '9002'), parents: ['other-folder'] },
    ]);
    expect(
      await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW),
    ).toEqual({ kind: 'waiting-for-pdf' });
  });

  it('a lesson already filed is not looked up again', async () => {
    const f = fakePostgrest({ lesson_signoff: [lesson(LATE, '19:30', { filed_at: NOW })] });
    const drive = fakeDrive([pdfInInbox('pdf-2', '9002')]);
    await processFiling(f.db, drive, new FolderResolver(drive), SETTINGS, LATE, NOW);
    expect(drive.calls.list).toBe(0);
  });
});

describe('unfiledSignedLessons', () => {
  it('is signed, unfiled lessons only', async () => {
    const f = fakePostgrest({
      lesson_signoff: [
        lesson(EARLY, '17:30'),
        lesson(LATE, '19:30', { filed_at: NOW }),
        lesson('cccccccc-0000-4000-8000-000000000001', '09:00', { status: 'sent' }),
      ],
    });
    expect(await unfiledSignedLessons(f.db, K_BUSINESS)).toEqual([EARLY]);
  });
});

describe('reportMissingPdfs', () => {
  function smtp(ok = true) {
    const sent: Array<{ subject: string; text: string }> = [];
    const client: SmtpClient = {
      send: (m) => {
        sent.push({ subject: m.subject, text: m.text });
        return Promise.resolve(ok ? { ok: true } : { ok: false, detail: 'refused' });
      },
    };
    return { sent, client };
  }
  const nowMs = Date.parse(NOW);
  const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();

  it('reports signed lessons unfiled after 24 hours, once each', async () => {
    const f = fakePostgrest({
      lesson_signoff: [
        lesson(EARLY, '17:30', { signed_at: hoursAgo(25) }),
        lesson(LATE, '19:30', { signed_at: hoursAgo(23) }), // not yet overdue
      ],
    });
    const mail = smtp();

    expect(
      await reportMissingPdfs(f.db, mail.client, { to: 'admin@example.test' }, K_BUSINESS, nowMs),
    ).toBe(1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.subject).toBe('Signed lessons with no PDF in Drive: 1');
    expect(mail.sent[0]?.text).toContain('Jotform submission 9001');
    expect(mail.sent[0]?.text).not.toContain('9002');

    // Next hour: already reported, nothing sent.
    expect(
      await reportMissingPdfs(f.db, mail.client, { to: 'admin@example.test' }, K_BUSINESS, nowMs),
    ).toBe(0);
    expect(mail.sent).toHaveLength(1);
  });

  it('a failed send throws and records nothing, so the next hour tries again', async () => {
    const f = fakePostgrest({
      lesson_signoff: [lesson(EARLY, '17:30', { signed_at: hoursAgo(30) })],
    });
    await expect(
      reportMissingPdfs(f.db, smtp(false).client, { to: 'a@example.test' }, K_BUSINESS, nowMs),
    ).rejects.toThrow('missing-PDF alert not sent: refused');
    expect(f.tables.lesson_signoff?.[0]?.pdf_missing_reported_at).toBeNull();
  });

  it('a filed lesson is never reported', async () => {
    const f = fakePostgrest({
      lesson_signoff: [lesson(EARLY, '17:30', { signed_at: hoursAgo(30), filed_at: NOW })],
    });
    const mail = smtp();
    expect(
      await reportMissingPdfs(f.db, mail.client, { to: 'a@example.test' }, K_BUSINESS, nowMs),
    ).toBe(0);
    expect(mail.sent).toEqual([]);
  });
});

describe('missingSignoffFileSettings', () => {
  it('names every unset Google setting after phase 1 ones', () => {
    const signoff = {
      to: 'a@example.test',
      startDate: '2026-11-24',
      formHost: 'form.example.test',
      formId: '42',
      classes: ['Music For Everyone'],
      drive: {
        oauthHost: null,
        apiHost: null,
        clientId: null,
        clientSecret: null,
        refreshToken: null,
        inboxFolderId: null,
        rootFolderId: null,
        sheetsApiHost: null,
      },
    };
    expect(
      missingSignoffFileSettings({ signoff: signoff as never, smtp: { host: 'smtp' } as never }),
    ).toEqual([
      'GOOGLE_OAUTH_HOST',
      'GOOGLE_DRIVE_API_HOST',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_REFRESH_TOKEN',
      'GOOGLE_DRIVE_INBOX_FOLDER_ID',
      'GOOGLE_DRIVE_ROOT_FOLDER_ID',
    ]);
  });
});
