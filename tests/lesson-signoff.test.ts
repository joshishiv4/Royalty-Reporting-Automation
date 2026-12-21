import { describe, expect, it, vi } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import type { SupabaseClient } from '../src/supabase/client.js';
import {
  buildPrefillUrl,
  chooseFi,
  currentVisit,
  currentVisits,
  chooseRecipient,
  classFamily,
  courseCode,
  formatLessonDate,
  formatLessonTime,
  isSignoffClass,
  lessonSignoffCandidates,
  localDate,
  missingSignoffSettings,
  processLessonSignoff,
  signoffEmail,
  splitStudentName,
  type ParentMapping,
} from '../src/sync/lesson-signoff.js';

const K_BUSINESS = '111111';
const CLASSES = [
  'Music For Everyone',
  'DJ For Everyone',
  'Music Production For Everyone',
  'Media For Everyone',
  'Podcasting For Everyone',
  'A Joyful Noise',
  'Video Production For Everyone',
];
const SIGNOFF: SignoffConfig = {
  to: 'admin@example.test',
  startDate: '2026-11-24',
  classes: CLASSES,
  eligibleGroup: 'SDC Clients',
  formHost: 'form.example.test',
  formId: '42',
  apiHost: 'api.example.test',
  apiKey: 'test-jotform-key',
  timeZone: 'America/New_York',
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

describe('the form fields, in the studio sample format', () => {
  it('Course Code: upper case, " | " as " - " - exactly the signed sample', () => {
    expect(courseCode('Music For Everyone | Live Performance Instruction | 60 Minutes')).toBe(
      'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES',
    );
    expect(courseCode('Music For Everyone | 45 Minutes')).toBe('MUSIC FOR EVERYONE - 45 MINUTES');
  });

  it('Date: "Friday, October 30, 2026" from the LOCAL start, never shifted by a timezone', () => {
    expect(formatLessonDate('2026-10-30T21:30:00')).toBe('Friday, October 30, 2026');
    // 23:30 local is still the 30th: a UTC conversion would move it to the 31st.
    expect(formatLessonDate('2026-10-30 23:30:00')).toBe('Friday, October 30, 2026');
    expect(formatLessonDate('not a date')).toBeNull();
  });

  it('Time: 12-hour clock, noon and midnight handled', () => {
    expect(formatLessonTime('2026-10-30T17:30:00')).toBe('5:30 PM');
    expect(formatLessonTime('2026-10-30T12:00:00')).toBe('12:00 PM');
    expect(formatLessonTime('2026-10-30T00:05:00')).toBe('12:05 AM');
  });

  it('localDate reads the calendar date of a local timestamp', () => {
    expect(localDate('2026-11-24T09:00:00')).toBe('2026-11-24');
  });
});

describe('which classes get a sign-off', () => {
  it('matches on the part before the first "|", ignoring case', () => {
    expect(classFamily('DJ For Everyone | In-Home | 30 Minutes')).toBe('DJ For Everyone');
    expect(isSignoffClass('Music For Everyone | In-Home | 45 Minutes', CLASSES)).toBe(true);
    expect(isSignoffClass('music production for everyone | 30 Minutes', CLASSES)).toBe(true);
    // LPI is covered because every LPI title starts with Music or DJ For Everyone.
    expect(
      isSignoffClass('DJ For Everyone | Live Performance Instruction | 120 Minutes', CLASSES),
    ).toBe(true);
  });

  // Not on the reimbursement price sheet. "DJ Private" must not slip in on a
  // loose substring match against "DJ For Everyone".
  it('excludes Private and Group Institutional classes', () => {
    for (const title of [
      'DJ Private | Virtual | 60 Minutes',
      'Music Private | Live Performance Instruction | 120 Minutes',
      'Music Production Private | Virtual | 45 Minutes',
      'Music Group Institutional | 120 Minutes',
      'Rockband Group Class | 60 Minutes',
    ]) {
      expect(isSignoffClass(title, CLASSES), title).toBe(false);
    }
  });

  // Added 30 Nov 2026: every family on the studio's reimbursement price sheet.
  // WL spells two of them with a lower-case "for", which must still match.
  it('includes the four families added from the price sheet', () => {
    for (const title of [
      'Media For Everyone | 60 Minutes',
      'Podcasting For Everyone | 60 Minutes',
      'A Joyful Noise | 60 Minutes',
      'Video Production for Everyone | 30 minutes',
    ]) {
      expect(isSignoffClass(title, CLASSES), title).toBe(true);
    }
  });
});

describe('chooseFi', () => {
  const g = (k: string, title: string) => ({ k_member_group: k, title });

  it('is the one group other than the eligible group - Self Pay included', () => {
    expect(chooseFi([g('1', 'SDC Clients'), g('2', 'EEDA')], 'SDC Clients')).toEqual({
      fi: { k_member_group: '2', title: 'EEDA' },
    });
    expect(chooseFi([g('1', 'SDC Clients'), g('3', 'Self Pay')], 'sdc clients')).toEqual({
      fi: { k_member_group: '3', title: 'Self Pay' },
    });
  });

  it('skips with no FI, and never guesses between two', () => {
    expect(chooseFi([g('1', 'SDC Clients')], 'SDC Clients')).toEqual({ skip: 'no-fi' });
    expect(
      chooseFi([g('1', 'SDC Clients'), g('2', 'ISS'), g('3', 'Self Pay')], 'SDC Clients'),
    ).toEqual({ skip: 'multiple-fi' });
  });
});

describe('buildPrefillUrl', () => {
  const fields = {
    studentName: 'Test Student',
    lessonDate: 'Friday, October 30, 2026',
    teacherName: 'Test Teacher',
    courseCode: 'MUSIC FOR EVERYONE - 60 MINUTES',
    fiTitle: 'F.R.E.E. Services',
    lessonStartLocal: '2026-10-30 17:30:00',
    lessonId: '0b6f2a1e-7c3d-4e5f-9a8b-1c2d3e4f5a6b',
  };

  /** The link's query as name -> value, decoded, in order. */
  const query = (url: string): [string, string][] => [...new URL(url).searchParams.entries()];

  // The exact string, once: the parameter forms below are the ones verified by
  // opening prefilled links on the studio's form on 16 Dec 2026, and the
  // brackets are percent-encoded because an email client may not keep them raw.
  it('writes each field in the shape the studio form prefills from', () => {
    expect(buildPrefillUrl(SIGNOFF, fields)).toBe(
      'https://form.example.test/42?student%5Bfirst%5D=Test&student%5Blast%5D=Student' +
        '&date%5Bmonth%5D=10&date%5Bday%5D=30&date%5Byear%5D=2026' +
        '&teacherName=Test%20Teacher' +
        '&courseCode=MUSIC%20FOR%20EVERYONE%20-%2060%20MINUTES&fi=F.R.E.E.%20Services' +
        '&lessonTime%5BtimeInput%5D=05%3A30&lessonTime%5Bampm%5D=PM' +
        '&lessonId=0b6f2a1e-7c3d-4e5f-9a8b-1c2d3e4f5a6b',
    );
  });

  it('sends a dropdown value verbatim - case included, since the form matches it exactly', () => {
    const q = new Map(query(buildPrefillUrl(SIGNOFF, fields)));
    expect(q.get('fi')).toBe('F.R.E.E. Services');
    expect(q.get('courseCode')).toBe('MUSIC FOR EVERYONE - 60 MINUTES');
    expect(q.get('teacherName')).toBe('Test Teacher');
  });

  it('builds the date from the local start, zero-padded, never from the sentence', () => {
    const q = new Map(
      query(buildPrefillUrl(SIGNOFF, { ...fields, lessonStartLocal: '2027-01-05T09:05:00' })),
    );
    expect([q.get('date[month]'), q.get('date[day]'), q.get('date[year]')]).toEqual([
      '01',
      '05',
      '2027',
    ]);
  });

  it.each([
    ['2026-10-30 00:05:00', '12:05', 'AM'],
    ['2026-10-30 09:00:00', '09:00', 'AM'],
    ['2026-10-30 12:00:00', '12:00', 'PM'],
    ['2026-10-30 15:30:00', '03:30', 'PM'],
    ['2026-10-30 23:45:00', '11:45', 'PM'],
  ])('writes %s as %s %s on the 12-hour Time field', (start, time, ampm) => {
    const q = new Map(query(buildPrefillUrl(SIGNOFF, { ...fields, lessonStartLocal: start })));
    expect(q.get('lessonTime[timeInput]')).toBe(time);
    expect(q.get('lessonTime[ampm]')).toBe(ampm);
  });

  it('splits the name into the Full Name field: first word, then the rest', () => {
    const q = new Map(
      query(buildPrefillUrl(SIGNOFF, { ...fields, studentName: 'Ana  de la Cruz' })),
    );
    expect(q.get('student[first]')).toBe('Ana');
    expect(q.get('student[last]')).toBe('de la Cruz');
  });

  // Two lessons on one day can have identical visible fields; the hidden
  // lessonId is the only thing that tells their submissions apart.
  it('refuses to build a link without a lessonId', () => {
    expect(() => buildPrefillUrl(SIGNOFF, { ...fields, lessonId: '' })).toThrow(/lessonId/);
    expect(() => buildPrefillUrl(SIGNOFF, { ...fields, lessonId: '  ' })).toThrow(/lessonId/);
  });

  // A link with no date or time would reach the parent with those fields empty
  // and both required - a form they cannot submit.
  it('refuses to build a link without a readable lesson start', () => {
    expect(() => buildPrefillUrl(SIGNOFF, { ...fields, lessonStartLocal: 'not a date' })).toThrow(
      /lessonStartLocal/,
    );
  });

  it('refuses to build a link with no form configured', () => {
    expect(() => buildPrefillUrl({ formHost: null, formId: '42' }, fields)).toThrow();
  });

  // HRRAFEBAV-190: the dropdown prefill is case-sensitive, so the link carries
  // the FORM's option for each WL value - by alias, capitals or hyphen.
  it("names each dropdown value as the form's option", () => {
    const q = new Map(
      query(
        buildPrefillUrl(
          {
            ...SIGNOFF,
            formOptions: {
              teacherName: ['Rob Sewall'],
              courseCode: ['MUSIC FOR EVERYONE - IN HOME - 60 MINUTES'],
              fi: ['F.R.E.E. SERVICES'],
            },
            optionAliases: [['Robert Sewall', 'Rob Sewall']],
          },
          {
            ...fields,
            teacherName: 'Robert Sewall',
            courseCode: 'MUSIC FOR EVERYONE - IN-HOME - 60 MINUTES',
          },
        ),
      ),
    );
    expect(q.get('teacherName')).toBe('Rob Sewall');
    expect(q.get('courseCode')).toBe('MUSIC FOR EVERYONE - IN HOME - 60 MINUTES');
    expect(q.get('fi')).toBe('F.R.E.E. SERVICES');
  });

  it('sends the WL text when the form has no option for it - the senders hold such a lesson first', () => {
    const q = new Map(
      query(buildPrefillUrl({ ...SIGNOFF, formOptions: { fi: ['HALO'] } }, fields)),
    );
    expect(q.get('fi')).toBe('F.R.E.E. Services');
  });
});

describe('splitStudentName', () => {
  it('keeps a one-word name whole, in the first box', () => {
    expect(splitStudentName('Cher')).toEqual({ first: 'Cher', last: '' });
  });

  it('trims and collapses spacing', () => {
    expect(splitStudentName('  Test   Student ')).toEqual({ first: 'Test', last: 'Student' });
  });

  it('gives an empty name two empty boxes', () => {
    expect(splitStudentName('   ')).toEqual({ first: '', last: '' });
  });
});

describe('missingSignoffSettings', () => {
  it('names every unset setting, SMTP included', () => {
    const none: SignoffConfig = {
      to: null,
      startDate: null,
      classes: [],
      eligibleGroup: 'SDC Clients',
      formHost: null,
      formId: null,
      apiHost: null,
      apiKey: null,
      timeZone: 'America/New_York',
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
    expect(missingSignoffSettings({ signoff: none, smtp: { host: null } as never })).toEqual([
      'SIGNOFF_TO',
      'SIGNOFF_START_DATE',
      'JOTFORM_FORM_HOST',
      'JOTFORM_FORM_ID',
      'SIGNOFF_CLASSES',
      'SMTP_HOST',
    ]);
    expect(
      missingSignoffSettings({ signoff: SIGNOFF, smtp: { host: 'smtp.test' } as never }),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The database side, against a fake that answers by table and filter.
// ---------------------------------------------------------------------------

interface World {
  signoff: Array<{ k_visit: string; status: string }>;
  attendance: Array<{
    k_visit: string;
    uid: string;
    k_period: string;
    dt_start_utc: string;
    id_visit: string;
  }>;
  session: Array<{
    k_period: string;
    dt_start_utc: string;
    text_title: string;
    dtl_start_local: string;
  }>;
  staff: Array<{ k_staff: string; uid: string | null; is_substitute: boolean }>;
  person: Record<string, { first_name: string; last_name: string; k_staff?: string }>;
  groups: Array<{ k_member_group: string; title: string }>;
  members: Array<{ k_member_group: string; uid: string }>;
  /** What signoff_parent_recipient() answers, by student uid. */
  parents: Record<string, ParentMapping | null>;
}

function world(over: Partial<World> = {}): World {
  return {
    signoff: [],
    attendance: [
      {
        k_visit: 'v1',
        uid: 'stu',
        k_period: 'p1',
        dt_start_utc: '2026-11-24T22:30:00+00:00',
        id_visit: '3',
      },
    ],
    session: [
      {
        k_period: 'p1',
        dt_start_utc: '2026-11-24T22:30:00+00:00',
        text_title: 'Music For Everyone | Live Performance Instruction | 60 Minutes',
        dtl_start_local: '2026-11-24T17:30:00',
      },
    ],
    staff: [{ k_staff: 'ks1', uid: 'tch', is_substitute: false }],
    person: {
      stu: { first_name: 'Test', last_name: 'Student' },
      tch: { first_name: 'Test', last_name: 'Teacher', k_staff: 'ks1' },
    },
    groups: [
      { k_member_group: 'g-sdc', title: 'SDC Clients' },
      { k_member_group: 'g-fi', title: 'ISS' },
    ],
    members: [
      { k_member_group: 'g-sdc', uid: 'stu' },
      { k_member_group: 'g-fi', uid: 'stu' },
    ],
    // A mapped parent is the DEFAULT so that every pre-existing test goes on
    // exercising what it was written for. A test about the recipient overrides it.
    parents: {
      stu: {
        uid: 'stu',
        parent_uid: 'par',
        relationship_type: 'parent',
        parent_email: 'parent@example.test',
        parent_first_name: 'Ryan',
        can_sign: true,
      },
    },
    ...over,
  };
}

const eq = (q: string, col: string): string | undefined =>
  new RegExp(`(?:^|&)${col}=eq\\.([^&]*)`).exec(q)?.[1];

/** The UUID Postgres would generate for the sign-off row (gen_random_uuid()). */
const SIGNOFF_ID = '9d2b7c41-5e3a-4f60-8b1d-2c3e4f5a6b7c';

function fakeDb(w: World, opts: { returnId?: boolean } = {}) {
  const upserts: Array<Record<string, unknown>> = [];
  const updates: Array<{ patch: Record<string, unknown>; query: string }> = [];
  const read = (table: string, q: string): unknown[] => {
    switch (table) {
      case 'lesson_signoff': {
        const k = eq(q, 'k_visit');
        if (k !== undefined) return w.signoff.filter((s) => s.k_visit === k);
        return w.signoff.filter((s) => s.status === 'sent' || s.status === 'signed');
      }
      case 'attendance': {
        const k = eq(q, 'k_visit');
        return k === undefined
          ? w.attendance.filter((a) => a.id_visit === '3')
          : w.attendance.filter((a) => a.k_visit === k);
      }
      case 'session':
        return w.session;
      case 'session_staff':
        return w.staff;
      case 'person': {
        const ks = eq(q, 'k_staff');
        if (ks !== undefined) return Object.values(w.person).filter((x) => x.k_staff === ks);
        const p = w.person[eq(q, 'uid') ?? ''];
        return p === undefined ? [] : [p];
      }
      case 'member_group': {
        const title = eq(q, 'title');
        if (title !== undefined) {
          return w.groups.filter((g) => g.title === decodeURIComponent(title));
        }
        const keys = /k_member_group=in\.\(([^)]*)\)/.exec(q)?.[1]?.split(',') ?? [];
        return w.groups.filter((g) => keys.includes(g.k_member_group));
      }
      case 'member_group_member': {
        const uid = eq(q, 'uid');
        if (uid !== undefined) return w.members.filter((m) => m.uid === uid);
        const key = eq(q, 'k_member_group');
        return w.members.filter((m) => m.k_member_group === key);
      }
      default:
        return [];
    }
  };
  const db = {
    select: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    selectAll: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    upsert: vi.fn((_t: string, rows: Array<Record<string, unknown>>) => {
      upserts.push(...rows);
      // PostgREST returns the written row, including the database-made id.
      return Promise.resolve(
        opts.returnId === false ? rows : rows.map((r) => ({ id: SIGNOFF_ID, ...r })),
      );
    }),
    rpc: vi.fn((fn: string, args: Record<string, unknown>) =>
      Promise.resolve(
        fn === 'signoff_parent_recipient' ? (w.parents[String(args['p_uid'])] ?? null) : null,
      ),
    ),
    update: vi.fn((_t: string, patch: Record<string, unknown>, query: string) => {
      updates.push({ patch, query });
      return Promise.resolve([patch]);
    }),
  };
  return { db: db as unknown as SupabaseClient, upserts, updates };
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

const run = (db: SupabaseClient, smtp: SmtpClient, kVisit = 'v1') =>
  processLessonSignoff(db, smtp, SIGNOFF, K_BUSINESS, kVisit, '2026-11-25T10:00:00.000Z');

/** The same lesson with the approval gate ON (task 044). `SIGNOFF` has it off. */
const runGated = (db: SupabaseClient, smtp: SmtpClient, kVisit = 'v1') =>
  processLessonSignoff(
    db,
    smtp,
    { ...SIGNOFF, requireApproval: true },
    K_BUSINESS,
    kVisit,
    '2026-11-25T10:00:00.000Z',
  );

describe('processLessonSignoff', () => {
  it('snapshots the form fields, emails the admin once, and marks it sent', async () => {
    const { db, upserts, updates } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();

    expect(await run(db, smtp)).toEqual({ kind: 'sent' });

    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      k_visit: 'v1',
      student_name: 'Test Student',
      teacher_name: 'Test Teacher',
      course_code: 'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES',
      fi_title: 'ISS',
      status: 'pending',
      skip_reason: null,
    });
    expect(sent).toHaveLength(1);
    // The PARENT, not SIGNOFF_TO. Task 042 moved the recipient; the admin
    // address is still configured here, so this would still read
    // 'admin@example.test' if the old behaviour came back.
    expect(sent[0]?.to).toBe('parent@example.test');
    // The date is in the ask line now, not a detail block: the studio's text
    // dropped the block (3 Dec 2026), so this asserts the parent can still see
    // WHICH lesson is being confirmed.
    expect(sent[0]?.text).toContain("Test Student's lesson on Tuesday, November 24, 2026");
    expect(sent[0]?.text).toContain(
      'https://form.example.test/42?student%5Bfirst%5D=Test&student%5Blast%5D=Student',
    );
    expect(sent[0]?.text).toContain(
      `&fi=ISS&lessonTime%5BtimeInput%5D=05%3A30&lessonTime%5Bampm%5D=PM&lessonId=${SIGNOFF_ID}`,
    );
    // Only a still-pending row is flipped: never overwrite a later state.
    expect(updates).toEqual([
      {
        patch: { status: 'sent', sent_at: '2026-11-25T10:00:00.000Z' },
        query: 'k_visit=eq.v1&status=eq.pending',
      },
    ]);
  });

  it('sends nothing when the write does not hand back the sign-off id', async () => {
    const { db, updates } = fakeDb(world(), { returnId: false });
    const { smtp, sent } = fakeSmtp();
    const result = await run(db, smtp);
    expect(result.kind).toBe('send-failed');
    expect(sent).toEqual([]);
    expect(updates).toEqual([]);
  });

  // The guarantee the whole design rests on: the hourly rerun must not email
  // the admin the same lesson again.
  it('never sends again once sent or signed', async () => {
    for (const status of ['sent', 'signed']) {
      const { db, upserts } = fakeDb(world({ signoff: [{ k_visit: 'v1', status }] }));
      const { smtp, sent } = fakeSmtp();
      expect(await run(db, smtp)).toEqual({ kind: 'already-done' });
      expect(sent).toEqual([]);
      expect(upserts).toEqual([]);
    }
  });

  it('records a skip and sends nothing when the student has no FI group', async () => {
    const { db, upserts } = fakeDb(world({ members: [{ k_member_group: 'g-sdc', uid: 'stu' }] }));
    const { smtp, sent } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-fi' });
    expect(upserts[0]).toMatchObject({ status: 'skipped', skip_reason: 'no-fi' });
    expect(sent).toEqual([]);
  });

  it('records a skip when the student has two FI groups - never guesses', async () => {
    const w = world();
    w.groups.push({ k_member_group: 'g-sp', title: 'Self Pay' });
    w.members.push({ k_member_group: 'g-sp', uid: 'stu' });
    const { db } = fakeDb(w);
    const { smtp, sent } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'multiple-fi' });
    expect(sent).toEqual([]);
  });

  // Appointments - nearly every SDC lesson - carry k_staff and a NULL uid on
  // session_staff (measured 25 Nov 2026: 6 of 6). Reading uid alone skipped them all.
  it('finds the teacher by k_staff when the staff row has no uid', async () => {
    const { db, upserts } = fakeDb(
      world({ staff: [{ k_staff: 'ks1', uid: null, is_substitute: false }] }),
    );
    const { smtp, sent } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'sent' });
    expect(upserts[0]).toMatchObject({ teacher_name: 'Test Teacher' });
    // The email no longer lists the teacher, so the prefilled FORM is where
    // this has to show up - that is what the parent signs.
    expect(sent[0]?.text).toContain('teacherName=Test%20Teacher');
  });

  it('skips missing-detail rather than send a form with a blank teacher', async () => {
    const { db } = fakeDb(world({ staff: [] }));
    const { smtp, sent } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'missing-detail' });
    expect(sent).toEqual([]);
  });

  // HRRAFEBAV-190: the studio form's dropdowns, read from Jotform for the run.
  describe("with the form's dropdown options read", () => {
    const COURSE = 'MUSIC FOR EVERYONE - LIVE PERFORMANCE INSTRUCTION - 60 MINUTES';
    const withOptions = (formOptions: SignoffConfig['formOptions']) =>
      ({ ...SIGNOFF, formOptions }) as SignoffConfig;
    const runWith = (db: SupabaseClient, smtp: SmtpClient, signoff: SignoffConfig) =>
      processLessonSignoff(db, smtp, signoff, K_BUSINESS, 'v1', '2026-11-25T10:00:00.000Z');

    it("sends each dropdown in the form's own spelling", async () => {
      const { db } = fakeDb(world());
      const { smtp, sent } = fakeSmtp();
      const signoff = withOptions({
        teacherName: ['TEST TEACHER'],
        courseCode: [COURSE],
        fi: ['iss'],
      });
      expect(await runWith(db, smtp, signoff)).toEqual({ kind: 'sent' });
      expect(sent[0]?.text).toContain('teacherName=TEST%20TEACHER');
      expect(sent[0]?.text).toContain('&fi=iss&');
    });

    // A parent would meet a required dropdown on "Please Select". Held until the
    // option is added to the form - the hourly sweep re-evaluates skipped rows.
    it('holds a lesson whose teacher the form has no option for, and sends nothing', async () => {
      const { db, upserts } = fakeDb(world());
      const { smtp, sent } = fakeSmtp();
      const signoff = withOptions({
        teacherName: ['Somebody Else'],
        courseCode: [COURSE],
        fi: ['ISS'],
      });
      expect(await runWith(db, smtp, signoff)).toEqual({
        kind: 'skipped',
        reason: 'missing-detail',
      });
      expect(sent).toEqual([]);
      // The row is still WL's spelling - only the link speaks the form's.
      expect(upserts[0]).toMatchObject({
        status: 'skipped',
        skip_reason: 'missing-detail',
        teacher_name: 'Test Teacher',
      });
    });

    it('holds nothing when the options could not be read', async () => {
      const { db } = fakeDb(world());
      const { smtp, sent } = fakeSmtp();
      expect(await runWith(db, smtp, withOptions(null))).toEqual({ kind: 'sent' });
      expect(sent).toHaveLength(1);
    });
  });

  it('leaves the row pending when the email fails, so the next run retries it', async () => {
    const { db, upserts, updates } = fakeDb(world());
    const { smtp } = fakeSmtp(false);
    expect(await run(db, smtp)).toEqual({ kind: 'send-failed', detail: 'ECONNREFUSED' });
    expect(upserts[0]).toMatchObject({ status: 'pending' });
    expect(updates).toEqual([]);
  });

  it('does nothing for a visit WL no longer reports as attended', async () => {
    const w = world();
    (w.attendance[0] as { id_visit: string }).id_visit = '6';
    const { db, upserts } = fakeDb(w);
    const { smtp, sent } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'gone' });
    expect(upserts).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('lessonSignoffCandidates', () => {
  it('returns an attended SDC lesson in a sign-off class on or after the start date', async () => {
    const { db } = fakeDb(world());
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual(['v1']);
  });

  it('leaves out a lesson already sent', async () => {
    const { db } = fakeDb(world({ signoff: [{ k_visit: 'v1', status: 'sent' }] }));
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual([]);
  });

  // A skip may have been fixed in WL (FI tagged since), so it is offered again.
  it('offers a skipped lesson again', async () => {
    const { db } = fakeDb(world({ signoff: [{ k_visit: 'v1', status: 'skipped' }] }));
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual(['v1']);
  });

  it('leaves out a student outside the eligible group', async () => {
    const { db } = fakeDb(world({ members: [{ k_member_group: 'g-fi', uid: 'stu' }] }));
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual([]);
  });

  it('leaves out an excluded class', async () => {
    const w = world();
    (w.session[0] as { text_title: string }).text_title = 'DJ Private | Virtual | 60 Minutes';
    const { db } = fakeDb(w);
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual([]);
  });

  // The start date is a LOCAL date: 23 Nov 9 pm local is before 24 Nov even
  // though it is already the 24th in UTC.
  it('leaves out a lesson before the start date, judged by its local date', async () => {
    const w = world();
    (w.session[0] as { dtl_start_local: string }).dtl_start_local = '2026-11-23T21:00:00';
    const { db } = fakeDb(w);
    expect(await lessonSignoffCandidates(db, K_BUSINESS, SIGNOFF)).toEqual([]);
  });
});

describe('sign-off settings from the environment', () => {
  // GitHub Actions passes an unset secret as "". That must read as "use the
  // default", never as "no classes" (sign-offs silently off) and never as a
  // validation error (the whole sync down).
  it('treats empty values as unset and falls back to the defaults', async () => {
    const { runtimeOptionsSchema } = await import('../src/config/schema.js');
    const parsed = runtimeOptionsSchema.parse({
      SIGNOFF_TO: '',
      SIGNOFF_START_DATE: '',
      SIGNOFF_CLASSES: '',
      SIGNOFF_GROUP: '',
      JOTFORM_FORM_HOST: '',
      JOTFORM_FORM_ID: '',
    });
    expect(parsed.SIGNOFF_CLASSES).toEqual(CLASSES);
    expect(parsed.SIGNOFF_GROUP).toBe('SDC Clients');
    expect(parsed.SIGNOFF_TO).toBeUndefined();
    expect(parsed.JOTFORM_FORM_ID).toBeUndefined();
  });

  it('splits a configured class list and rejects a malformed start date', async () => {
    const { runtimeOptionsSchema } = await import('../src/config/schema.js');
    expect(
      runtimeOptionsSchema.parse({ SIGNOFF_CLASSES: ' DJ For Everyone , ,Media For Everyone' })
        .SIGNOFF_CLASSES,
    ).toEqual(['DJ For Everyone', 'Media For Everyone']);
    expect(runtimeOptionsSchema.safeParse({ SIGNOFF_START_DATE: '24/11/2026' }).success).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Task 042 - the form goes to the student's parent
// ---------------------------------------------------------------------------

const mapping = (over: Partial<ParentMapping> = {}): ParentMapping => ({
  uid: 'stu',
  parent_uid: 'par',
  relationship_type: 'parent',
  parent_email: 'parent@example.test',
  parent_first_name: 'Ryan',
  can_sign: true,
  ...over,
});

describe('chooseRecipient', () => {
  it('returns the parent address for a relationship that may sign', () => {
    expect(chooseRecipient(mapping())).toEqual({
      email: 'parent@example.test',
      firstName: 'Ryan',
    });
    expect(chooseRecipient(mapping({ relationship_type: 'guardian' }))).toEqual({
      email: 'parent@example.test',
      firstName: 'Ryan',
    });
  });

  // 0088 returns NULL for a typed-address mapping and for a person with no
  // first name; a deployment running the OLD function returns the key not at
  // all. All three must come out as null, because the greeting is the only
  // thing downstream and "Hello undefined," would reach a family.
  it('reports no first name as null, however it is missing', () => {
    // The key ABSENT is the pre-0088 database, which is what production answers
    // with until the migration is applied - so it is built by deleting the key,
    // not by setting it to undefined, which is a different thing on the wire.
    const absent: ParentMapping = { ...mapping() };
    delete (absent as { parent_first_name?: string | null }).parent_first_name;

    for (const m of [
      mapping({ parent_first_name: null }),
      mapping({ parent_first_name: '   ' }),
      absent,
    ]) {
      expect(chooseRecipient(m), JSON.stringify(m)).toEqual({
        email: 'parent@example.test',
        firstName: null,
      });
    }
  });

  it('holds a student nobody has mapped', () => {
    expect(chooseRecipient(null)).toEqual({ skip: 'no-parent' });
  });

  it('holds a relationship the database says may not sign', () => {
    expect(chooseRecipient(mapping({ relationship_type: 'spouse', can_sign: false }))).toEqual({
      skip: 'no-parent',
    });
  });

  // The defence-in-depth case. These three describe someone who depends on the
  // STUDENT, so they are refused here even when the database contradicts itself
  // and says they may sign - which is the only way this assertion can fail.
  it.each(['child', 'dependent', 'care_receiver'])(
    'never sends to a %s of the student, even if can_sign is true',
    (relationship_type) => {
      expect(chooseRecipient(mapping({ relationship_type, can_sign: true }))).toEqual({
        skip: 'no-parent',
      });
    },
  );

  it('holds a mapped parent whose profile carries no address', () => {
    expect(chooseRecipient(mapping({ parent_email: null }))).toEqual({ skip: 'no-parent' });
    expect(chooseRecipient(mapping({ parent_email: '   ' }))).toEqual({ skip: 'no-parent' });
  });
});

describe('the sign-off email a parent receives', () => {
  const mail = (firstName: string | null = 'Ryan') =>
    signoffEmail({
      studentName: 'Test Student',
      lessonDate: 'Tuesday, November 24, 2026',
      lessonTime: '5:30 PM',
      lessonStartLocal: '2026-11-24 17:30:00',
      teacherName: 'Test Teacher',
      courseCode: 'MUSIC FOR EVERYONE',
      fiTitle: 'ISS',
      lessonId: SIGNOFF_ID,
      kVisit: 'v1',
      url: 'https://form.example.test/42?student=Test%20Student',
      firstName,
    });

  it('names the student in the subject, so it is not mistaken for spam', () => {
    expect(mail().subject).toBe(
      "Please confirm Test Student's lesson - Tuesday, November 24, 2026",
    );
  });

  // THE STUDIO'S WORDING, CHARACTER FOR CHARACTER (3 Dec 2026). Asserted whole
  // rather than by keyword: this text was written by the people who answer the
  // replies, and a well-meant edit to one line is exactly what this catches.
  it('is the text the studio wrote, exactly', () => {
    expect(mail().text).toBe(
      [
        'Hello Ryan,',
        '',
        "Please review and sign the Jotform for Test Student's lesson on Tuesday, " +
          'November 24, 2026 before the scheduled start time.',
        '',
        'Review & Sign Form: https://form.example.test/42?student=Test%20Student',
        '',
        'We must receive the signed form before the lesson can begin. If any details ' +
          'look incorrect, please reply to this email before signing so we can help.',
        '',
        'Thank you!',
        'Music for Everyone & The SPIN DJ Academy',
      ].join('\n'),
    );
  });

  // A parent with no name on file - a typed-address mapping, or a person row
  // with no first_name (both allowed, see 0088). "Hello ," would be worse than
  // no name at all, and the placeholder would be worse still.
  it('greets a nameless parent plainly, never "Hello ," and never a placeholder', () => {
    expect(mail(null).text.startsWith('Hello,\n')).toBe(true);
    expect(mail(null).text).not.toContain('Hello ,');
    expect(mail(null).text).not.toContain('First Name');
    // Whitespace is the same as absent: the name is trimmed before it is judged.
    expect(mail('   ').text.startsWith('Hello,\n')).toBe(true);
  });

  // The plain-text half must carry the URL itself. An anchor is invisible to a
  // text-only client, so a parent reading one would have nothing to click.
  it('carries the bare URL in the text, and the label as an anchor in the HTML', () => {
    const m = mail();
    expect(m.text).toContain('Review & Sign Form: https://form.example.test/42');
    expect(m.html).toContain(
      '<a href="https://form.example.test/42?student=Test%20Student">Review &amp; Sign Form</a>',
    );
    // The label is NOT left as a bare URL in the HTML half.
    expect(m.html).not.toContain('Review &amp; Sign Form: https');
  });

  // The URL is built from configuration and a lesson id. A quote in either
  // would close the href and let the remainder become markup.
  it('escapes the URL it puts in the HTML href', () => {
    const m = signoffEmail({
      studentName: 'Test Student',
      lessonDate: 'Tuesday, November 24, 2026',
      lessonTime: '5:30 PM',
      lessonStartLocal: '2026-11-24 17:30:00',
      teacherName: 'Test Teacher',
      courseCode: 'MUSIC FOR EVERYONE',
      fiTitle: 'ISS',
      lessonId: SIGNOFF_ID,
      kVisit: 'v1',
      url: 'https://form.example.test/42?x="><script>alert(1)</script>',
      firstName: 'Ryan',
    });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&quot;&gt;&lt;script&gt;');
  });

  // The student's name is the parent's own child, but it still goes through the
  // escaper: it comes from WL, and WL does not promise HTML-safe names.
  it('escapes the student name in the HTML', () => {
    const m = signoffEmail({
      studentName: 'Bobby <b>Tables</b>',
      lessonDate: 'Tuesday, November 24, 2026',
      lessonTime: '5:30 PM',
      lessonStartLocal: '2026-11-24 17:30:00',
      teacherName: 'Test Teacher',
      courseCode: 'MUSIC FOR EVERYONE',
      fiTitle: 'ISS',
      lessonId: SIGNOFF_ID,
      kVisit: 'v1',
      url: 'https://form.example.test/42',
      firstName: 'Ryan',
    });
    expect(m.html).not.toContain('<b>Tables</b>');
    expect(m.html).toContain('&lt;b&gt;Tables&lt;/b&gt;');
  });

  // The reminder ladder's line, which has to appear in BOTH bodies. `html` is a
  // whole document, so a caller prepending to `text` alone would send a
  // reminder whose HTML half never mentions that it is one.
  it('puts the prefix above the greeting in both bodies', () => {
    const m = signoffEmail({
      studentName: 'Test Student',
      lessonDate: 'Tuesday, November 24, 2026',
      lessonTime: '5:30 PM',
      lessonStartLocal: '2026-11-24 17:30:00',
      teacherName: 'Test Teacher',
      courseCode: 'MUSIC FOR EVERYONE',
      fiTitle: 'ISS',
      lessonId: SIGNOFF_ID,
      kVisit: 'v1',
      url: 'https://form.example.test/42',
      firstName: 'Ryan',
      prefix: 'REMINDER - still waiting.',
    });
    expect(m.text.startsWith('REMINDER - still waiting.\n\nHello Ryan,')).toBe(true);
    expect(m.html).toContain('<p>REMINDER - still waiting.</p><p>Hello Ryan,</p>');
  });

  // The WL visit id meant something to the admin who used to receive this and
  // nothing to a parent. Leaving internal identifiers in mail that now goes to
  // a household is the kind of thing nobody notices until a parent asks.
  it('carries no WellnessLiving visit id', () => {
    expect(mail().text).not.toContain('v1');
    expect(mail().text).not.toContain('WellnessLiving');
  });
});

describe('processLessonSignoff - the recipient', () => {
  it('holds an unmapped student as no-parent and sends nothing', async () => {
    const { db, upserts } = fakeDb(world({ parents: {} }));
    const { smtp, sent } = fakeSmtp();

    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-parent' });
    expect(sent).toHaveLength(0);
    expect(upserts[0]).toMatchObject({ status: 'skipped', skip_reason: 'no-parent' });
  });

  it('holds a mapped sibling - recorded, but never a signer', async () => {
    const { db, upserts } = fakeDb(
      world({
        parents: { stu: mapping({ relationship_type: 'sibling', can_sign: false }) },
      }),
    );
    const { smtp, sent } = fakeSmtp();

    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-parent' });
    expect(sent).toHaveLength(0);
    expect(upserts[0]).toMatchObject({ skip_reason: 'no-parent' });
  });

  // The release. This is the whole promise of holding rather than falling back:
  // the studio maps the parent and the next pass sends, with nobody touching
  // this database or re-running anything by hand.
  it('sends on the next pass once the parent is mapped', async () => {
    const { db, upserts } = fakeDb(world({ parents: {} }));
    const { smtp } = fakeSmtp();
    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-parent' });

    const mapped = fakeDb(world({ parents: { stu: mapping() } }));
    const second = fakeSmtp();
    expect(await run(mapped.db, second.smtp)).toEqual({ kind: 'sent' });
    expect(second.sent[0]?.to).toBe('parent@example.test');
    expect(mapped.upserts[0]).toMatchObject({ status: 'pending', skip_reason: null });
    expect(upserts[0]).toMatchObject({ skip_reason: 'no-parent' });
  });

  it('prefers the FI reason when the student is both untagged and unmapped', async () => {
    const { db } = fakeDb(
      world({
        parents: {},
        groups: [{ k_member_group: 'g-sdc', title: 'SDC Clients' }],
        members: [{ k_member_group: 'g-sdc', uid: 'stu' }],
      }),
    );
    const { smtp, sent } = fakeSmtp();

    expect(await run(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-fi' });
    expect(sent).toHaveLength(0);
  });
});

describe('the approval gate (task 044)', () => {
  // THE WHOLE POINT. Nothing reaches a parent until an admin releases it.
  it('writes the row pending and emails nobody while the gate is on', async () => {
    const { db, upserts, updates } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();

    expect(await runGated(db, smtp)).toEqual({ kind: 'awaiting-approval' });

    expect(sent).toEqual([]);
    // The row is still written, with every form field snapshotted: the queue
    // shows the admin a lesson, not a promise to look one up later.
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      k_visit: 'v1',
      student_name: 'Test Student',
      teacher_name: 'Test Teacher',
      fi_title: 'ISS',
      status: 'pending',
      skip_reason: null,
    });
    // Nothing is marked sent, and approved_at is NOT written here: 'pending
    // with no approval' is what awaiting approval means.
    expect(updates).toEqual([]);
  });

  // The gate sits AFTER the skip decision on purpose. A lesson nobody can be
  // sent must not queue up as something an admin can release - there is
  // nothing they could do with it but map a parent, which is a different
  // screen.
  it('still records a skip rather than holding a lesson with no FI', async () => {
    const { db, upserts } = fakeDb(world({ members: [{ k_member_group: 'g-sdc', uid: 'stu' }] }));
    const { smtp, sent } = fakeSmtp();

    expect(await runGated(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-fi' });
    expect(sent).toEqual([]);
    expect(upserts[0]).toMatchObject({ status: 'skipped', skip_reason: 'no-fi' });
  });

  it('still records an unmapped student as no-parent, not as awaiting approval', async () => {
    const { db, upserts } = fakeDb(world({ parents: {} }));
    const { smtp, sent } = fakeSmtp();

    expect(await runGated(db, smtp)).toEqual({ kind: 'skipped', reason: 'no-parent' });
    expect(sent).toEqual([]);
    expect(upserts[0]).toMatchObject({ status: 'skipped', skip_reason: 'no-parent' });
  });

  // An acceptance criterion in its own right, and the reason every other
  // fixture in this file sets the flag false: off must be task 042 exactly.
  it('sends immediately with the gate off - task 042 behaviour, unchanged', async () => {
    const { db } = fakeDb(world());
    const { smtp, sent } = fakeSmtp();

    expect(await run(db, smtp)).toEqual({ kind: 'sent' });
    expect(sent[0]?.to).toBe('parent@example.test');
  });

  // A held lesson is re-read every hour. It must hold again rather than
  // leaking out on a later pass, and must not write a second row.
  it('holds again on the next pass, without sending or rewriting', async () => {
    const first = fakeDb(world({ signoff: [{ k_visit: 'v1', status: 'pending' }] }));
    const { smtp, sent } = fakeSmtp();

    expect(await runGated(first.db, smtp)).toEqual({ kind: 'awaiting-approval' });
    expect(sent).toEqual([]);
    expect(first.updates).toEqual([]);
  });
});

/**
 * A rescheduled lesson keeps its old attendance row (21 Dec 2026: 6 of 11 such
 * sign-offs carried the old date, 3 of them already emailed).
 */
describe('a rescheduled lesson is taken at its current date', () => {
  const at = (day: string, updated: string, id_visit = '3') => ({
    k_visit: 'v9',
    uid: 'u',
    k_period: 'p',
    dt_start_utc: `2026-12-${day}T17:30:00+00:00`,
    id_visit,
    session: { updated_at: `2026-12-${updated}T00:00:00+00:00` },
  });
  const reading = (rows: unknown[]) => {
    const read = () => Promise.resolve(rows);
    return { select: read, selectAll: read } as unknown as SupabaseClient;
  };

  it('is the row whose session was written last, in either order, moved either way', async () => {
    const moved = [at('17', '01'), at('15', '16', '1')];
    for (const rows of [moved, [...moved].reverse()]) {
      expect(await currentVisit(reading(rows), 'v9')).toMatchObject({
        dt_start_utc: '2026-12-15T17:30:00+00:00',
        id_visit: '1',
      });
      expect((await currentVisits(reading(rows), ['v9'])).get('v9')?.id_visit).toBe('1');
    }
  });

  it('is undefined when nothing is stored', async () => {
    expect(await currentVisit(reading([]), 'v9')).toBeUndefined();
  });
});
