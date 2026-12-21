import { describe, expect, it, vi } from 'vitest';
import type { SignoffConfig } from '../src/config/schema.js';
import type { MailEnvelope, SmtpClient } from '../src/notify/smtp.js';
import type { SupabaseClient } from '../src/supabase/client.js';
import { wlDate } from '../src/sync/writer.js';
import {
  appointmentRef,
  isAppointmentTopic,
  MAX_VISIT_READS,
  processAppointmentEvent,
  type SignoffLock,
  signoffJobLock,
  SIGNOFF_LOCK_MS,
  WL_APPOINTMENT_TOPICS,
} from '../src/sync/wl-appointment-event.js';
import type { WlClient, WlResponse } from '../src/wl/client.js';

/**
 * Task 041, stage 2: an appointment delivery -> the visit re-read from WL ->
 * the sign-off email. Run against an in-memory database so the REAL code path
 * is exercised end to end: the lookup, writeClientSession, the eligibility
 * check shared with the hourly pass, the lock and processLessonSignoff.
 */

const K_BUSINESS = '111111';
const K_APPOINTMENT = '138943014';
const UID = '38395038';
const K_VISIT = '900000001';
const DT_GLOBAL = '2026-11-25 22:30:00';
const DT_LOCAL = '2026-11-25 17:30:00';
const DT_START = wlDate(DT_GLOBAL) as string;

const SIGNOFF: SignoffConfig = {
  to: 'admin@example.test',
  startDate: '2026-11-24',
  classes: ['Music For Everyone', 'DJ For Everyone'],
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

type Row = Record<string, unknown>;

/** A small PostgREST stand-in: eq / in / not.is.null / gte filters, upsert on keys. */
function memoryDb(tables: Record<string, Row[]>) {
  let nextId = 1;
  const rows = (t: string): Row[] => (tables[t] ??= []);
  const matches = (row: Row, query: string): boolean =>
    query.split('&').every((part) => {
      const at = part.indexOf('=');
      const col = part.slice(0, at);
      const cond = part.slice(at + 1);
      if (['select', 'order', 'limit', 'or'].includes(col) || col === '') return true;
      const v = row[col];
      if (cond === 'not.is.null') return v !== null && v !== undefined;
      if (cond.startsWith('eq.')) return String(v) === decodeURIComponent(cond.slice(3));
      if (cond.startsWith('gte.')) return String(v) >= decodeURIComponent(cond.slice(4));
      const list = /^in\.\((.*)\)$/.exec(cond)?.[1];
      if (list !== undefined) return list.split(',').includes(String(v));
      throw new Error(`memoryDb: unsupported filter ${part}`);
    });
  const read = (t: string, q: string): Row[] => {
    const limit = /(?:^|&)limit=(\d+)/.exec(q)?.[1];
    const found = rows(t).filter((r) => matches(r, q));
    return limit === undefined ? found : found.slice(0, Number(limit));
  };
  const upsertRows = (t: string, input: Row[], opts?: { onConflict?: string }): Row[] => {
    const keys = opts?.onConflict?.split(',') ?? [];
    return input.map((r) => {
      const existing =
        keys.length === 0 ? undefined : rows(t).find((x) => keys.every((k) => x[k] === r[k]));
      if (existing !== undefined) return Object.assign(existing, r);
      const created = { id: `id-${String(nextId++)}`, ...r };
      rows(t).push(created);
      return created;
    });
  };
  const db = {
    select: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    selectAll: vi.fn((t: string, q: string) => Promise.resolve(read(t, q))),
    insert: vi.fn((t: string, input: Row[]) => Promise.resolve(upsertRows(t, input))),
    upsert: vi.fn((t: string, input: Row[], opts?: { onConflict?: string }) =>
      Promise.resolve(upsertRows(t, input, opts)),
    ),
    // Every student in this file has a mapped parent who may sign: these tests
    // are about the webhook, not about who receives the form.
    rpc: vi.fn((fn: string, args: Record<string, unknown>) =>
      Promise.resolve(
        fn === 'signoff_parent_recipient'
          ? {
              uid: String(args['p_uid']),
              parent_uid: 'par',
              relationship_type: 'parent',
              parent_email: 'parent@example.test',
              parent_first_name: 'Ryan',
              can_sign: true,
            }
          : null,
      ),
    ),
    update: vi.fn((t: string, patch: Row, q: string) => {
      const hit = rows(t).filter((r) => matches(r, q));
      for (const r of hit) Object.assign(r, patch);
      return Promise.resolve(hit);
    }),
  };
  return { db: db as unknown as SupabaseClient, tables };
}

/** The world as the hourly sync left it: the appointment stored, still only booked. */
function world(over: Partial<Record<string, Row[]>> = {}): Record<string, Row[]> {
  return {
    attendance: [
      {
        k_period: K_APPOINTMENT,
        dt_start_utc: DT_START,
        uid: UID,
        k_business: K_BUSINESS,
        k_visit: K_VISIT,
        id_visit: '1',
      },
    ],
    session: [
      {
        k_period: K_APPOINTMENT,
        dt_start_utc: DT_START,
        text_title: 'Music For Everyone | Live Performance Instruction | 60 Minutes',
        dtl_start_local: wlDate(DT_LOCAL),
      },
    ],
    person: [
      { uid: UID, first_name: 'Test', last_name: 'Student' },
      { uid: 'tch', first_name: 'Test', last_name: 'Teacher', k_staff: 'ks1' },
    ],
    member_group: [
      { k_business: K_BUSINESS, k_member_group: 'g-sdc', title: 'SDC Clients' },
      { k_business: K_BUSINESS, k_member_group: 'g-fi', title: 'ISS' },
    ],
    member_group_member: [
      { k_member_group: 'g-sdc', uid: UID },
      { k_member_group: 'g-fi', uid: UID },
    ],
    lesson_signoff: [],
    ...over,
  };
}

/** WL's /v1/schedule/page/element answer for the visit, as it is NOW. */
function element(
  idVisit: number,
  title = 'Music For Everyone | Live Performance Instruction | 60 Minutes',
) {
  return {
    k_appointment: K_APPOINTMENT,
    k_class_period: null,
    k_service: '142571',
    k_location: '244238',
    dt_date_global: DT_GLOBAL,
    dt_date_local: DT_LOCAL,
    s_title: title,
    text_timezone: 'America/New_York',
    a_staff: [{ k_staff: 'ks1', s_name_full: 'Test Teacher' }],
    a_appointment_visit_info: { id_visit: idVisit, is_request: false, is_deny: false },
  };
}

function fakeWl(body: unknown) {
  const calls: Array<{ path: string; query: unknown }> = [];
  const wl = {
    request: (path: string, options: { query?: unknown } = {}) => {
      calls.push({ path, query: options.query });
      const res: WlResponse<unknown> = {
        body,
        traceId: 't-1',
        kLog: null,
        httpStatus: 200,
        latencyMs: 5,
      };
      return Promise.resolve(res);
    },
  } as unknown as Pick<WlClient, 'request'>;
  return { wl, calls };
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

function fakeLock(free = true) {
  const events: string[] = [];
  const lock: SignoffLock = {
    acquire: () => {
      events.push('acquire');
      return Promise.resolve(free);
    },
    release: () => {
      events.push('release');
      return Promise.resolve();
    },
  };
  return { lock, events };
}

function setup(
  opts: {
    tables?: Record<string, Row[]>;
    idVisit?: number;
    title?: string;
    lockFree?: boolean;
  } = {},
) {
  const { db, tables } = memoryDb(opts.tables ?? world());
  const { wl, calls } = fakeWl(element(opts.idVisit ?? 3, opts.title));
  const { smtp, sent } = fakeSmtp();
  const { lock, events } = fakeLock(opts.lockFree ?? true);
  const deps = {
    db,
    wl,
    smtp,
    signoff: SIGNOFF,
    kBusiness: K_BUSINESS,
    lock,
    now: () => Date.parse('2026-11-25T23:00:00Z'),
  };
  const ref = { kAppointment: K_APPOINTMENT, uid: UID };
  return { deps, ref, tables, calls, sent, events };
}

describe('processAppointmentEvent - an attended SDC lesson', () => {
  it('re-reads the visit, stores it attended, and emails the sign-off once', async () => {
    const t = setup();
    const result = await processAppointmentEvent(t.deps, t.ref);

    expect(result).toEqual({ kind: 'signoff', result: { kind: 'sent' } });
    // The visit is found by k_appointment + uid, then read fresh by its k_visit.
    expect(t.calls).toEqual([{ path: '/v1/schedule/page/element', query: { k_visit: K_VISIT } }]);
    // Stored exactly as the hourly pass would store it: attended now.
    expect(t.tables.attendance?.[0]).toMatchObject({ id_visit: '3', is_attended: true });
    expect(t.sent).toHaveLength(1);
    // The parent, not SIGNOFF_TO - the webhook sends through the same path as
    // the hourly sync, so task 042 moved this recipient too.
    expect(t.sent[0]?.to).toBe('parent@example.test');
    expect(t.tables.lesson_signoff?.[0]).toMatchObject({ k_visit: K_VISIT, status: 'sent' });
    // The send ran under the lock, and the lock was given back.
    expect(t.events).toEqual(['acquire', 'release']);
  });

  // The same event delivered twice (WL retries): the second finds it sent.
  it('a second delivery of the same event sends nothing', async () => {
    const t = setup();
    await processAppointmentEvent(t.deps, t.ref);
    const again = await processAppointmentEvent(t.deps, t.ref);
    expect(again).toEqual({ kind: 'not-eligible' });
    expect(t.sent).toHaveLength(1);
  });

  // The hourly pass holds the job: it sends the lesson itself.
  it('leaves the send to the hourly pass when the lock is busy', async () => {
    const t = setup({ lockFree: false });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({ kind: 'lock-busy' });
    expect(t.sent).toEqual([]);
    expect(t.events).toEqual(['acquire']);
  });

  it('gives the lock back even when the send throws', async () => {
    const t = setup();
    t.deps.smtp = { send: () => Promise.reject(new Error('smtp down')) };
    await expect(processAppointmentEvent(t.deps, t.ref)).rejects.toThrow('smtp down');
    expect(t.events).toEqual(['acquire', 'release']);
  });
});

describe('processAppointmentEvent - nothing is sent', () => {
  // A retry can arrive days late. The body is never trusted for the status:
  // WL is asked, and WL's answer now is what counts.
  it('the visit is not attended now, whatever the delivery said', async () => {
    const t = setup({ idVisit: 6 });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-attended',
      idVisit: '6',
    });
    expect(t.tables.attendance?.[0]).toMatchObject({ id_visit: '6', is_cancelled_client: true });
    expect(t.sent).toEqual([]);
    expect(t.events).toEqual([]);
  });

  it('a student who is not in SDC Clients', async () => {
    const t = setup({
      tables: world({ member_group_member: [{ k_member_group: 'g-fi', uid: UID }] }),
    });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({ kind: 'not-eligible' });
    expect(t.sent).toEqual([]);
  });

  it('a class that is not a sign-off class', async () => {
    const t = setup({
      title: 'DJ Private | Virtual | 60 Minutes',
      tables: world({
        session: [
          {
            k_period: K_APPOINTMENT,
            dt_start_utc: DT_START,
            text_title: 'DJ Private | Virtual | 60 Minutes',
            dtl_start_local: wlDate(DT_LOCAL),
          },
        ],
      }),
    });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({ kind: 'not-eligible' });
    expect(t.sent).toEqual([]);
  });

  it('a lesson before SIGNOFF_START_DATE', async () => {
    const t = setup();
    t.deps.signoff = { ...SIGNOFF, startDate: '2026-11-26' };
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({ kind: 'not-eligible' });
    expect(t.sent).toEqual([]);
  });

  it('a lesson whose form was already signed', async () => {
    const t = setup({
      tables: world({ lesson_signoff: [{ id: 's1', k_visit: K_VISIT, status: 'signed' }] }),
    });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({ kind: 'not-eligible' });
    expect(t.sent).toEqual([]);
  });
});

/**
 * Booked since the last sync: no attendance row. WL's own list of the client's
 * visits is searched for it, instead of making the parent wait for the sync.
 */
describe('processAppointmentEvent - an appointment not stored yet', () => {
  const LIST = '/v1/schedule/page/list';
  const ELEMENT = '/v1/schedule/page/element';

  interface Listed {
    /** A number, as the live list sends it (measured 21 Dec 2026). */
    readonly k_visit: number;
    readonly dtu_date: string;
    readonly k_appointment: string;
  }
  const OURS: Listed = { k_visit: 900000001, dtu_date: DT_GLOBAL, k_appointment: K_APPOINTMENT };
  const other = (n: number, dtu_date: string): Listed => ({
    k_visit: 910000000 + n,
    dtu_date,
    k_appointment: `77${String(n)}`,
  });

  function unstored(
    opts: {
      upcoming?: Listed[];
      past?: Listed[];
      tables?: Partial<Record<string, Row[]>>;
      idVisit?: number;
    } = {},
  ) {
    const t = setup({ tables: world({ attendance: [], session: [], ...opts.tables }) });
    const upcoming = opts.upcoming ?? [];
    const past = opts.past ?? [OURS];
    const calls: Array<{ path: string; query: Record<string, unknown> }> = [];
    t.deps.wl = {
      request: (path: string, options: { query?: Record<string, unknown> } = {}) => {
        const query = options.query ?? {};
        calls.push({ path, query });
        const pointers = (query.is_past === 1 ? past : upcoming).map(({ k_visit, dtu_date }) => ({
          k_visit,
          dtu_date,
          id_visit: 1,
        }));
        const hit = [...upcoming, ...past].find((v) => String(v.k_visit) === query.k_visit);
        const body =
          path === LIST
            ? { a_visit: Object.fromEntries(pointers.map((p, i) => [String(i), p])) }
            : {
                ...element(opts.idVisit ?? 3),
                k_appointment: hit?.k_appointment,
                dt_date_global: hit?.dtu_date,
              };
        return Promise.resolve({ body, traceId: 't', kLog: null, httpStatus: 200, latencyMs: 1 });
      },
    } as unknown as Pick<WlClient, 'request'>;
    const reads = () => calls.filter((c) => c.path === ELEMENT).map((c) => c.query.k_visit);
    return { ...t, calls, reads };
  }

  it('is found in WL, stored, and signed off without waiting for the sync', async () => {
    const t = unstored();
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'signoff',
      result: { kind: 'sent' },
    });
    expect(t.tables.attendance).toHaveLength(1);
    expect(t.tables.attendance?.[0]).toMatchObject({
      k_visit: K_VISIT,
      k_period: K_APPOINTMENT,
      uid: UID,
      id_visit: '3',
    });
    expect(t.tables.lesson_signoff?.[0]).toMatchObject({ k_visit: K_VISIT, status: 'sent' });
    expect(t.sent).toHaveLength(1);
    // Read once: the element that identified the visit is the one stored.
    expect(t.reads()).toEqual([K_VISIT]);
  });

  // The endpoint has two modes, and the past one only narrows under dtu_ names.
  it("asks for the client's upcoming visits AND the recent past ones", async () => {
    const t = unstored();
    await processAppointmentEvent(t.deps, t.ref);
    expect(t.calls.filter((c) => c.path === LIST).map((c) => c.query)).toEqual([
      { uid: UID },
      {
        uid: UID,
        is_past: 1,
        dtu_start: '2026-11-11 23:00:00',
        dtu_end: '2026-11-26 23:00:00',
      },
    ]);
  });

  // A booking fires a delivery too, so the row is there when attendance comes.
  it('a new booking is stored when it is booked, and nothing is sent', async () => {
    const t = unstored({ upcoming: [OURS], past: [], idVisit: 1 });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-attended',
      idVisit: '1',
    });
    expect(t.tables.attendance?.[0]).toMatchObject({ k_visit: K_VISIT, id_visit: '1' });
    expect(t.sent).toEqual([]);
  });

  // The list has no k_appointment: only the element says which visit is which.
  it("never takes another appointment's visit, and stores nothing", async () => {
    const t = unstored({ past: [other(1, DT_GLOBAL)] });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-stored-yet',
      reason: 'not-in-wl-list',
    });
    expect(t.tables.attendance).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it('does not read visits that are already stored', async () => {
    const stored = other(1, DT_GLOBAL);
    const t = unstored({
      past: [stored, OURS],
      tables: {
        attendance: [
          {
            k_period: stored.k_appointment,
            dt_start_utc: DT_START,
            uid: UID,
            k_business: K_BUSINESS,
            k_visit: String(stored.k_visit),
          },
        ],
      },
    });
    await processAppointmentEvent(t.deps, t.ref);
    expect(t.reads()).toEqual([K_VISIT]);
  });

  // A term booked at once: every delivery sees all the others unstored. The
  // body's local time (17:30 New York) picks out 22:30 UTC, not 17:30 UTC.
  it("reads the visit at the body's local time first", async () => {
    const t = unstored({
      upcoming: [
        other(1, '2026-11-25 23:00:00'),
        other(2, '2026-12-16 17:30:00'),
        { ...OURS, dtu_date: '2026-12-16 22:30:00' },
        other(3, '2026-12-23 22:30:00'),
      ],
      past: [],
    });
    await processAppointmentEvent(t.deps, { ...t.ref, startsLocal: '2026-12-16 17:30:00' });
    expect(t.reads()).toEqual([K_VISIT]);
  });

  it('with no time in the body, reads the visit nearest now first', async () => {
    const t = unstored({ upcoming: [other(1, '2026-12-16 22:30:00')], past: [OURS] });
    await processAppointmentEvent(t.deps, t.ref);
    expect(t.reads()).toEqual([K_VISIT]);
  });

  // Rescheduled since the delivery was made: the time is wrong, the key is not.
  it('a stale time in the body still ends at the right visit', async () => {
    const t = unstored({ past: [other(1, '2026-11-20 22:30:00'), OURS] });
    const result = await processAppointmentEvent(t.deps, {
      ...t.ref,
      startsLocal: '2026-11-20 17:30:00',
    });
    expect(result).toEqual({ kind: 'signoff', result: { kind: 'sent' } });
    expect(t.reads()).toEqual(['910000001', K_VISIT]);
  });

  it('stops after MAX_VISIT_READS reads', async () => {
    const many = Array.from({ length: MAX_VISIT_READS + 5 }, (_, i) => other(i, DT_GLOBAL));
    const t = unstored({ past: many });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-stored-yet',
      reason: 'not-in-wl-list',
    });
    expect(t.reads()).toHaveLength(MAX_VISIT_READS);
  });

  it('spends no WL call on a student outside the eligible group', async () => {
    const t = unstored({
      tables: { member_group_member: [{ k_member_group: 'g-fi', uid: UID }] },
    });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-stored-yet',
      reason: 'not-eligible-member',
    });
    expect(t.calls).toEqual([]);
  });

  // attendance.uid references person: the write would fail, so do not start it.
  it('leaves a student who is not stored to the sync', async () => {
    const t = unstored({ tables: { person: [] } });
    expect(await processAppointmentEvent(t.deps, t.ref)).toEqual({
      kind: 'not-stored-yet',
      reason: 'student-not-stored',
    });
    expect(t.calls).toEqual([]);
  });
});

describe('appointmentRef - two ids, and a time used only as a search hint', () => {
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

  it('reads k_appointment and uid', () => {
    expect(appointmentRef(enc({ k_appointment: '138943014', uid: '38395038' }))).toEqual({
      kAppointment: '138943014',
      uid: '38395038',
    });
  });

  it('takes the local lesson time along, and drops one it cannot read', () => {
    const ids = { k_appointment: '1', uid: '2' };
    expect(appointmentRef(enc({ ...ids, dt_date_local: '2026-12-16 17:30:00' }))).toEqual({
      kAppointment: '1',
      uid: '2',
      startsLocal: '2026-12-16 17:30:00',
    });
    for (const dt_date_local of ['2026-12-16', '', null, 5, 'soon']) {
      expect(appointmentRef(enc({ ...ids, dt_date_local }))).toEqual({
        kAppointment: '1',
        uid: '2',
      });
    }
  });

  // These go into database filters: anything but a decimal key is refused.
  it('refuses missing, null, numeric or non-decimal ids, and non-JSON', () => {
    for (const body of [
      { uid: '1' },
      { k_appointment: null, uid: '1' },
      { k_appointment: 138943014, uid: '1' },
      { k_appointment: '1&uid=eq.2', uid: '1' },
      { k_appointment: '1', uid: 'x' },
      [],
    ]) {
      expect(appointmentRef(enc(body)), JSON.stringify(body)).toBeNull();
    }
    expect(appointmentRef(new TextEncoder().encode('not json'))).toBeNull();
  });
});

describe('signoffJobLock', () => {
  it("takes the hourly sign-off job's own lock, briefly, under its own run id", async () => {
    const update = vi.fn(() => Promise.resolve([{ job_name: 'lesson_signoff_sync' }]));
    const db = { update } as unknown as SupabaseClient;
    const lock = signoffJobLock(db, K_BUSINESS, () => Date.parse('2026-11-25T23:00:00Z'));
    expect(await lock.acquire()).toBe(true);
    const [table, patch, query] = update.mock.calls[0] as unknown as [string, Row, string];
    expect(table).toBe('sync_job_state');
    expect(query).toContain('job_name=eq.lesson_signoff_sync');
    expect(patch.locked_until).toBe(
      new Date(Date.parse('2026-11-25T23:00:00Z') + SIGNOFF_LOCK_MS).toISOString(),
    );
    expect(String(patch.locked_by)).toMatch(/^wl-webhook-/);
  });
});

describe('isAppointmentTopic - which deliveries reach stage 2', () => {
  // BOTH, and status_updated is the one that matters: it is what WL fires when
  // a lesson is marked attended. Task 041 listed only `...updated`, so every
  // attendance change was dropped (found 3 Dec 2026).
  it('accepts the booking topic AND the attendance-status topic', () => {
    expect(isAppointmentTopic('client.appointment.schedule.updated')).toBe(true);
    expect(isAppointmentTopic('client.appointment.schedule.status_updated')).toBe(true);
    expect(WL_APPOINTMENT_TOPICS).toContain('client.appointment.schedule.status_updated');
  });

  it('accepts nothing else, and tolerates a delivery with no topic header', () => {
    for (const t of [
      null,
      '',
      'client.create',
      'client.appointment.schedule',
      'client.appointment.schedule.updated.extra',
      'CLIENT.APPOINTMENT.SCHEDULE.UPDATED',
    ]) {
      expect(isAppointmentTopic(t), JSON.stringify(t)).toBe(false);
    }
  });
});
