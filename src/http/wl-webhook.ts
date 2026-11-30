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
  // Trailing whitespace on the stored key is the "everything fails" row of WL's
  // troubleshooting table; an env var pasted with a newline is the usual way in.
  const secret = key?.trim();
  if (secret === undefined || secret.length === 0) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('base64');
  // secretMatches is the constant-time compare the guide asks for, and refuses
  // an empty or missing header.
  return secretMatches(presented?.trim(), expected);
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
