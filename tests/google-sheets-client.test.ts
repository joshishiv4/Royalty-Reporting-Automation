import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/schema.js';
import { runtimeOptionsSchema } from '../src/config/schema.js';
import { GoogleHttp } from '../src/google/auth.js';
import { DriveClient } from '../src/google/drive.js';
import {
  SheetsClient,
  type SheetsRequestError,
  type TabLayout,
  writeTabRequests,
} from '../src/google/sheets.js';
import { scrubMessage } from '../src/logging/redact.js';

/**
 * The Sheets client (task 040). What is pinned here is what would go wrong
 * silently: a value written as a formula, a stale row left below a shorter
 * month, a second token fetched per run, a host in an error.
 */

const OAUTH_HOST = 'oauth.example.test';
const SHEETS_HOST = 'sheets.example.test';
const DRIVE_HOST = 'drive.example.test';
const AUTH = {
  oauthHost: OAUTH_HOST,
  clientId: 'client-id-0000',
  clientSecret: 'client-secret-0000',
  refreshToken: 'refresh-token-0000',
};

/** A fetch that answers the token endpoint, then each API call in turn. */
function google(answers: unknown[], status = 200) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  let i = 0;
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((input, init) => {
    const url = input as string;
    const method = init?.method ?? 'GET';
    const raw = init?.body;
    calls.push({
      url,
      method,
      body: typeof raw === 'string' && raw.startsWith('{') ? JSON.parse(raw) : raw,
    });
    if (url.includes(OAUTH_HOST)) {
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: 'access-0000', expires_in: 3600 })),
      );
    }
    const body = answers[i++] ?? {};
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return { fetch, calls, api: () => calls.filter((c) => !c.url.includes(OAUTH_HOST)) };
}

function sheetsWith(answers: unknown[], status = 200) {
  const g = google(answers, status);
  const http = new GoogleHttp(AUTH, { fetch: g.fetch });
  return { ...g, http, sheets: new SheetsClient({ apiHost: SHEETS_HOST }, http) };
}

describe('SheetsClient', () => {
  it('reads the spreadsheet link and its tabs', async () => {
    const s = sheetsWith([
      {
        spreadsheetId: 'sheet-1',
        spreadsheetUrl: 'https://docs.example.test/spreadsheets/d/sheet-1/edit',
        sheets: [
          {
            properties: { sheetId: 7, title: 'NOVEMBER 2026', gridProperties: { rowCount: 1200 } },
          },
          { properties: { sheetId: 8, title: 'Notes' } },
          { nope: true },
        ],
      },
    ]);
    expect(await s.sheets.getSpreadsheet('sheet-1')).toEqual({
      spreadsheetId: 'sheet-1',
      spreadsheetUrl: 'https://docs.example.test/spreadsheets/d/sheet-1/edit',
      sheets: [
        { sheetId: 7, title: 'NOVEMBER 2026', rowCount: 1200 },
        { sheetId: 8, title: 'Notes', rowCount: 1000 },
      ],
    });
    expect(s.api()[0]?.url.startsWith(`https://${SHEETS_HOST}/v4/spreadsheets/sheet-1?`)).toBe(
      true,
    );
  });

  // Newest month first.
  it('adds a tab as the first tab', async () => {
    const s = sheetsWith([{ replies: [{ addSheet: { properties: { sheetId: 42 } } }] }]);
    expect(await s.sheets.addTab('sheet-1', 'DECEMBER 2026')).toEqual({
      sheetId: 42,
      title: 'DECEMBER 2026',
      rowCount: 1000,
    });
    const call = s.api()[0];
    expect(call?.url).toBe(`https://${SHEETS_HOST}/v4/spreadsheets/sheet-1:batchUpdate`);
    expect(call?.body).toEqual({
      requests: [
        {
          addSheet: {
            properties: { title: 'DECEMBER 2026', index: 0 },
          },
        },
      ],
    });
  });

  it('a 200 without the new tab is an error, not a tab', async () => {
    const s = sheetsWith([{ replies: [] }]);
    await expect(s.sheets.addTab('sheet-1', 'X')).rejects.toThrow('no sheet in the answer');
  });

  // Clear, cells, freeze, widths, filter: one request, so the tab is never half-written.
  it('writes a whole tab in ONE batchUpdate', async () => {
    const s2 = sheetsWith([{}]);
    await s2.sheets.writeTab('sheet-1', TAB, LAYOUT);
    expect(s2.api()).toHaveLength(1);
    expect(s2.api()[0]?.url).toBe(`https://${SHEETS_HOST}/v4/spreadsheets/sheet-1:batchUpdate`);
  });
  it('an error names the path and status, never the host', async () => {
    const s = sheetsWith([{ error: { code: 403, message: 'Sheets API has not been used' } }], 403);
    const error = (await s.sheets
      .getSpreadsheet('sheet-1')
      .catch((e: unknown) => e)) as SheetsRequestError;
    expect(error.message).toBe('Sheets error 403: Sheets API has not been used');
    expect(error.path).toBe('/v4/spreadsheets/sheet-1');
    expect(error.message).not.toContain(SHEETS_HOST);
  });

  // One run uses Drive and Sheets: it must not ask Google for two tokens.
  it('shares one access token with the Drive client', async () => {
    const g = google([{ files: [] }, { spreadsheetId: 'x', spreadsheetUrl: 'u', sheets: [] }]);
    const http = new GoogleHttp(AUTH, { fetch: g.fetch });
    const drive = new DriveClient({ ...AUTH, apiHost: DRIVE_HOST }, { http });
    const sheets = new SheetsClient({ apiHost: SHEETS_HOST }, http);
    await drive.listFiles('x');
    await sheets.getSpreadsheet('x');
    expect(g.calls.filter((c) => c.url.includes(OAUTH_HOST))).toHaveLength(1);
  });
});

const TAB = { sheetId: 7, title: 'NOVEMBER 2026', rowCount: 1000 };
const LAYOUT: TabLayout = {
  rows: [
    [{ text: 'Title', bold: true, fontSize: 14, fit: 'overflow' }],
    [
      { text: 'Status', bold: true, background: { red: 0, green: 0, blue: 1 } },
      { text: 'Student' },
    ],
    [{ text: 'Signed' }, { text: '=HYPERLINK("x")' }],
    [{ text: 'Open PDF', link: 'https://drive.example.test/file/1' }],
  ],
  frozenRows: 2,
  columnWidths: [95, 160],
  filter: { headerRow: 1, lastRow: 3, columns: 2 },
};

type Req = Record<string, Record<string, unknown> | undefined>;
const requests = (tab = TAB, layout = LAYOUT) => writeTabRequests(tab, layout) as Req[];
const kinds = (rs: Req[]) => rs.map((r) => Object.keys(r)[0]);
const written = (rs: Req[]) =>
  (rs.find((r) => r.updateCells?.rows !== undefined)?.updateCells?.rows as Array<{
    values: Array<{
      userEnteredValue: Record<string, unknown>;
      userEnteredFormat: { textFormat: Record<string, unknown>; wrapStrategy: string };
    }>;
  }>) ?? [];

describe('writeTabRequests - what Google is asked to do to a tab', () => {
  // Nothing from the last run survives: not a row, not a colour, not a filter.
  it('clears the filter and every cell before writing, in that order', () => {
    const rs = requests();
    expect(kinds(rs).slice(0, 3)).toEqual(['clearBasicFilter', 'updateCells', 'updateCells']);
    expect(rs[1]?.updateCells).toEqual({
      range: { sheetId: 7 },
      fields: 'userEnteredValue,userEnteredFormat',
    });
  });

  // A student named "=HYPERLINK(...)" must stay text.
  it('every value is a string value, never a formula', () => {
    const cells = written(requests()).flatMap((r) => r.values);
    expect(cells.every((c) => Object.keys(c.userEnteredValue).join() === 'stringValue')).toBe(true);
    expect(cells.map((c) => c.userEnteredValue.stringValue)).toContain('=HYPERLINK("x")');
  });

  it("a link is the text's link format, not a formula", () => {
    const pdf = written(requests())[3]?.values[0];
    expect(pdf?.userEnteredValue).toEqual({ stringValue: 'Open PDF' });
    expect(pdf?.userEnteredFormat.textFormat.link).toEqual({
      uri: 'https://drive.example.test/file/1',
    });
  });

  it('carries bold, size, colours and how long text fits', () => {
    const [title, header] = written(requests());
    expect(title?.values[0]?.userEnteredFormat).toMatchObject({
      textFormat: { bold: true, fontSize: 14 },
      wrapStrategy: 'OVERFLOW_CELL',
    });
    expect(header?.values[0]?.userEnteredFormat).toMatchObject({
      backgroundColor: { red: 0, green: 0, blue: 1 },
      wrapStrategy: 'CLIP',
    });
  });

  it('freezes the rows, sets each column width, and puts the filter on the table', () => {
    const rs = requests();
    expect(rs.find((r) => r.updateSheetProperties)?.updateSheetProperties).toMatchObject({
      properties: { sheetId: 7, gridProperties: { frozenRowCount: 2 } },
    });
    expect(
      rs.filter((r) => r.updateDimensionProperties).map((r) => r.updateDimensionProperties),
    ).toEqual([
      {
        range: { sheetId: 7, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 95 },
        fields: 'pixelSize',
      },
      {
        range: { sheetId: 7, dimension: 'COLUMNS', startIndex: 1, endIndex: 2 },
        properties: { pixelSize: 160 },
        fields: 'pixelSize',
      },
    ]);
    expect(rs.find((r) => r.setBasicFilter)?.setBasicFilter).toEqual({
      filter: {
        range: {
          sheetId: 7,
          startRowIndex: 1,
          endRowIndex: 4,
          startColumnIndex: 0,
          endColumnIndex: 2,
        },
      },
    });
  });

  // A wrapped course code needs two lines in a 300px column and three in a
  // narrower one, so the fit must be measured AFTER the widths are set.
  it('fits every row to its content, after the column widths', () => {
    const rs = requests();
    expect(rs.find((r) => r.autoResizeDimensions)?.autoResizeDimensions).toEqual({
      dimensions: { sheetId: 7, dimension: 'ROWS', startIndex: 0, endIndex: 4 },
    });
    const ks = kinds(rs);
    expect(ks.indexOf('autoResizeDimensions')).toBeGreaterThan(
      ks.lastIndexOf('updateDimensionProperties'),
    );
  });

  it('no table, no filter', () => {
    expect(kinds(requests(TAB, { ...LAYOUT, filter: null }))).not.toContain('setBasicFilter');
  });

  // A busy month must not fail on Google's 1,000-row default.
  it('adds rows first when the tab is too short for the month', () => {
    const rs = requests({ ...TAB, rowCount: 2 });
    expect(rs[0]).toEqual({ appendDimension: { sheetId: 7, dimension: 'ROWS', length: 2 } });
    expect(kinds(requests())).not.toContain('appendDimension');
  });
});

describe('Sheets settings', () => {
  it('GOOGLE_SHEETS_API_HOST must be a bare host; empty is unset', () => {
    const parse = (env: Record<string, string>) => runtimeOptionsSchema.parse(env);
    expect(() => parse({ GOOGLE_SHEETS_API_HOST: `https://${SHEETS_HOST}/` })).toThrow();
    expect(parse({ GOOGLE_SHEETS_API_HOST: '' }).GOOGLE_SHEETS_API_HOST).toBeUndefined();
  });

  it('the Sheets host is scrubbed from messages by name', () => {
    const config = { signoff: { drive: { sheetsApiHost: SHEETS_HOST } } } as unknown as AppConfig;
    const out = scrubMessage(`GET ${SHEETS_HOST}/v4 failed`, config);
    expect(out).not.toContain(SHEETS_HOST);
    expect(out).toContain('[GOOGLE_SHEETS_API_HOST]');
  });
});
