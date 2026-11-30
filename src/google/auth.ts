/**
 * The one HTTP boundary to Google (tasks 038 and 040): the OAuth token exchange
 * and the JSON request every Google client sends through it.
 *
 * Shared by the Drive client (filing PDFs) and the Sheets client (the monthly
 * sign-off report), so the refresh token is handled in exactly one place and a
 * run that uses both asks Google for ONE access token, not two.
 *
 * WHO IT ACTS AS. A Google USER (the studio's account), through an OAuth refresh
 * token - not a service account. A service account has no storage quota of its
 * own, so it cannot create files in a My Drive folder. See RUNBOOK.md.
 *
 * NO SECRET LEAVES THIS FILE. The refresh token and client secret go only into
 * the token request body; the access token only into the Authorization header.
 * Hosts are configuration and never appear in an error message - errors carry the
 * path only, as with Jotform.
 *
 * SUCCESS IS THE STATUS AND THE BODY. Google answers errors with a non-2xx and
 * `{ error: { code, message } }` (APIs) or `{ error, error_description }` (the
 * token endpoint); a 2xx without the field the caller needs is the caller's to
 * reject.
 */

export interface GoogleAuthConfig {
  readonly oauthHost: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
}

export interface GoogleHttpDeps {
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** Refresh this long before Google's stated expiry, so a request never races it. */
const TOKEN_EARLY_MS = 60_000;

export class GoogleRequestError extends Error {
  constructor(
    message: string,
    /** Path only - the host is configuration. */
    readonly path: string,
    readonly httpStatus: number | null,
  ) {
    super(message);
    this.name = 'GoogleRequestError';
  }
}

/** Builds the caller's own error type, so a Drive failure still reads as Drive's. */
export type GoogleErrorFactory = (
  message: string,
  path: string,
  httpStatus: number | null,
) => GoogleRequestError;

export class GoogleHttp {
  private readonly doFetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly auth: GoogleAuthConfig,
    deps: GoogleHttpDeps = {},
  ) {
    this.doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = deps.timeoutMs ?? 30_000;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * One authorised JSON request. `label` names the API in error messages
   * ("Drive", "Sheets"); `makeError` gives the error its caller's type.
   */
  async request(
    apiHost: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    query: URLSearchParams,
    json: unknown,
    label: string,
    makeError: GoogleErrorFactory,
  ): Promise<unknown> {
    const token = await this.accessToken();
    const qs = query.toString();
    let response: Response;
    try {
      response = await this.doFetch(`https://${apiHost}${path}${qs === '' ? '' : `?${qs}`}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown';
      throw makeError(`${label} request failed (${reason})`, path, null);
    }
    const body = await readJson(response, path, makeError);
    if (!response.ok) {
      const e = (body as { error?: { message?: unknown } } | null)?.error;
      const message = typeof e?.message === 'string' ? e.message : 'no message';
      throw makeError(
        `${label} error ${String(response.status)}: ${message}`,
        path,
        response.status,
      );
    }
    return body;
  }

  /** A cached access token, refreshed from the refresh token when near expiry. */
  private async accessToken(): Promise<string> {
    if (this.token !== null && this.now() < this.token.expiresAt) return this.token.value;
    const path = '/token';
    const tokenError: GoogleErrorFactory = (m, p, s) => new GoogleRequestError(m, p, s);
    let response: Response;
    try {
      response = await this.doFetch(`https://${this.auth.oauthHost}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: this.auth.clientId,
          client_secret: this.auth.clientSecret,
          refresh_token: this.auth.refreshToken,
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown';
      throw tokenError(`Google token request failed (${reason})`, path, null);
    }
    const body = (await readJson(response, path, tokenError)) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
      error_description?: unknown;
    } | null;
    if (!response.ok || typeof body?.access_token !== 'string') {
      // `invalid_grant` here is the usual one: a revoked token, or an app left in
      // Google's "Testing" status, whose refresh tokens die after 7 days.
      const code = typeof body?.error === 'string' ? body.error : 'no error code';
      const detail =
        typeof body?.error_description === 'string' ? ` (${body.error_description})` : '';
      throw tokenError(`Google token refresh failed: ${code}${detail}`, path, response.status);
    }
    const lifetimeS = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    this.token = {
      value: body.access_token,
      expiresAt: this.now() + lifetimeS * 1000 - TOKEN_EARLY_MS,
    };
    return this.token.value;
  }
}

async function readJson(
  response: Response,
  path: string,
  makeError: GoogleErrorFactory,
): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw makeError('Google answered with a non-JSON body', path, response.status);
  }
}
