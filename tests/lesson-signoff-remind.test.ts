import { describe, expect, it } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import {
  missingSignoffRemindSettings,
  monthReportLinkEmail,
  processReminder,
  readMonth,
  reminderSchedule,
  remindersDueNow,
  reportMonthsDue,
  sendDueMonthReports,
  sheetMonths,
  SKIP_TEXT,
  wallClockMs,
} from '../src/sync/lesson-signoff-remind.js';
import { noLongerAttended } from '../src/sync/lesson-signoff.js';
import { fakePostgrest, type Row } from './helpers/fake-postgrest.js';

const K_BUSINESS = '111111';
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
const ID = 'cccccccc-0000-4000-8000-000000000001';

/** Studio wall clock (encoded as UTC epoch), for readable expectations. */
const wall = (m: number, d: number, h: number, min = 0) => Date.UTC(2026, m - 1, d, h, min);

function sentLesson(over: Partial<Row> = {}): Row {
  return {
    id: ID,
    k_business: K_BUSINESS,
    k_visit: '700000001',
    uid: 'stu',
    status: 'sent',
    // 10:00 in New York (EST, UTC-5, in November).
    sent_at: '2026-11-01T15:00:00+00:00',
    reminder_count: 0,
    dtl_start_local: '2026-11-01T09:00:00',
    student_name: 'Test Student',
    teacher_name: 'Test Teacher',
    course_code: 'MUSIC FOR EVERYONE - 60 MINUTES',
    fi_title: 'ISS',
    skip_reason: null,
    ...over,
  };
}

function fakeSmtp(ok = true) {
  const sent: MailEnvelope[] = [];
  const smtp: SmtpClient = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve(ok ? { ok: true } : { ok: false, detail: 'ECONNREFUSED' });
    },
  };
  return { smtp, sent };
}

describe('the studio wall clock', () => {
  it('converts an instant to New York time', () => {
    expect(wallClockMs(Date.parse('2026-11-24T22:30:00Z'), TZ)).toBe(wall(11, 24, 17, 30));
  });

  // 03:00 UTC on 1 Dec is still 30 Nov in the studio: month end is the studio's.
  it('keeps the studio month across the UTC midnight', () => {
    expect(wallClockMs(Date.parse('2026-12-01T03:00:00Z'), TZ)).toBe(wall(11, 30, 22));
  });
});

describe('reminderSchedule', () => {
  it('+3 days, +7 days, then 09:00 three days before month end', () => {
    expect(reminderSchedule(wall(11, 1, 10), 2026, 11)).toEqual([
      wall(11, 4, 10),
      wall(11, 8, 10),
      wall(11, 27, 9),
    ]);
  });

  // Emailed on the 25th: "3 days before month end" would fall the next morning
  // and "+3 days" a day after - two reminders inside two days. The close one goes.
  it('drops a step that would come within two days of the previous one', () => {
    expect(reminderSchedule(wall(11, 25, 10), 2026, 11)).toEqual([
      wall(11, 28, 10),
      wall(12, 2, 10),
    ]);
  });

  it('handles December into January', () => {
    expect(reminderSchedule(wall(12, 1, 10), 2026, 12)).toEqual([
      wall(12, 4, 10),
      wall(12, 8, 10),
      wall(12, 28, 9),
    ]);
  });
});

describe('remindersDueNow', () => {
  it('returns only lessons with a step due and not yet sent', async () => {
    const f = fakePostgrest({
      lesson_signoff: [
        sentLesson(),
        sentLesson({ id: 'due-but-sent', reminder_count: 1 }),
        sentLesson({ id: 'signed', status: 'signed' }),
        sentLesson({ id: 'too-new', sent_at: '2026-11-03T15:00:00+00:00' }),
      ],
    });
    // 4 Nov, 11:00 New York: the +3 day step of a 1 Nov email is due.
    const ids = await remindersDueNow(f.db, K_BUSINESS, TZ, Date.parse('2026-11-04T16:00:00Z'));
    expect(ids).toEqual([ID]);
  });
});

describe('processReminder', () => {
  const at = (iso: string) => Date.parse(iso);

  it('re-sends the SAME link (same lessonId) and counts the step', async () => {
    const f = fakePostgrest({ lesson_signoff: [sentLesson()], jotform_submission: [] });
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'sent', step: 1 });
    expect(sent).toHaveLength(1);
    // A reminder follows the form: to the parent, never to SIGNOFF_TO (task 042).
    expect(sent[0]?.to).toBe('parent@example.test');
    expect(sent[0]?.subject).toMatch(/^Reminder 1 of 3: Please confirm Test Student's lesson/);
    expect(sent[0]?.text).toContain(`&lessonId=${ID}`);
    const update = f.writes.find((w) => w.op === 'update');
    expect(update?.query).toBe(`id=eq.${ID}&status=eq.sent&reminder_count=eq.0`);
    expect(update?.rows[0]).toMatchObject({ reminder_count: 1 });
  });

  // The sync was down for a week: one reminder, not a burst of three.
  it('sends overdue steps as ONE reminder and counts them all', async () => {
    const f = fakePostgrest({ lesson_signoff: [sentLesson()], jotform_submission: [] });
    const { smtp, sent } = fakeSmtp();
    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-09T16:00:00Z'));
    expect(r).toEqual({ kind: 'sent', step: 2 });
    expect(sent).toHaveLength(1);
    expect(f.tables.lesson_signoff?.[0]).toMatchObject({ reminder_count: 2 });
  });

  it('sends nothing for a step already sent', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ reminder_count: 1 })],
      jotform_submission: [],
    });
    const { smtp, sent } = fakeSmtp();
    expect(await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).toEqual({
      kind: 'not-needed',
    });
    expect(sent).toEqual([]);
  });

  it('stops once signed', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ status: 'signed' })],
      jotform_submission: [],
    });
    const { smtp, sent } = fakeSmtp();
    expect((await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-09T16:00:00Z'))).kind).toBe(
      'not-needed',
    );
    expect(sent).toEqual([]);
  });

  // The check and the reminder run in the same hourly wave. A submission naming
  // this lesson that is not checked yet may be the signature: do not remind.
  it('waits while a submission for this lesson is unchecked', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson()],
      jotform_submission: [{ submission_id: '9001', lesson_id_received: ID, outcome: null }],
    });
    const { smtp, sent } = fakeSmtp();
    expect((await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).kind).toBe(
      'wait-for-check',
    );
    expect(sent).toEqual([]);
  });

  it('a failed send records nothing, so it is retried', async () => {
    const f = fakePostgrest({ lesson_signoff: [sentLesson()], jotform_submission: [] });
    const { smtp } = fakeSmtp(false);
    expect((await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).kind).toBe(
      'send-failed',
    );
    expect(f.writes.filter((w) => w.op === 'update')).toEqual([]);
  });
});

describe('reportMonthsDue', () => {
  it('nothing before 09:00 on the day before month end', () => {
    expect(reportMonthsDue(wall(11, 29, 8, 59), '2026-11-24')).toEqual([]);
  });
  it('the current month from 09:00 the day before its last day', () => {
    expect(reportMonthsDue(wall(11, 29, 9), '2026-11-24')).toEqual(['2026-11-01']);
  });
  it('the previous month stays due, so a missed list still goes out', () => {
    expect(reportMonthsDue(wall(12, 3, 10), '2026-11-24')).toEqual(['2026-11-01']);
    expect(reportMonthsDue(Date.UTC(2027, 0, 5, 10), '2026-11-24')).toEqual(['2026-12-01']);
  });
  it('never a month before the start date', () => {
    expect(reportMonthsDue(wall(11, 5, 10), '2026-11-24')).toEqual([]);
  });
});

describe('sendDueMonthReports', () => {
  // 29 Nov, 10:00 New York: November's list is due.
  const NOW = Date.parse('2026-11-29T15:00:00Z');
  const lessons = () => [
    sentLesson({ dtl_start_local: '2026-11-24T17:30:00' }),
    sentLesson({ id: 'signed-one', status: 'signed', dtl_start_local: '2026-11-25T17:30:00' }),
    sentLesson({
      id: 'skipped-one',
      status: 'skipped',
      skip_reason: 'no-fi',
      fi_title: null,
      dtl_start_local: '2026-11-26T17:30:00',
    }),
    sentLesson({ id: 'december', dtl_start_local: '2026-12-02T10:00:00' }),
  ];

  it('sends the month list once: unsigned with links, skipped with reasons', async () => {
    const f = fakePostgrest({
      lesson_signoff: lessons(),
      jotform_submission: [],
      lesson_signoff_report: [],
    });
    const { smtp, sent } = fakeSmtp();

    expect(await sendDueMonthReports(f.db, smtp, SIGNOFF, K_BUSINESS, NOW)).toEqual({
      sent: ['2026-11-01'],
      failed: [],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe('Unsigned lessons - November 2026: 1 unsigned, 1 not sent');
    expect(sent[0]?.text).toContain('Tuesday, November 24, 2026, 5:30 PM - Test Student');
    expect(sent[0]?.text).toContain(`&lessonId=${ID}`);
    expect(sent[0]?.text).toContain('no FI group in WellnessLiving');
    expect(sent[0]?.text).not.toContain('December');
    expect(f.tables.lesson_signoff_report?.[0]).toMatchObject({
      month: '2026-11-01',
      unsigned_count: 1,
      skipped_count: 1,
    });

    // Next hour: already recorded, nothing sent.
    await sendDueMonthReports(f.db, smtp, SIGNOFF, K_BUSINESS, NOW + 3_600_000);
    expect(sent).toHaveLength(1);
  });

  it('a failed send is not recorded, so next hour tries again', async () => {
    const f = fakePostgrest({
      lesson_signoff: lessons(),
      jotform_submission: [],
      lesson_signoff_report: [],
    });
    const { smtp } = fakeSmtp(false);
    expect(await sendDueMonthReports(f.db, smtp, SIGNOFF, K_BUSINESS, NOW)).toEqual({
      sent: [],
      failed: ['2026-11-01'],
    });
    expect(f.tables.lesson_signoff_report).toEqual([]);
  });

  // Task 040: with the month's sheet tab, the email is counts and the link only.
  it('with a sheet link: a short email - counts and the link, no lesson list', async () => {
    const f = fakePostgrest({
      lesson_signoff: lessons(),
      jotform_submission: [],
      lesson_signoff_report: [],
    });
    const { smtp, sent } = fakeSmtp();
    const LINK = 'https://sheets.example.test/d/abc/edit#gid=7';
    await sendDueMonthReports(f.db, smtp, SIGNOFF, K_BUSINESS, NOW, (m) =>
      m === '2026-11-01' ? LINK : null,
    );
    expect(sent[0]?.subject).toBe('Unsigned lessons - November 2026: 1 unsigned, 1 not sent');
    expect(sent[0]?.text).toContain(LINK);
    expect(sent[0]?.text).toContain('Signed: 1');
    expect(sent[0]?.text).toContain('Still unsigned: 1');
    expect(sent[0]?.text).toContain('Not sent - fix in WellnessLiving: 1');
    // The detail lives in the sheet now.
    expect(sent[0]?.text).not.toContain('Test Student');
    expect(sent[0]?.text).not.toContain('lessonId=');
    expect(f.tables.lesson_signoff_report?.[0]).toMatchObject({
      unsigned_count: 1,
      skipped_count: 1,
    });
  });
});

describe('sheetMonths', () => {
  it('the current month and the one before, never before the start month', () => {
    expect(sheetMonths(wall(12, 3, 10), '2026-11-24')).toEqual(['2026-11-01', '2026-12-01']);
    expect(sheetMonths(wall(11, 29, 10), '2026-11-24')).toEqual(['2026-11-01']);
    expect(sheetMonths(Date.UTC(2027, 0, 5, 10), '2026-11-24')).toEqual([
      '2026-12-01',
      '2027-01-01',
    ]);
  });
});

describe('missingSignoffRemindSettings', () => {
  // Reminding without detection would remind for lessons already signed.
  it('needs the Jotform API settings as well as phase 1 ones', () => {
    expect(
      missingSignoffRemindSettings({
        signoff: { ...SIGNOFF, apiKey: null },
        smtp: { host: 'smtp.example.test' } as never,
      }),
    ).toEqual(['JOTFORM_API_KEY']);
  });
});

/**
 * 1 Dec 2026: WL's status went back from Attended after the form was emailed.
 * Reminders stop; the month report shows it; nothing is undone.
 */
describe('a lesson WellnessLiving no longer marks attended', () => {
  const at = (iso: string) => Date.parse(iso);
  const attendance = (k_visit: string, id_visit: string): Row => ({ k_visit, id_visit });

  it('gets no reminder, and its reminder count is left as it was', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson()],
      jotform_submission: [],
      attendance: [attendance('700000001', '1')],
    });
    const { smtp, sent } = fakeSmtp();
    expect(await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).toEqual({
      kind: 'not-attended',
    });
    expect(sent).toEqual([]);
    expect(f.writes.filter((w) => w.op === 'update')).toEqual([]);
  });

  it('is reminded as usual while WL still says attended', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson()],
      jotform_submission: [],
      attendance: [attendance('700000001', '3')],
    });
    const { smtp, sent } = fakeSmtp();
    expect((await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).kind).toBe(
      'sent',
    );
    expect(sent).toHaveLength(1);
  });

  // A reschedule can leave two rows on one k_visit: any attended one counts.
  it('counts as attended if any of its rows says attended', async () => {
    const f = fakePostgrest({ attendance: [attendance('7', '1'), attendance('7', '3')] });
    expect([...(await noLongerAttended(f.db, ['7']))]).toEqual([]);
  });

  // Absence is not evidence: a lesson not stored is never flagged.
  it('a lesson with no attendance row is not flagged', async () => {
    const f = fakePostgrest({ attendance: [] });
    expect([...(await noLongerAttended(f.db, ['7']))]).toEqual([]);
  });

  it('readMonth flags sent and signed lessons only, and the month email lists them apart', async () => {
    const f = fakePostgrest({
      lesson_signoff: [
        sentLesson({ id: 'sent-ok', k_visit: '1', dtl_start_local: '2026-11-24T17:30:00' }),
        sentLesson({ id: 'sent-gone', k_visit: '2', dtl_start_local: '2026-11-25T17:30:00' }),
        sentLesson({
          id: 'signed-gone',
          k_visit: '3',
          status: 'signed',
          dtl_start_local: '2026-11-26T17:30:00',
        }),
        sentLesson({
          id: 'skipped-gone',
          k_visit: '4',
          status: 'skipped',
          skip_reason: 'no-fi',
          dtl_start_local: '2026-11-27T17:30:00',
        }),
      ],
      attendance: [
        attendance('1', '3'),
        attendance('2', '6'),
        attendance('3', '1'),
        attendance('4', '6'),
      ],
      jotform_submission: [],
      lesson_signoff_report: [],
    });
    const { lessons } = await readMonth(f.db, K_BUSINESS, '2026-11-01');
    expect(lessons.map((l) => [l.id, l.no_longer_attended === true])).toEqual([
      ['sent-ok', false],
      ['sent-gone', true],
      ['signed-gone', true],
      ['skipped-gone', false],
    ]);

    const { smtp, sent } = fakeSmtp();
    await sendDueMonthReports(f.db, smtp, SIGNOFF, K_BUSINESS, Date.parse('2026-11-29T15:00:00Z'));
    // The un-attended sent lesson is not "still unsigned": nobody should sign it.
    expect(sent[0]?.subject).toBe('Unsigned lessons - November 2026: 1 unsigned, 1 not sent');
    expect(sent[0]?.text).toContain(
      'Form sent, but no longer attended in WellnessLiving - check (2):',
    );
    expect(sent[0]?.text).toContain('Wednesday, November 25, 2026, 5:30 PM - Test Student');
    expect(sent[0]?.text).toContain('not signed, reminders stopped');
    expect(f.tables.lesson_signoff_report?.[0]).toMatchObject({ unsigned_count: 1 });

    // The short email (with the sheet link) counts them too.
    const short = monthReportLinkEmail('2026-11-01', lessons, [], 'https://sheet.example.test');
    expect(short.unsigned).toBe(1);
    expect(short.text).toContain('Form sent, but no longer attended in WellnessLiving - check: 2');
  });
});

// ---------------------------------------------------------------------------
// Task 042 - a reminder chases the parent, and stops when there is nobody to chase
// ---------------------------------------------------------------------------

describe('a lesson with no parent to remind', () => {
  const at = (iso: string) => Date.parse(iso);

  const withMapping = (rows: Row[]) =>
    fakePostgrest({
      lesson_signoff: [sentLesson()],
      jotform_submission: [],
      person: [{ uid: 'par', email: 'parent@example.test' }],
      student_parent: rows,
    });

  it('sends nothing when the parent mapping has been removed', async () => {
    const f = withMapping([]);
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'no-parent' });
    expect(sent).toHaveLength(0);
  });

  // The count is KEPT, exactly as it is for a lesson WL no longer marks
  // attended. Zeroing it would restart the ladder when the mapping comes back
  // and send reminder 1 of 3 for a lesson already chased twice.
  it('keeps the reminder count, so the ladder resumes rather than restarts', async () => {
    const f = withMapping([]);
    const { smtp } = fakeSmtp();

    await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(f.tables.lesson_signoff?.[0]).toMatchObject({ reminder_count: 0 });
    expect(f.writes.filter((w) => w.op === 'update')).toHaveLength(0);
  });

  it('reminds as usual once a parent is mapped', async () => {
    const f = withMapping([{ uid: 'stu', parent_uid: 'par', relationship_type: 'parent' }]);
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'sent', step: 1 });
    expect(sent[0]?.to).toBe('parent@example.test');
  });

  // A mapping corrected after the first email must take effect on the NEXT
  // reminder - the address is re-read every time rather than remembered from
  // the send, which is what makes a wrong mapping fixable.
  it('follows a corrected mapping rather than repeating the first address', async () => {
    const f = withMapping([{ uid: 'stu', parent_uid: 'par2', relationship_type: 'guardian' }]);
    f.tables.person?.push({ uid: 'par2', email: 'corrected@example.test' });
    const { smtp, sent } = fakeSmtp();

    await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(sent[0]?.to).toBe('corrected@example.test');
  });

  it('stops chasing when the mapping is changed to someone who may not sign', async () => {
    const f = withMapping([{ uid: 'stu', parent_uid: 'par', relationship_type: 'child' }]);
    const { smtp, sent } = fakeSmtp();

    expect(await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'))).toEqual({
      kind: 'no-parent',
    });
    expect(sent).toHaveLength(0);
  });

  it('explains the hold in the month-end report', () => {
    expect(SKIP_TEXT['no-parent']).toContain('no parent mapped');
  });
});
