import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeWlWebhookRoute, type WlWebhookRouteDeps } from '../api/wellnessliving-webhook.js';
import type { AppConfig } from '../src/config/schema.js';
import {
  diagnoseWlRejection,
  summariseWlDelivery,
  wlSignatureMatches,
  wlSignatureScheme,
} from '../src/http/wl-webhook.js';

/**
 * WellnessLiving's webhook, stage 1 of task 041: the signature check against the
 * RAW body, the status codes WellnessLiving's retries depend on, and a log line
 * that says what arrived without leaking the key, the business id or personal data.
 */

const KEY = 'wl-webhook-key-0123456789abcdef';
const BUSINESS = '424242';
const CLIENT_SECRET = 'wl-client-secret-0123456789';
const URL_ = 'https://app.example.test/api/wellnessliving-webhook';

const CONFIG = {
  wl: { kBusiness: BUSINESS, clientId: 'wl-client-id-000', clientSecret: CLIENT_SECRET },
  runtime: { logLevel: 'info' },
  supabase: {},
  signoff: { drive: {} },
} as unknown as AppConfig;

/** A V2-shaped body, written by hand: NOT JSON.stringify's spacing or escaping. */
const RAW =
  '{"meta_data":{"version":"2","topic":"schedule.visit"},' +
  '"data":{"k_visit":"0012345","uid":"0067890","k_business":"424242",' +
  '"text_name":"Pat Example","url":"https:\\/\\/x.example.test\\/a"}}';

const sign = (body: string | Uint8Array, key = KEY) =>
  createHmac('sha256', key).update(body).digest('base64');

function delivery(body: string, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Wellnessliving.Webhook',
      'x-topic': 'schedule.visit',
      'x-business_id': BUSINESS,
      'x-generated_at': '2026-11-30T10:00:00Z',
      'x-signature-256': sign(body),
      ...headers,
    },
    body,
  });
}

function route(over: Partial<WlWebhookRouteDeps> = {}) {
  const started: Array<Promise<unknown>> = [];
  const logged: string[] = [];
  const deps: WlWebhookRouteDeps = {
    waitUntil: (p) => {
      started.push(p);
    },
    loadConfig: () => Promise.resolve(CONFIG),
    write: (line) => logged.push(line),
    record: () => Promise.resolve(() => Promise.resolve()),
    ...over,
  };
  return { POST: makeWlWebhookRoute(deps), started, logged };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('wlSignatureMatches - base64 HMAC-SHA256 over the raw bytes', () => {
  const bytes = new TextEncoder().encode(RAW);

  it('accepts the signature WellnessLiving would send', () => {
    expect(wlSignatureMatches(bytes, sign(RAW), KEY)).toBe(true);
  });

  it('refuses a wrong key, a missing header and an unset key', () => {
    expect(wlSignatureMatches(bytes, sign(RAW, 'another-key-0000000000'), KEY)).toBe(false);
    expect(wlSignatureMatches(bytes, null, KEY)).toBe(false);
    expect(wlSignatureMatches(bytes, '', KEY)).toBe(false);
    expect(wlSignatureMatches(bytes, sign(RAW, ''), '')).toBe(false);
    expect(wlSignatureMatches(bytes, sign(RAW), undefined)).toBe(false);
  });

  // WL's guide: "Treating the signature as hex instead of base64".
  it('refuses the right HMAC written in hex', () => {
    const hex = createHmac('sha256', KEY).update(RAW).digest('hex');
    expect(wlSignatureMatches(bytes, hex, KEY)).toBe(false);
  });

  // WL's guide: "Everything fails - trailing whitespace/newline in the stored key".
  it('tolerates a stored key pasted with a trailing newline', () => {
    expect(wlSignatureMatches(bytes, sign(RAW), `${KEY}\n`)).toBe(true);
  });

  it('refuses a body changed by one byte', () => {
    const changed = new TextEncoder().encode(RAW.replace('0012345', '0012346'));
    expect(wlSignatureMatches(changed, sign(RAW), KEY)).toBe(false);
  });
});

/**
 * What WL really sends (measured 30 Nov 2026): V1, base64 of the HEX TEXT of
 * HMAC-SHA256, over the body without `meta_data` as PHP's json_encode writes it.
 * That and the guide's V2 scheme are the only two accepted; the other five
 * candidates tried to find it were dropped.
 */
describe("wlSignatureScheme - WL's real V1 signature, and the guide's V2", () => {
  const bytes = new TextEncoder().encode(RAW);
  const parsed = JSON.parse(RAW) as Record<string, unknown>;
  const rest = { ...parsed };
  delete rest.meta_data;
  const v1 = JSON.stringify(rest);
  const v1Php = v1.replace(/\//g, '\\/');

  /** PHP's base64_encode(hash_hmac('sha256', $body, $key)) - the hex TEXT, encoded. */
  const hexText = (body: string, key = KEY) =>
    Buffer.from(createHmac('sha256', key).update(body).digest('hex')).toString('base64');
  const sha512 = (body: string, key = KEY) =>
    createHmac('sha512', key).update(body).digest('base64');

  it("the guide's V2 scheme is accepted, and named", () => {
    expect(wlSignatureScheme(bytes, sign(RAW), KEY)).toBe('sha256/whole');
  });

  it("WL's real V1 scheme is accepted, named, and 88 characters like the real header", () => {
    expect(v1Php).not.toBe(v1);
    expect(hexText(v1Php)).toHaveLength(88);
    expect(wlSignatureScheme(bytes, hexText(v1Php), KEY)).toBe('sha256-hex-text/without-meta-php');
    expect(wlSignatureMatches(bytes, hexText(v1Php), KEY)).toBe(true);
  });

  // PHP's json_encode writes é as é; the rebuild must too.
  it('V1 over non-ASCII text is accepted', () => {
    const body = '{"meta_data":{"version":"1"},"text_note":"café"}';
    const sig = hexText('{"text_note":"caf\\u00e9"}');
    expect(wlSignatureScheme(new TextEncoder().encode(body), sig, KEY)).toBe(
      'sha256-hex-text/without-meta-php',
    );
  });

  it.each([
    ['hex text over the whole body', () => hexText(RAW)],
    ['hex text over the V1 body, not PHP-encoded', () => hexText(v1)],
    ['SHA-512 over the whole body', () => sha512(RAW)],
    ['SHA-512 over the V1 body', () => sha512(v1)],
    ['SHA-512 over the PHP-encoded V1 body', () => sha512(v1Php)],
  ])('a dropped candidate is refused: %s', (_name, sig) => {
    expect(sig()).toHaveLength(88);
    expect(wlSignatureScheme(bytes, sig(), KEY)).toBeNull();
  });

  it('V1 under the wrong key, or over a changed body, is refused', () => {
    expect(wlSignatureScheme(bytes, hexText(v1Php, 'nope-0000'), KEY)).toBeNull();
    const changed = new TextEncoder().encode(RAW.replace('0012345', '0012346'));
    expect(wlSignatureScheme(changed, hexText(v1Php), KEY)).toBeNull();
  });

  // The known V1 gap, pinned so it is not forgotten: PHP writes a float as 1.0,
  // JSON.parse reads it as 1, and the rebuilt body no longer matches. Switching
  // the subscription to V2 is the fix; until then such a delivery is a 401.
  it('V1 cannot rebuild a float PHP wrote as 1.0 - a known gap, refused', () => {
    const body = '{"meta_data":{"version":"1"},"m_amount":1.0}';
    const sig = hexText('{"m_amount":1.0}');
    expect(wlSignatureScheme(new TextEncoder().encode(body), sig, KEY)).toBeNull();
  });

  it('the route answers 200 to a V1 signature and logs the scheme', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route();
    const res = await r.POST(delivery(RAW, { 'x-signature-256': hexText(v1Php) }));
    expect(res.status).toBe(200);
    await Promise.all(r.started);
    expect(JSON.parse(r.logged[0] ?? '')).toMatchObject({
      msg: 'wl_webhook_received',
      scheme: 'sha256-hex-text/without-meta-php',
    });
  });

  it('a refused 88-character hex-text signature is recognised without the key', () => {
    const d = diagnoseWlRejection(bytes, hexText(RAW, 'nope-0000'), KEY);
    expect(d.signature.decoded).toEqual({ bytes: 64, isHexText: true });
    const s = diagnoseWlRejection(bytes, sha512(RAW, 'nope-0000'), KEY);
    expect(s.signature.decoded).toEqual({ bytes: 64, isHexText: false });
  });
});

describe('/api/wellnessliving-webhook - the door', () => {
  // WL times out after 5 s. The answer must not wait for the work: here the work
  // is held until after the answer has been read.
  it('a valid signature: 200 at once, and the log line is written after the answer', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    let release: (c: AppConfig) => void = () => undefined;
    const held = new Promise<AppConfig>((resolve) => {
      release = resolve;
    });
    const r = route({ loadConfig: () => held });
    const res = await r.POST(delivery(RAW));
    expect(res.status).toBe(200);
    expect(r.started).toHaveLength(1);
    expect(r.logged).toEqual([]);
    release(CONFIG);
    await Promise.all(r.started);
    // The delivery is logged, and `wl_webhook_received` is the FIRST thing said
    // about it. How many lines follow is the gate's business, not this test's -
    // this one guards the ORDER: nothing is written before the answer.
    expect(r.logged.length).toBeGreaterThan(0);
    expect(JSON.parse(r.logged[0] ?? '{}')).toMatchObject({ msg: 'wl_webhook_received' });
  });

  // The acceptance criterion in task 041: the RAW bytes are what is checked. The
  // same content, parsed and serialised again, has a different key order and
  // `/` where WL sent `\/` - and must NOT pass with the signature of the raw
  // body... while the raw body itself, exactly as sent, does.
  it('verifies the raw bytes, not a parsed-and-reserialised body', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const reserialised = JSON.stringify(JSON.parse(RAW) as unknown);
    expect(reserialised).not.toBe(RAW);
    const r = route();
    expect((await r.POST(delivery(RAW))).status).toBe(200);
    expect((await r.POST(delivery(reserialised, { 'x-signature-256': sign(RAW) }))).status).toBe(
      401,
    );
  });

  // A refusal is still a 401 (WL retries), but it is now LOGGED with its reason,
  // and never as a "received" line.
  it('a wrong or missing signature: 401, and a wl_webhook_rejected line with the reason', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route();
    expect(
      (await r.POST(delivery(RAW, { 'x-signature-256': sign(RAW, 'nope-0000000000') }))).status,
    ).toBe(401);
    const bare = delivery(RAW);
    const noSig = new Request(bare, { headers: new Headers(bare.headers) });
    noSig.headers.delete('x-signature-256');
    expect((await r.POST(noSig)).status).toBe(401);
    await Promise.all(r.started);
    const lines = r.logged.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l.msg, l.level, l.reason])).toEqual([
      ['wl_webhook_rejected', 'warn', 'mismatch'],
      ['wl_webhook_rejected', 'warn', 'no-signature'],
    ]);
    expect(lines[0]).toMatchObject({ userAgentIsWl: true, topic: 'schedule.visit' });
  });

  // An unset key LOCKS the route: 401, so WellnessLiving keeps retrying for 3
  // days instead of being told the event was delivered.
  it('refuses everything while WL_WEBHOOK_KEY is unset, and says so in the log', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', '');
    const r = route();
    expect((await r.POST(delivery(RAW, { 'x-signature-256': sign(RAW, '') }))).status).toBe(401);
    expect((await r.POST(delivery(RAW))).status).toBe(401);
    await Promise.all(r.started);
    expect(r.logged.map((l) => (JSON.parse(l) as { reason: string }).reason)).toEqual([
      'no-key',
      'no-key',
    ]);
  });

  // The diagnosis must never put the key or a signature into the log - not the
  // presented one, not the expected one, not any alternative it tried.
  it('a rejected line carries no key and no signature', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route();
    const wrong = sign(RAW, 'nope-0000000000');
    await r.POST(delivery(RAW, { 'x-signature-256': wrong }));
    await Promise.all(r.started);
    const line = r.logged[0] ?? '';
    expect(line).toContain('wl_webhook_rejected');
    for (const s of [
      KEY,
      wrong,
      sign(RAW),
      createHmac('sha256', KEY).update(RAW).digest('hex'),
      BUSINESS,
      'Pat Example',
    ]) {
      expect(line).not.toContain(s);
    }
  });

  it('logs topic, version, field names and ids - and no names, key or business id', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route();
    await r.POST(delivery(RAW));
    await Promise.all(r.started);
    const line = r.logged[0] ?? '';
    expect(JSON.parse(line)).toMatchObject({
      msg: 'wl_webhook_received',
      scheme: 'sha256/whole',
      topic: 'schedule.visit',
      business: 'ours',
      version: '2',
      json: true,
      ids: { 'data.k_visit': '0012345', 'data.uid': '0067890' },
    });
    expect((JSON.parse(line) as { fields: string[] }).fields).toContain('data.text_name');
    expect(line).not.toContain('Pat Example');
    expect(line).not.toContain(KEY);
    expect(line).not.toContain(BUSINESS);
    expect(line).not.toContain(sign(RAW));
  });

  // Defence in depth: should the key ever arrive INSIDE an id field, the
  // logger's redaction still removes it.
  it('redacts the key even when a delivery carries it in an id field', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const body = `{"meta_data":{"version":"2"},"k_visit":"${KEY}"}`;
    const r = route();
    expect((await r.POST(delivery(body))).status).toBe(200);
    await Promise.all(r.started);
    expect(r.logged[0]).not.toContain(KEY);
  });

  it('still logs when config cannot be read, with the business unknown', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route({ loadConfig: () => Promise.reject(new Error('no config')) });
    expect((await r.POST(delivery(RAW))).status).toBe(200);
    await Promise.all(r.started);
    expect(JSON.parse(r.logged[0] ?? '{}')).toMatchObject({
      configRead: false,
      business: 'unknown',
      topic: 'schedule.visit',
    });
  });

  it('a delivery for another business is acknowledged and logged as other', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = route();
    expect((await r.POST(delivery(RAW, { 'x-business_id': '999' }))).status).toBe(200);
    await Promise.all(r.started);
    expect(JSON.parse(r.logged[0] ?? '{}')).toMatchObject({ business: 'other' });
  });
});

describe('summariseWlDelivery', () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it('a signed body that is not JSON is reported as such, not thrown', () => {
    const s = summariseWlDelivery(headers({}), new TextEncoder().encode('not json'), BUSINESS);
    expect(s).toMatchObject({ json: false, fields: [], ids: {}, version: null, bytes: 8 });
  });

  it('prints an odd header value as a placeholder, not verbatim', () => {
    const s = summariseWlDelivery(
      headers({ 'x-topic': 'a b <script>' }),
      new TextEncoder().encode('{}'),
      BUSINESS,
    );
    expect(s.topic).toBe('[unprintable]');
  });

  it('never logs k_business, wherever it appears', () => {
    const s = summariseWlDelivery(
      headers({}),
      new TextEncoder().encode('{"a":{"k_business":"424242","k_location":"7"}}'),
      BUSINESS,
    );
    expect(s.ids).toEqual({ 'a.k_location': '7' });
  });
});

describe('diagnoseWlRejection - which alternative scheme would have matched', () => {
  const bytes = new TextEncoder().encode(RAW);
  const parsed = JSON.parse(RAW) as Record<string, unknown>;
  const rest = { ...parsed };
  delete rest.meta_data;
  const v1 = JSON.stringify(rest);
  const v1Php = v1.replace(/\//g, '\\/');

  const none = {
    v1WithoutMetaData: false,
    v1WithoutMetaDataPhp: false,
    hexDigest: false,
    keyBase64Decoded: false,
    keyHexDecoded: false,
    trimmedBody: false,
  };

  it('a plain wrong key: mismatch, and no alternative matches', () => {
    const d = diagnoseWlRejection(bytes, sign(RAW, 'nope-0000000000'), KEY);
    expect(d).toEqual({
      reason: 'mismatch',
      signature: {
        present: true,
        length: 44,
        shape: 'base64',
        decoded: { bytes: 32, isHexText: false },
      },
      wouldMatch: none,
    });
  });

  it('a V1 signature (body without meta_data) is recognised', () => {
    expect(diagnoseWlRejection(bytes, sign(v1), KEY).wouldMatch).toEqual({
      ...none,
      v1WithoutMetaData: true,
    });
  });

  it("a V1 signature written PHP's way (slashes escaped) is recognised", () => {
    expect(v1Php).not.toBe(v1);
    expect(diagnoseWlRejection(bytes, sign(v1Php), KEY).wouldMatch).toEqual({
      ...none,
      v1WithoutMetaDataPhp: true,
    });
  });

  // PHP's json_encode writes é as é by default; JSON.stringify writes é.
  it('a PHP-style V1 signature over non-ASCII text is recognised', () => {
    const body = '{"meta_data":{"version":"2"},"text_note":"café"}';
    const php = '{"text_note":"caf\\u00e9"}';
    const d = diagnoseWlRejection(new TextEncoder().encode(body), sign(php), KEY);
    expect(d.wouldMatch).toEqual({ ...none, v1WithoutMetaDataPhp: true });
  });

  it('a hex digest is recognised, and its shape reported as hex', () => {
    const hex = createHmac('sha256', KEY).update(RAW).digest('hex');
    const d = diagnoseWlRejection(bytes, hex, KEY);
    expect(d.signature).toEqual({ present: true, length: 64, shape: 'hex', decoded: null });
    expect(d.wouldMatch).toEqual({ ...none, hexDigest: true });
  });

  it('a key meant to be base64-decoded is recognised', () => {
    const b64Key = Buffer.from('raw-key-bytes-0123456789').toString('base64');
    const sig = createHmac('sha256', Buffer.from(b64Key, 'base64')).update(RAW).digest('base64');
    expect(diagnoseWlRejection(bytes, sig, b64Key).wouldMatch).toMatchObject({
      keyBase64Decoded: true,
    });
  });

  it('a key meant to be hex-decoded is recognised', () => {
    // Built at runtime: a hex literal here looks like an API key to gitleaks.
    const hexKey = Buffer.from('fake-hex-key-for-tests').toString('hex');
    const sig = createHmac('sha256', Buffer.from(hexKey, 'hex')).update(RAW).digest('base64');
    expect(diagnoseWlRejection(bytes, sig, hexKey).wouldMatch).toMatchObject({
      keyHexDecoded: true,
    });
  });

  it('a body that gained whitespace on the way is recognised', () => {
    const padded = new TextEncoder().encode(`${RAW}\n`);
    expect(diagnoseWlRejection(padded, sign(RAW), KEY).wouldMatch).toEqual({
      ...none,
      trimmedBody: true,
    });
  });

  it('no key and no signature are reasons of their own, with nothing tried', () => {
    expect(diagnoseWlRejection(bytes, sign(RAW), '')).toMatchObject({
      reason: 'no-key',
      wouldMatch: null,
    });
    expect(diagnoseWlRejection(bytes, null, KEY)).toEqual({
      reason: 'no-signature',
      signature: { present: false, length: 0, shape: 'none', decoded: null },
      wouldMatch: null,
    });
  });
});

/**
 * Stage 2's door: which deliveries are acted on, and what is logged. The work
 * itself is tests/wl-appointment-event.test.ts; here it is a fake.
 */
describe('/api/wellnessliving-webhook - stage 2, acting on an appointment', () => {
  const TOPIC = 'client.appointment.schedule.updated';
  const BODY =
    '{"meta_data":{"version":"2"},"k_appointment":"138943014","uid":"38395038",' +
    '"client":{"s_first_name":"Pat"}}';
  const READY = {
    ...CONFIG,
    signoff: {
      to: 'admin@example.test',
      startDate: '2026-11-24',
      classes: ['Music For Everyone'],
      formHost: 'form.example.test',
      formId: '42',
      drive: {},
    },
    smtp: { host: 'smtp.example.test' },
  } as unknown as AppConfig;

  const appointment = (headers: Record<string, string> = {}) =>
    delivery(BODY, { 'x-topic': TOPIC, ...headers });

  function acting(
    act: WlWebhookRouteDeps['act'] = () =>
      Promise.resolve({ kind: 'signoff', result: { kind: 'sent' } } as const),
    config: AppConfig = READY,
  ) {
    const calls: unknown[] = [];
    const r = route({
      loadConfig: () => Promise.resolve(config),
      act: (c, ref) => {
        calls.push(ref);
        return act(c, ref);
      },
    });
    return { ...r, calls };
  }

  const lines = (logged: string[]) => logged.map((l) => JSON.parse(l) as Record<string, unknown>);

  it('acts on an appointment for our business, after the 200, and logs the outcome', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = acting();
    const res = await r.POST(appointment());
    expect(res.status).toBe(200);
    await Promise.all(r.started);
    expect(r.calls).toEqual([{ kAppointment: '138943014', uid: '38395038' }]);
    expect(lines(r.logged)).toMatchObject([
      { msg: 'wl_webhook_received' },
      { msg: 'wl_webhook_acted', kAppointment: '138943014', result: { kind: 'signoff' } },
    ]);
    // The client's name is in the body; it never reaches a log line.
    expect(r.logged.join('\n')).not.toContain('Pat');
  });

  // THE REASON THIS TOPIC IS LISTED (3 Dec 2026). Marking a lesson attended -
  // the one event stage 2 exists for - fires `...status_updated`, not the
  // `...updated` task 041 measured. Gating on `...updated` alone dropped every
  // attendance change silently. Narrow the gate back to one topic and this fails.
  it('acts on an attendance change, which arrives under the status_updated topic', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = acting();
    const res = await r.POST(
      appointment({ 'x-topic': 'client.appointment.schedule.status_updated' }),
    );
    expect(res.status).toBe(200);
    await Promise.all(r.started);
    expect(r.calls).toEqual([{ kAppointment: '138943014', uid: '38395038' }]);
    expect(lines(r.logged)).toMatchObject([
      { msg: 'wl_webhook_received' },
      { msg: 'wl_webhook_acted' },
    ]);
  });

  it('does not act on another topic, or for another business', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    for (const headers of [{ 'x-topic': 'client.create' }, { 'x-business_id': '999999' }]) {
      const r = acting();
      expect((await r.POST(appointment(headers))).status).toBe(200);
      await Promise.all(r.started);
      expect(r.calls, JSON.stringify(headers)).toEqual([]);
    }
  });

  // A DROP IS NEVER SILENT. Without its own line, an unlisted topic and a
  // delivery that was acted on look the same in the log: `wl_webhook_received`
  // and nothing after it. That is how the status_updated gap stayed invisible.
  it('says WHY a delivery was not acted on, and names the topic', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const cases = [
      [{ 'x-topic': 'client.create' }, 'other-topic'],
      [{ 'x-business_id': '999999' }, 'other-business'],
    ] as const;
    for (const [headers, reason] of cases) {
      const r = acting();
      expect((await r.POST(appointment(headers))).status).toBe(200);
      await Promise.all(r.started);
      expect(lines(r.logged)[1], JSON.stringify(headers)).toMatchObject({
        msg: 'wl_webhook_not_acted',
        reason,
      });
    }
  });

  it('never acts on a refused delivery', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = acting();
    expect((await r.POST(appointment({ 'x-signature-256': sign(BODY, 'nope-0000') }))).status).toBe(
      401,
    );
    await Promise.all(r.started);
    expect(r.calls).toEqual([]);
  });

  it('without the sign-off settings: not acted, and the missing NAMES logged', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = acting(undefined, { ...READY, smtp: { host: null } } as unknown as AppConfig);
    expect((await r.POST(appointment())).status).toBe(200);
    await Promise.all(r.started);
    expect(r.calls).toEqual([]);
    expect(lines(r.logged)[1]).toMatchObject({
      msg: 'wl_webhook_not_acted',
      reason: 'signoff-not-configured',
    });
    expect(lines(r.logged)[1]?.missing).toContain('SMTP_HOST');
  });

  /** The deliveries recorded for the daily digest, and the outcome of each. */
  function recording(act?: WlWebhookRouteDeps['act'], config: AppConfig = READY) {
    const steps: unknown[] = [];
    const r = route({
      loadConfig: () => Promise.resolve(config),
      act:
        act ??
        (() => {
          steps.push('act');
          return Promise.resolve({ kind: 'not-attended', idVisit: '1' } as const);
        }),
      record: (_c, d) => {
        steps.push(d);
        return Promise.resolve((result) => {
          steps.push(result);
          return Promise.resolve();
        });
      },
    });
    return { ...r, steps };
  }
  const IDS = { topic: TOPIC, kAppointment: '138943014', uid: '38395038' };

  it('records the delivery BEFORE the work, and its outcome after', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = recording();
    await r.POST(appointment());
    await Promise.all(r.started);
    expect(r.steps).toEqual([IDS, 'act', { outcome: 'not-attended', reason: '1' }]);
  });

  it('records a failure, and a delivery that was never acted on', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const failed = recording(() => Promise.reject(new Error('no')));
    await failed.POST(appointment());
    await Promise.all(failed.started);
    expect(failed.steps).toEqual([IDS, { outcome: 'failed', reason: null }]);

    const other = recording();
    await other.POST(appointment({ 'x-topic': 'client.create' }));
    await Promise.all(other.started);
    expect(other.steps[1]).toEqual({ outcome: 'not-acted', reason: 'other-topic' });

    const unset = recording(undefined, { ...READY, smtp: { host: null } } as unknown as AppConfig);
    await unset.POST(appointment());
    await Promise.all(unset.started);
    expect(unset.steps).toEqual([IDS, { outcome: 'not-acted', reason: 'signoff-not-configured' }]);
  });

  it('records neither a refused delivery nor another business', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const headers = [{ 'x-signature-256': sign(BODY, 'nope-0000') }, { 'x-business_id': '999999' }];
    for (const h of headers) {
      const r = recording();
      await r.POST(appointment(h));
      await Promise.all(r.started);
      expect(r.steps, JSON.stringify(h)).toEqual([]);
    }
  });

  // A sign-off matters more than the note saying it happened.
  it('still acts when the record cannot be written, and says so', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const calls: unknown[] = [];
    for (const record of [
      () => Promise.reject(new Error('table missing')),
      () => Promise.resolve(() => Promise.reject(new Error('table missing'))),
    ]) {
      const r = route({
        loadConfig: () => Promise.resolve(READY),
        act: (_c, ref) => {
          calls.push(ref);
          return Promise.resolve({ kind: 'not-eligible' } as const);
        },
        record,
      });
      expect((await r.POST(appointment())).status).toBe(200);
      await Promise.all(r.started);
      const msgs = lines(r.logged).map((l) => l.msg);
      expect(msgs).toContain('wl_webhook_acted');
      expect(msgs).toContain('wl_webhook_record_failed');
    }
    expect(calls).toHaveLength(2);
  });

  // The answer was already 200: a failure is logged for the hourly sync to cover.
  it('a failure in the work is logged, scrubbed of credentials, and the answer stays 200', async () => {
    vi.stubEnv('WL_WEBHOOK_KEY', KEY);
    const r = acting(() => Promise.reject(new Error(`WL said no to ${CLIENT_SECRET}`)));
    expect((await r.POST(appointment())).status).toBe(200);
    await Promise.all(r.started);
    expect(lines(r.logged)[1]).toMatchObject({ msg: 'wl_webhook_act_failed' });
    expect(r.logged.join('\n')).not.toContain(CLIENT_SECRET);
  });
});
