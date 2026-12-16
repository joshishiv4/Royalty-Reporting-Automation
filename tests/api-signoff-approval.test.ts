import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler, { readPaging } from '../api/signoff-approval.js';
import type * as ConfigModule from '../src/config/index.js';
import type { HttpRequest, HttpResponse } from '../src/http/types.js';
import type * as ApprovalModule from '../src/sync/lesson-signoff-approval.js';

// loadConfig delegates to the real implementation, so every test resolves a real
// config object; one test forces a non-config throw through the handler's catch.
const { loadConfigMock } = vi.hoisted(() => ({ loadConfigMock: vi.fn() }));
vi.mock('../src/config/index.js', async () => {
  const actual = await vi.importActual<typeof ConfigModule>('../src/config/index.js');
  loadConfigMock.mockImplementation(actual.loadConfig);
  return { ...actual, loadConfig: loadConfigMock };
});

// The queue reader and the send are tested against a fake database in
// lesson-signoff-approval.test.ts. Here they are mocked so the ROUTE's own job -
// the door, the id check, and which verdict becomes which status - is what gets
// exercised, with no real Supabase or SMTP.
const { awaitingMock, summaryMock, unmappedMock, releaseMock } = vi.hoisted(() => ({
  awaitingMock: vi.fn(),
  summaryMock: vi.fn(),
  unmappedMock: vi.fn(),
  releaseMock: vi.fn(),
}));
// `studioToday` is the REAL one, not a stub: it is a pure function of a clock
// and a timezone, and what this file checks about it is that the route calls it
// at all. A stub would answer whatever it was told and the assertion would hold
// with the field missing from the route entirely.
vi.mock('../src/sync/lesson-signoff-approval.js', async () => {
  const actual = await vi.importActual<typeof ApprovalModule>(
    '../src/sync/lesson-signoff-approval.js',
  );
  return {
    studioToday: actual.studioToday,
    awaitingApproval: awaitingMock,
    awaitingApprovalSummary: summaryMock,
    awaitingMapping: unmappedMock,
    releaseApprovedLesson: releaseMock,
  };
});
vi.mock('../src/supabase/client.js', () => ({ SupabaseClient: class {} }));
// Both builders are stubbed. The route uses `studioSmtpClient` (4 Dec 2026), so
// stubbing only `createSmtpClient` left the route calling undefined and every
// test here answering 500 - which is why this mock names both rather than
// whichever one the route happens to use today.
vi.mock('../src/notify/smtp.js', () => ({
  createSmtpClient: () => ({ send: vi.fn() }),
  studioSmtpClient: () => ({ send: vi.fn() }),
}));

const TOKEN = 'portal-service-token-0000';
const SYNC_TOKEN = 'sync-trigger-token-0000';
const ID = '11111111-2222-3333-4444-555555555555';

/**
 * `url` and `query` are not on `HttpRequest`, and the route reads them the same
 * way - by casting. Vercel populates `query`; a bare Node handler leaves only
 * `url`, and the route has to behave the same under both, so both are exercised.
 */
type Incoming = Partial<HttpRequest> & {
  url?: string;
  query?: Record<string, unknown>;
};

function request(overrides: Incoming = {}): HttpRequest {
  return {
    method: 'GET',
    headers: { authorization: `Bearer ${TOKEN}` },
    ...overrides,
  };
}

function makeResponse() {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  const res: HttpResponse = {
    status(code) {
      sent.status = code;
      return res;
    },
    json(body) {
      sent.body = body;
    },
    setHeader(name, value) {
      sent.headers[name] = value;
    },
  };
  return { res, sent };
}

/** A full valid secret bundle, so loadConfig resolves at all. */
function resolvable(): void {
  vi.stubEnv('APP_ENV', 'dev');
  const env: Record<string, string> = {
    WL_API_HOST: 'wl.example.test',
    WL_AUTH_HOST: 'wl-auth.example.test',
    WL_ID_REGION: '1',
    WL_K_BUSINESS: '111111',
    WL_CLIENT_ID: 'client-id-0000',
    WL_CLIENT_SECRET: 'client-secret-0000',
    SUPABASE_URL: 'https://project.supabase.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-0000',
    GHL_API_HOST: 'ghl.example.test',
    GHL_API_VERSION: '2021-07-28',
    GHL_API_TOKEN: 'ghl-token-0000',
    GHL_LOCATION_ID: 'location-0000',
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
}

/** Everything the sign-off feature needs on top, so the route gets past its 503. */
function configured(): void {
  resolvable();
  vi.stubEnv('SIGNOFF_TO', 'admin@example.test');
  vi.stubEnv('SIGNOFF_START_DATE', '2026-11-24');
  vi.stubEnv('JOTFORM_FORM_HOST', 'form.example.test');
  vi.stubEnv('JOTFORM_FORM_ID', '42');
  vi.stubEnv('SMTP_HOST', 'smtp.example.test');
  vi.stubEnv('SMTP_USER', 'mailer');
  vi.stubEnv('SMTP_PASSWORD', 'mailer-password');
  vi.stubEnv('SMTP_FROM', 'noreply@example.test');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// EVERY GET READS BOTH LISTS, so a test that stubs only the queue would have the
// route count `undefined` and answer 500 - a failure about this stub rather than
// about the route. The default is empty; the cases that care override it.
beforeEach(() => {
  unmappedMock.mockResolvedValue([]);
});

describe('/api/signoff-approval - the door', () => {
  it('refuses when no token is configured - unset means locked', async () => {
    vi.stubEnv('PORTAL_SERVICE_TOKEN', '');
    vi.stubEnv('SYNC_TRIGGER_TOKEN', '');
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.status).toBe(401);
    expect(sent.body).toEqual({ error: 'unauthorized' });
  });

  it('refuses a wrong token with the same response as an unconfigured one', async () => {
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    const { res, sent } = makeResponse();

    await handler(request({ headers: { authorization: 'Bearer nope' } }), res);

    expect(sent.status).toBe(401);
    expect(sent.body).toEqual({ error: 'unauthorized' });
  });

  // THE CRITERION: an unauthenticated call to EITHER endpoint is refused. The
  // send is the one that matters, so it is asserted separately rather than
  // assumed from the GET.
  it('refuses an unauthenticated send, and sends nothing', async () => {
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', headers: {}, url: `/x?id=${ID}` }), res);

    expect(sent.status).toBe(401);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('also accepts the sync trigger token, which is strictly more privileged', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    vi.stubEnv('SYNC_TRIGGER_TOKEN', SYNC_TOKEN);
    awaitingMock.mockResolvedValue([]);
    const { res, sent } = makeResponse();

    await handler(request({ headers: { authorization: `Bearer ${SYNC_TOKEN}` } }), res);

    expect(sent.status).toBe(200);
  });

  it('refuses a method that is neither a read nor a send', async () => {
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    const { res, sent } = makeResponse();

    await handler(request({ method: 'DELETE' }), res);

    expect(sent.status).toBe(405);
  });

  it('never lets a response be cached - the queue changes under the admin', async () => {
    vi.stubEnv('PORTAL_SERVICE_TOKEN', '');
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.headers['Cache-Control']).toBe('no-store');
  });
});

describe('/api/signoff-approval - the queue', () => {
  it('returns the awaiting lessons with the flag they are waiting behind', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([{ id: ID, student_name: 'Test Student' }]);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({
      ok: true,
      require_approval: true,
      count: 1,
      lessons: [{ id: ID, student_name: 'Test Student' }],
    });
  });

  it('answers with the unmapped lessons as their own list, counted separately', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([{ id: ID, student_name: 'Test Student' }]);
    unmappedMock.mockResolvedValue([
      { id: 'u1', student_name: 'Unmapped One' },
      { id: 'u2', student_name: 'Unmapped Two' },
    ]);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    // SEPARATE FIELDS, not more rows in `lessons`: only the queue can be acted
    // on, and a page that merged them would draw a Send button that can only
    // fail. `count` stays the queue's own count for the same reason.
    expect(sent.body).toMatchObject({
      count: 1,
      unmapped_count: 2,
      unmapped: [{ id: 'u1' }, { id: 'u2' }],
    });
    // The date the portal counts every age from. Sent as a date and not as a
    // per-row age: the portal can subtract, but it cannot know which midnight.
    expect((sent.body as { as_of: string }).as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((sent.body as { lessons: unknown[] }).lessons).toHaveLength(1);
  });

  it('says what is missing rather than failing when sign-off is not configured', async () => {
    resolvable();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    // 503, not 500: nothing is broken, the feature is not set up - and the
    // portal can show the admin which settings to set.
    expect(sent.status).toBe(503);
    expect(sent.body).toMatchObject({ ok: false, error: 'lesson sign-off is not configured' });
    expect((sent.body as { missing: string[] }).missing.length).toBeGreaterThan(0);
    expect(awaitingMock).not.toHaveBeenCalled();
  });
});

// PAGED WHEN ASKED (16 Dec 2026): one page of the queue, with the whole queue's
// total and oldest date. Without `page` the read is the one it always was,
// because the portal deploys separately and an older one must keep working.
describe('/api/signoff-approval - paging', () => {
  const lesson = { id: ID, student_name: 'Test Student' };

  it('without ?page: the first 200, no paging fields - what an older portal reads', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([lesson]);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(awaitingMock.mock.calls[0]?.slice(3)).toEqual([200]);
    expect(summaryMock).not.toHaveBeenCalled();
    expect(sent.body).not.toHaveProperty('total');
    expect(sent.body).not.toHaveProperty('page');
  });

  it("?page=3: that page, its size, and the WHOLE queue's total and oldest date", async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([lesson]);
    summaryMock.mockResolvedValue({ total: 221, oldestDateIso: '2026-11-24' });
    const { res, sent } = makeResponse();

    await handler(request({ query: { page: '3' } }), res);

    // limit 25, offset (3 - 1) x 25
    expect(awaitingMock.mock.calls[0]?.slice(3)).toEqual([25, 50]);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({
      count: 1,
      total: 221,
      page: 3,
      page_size: 25,
      oldest_lesson_date_iso: '2026-11-24',
    });
  });

  it('reads ?page and ?limit from the URL when the platform has not parsed a query', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([]);
    summaryMock.mockResolvedValue({ total: 0, oldestDateIso: null });
    const { res, sent } = makeResponse();

    await handler(request({ url: '/api/signoff-approval?page=2&limit=10' }), res);

    expect(awaitingMock.mock.calls[0]?.slice(3)).toEqual([10, 10]);
    expect(sent.body).toMatchObject({
      total: 0,
      page: 2,
      page_size: 10,
      oldest_lesson_date_iso: null,
    });
  });

  it('still returns the unmapped list beside a page', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([lesson]);
    summaryMock.mockResolvedValue({ total: 1, oldestDateIso: '2026-11-24' });
    unmappedMock.mockResolvedValue([{ id: 'u1' }]);
    const { res, sent } = makeResponse();

    await handler(request({ query: { page: '1' } }), res);

    expect(sent.body).toMatchObject({ unmapped_count: 1, unmapped: [{ id: 'u1' }] });
  });
});

describe('readPaging - lenient, because a typo in a URL should show the queue', () => {
  it('is null without a page: the old unpaged read', () => {
    expect(readPaging(null, null)).toBeNull();
    expect(readPaging(null, '10')).toBeNull();
  });

  it('defaults the size to 25', () => {
    expect(readPaging('2', null)).toEqual({ page: 2, limit: 25 });
  });

  it('reads anything that is not a positive whole number as page 1', () => {
    for (const bad of ['0', '-1', '2.5', 'abc', '', '1e3']) {
      expect(readPaging(bad, null)?.page).toBe(1);
    }
  });

  it('holds the size to 1..100 - more is the unbounded read again', () => {
    expect(readPaging('1', '500')?.limit).toBe(100);
    expect(readPaging('1', '100')?.limit).toBe(100);
    expect(readPaging('1', '1')?.limit).toBe(1);
    expect(readPaging('1', '0')?.limit).toBe(25);
    expect(readPaging('1', 'x')?.limit).toBe(25);
  });
});

describe('/api/signoff-approval - the immediate send', () => {
  it('sends the named lesson and reports it sent', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    releaseMock.mockResolvedValue({ kind: 'sent' });
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', query: { id: ID } }), res);

    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ ok: true, kind: 'sent' });
    expect(releaseMock).toHaveBeenCalledOnce();
    expect(vi.mocked(releaseMock).mock.calls[0]?.[3]).toBe(ID);
  });

  it('reads the id from the URL when the platform has not parsed a query', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    releaseMock.mockResolvedValue({ kind: 'sent' });
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', url: `/api/signoff-approval?id=${ID}` }), res);

    expect(sent.status).toBe(200);
    expect(vi.mocked(releaseMock).mock.calls[0]?.[3]).toBe(ID);
  });

  it('refuses a send with no id', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST' }), res);

    expect(sent.status).toBe(400);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  // `id` goes into a PostgREST filter. A value carrying `&` or `=` would add
  // conditions of its own, so it is refused before it reaches the database
  // rather than relying on the column type to save it.
  it('refuses an id that is not a uuid, before any filter is built', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    for (const bad of ['not-a-uuid', `${ID}&status=eq.sent`, '1', `${ID}x`]) {
      const { res, sent } = makeResponse();
      await handler(request({ method: 'POST', query: { id: bad } }), res);
      expect(sent.status, bad).toBe(400);
    }
    expect(releaseMock).not.toHaveBeenCalled();
  });

  // A send that did not happen is an answer about the lesson, not a server
  // error. 500 for all of these would turn "no longer attended" into "something
  // went wrong", which is the message that gets ignored.
  it('reports a refusal as itself, with a 200', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    for (const kind of ['not-due', 'not-attended', 'no-parent', 'missing-detail']) {
      releaseMock.mockResolvedValue({ kind });
      const { res, sent } = makeResponse();

      await handler(request({ method: 'POST', query: { id: ID } }), res);

      expect(sent.status, kind).toBe(200);
      expect(sent.body, kind).toEqual({ ok: false, kind });
    }
  });

  // A FAILED SEND IS NOT A LOST APPROVAL. 502 tells the portal the service could
  // not deliver, and the portal has already recorded the approval - so the
  // release pass sends it on its next run with nobody re-clicking.
  it('reports a failed send as 502, with the detail', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    releaseMock.mockResolvedValue({ kind: 'send-failed', detail: 'relay refused' });
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', query: { id: ID } }), res);

    expect(sent.status).toBe(502);
    expect(sent.body).toEqual({ ok: false, kind: 'send-failed', detail: 'relay refused' });
  });
});

describe('/api/signoff-approval - failures leak nothing', () => {
  it('reduces a non-config error to its class name', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    loadConfigMock.mockRejectedValueOnce(new TypeError('https://secret.host.example/path'));
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.status).toBe(500);
    expect(sent.body).toEqual({
      ok: false,
      error: 'the request could not be handled',
      detail: 'TypeError',
    });
    expect(JSON.stringify(sent.body)).not.toContain('secret.host.example');
  });
});

// ---------------------------------------------------------------------------
// Task 045: the flag the portal reads, and the verdict it shows
// ---------------------------------------------------------------------------

describe('/api/signoff-approval - the chosen recipient (task 045)', () => {
  it('tells the portal whether the address field may be shown', async () => {
    configured();
    vi.stubEnv('SIGNOFF_ALLOW_TEST_RECIPIENT', 'true');
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([]);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.body).toMatchObject({ ok: true, allow_test_recipient: true });
  });

  it('says so when it may not, so the portal hides the field by default', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    awaitingMock.mockResolvedValue([]);
    const { res, sent } = makeResponse();

    await handler(request(), res);

    expect(sent.body).toMatchObject({ allow_test_recipient: false });
  });

  // THE RECIPIENT IS NOT A PARAMETER. It was, in the first version, and that
  // put it outside the stored approval the release pass falls back on: a
  // timed-out call would have been released to the PARENT an hour later. The
  // address now travels with the approval, so this route takes an id and
  // nothing else - and a stray ?to= changes nothing about where a form goes.
  it('ignores a ?to=, because the row says where the lesson is addressed', async () => {
    configured();
    vi.stubEnv('SIGNOFF_ALLOW_TEST_RECIPIENT', 'true');
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    releaseMock.mockResolvedValue({ kind: 'sent' });
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', query: { id: ID, to: 'tester@example.test' } }), res);

    expect(sent.status).toBe(200);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    // Five arguments: db, smtp, signoff, id, now. No recipient among them.
    expect(releaseMock.mock.calls[0]).toHaveLength(5);
  });

  // 200 and not 500: "this deployment does not allow that" is an answer about
  // the lesson, and the portal shows it to the admin as itself.
  it('passes an override-not-allowed verdict through as itself', async () => {
    configured();
    vi.stubEnv('PORTAL_SERVICE_TOKEN', TOKEN);
    releaseMock.mockResolvedValue({ kind: 'override-not-allowed' });
    const { res, sent } = makeResponse();

    await handler(request({ method: 'POST', query: { id: ID } }), res);

    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ ok: false, kind: 'override-not-allowed' });
  });
});
