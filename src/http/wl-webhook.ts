import { createHmac } from 'node:crypto';
import { secretMatches } from './bearer.js';

/**
 * WellnessLiving's V2 webhook: the signature check, and what of a delivery is
 * safe to log (task 041, stage 1 - listen only).
 *
 * THE SIGNATURE IS OVER THE RAW BYTES. WellnessLiving signs
 * `base64(HMAC-SHA256(webhook_key, raw body))`, the WHOLE body including
 * `meta_data` (V2; V1 left it out), and sends it in `X-Signature-256`. A body
 * that is parsed and serialised again can differ in key order, spacing, `\/`
 * escaping or unicode escaping, and then the signature no longer matches - their
 * guide's first listed pitfall. So this takes the bytes as they arrived, and the
 * caller parses only after it says yes.
 *
 * Base64, not hex: a hex digest of the right HMAC is still refused.
 */
export function wlSignatureMatches(
  rawBody: Uint8Array,
  presented: string | null,
  key: string | undefined,
): boolean {
  return wlSignatureScheme(rawBody, presented, key) !== null;
}

/**
 * Which signing scheme a delivery's signature matched, or null for none.
 *
 * THE GUIDE IS NOT WHAT WL SENDS (measured 30 Nov 2026). Every real delivery was
 * refused, and the logged diagnosis said the header is 88 base64 characters. The
 * guide's scheme makes 44 (32 bytes). 88 is 64 bytes, which two things produce:
 *
 * - `sha256-hex-text`: base64 of the HEX TEXT of an HMAC-SHA256. PHP's
 *   `base64_encode(hash_hmac('sha256', $body, $key))`, the guide's own line with
 *   its `true` (raw output) left off. WL runs on PHP; this is the prime suspect.
 * - `sha512`: base64 of a raw HMAC-SHA512.
 *
 * Which body is signed is also unknown: the deliveries seen carry
 * `meta_data.version "1"`, and V1 signed the body WITHOUT `meta_data`.
 *
 * So the documented scheme is tried first, then each 64-byte candidate over the
 * whole body and the V1 bodies. Accepting any of them is safe: every one is an
 * HMAC under OUR key, which nobody without it can produce. The route logs which
 * one matched; once that is known, narrow this list to it.
 */
export type WlSignatureScheme =
  | 'sha256/whole'
  | `${'sha256-hex-text' | 'sha512'}/${'whole' | 'without-meta' | 'without-meta-php'}`;

export function wlSignatureScheme(
  rawBody: Uint8Array,
  presented: string | null,
  key: string | undefined,
): WlSignatureScheme | null {
  // Trailing whitespace on the stored key is the "everything fails" row of WL's
  // troubleshooting table; an env var pasted with a newline is the usual way in.
  const secret = key?.trim();
  if (secret === undefined || secret.length === 0) return null;
  const sig = presented?.trim();
  // secretMatches is the constant-time compare the guide asks for, and refuses
  // an empty or missing header.
  const documented = createHmac('sha256', secret).update(rawBody).digest('base64');
  if (secretMatches(sig, documented)) return 'sha256/whole';
  // The candidates all make 88 characters; anything else cannot be one of them,
  // so a wrong 44-character signature costs no more than before.
  if (sig?.length !== 88) return null;

  const { withoutMeta, withoutMetaPhp } = v1Bodies(rawBody);
  const bodies = [
    ['whole', rawBody],
    ['without-meta', withoutMeta],
    ['without-meta-php', withoutMetaPhp],
  ] as const;
  for (const [name, body] of bodies) {
    if (body === null) continue;
    const hexText = createHmac('sha256', secret).update(body).digest('hex');
    if (secretMatches(sig, Buffer.from(hexText).toString('base64'))) {
      return `sha256-hex-text/${name}`;
    }
    if (secretMatches(sig, createHmac('sha512', secret).update(body).digest('base64'))) {
      return `sha512/${name}`;
    }
  }
  return null;
}

/** The body as V1 signed it (no `meta_data`), plain and as PHP writes JSON. */
function v1Bodies(rawBody: Uint8Array): {
  withoutMeta: string | null;
  withoutMetaPhp: string | null;
} {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rest: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
      delete rest.meta_data;
      return { withoutMeta: JSON.stringify(rest), withoutMetaPhp: phpJson(rest) };
    }
  } catch {
    // Not JSON: there is no V1 body to rebuild.
  }
  return { withoutMeta: null, withoutMetaPhp: null };
}

/**
 * Why a delivery was refused, and whether a LIKELY ALTERNATIVE signing scheme
 * would have accepted it - so a log line can tell "the key is wrong" apart from
 * "WellnessLiving signs differently from its guide".
 *
 * Measured 30 Nov 2026: about 30 deliveries from WellnessLiving's User-Agent were
 * refused 401 in the first minutes after deploy, while a test signed exactly as
 * the guide says passed. The route logged nothing for a refusal, so the cause
 * could not be seen. This exists to make the next one visible.
 *
 * Only booleans and lengths come out. The key, the expected signature and the
 * presented one are never returned, so nothing here can leak them.
 */
export interface WlRejectionDiagnosis {
  readonly reason: 'no-key' | 'no-signature' | 'mismatch';
  readonly signature: {
    readonly present: boolean;
    readonly length: number;
    /** The character class of the header, not its value. */
    readonly shape: 'base64' | 'hex' | 'other' | 'none';
    /**
     * What a base64 header decodes to, judged WITHOUT the key: its byte length
     * (32 = SHA-256, 64 = SHA-512 or hex text), and whether those bytes are
     * themselves hex text, which settles `sha256-hex-text` on sight. Null when
     * the header is not base64.
     */
    readonly decoded: { readonly bytes: number; readonly isHexText: boolean } | null;
  };
  /** Each true = that variant of the scheme would have matched. Null when no key. */
  readonly wouldMatch: {
    /** V1: the body WITHOUT `meta_data`, as JSON.stringify writes it. */
    readonly v1WithoutMetaData: boolean;
    /** V1, written as PHP's json_encode does by default (`\/`, `\uXXXX`). */
    readonly v1WithoutMetaDataPhp: boolean;
    /** The right HMAC sent as hex instead of base64. */
    readonly hexDigest: boolean;
    /** The key used after base64-decoding it. */
    readonly keyBase64Decoded: boolean;
    /** The key used after hex-decoding it. */
    readonly keyHexDecoded: boolean;
    /** The body with surrounding whitespace removed (a relay that trimmed it). */
    readonly trimmedBody: boolean;
  } | null;
}

/** PHP json_encode's default output: slashes and every non-ASCII char escaped. */
function phpJson(value: unknown): string {
  return (
    JSON.stringify(value)
      .replace(/\//g, '\\/')
      // JSON.stringify has already escaped every control character, so anything
      // outside printable ASCII + DEL here is non-ASCII text.
      .replace(/[^\x20-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  );
}

function signatureShape(sig: string): WlRejectionDiagnosis['signature']['shape'] {
  if (/^[0-9a-f]+$/i.test(sig) && sig.length % 2 === 0) return 'hex';
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) return 'base64';
  return 'other';
}

/**
 * Diagnoses a delivery that wlSignatureMatches has ALREADY refused. Cheap: a
 * handful of HMACs over a small body.
 */
export function diagnoseWlRejection(
  rawBody: Uint8Array,
  presented: string | null,
  key: string | undefined,
): WlRejectionDiagnosis {
  const sig = presented?.trim() ?? '';
  const shape = sig.length === 0 ? ('none' as const) : signatureShape(sig);
  const decodedBytes = shape === 'base64' ? Buffer.from(sig, 'base64') : null;
  const signature = {
    present: sig.length > 0,
    length: sig.length,
    shape,
    decoded:
      decodedBytes === null
        ? null
        : {
            bytes: decodedBytes.length,
            isHexText: /^[0-9a-f]+$/i.test(decodedBytes.toString('latin1')),
          },
  };
  const secret = key?.trim() ?? '';
  if (secret.length === 0) return { reason: 'no-key', signature, wouldMatch: null };
  if (sig.length === 0) return { reason: 'no-signature', signature, wouldMatch: null };

  const hmac = (k: string | Buffer, message: string | Uint8Array) =>
    createHmac('sha256', k).update(message);
  const matches = (k: string | Buffer, message: string | Uint8Array) =>
    secretMatches(sig, hmac(k, message).digest('base64'));

  const { withoutMeta, withoutMetaPhp } = v1Bodies(rawBody);

  const b64Key = /^[A-Za-z0-9+/]+={0,2}$/.test(secret) ? Buffer.from(secret, 'base64') : null;
  const hexKey = /^([0-9a-f]{2})+$/i.test(secret) ? Buffer.from(secret, 'hex') : null;
  const text = new TextDecoder().decode(rawBody);

  return {
    reason: 'mismatch',
    signature,
    wouldMatch: {
      v1WithoutMetaData: withoutMeta !== null && matches(secret, withoutMeta),
      v1WithoutMetaDataPhp: withoutMetaPhp !== null && matches(secret, withoutMetaPhp),
      hexDigest: secretMatches(sig.toLowerCase(), hmac(secret, rawBody).digest('hex')),
      keyBase64Decoded: b64Key !== null && b64Key.length > 0 && matches(b64Key, rawBody),
      keyHexDecoded: hexKey !== null && matches(hexKey, rawBody),
      trimmedBody: text.trim() !== text && matches(secret, text.trim()),
    },
  };
}

/** Whose business a delivery says it is for. The id itself is never logged. */
export type BusinessVerdict = 'ours' | 'other' | 'unknown';

/**
 * What a delivery carried, reduced to what may be logged.
 *
 * Stage 1 exists to answer four questions (task 041): which topic a visit status
 * change arrives as, whether appointments fire, which ids the body carries, and
 * that it is V2. So this keeps the topic, the body's SHAPE (field names) and the
 * values of id fields - and nothing else: no names, emails, notes or free text.
 * The business id is reduced to ours/other, because a business id must not
 * reach a log (ARCHITECTURE conventions).
 */
export interface WlDeliverySummary {
  readonly topic: string | null;
  readonly business: BusinessVerdict;
  readonly generatedAt: string | null;
  readonly version: string | null;
  readonly bytes: number;
  readonly json: boolean;
  /** Field names, nested objects as `parent.child`, up to MAX_DEPTH. */
  readonly fields: readonly string[];
  /** Values of id-shaped fields (`k_*`, `uid`, `id_*`), by their path. */
  readonly ids: Readonly<Record<string, string>>;
}

const MAX_DEPTH = 4;
const MAX_FIELDS = 100;
/** Field names that are WL keys or enum ids - the values stage 1 needs to see. */
const ID_FIELD = /^(k_[a-z0-9_]+|uid|id_[a-z0-9_]+)$/i;
/** Ids that identify the business, not the event. Never logged. */
const NEVER_LOGGED = new Set(['k_business']);
/** A field name worth printing; anything odder is printed as a placeholder. */
const PLAIN_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** A header value worth printing: WL's topics look like `client.create`. */
const PLAIN_HEADER = /^[A-Za-z0-9_.:+-]{1,80}$/;

function plainHeader(value: string | null): string | null {
  if (value === null) return null;
  const v = value.trim();
  return PLAIN_HEADER.test(v) ? v : '[unprintable]';
}

function idValue(value: unknown): string | null {
  if (typeof value === 'string') return value.length <= 40 ? value : '[long]';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return null;
}

function walk(
  value: unknown,
  prefix: string,
  depth: number,
  fields: string[],
  ids: Record<string, string>,
): void {
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return;
  const entries = Array.isArray(value)
    ? value.slice(0, 3).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  for (const [rawName, child] of entries) {
    if (fields.length >= MAX_FIELDS) return;
    const name = PLAIN_NAME.test(rawName) ? rawName : '[odd-name]';
    const path = prefix === '' ? name : `${prefix}.${name}`;
    fields.push(path);
    if (ID_FIELD.test(name) && !NEVER_LOGGED.has(name.toLowerCase())) {
      const v = idValue(child);
      if (v !== null) ids[path] = v;
    }
    walk(child, path, depth + 1, fields, ids);
  }
}

/**
 * Summarises a delivery that has ALREADY passed the signature check.
 * `ourBusiness` is null when config could not be read, which gives 'unknown'.
 */
export function summariseWlDelivery(
  headers: Headers,
  rawBody: Uint8Array,
  ourBusiness: string | null,
): WlDeliverySummary {
  const presentedBusiness = headers.get('x-business_id')?.trim() ?? null;
  const business: BusinessVerdict =
    ourBusiness === null || presentedBusiness === null
      ? 'unknown'
      : presentedBusiness === ourBusiness
        ? 'ours'
        : 'other';

  let parsed: unknown = undefined;
  let json = false;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
    json = true;
  } catch {
    // Signed but not JSON: worth a log line saying so, not a failure.
  }

  const fields: string[] = [];
  const ids: Record<string, string> = {};
  walk(parsed, '', 0, fields, ids);

  const meta =
    json && parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).meta_data
      : undefined;
  const rawVersion =
    meta !== null && typeof meta === 'object'
      ? (meta as Record<string, unknown>).version
      : undefined;
  const version =
    typeof rawVersion === 'string' || typeof rawVersion === 'number'
      ? plainHeader(String(rawVersion))
      : null;

  return {
    topic: plainHeader(headers.get('x-topic')),
    business,
    generatedAt: plainHeader(headers.get('x-generated_at')),
    version,
    bytes: rawBody.byteLength,
    json,
    fields,
    ids,
  };
}
