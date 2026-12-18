import { describe, expect, it } from 'vitest';
import type { AppConfig, SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import type { ReportLesson } from '../src/sync/lesson-signoff-remind.js';
import {
  isAwaitingApproval,
  missingSignoffRemindSettings,
  monthReportEmail,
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
import { runLessonSignoffRemindPass } from '../src/sync/pass.js';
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
  allowTestRecipient: false,
  pauseReminders: false,
  digestTo: null,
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
    sent_to: null,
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

describe('SIGNOFF_PAUSE_REMINDERS - no reminder to anybody (10 Dec 2026)', () => {
  const at = (iso: string) => Date.parse(iso);
  const PAUSED: SignoffConfig = { ...SIGNOFF, pauseReminders: true };

  // The fixture is a lesson that IS due - the first assertion in this file
  // proves the same row and the same instant send a reminder with the flag off.
  // Pausing a row that was never going to be emailed would prove nothing.
  it('sends nothing for a lesson that is otherwise due', async () => {
    const f = fakePostgrest({ lesson_signoff: [sentLesson()], jotform_submission: [] });
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, PAUSED, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'paused' });
    expect(sent).toEqual([]);
  });

  // IT PAUSES, IT DOES NOT CANCEL. Were the count advanced - or the row touched
  // at all - turning the flag off would resume a ladder whose missed steps had
  // been silently spent, and the parent would never be chased for them.
  it('leaves the row alone, so the step is still due when the flag goes off', async () => {
    const f = fakePostgrest({ lesson_signoff: [sentLesson()], jotform_submission: [] });
    const { smtp } = fakeSmtp();

    await processReminder(f.db, smtp, PAUSED, ID, at('2026-11-04T16:00:00Z'));

    expect(f.writes).toEqual([]);
    expect(f.tables.lesson_signoff?.[0]).toMatchObject({ reminder_count: 0 });

    const after = fakeSmtp();
    const r = await processReminder(f.db, after.smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));
    expect(r).toEqual({ kind: 'sent', step: 1 });
    expect(after.sent).toHaveLength(1);
  });

  // The override exists so a tester receives the form instead of the family.
  // It is still a reminder, and the flag means NO reminder - including the ones
  // that would have been harmless. A flag with an exception is a flag nobody
  // can rely on to have stopped everything.
  // THE PASS REFUSES FIRST, and that is a guarantee of its own: the operator is
  // told the flag is why nothing went out. A pass that reported success while
  // sending nothing reads, in queue-status, exactly like a pass with no reminder
  // due - and the two must be told apart, or a flag set in one month is still
  // quietly holding every reminder in the next.
  //
  // DEPS ARE EMPTY ON PURPOSE. Without the guard the pass builds an SMTP client
  // and reaches for a database that is not there, so deleting it does not weaken
  // this test - it breaks it loudly.
  it('is refused by the pass before any client or queue exists', async () => {
    const config = {
      env: 'dev',
      wl: { kBusiness: K_BUSINESS },
      smtp: { host: 'smtp.example.test' },
      signoff: { ...SIGNOFF, pauseReminders: true },
    } as unknown as AppConfig;

    const summary = await runLessonSignoffRemindPass(config, {});

    expect(summary.state).toBe('skipped');
    expect(summary.error).toContain('SIGNOFF_PAUSE_REMINDERS');
    expect(summary).toMatchObject({ claimed: 0, done: 0, dead: 0, itemsRemaining: 0 });
  });

  it('stops a reminder addressed to a chosen test address too', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ sent_to: 'tester@example.test' })],
      jotform_submission: [],
    });
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, PAUSED, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'paused' });
    expect(sent).toEqual([]);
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
      sent_to: null,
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
    const short = monthReportLinkEmail(
      SIGNOFF,
      '2026-11-01',
      lessons,
      [],
      'https://sheet.example.test',
    );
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

// ---------------------------------------------------------------------------
// Task 044, subtask 184 - a backlog behind the gate must be VISIBLE in the
// month-end report, not merely absent from it. The acceptance criterion:
// "awaiting lessons are countable in the month-end report ... so a backlog
// cannot build up unseen."
// ---------------------------------------------------------------------------

/** The gate ON. Everything else is SIGNOFF, which is the gate off (task 042). */
const GATED: SignoffConfig = { ...SIGNOFF, requireApproval: true };

function reportLesson(over: Partial<ReportLesson> = {}): ReportLesson {
  return {
    id: ID,
    k_visit: '700000001',
    uid: 'stu',
    status: 'pending',
    sent_at: null,
    reminder_count: 0,
    dtl_start_local: '2026-11-24T17:30:00',
    student_name: 'Held Student',
    teacher_name: 'Test Teacher',
    course_code: 'MUSIC FOR EVERYONE - 60 MINUTES',
    fi_title: 'ISS',
    sent_to: null,
    skip_reason: null,
    approved_at: null,
    signed_at: null,
    drive_file_id: null,
    drive_folder_id: null,
    ...over,
  };
}

describe('isAwaitingApproval - what "held" means, and what it does not', () => {
  it('is a pending, unapproved lesson, and only while the gate is on', () => {
    const held = reportLesson();
    expect(isAwaitingApproval(held, true)).toBe(true);
    // THE FLAG IS NOT DERIVABLE FROM THE ROW. With approval off this very row
    // is a send that failed and is retried hourly - calling it "awaiting
    // approval" would send the studio to press a button on a screen that is
    // holding nothing.
    expect(isAwaitingApproval(held, false)).toBe(false);
  });

  it('stops being held the moment it is approved, and is never held once WL un-attends it', () => {
    expect(
      isAwaitingApproval(reportLesson({ approved_at: '2026-11-25T12:00:00+00:00' }), true),
    ).toBe(false);
    expect(isAwaitingApproval(reportLesson({ no_longer_attended: true }), true)).toBe(false);
    // A sent or signed lesson was released long ago.
    expect(isAwaitingApproval(reportLesson({ status: 'sent' }), true)).toBe(false);
    expect(isAwaitingApproval(reportLesson({ status: 'signed' }), true)).toBe(false);
  });
});

describe('the month-end report with the gate on', () => {
  const lessons = (): ReportLesson[] => [
    reportLesson({ id: 'held-1' }),
    reportLesson({ id: 'held-2', k_visit: '2', dtl_start_local: '2026-11-25T10:00:00' }),
    reportLesson({
      id: 'released',
      k_visit: '3',
      status: 'sent',
      sent_at: '2026-11-25T15:00:00+00:00',
      student_name: 'Released Student',
    }),
    reportLesson({
      id: 'done',
      k_visit: '4',
      status: 'signed',
      signed_at: '2026-11-26T14:00:00+00:00',
    }),
  ];

  it('counts held lessons on their own line and NOT as still unsigned', () => {
    const mail = monthReportLinkEmail(GATED, '2026-11-01', lessons(), [], 'https://sheet.test');
    expect(mail.awaiting).toBe(2);
    // The released, unsigned one - and only that one.
    expect(mail.unsigned).toBe(1);
    expect(mail.text).toContain('Awaiting your approval - nothing sent yet: 2');
    expect(mail.text).toContain('Still unsigned: 1');
  });

  it('names the approval backlog first in the subject - it is the figure to act on today', () => {
    const mail = monthReportLinkEmail(GATED, '2026-11-01', lessons(), [], 'https://sheet.test');
    expect(mail.subject).toBe('Lesson sign-offs - November 2026: 2 awaiting approval, 1 unsigned');
  });

  // THE ZERO CASE IS THE POINT OF THE LINE. With approval on every lesson, a
  // backlog is otherwise absent from the email rather than visibly piling up,
  // so "0" is the sentence that says the queue is clear.
  it('shows the line at zero, and then leaves the subject as it was', () => {
    const cleared = lessons().map((l) =>
      l.status === 'pending'
        ? { ...l, approved_at: '2026-11-25T12:00:00+00:00', status: 'sent' as const }
        : l,
    );
    const mail = monthReportLinkEmail(GATED, '2026-11-01', cleared, [], 'https://sheet.test');
    expect(mail.awaiting).toBe(0);
    expect(mail.text).toContain('Awaiting your approval - nothing sent yet: 0');
    expect(mail.subject).toBe('Unsigned lessons - November 2026: 3 unsigned, 0 not sent');
  });

  // The other half of the 044 criterion: flag off = exactly task 042.
  it('says nothing about approval with the gate off, and reads held rows as unsigned', () => {
    const mail = monthReportLinkEmail(SIGNOFF, '2026-11-01', lessons(), [], 'https://sheet.test');
    expect(mail.awaiting).toBe(0);
    expect(mail.unsigned).toBe(3);
    expect(mail.text).not.toContain('Awaiting');
    expect(mail.text).not.toContain('approval');
  });

  it('lists the held lessons, and where to release them, in the full email', () => {
    const mail = monthReportEmail(GATED, '2026-11-01', lessons(), []);
    expect(mail.text).toContain('Awaiting your approval - nothing sent yet (2):');
    expect(mail.text).toContain('Tuesday, November 24, 2026, 5:30 PM - Held Student');
    expect(mail.text).toContain('Release them in the portal: Admin → Approvals.');
    // And the held rows are not also under the heading that asks the studio to
    // chase a parent who has never been written to.
    const unsignedSection = mail.text.slice(mail.text.indexOf('Still unsigned'));
    expect(unsignedSection).not.toContain('Held Student');
    expect(unsignedSection).toContain('Released Student');
  });

  it('says "none" rather than leaving an empty heading when the queue is clear', () => {
    const mail = monthReportEmail(GATED, '2026-11-01', [], []);
    expect(mail.text).toContain('Awaiting your approval - nothing sent yet (0):');
    expect(mail.text).toContain('- none');
  });
});

describe('sendDueMonthReports with the gate on', () => {
  const attendance = (k_visit: string, id_visit: string): Row => ({ k_visit, id_visit });

  it('reports the backlog, and records only the released lessons as unsigned', async () => {
    const f = fakePostgrest({
      lesson_signoff: [
        sentLesson({
          id: 'held',
          k_visit: '1',
          status: 'pending',
          sent_at: null,
          approved_at: null,
        }),
        sentLesson({
          id: 'out',
          k_visit: '2',
          dtl_start_local: '2026-11-25T09:00:00',
          approved_at: '2026-11-25T12:00:00+00:00',
        }),
      ],
      attendance: [attendance('1', '3'), attendance('2', '3')],
      jotform_submission: [],
      lesson_signoff_report: [],
    });

    const { smtp, sent } = fakeSmtp();
    await sendDueMonthReports(f.db, smtp, GATED, K_BUSINESS, Date.parse('2026-11-29T15:00:00Z'));

    expect(sent[0]?.subject).toBe(
      'Lesson sign-offs - November 2026: 1 awaiting approval, 1 unsigned',
    );
    // The stored figure is what the email said: a held lesson is not an
    // unsigned one, so the month's history does not blame the studio for a
    // signature nobody was ever asked for.
    expect(f.tables.lesson_signoff_report?.[0]).toMatchObject({ unsigned_count: 1 });
  });
});

// ---------------------------------------------------------------------------
// Task 045: a reminder follows the form, not the mapping, when they differ
// ---------------------------------------------------------------------------

describe('processReminder - a lesson sent to a chosen address (task 045)', () => {
  const at = (iso: string) => Date.parse(iso);

  it('reminds the address that received the form, not the mapped parent', async () => {
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ sent_to: 'tester@example.test' })],
      jotform_submission: [],
    });
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'sent', step: 1 });
    // Without this, the form goes to the tester and the chase goes to the real
    // parent - who would be asked to sign something they never received.
    expect(sent[0]?.to).toBe('tester@example.test');
  });

  it('does not consult the mapping at all for an overridden lesson', async () => {
    // `student_parent` seeded but EMPTY: signoff_parent_recipient answers null,
    // so anything that resolved the mapping here would return 'no-parent'.
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ sent_to: 'tester@example.test' })],
      jotform_submission: [],
      student_parent: [],
    });
    const { smtp, sent } = fakeSmtp();

    const r = await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(r).toEqual({ kind: 'sent', step: 1 });
    expect(sent[0]?.to).toBe('tester@example.test');
  });

  it('still re-resolves the mapping when sent_to is null', async () => {
    // The behaviour task 042 relies on, unchanged: null means "ask the mapping",
    // so an admin who corrects a wrong address still redirects the reminders.
    const f = fakePostgrest({
      lesson_signoff: [sentLesson({ sent_to: null })],
      jotform_submission: [],
      student_parent: [
        { uid: 'stu', parent_uid: 'par', relationship_type: 'parent', can_sign: true },
      ],
      person: [{ uid: 'par', email: 'corrected@example.test' }],
    });
    const { smtp, sent } = fakeSmtp();

    await processReminder(f.db, smtp, SIGNOFF, ID, at('2026-11-04T16:00:00Z'));

    expect(sent[0]?.to).toBe('corrected@example.test');
  });
});
