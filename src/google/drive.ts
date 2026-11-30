/**
 * A small Google Drive client (task 038, phase 3). Its requests go through
 * GoogleHttp (auth.ts), the one HTTP boundary to Google, which it shares with the
 * Sheets client.
 *
 * WHAT IT CAN DO: list files matching a query, create a folder, create an EMPTY
 * Google Sheet (task 040's report), and move/rename a file. No delete, no trash,
 * no upload, no permission change - phase 3 only files PDFs that Jotform already
 * put in Drive. Phase 4's merge will add an upload here, deliberately and with
 * its own tests.
 *
 * WHO IT ACTS AS, and how secrets are kept: see auth.ts. Hosts are configuration
 * (GOOGLE_OAUTH_HOST, GOOGLE_DRIVE_API_HOST) and never appear in an error message.
 * A 2xx without the field the caller needs is a failure too.
 */

import { GoogleHttp, type GoogleHttpDeps, GoogleRequestError } from './auth.js';

export interface DriveClientConfig {
  readonly oauthHost: string;
  readonly apiHost: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
}

export interface DriveClientDeps extends GoogleHttpDeps {
  /** A GoogleHttp to share (one access token for Drive and Sheets); built from config when absent. */
  readonly http?: GoogleHttp;
}

export interface DriveFile {
  readonly id: string;
  readonly name: string;
  readonly parents?: readonly string[];
  readonly createdTime?: string;
  readonly appProperties?: Readonly<Record<string, string>>;
  /** Google's own link to open the file. Read, never built: its host is not ours to write. */
  readonly webViewLink?: string;
}

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SPREADSHEET_MIME = 'application/vnd.google-apps.spreadsheet';

const FILE_FIELDS = 'id,name,parents,createdTime,appProperties,webViewLink';
/** A runaway guard on one listing: 20 pages of 100 is far beyond any folder here. */
const MAX_LIST_PAGES = 20;

export class DriveRequestError extends GoogleRequestError {
  constructor(message: string, path: string, httpStatus: number | null) {
    super(message, path, httpStatus);
    this.name = 'DriveRequestError';
  }
}

const driveError = (m: string, p: string, s: number | null) => new DriveRequestError(m, p, s);

/**
 * A string literal for a Drive `q` expression: single quotes around it, and
 * backslash and quote escaped. FI titles like "It's My Place" need this.
 */
export function driveQueryString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export class DriveClient {
  private readonly http: GoogleHttp;

  constructor(
    private readonly config: DriveClientConfig,
    deps: DriveClientDeps = {},
  ) {
    this.http = deps.http ?? new GoogleHttp(config, deps);
  }

  /** Every file matching a Drive `q` expression, oldest first. Includes shared drives. */
  async listFiles(q: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({
        q,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        orderBy: 'createdTime',
        pageSize: '100',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken !== null) query.set('pageToken', pageToken);
      const body = (await this.#request('GET', '/drive/v3/files', query)) as {
        files?: unknown;
        nextPageToken?: unknown;
      };
      if (!Array.isArray(body.files)) {
        throw new DriveRequestError('Drive list: no files array', '/drive/v3/files', 200);
      }
      out.push(...body.files.filter(isDriveFile));
      if (typeof body.nextPageToken !== 'string' || body.nextPageToken === '') return out;
      pageToken = body.nextPageToken;
    }
    throw new DriveRequestError('Drive list: too many pages', '/drive/v3/files', 200);
  }

  /** Creates a folder inside `parentId` and returns it. */
  async createFolder(name: string, parentId: string): Promise<DriveFile> {
    const query = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' });
    const body = await this.#request('POST', '/drive/v3/files', query, {
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId],
    });
    if (!isDriveFile(body)) {
      throw new DriveRequestError('Drive create: no file in the answer', '/drive/v3/files', 200);
    }
    return body;
  }

  /**
   * Creates an EMPTY Google Sheet inside `parentId`, tagged with appProperties so
   * it can be found again by tag (task 040). Drive, not the Sheets API, because
   * only Drive can place a new file in a folder.
   */
  async createSpreadsheet(
    name: string,
    parentId: string,
    appProperties: Readonly<Record<string, string>>,
  ): Promise<DriveFile> {
    const query = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' });
    const body = await this.#request('POST', '/drive/v3/files', query, {
      name,
      mimeType: SPREADSHEET_MIME,
      parents: [parentId],
      appProperties,
    });
    if (!isDriveFile(body)) {
      throw new DriveRequestError('Drive create: no file in the answer', '/drive/v3/files', 200);
    }
    return body;
  }

  /**
   * Moves a file from one folder to another, renames it and sets its
   * appProperties - in ONE request, so the file is never half-filed.
   */
  async moveFile(
    fileId: string,
    move: {
      readonly fromParent: string;
      readonly toParent: string;
      readonly name: string;
      readonly appProperties: Readonly<Record<string, string>>;
    },
  ): Promise<DriveFile> {
    const path = `/drive/v3/files/${encodeURIComponent(fileId)}`;
    const query = new URLSearchParams({
      addParents: move.toParent,
      removeParents: move.fromParent,
      fields: FILE_FIELDS,
      supportsAllDrives: 'true',
    });
    const body = await this.#request('PATCH', path, query, {
      name: move.name,
      appProperties: move.appProperties,
    });
    if (!isDriveFile(body)) {
      throw new DriveRequestError('Drive move: no file in the answer', path, 200);
    }
    return body;
  }

  // #private: unreachable from outside, so no caller can point it elsewhere.
  #request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    query: URLSearchParams,
    json?: unknown,
  ): Promise<unknown> {
    return this.http.request(this.config.apiHost, method, path, query, json, 'Drive', driveError);
  }
}

function isDriveFile(value: unknown): value is DriveFile {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { name?: unknown }).name === 'string'
  );
}
