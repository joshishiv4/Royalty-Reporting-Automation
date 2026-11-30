/**
 * A small Google Sheets client (task 040): the monthly lesson sign-off report.
 *
 * Requests go through GoogleHttp (auth.ts), the one HTTP boundary to Google, so it
 * shares the Drive client's OAuth token. The Sheets API accepts the full `drive`
 * scope that token already has; only the API itself must be enabled in the
 * studio's Google Cloud project (RUNBOOK.md).
 *
 * WHAT IT CAN DO: read a spreadsheet's tabs, add or rename a tab, and rewrite a
 * tab's cells WITH their formatting. No delete, no sharing. A new spreadsheet is
 * created by the Drive client, which alone can put it in a folder.
 *
 * ONE REQUEST PER TAB. writeTab clears the tab and writes every cell, its format,
 * the frozen rows, the column widths and the filter in ONE batchUpdate, which
 * Google applies atomically: nobody opening the sheet sees it half-written, and a
 * failure leaves the previous version whole.
 *
 * EVERY VALUE IS A STRING VALUE. Student and teacher names come from
 * WellnessLiving; written as user input, a name beginning with "=" or "+" would
 * run as a formula. A cell's stringValue is stored as the text it is. Links are
 * the cell's link format ("Open PDF" pointing at the file), not a HYPERLINK
 * formula, for the same reason.
 */

import { type GoogleHttp, GoogleRequestError } from './auth.js';

export interface SheetsClientConfig {
  readonly apiHost: string;
}

export interface SheetTab {
  readonly sheetId: number;
  readonly title: string;
  /** The tab's row count; writeTab adds rows when a month outgrows it (Google's default: 1000). */
  readonly rowCount: number;
}

/** A colour as Google takes it: each channel 0-1. */
export interface Rgb {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
}

/** One cell: its text and how it looks. */
export interface SheetCell {
  readonly text: string;
  /** Makes the text a link to this address (Google's own, read from Drive or config). */
  readonly link?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly fontSize?: number;
  readonly color?: Rgb;
  readonly background?: Rgb;
  /**
   * Long text: 'wrap' onto more lines, 'overflow' into the empty cells to its right
   * (a title), or - the default - clipped at the column edge.
   */
  readonly fit?: 'wrap' | 'overflow';
}

/** A whole tab: its cells from A1, and how the grid around them behaves. */
export interface TabLayout {
  readonly rows: readonly (readonly SheetCell[])[];
  /** Rows kept on screen while scrolling (title, summary, column headers). */
  readonly frozenRows: number;
  /** Pixel width of each column, from A. */
  readonly columnWidths: readonly number[];
  /** Filter buttons on a table: its header row and last row (0-based), and its width. */
  readonly filter: {
    readonly headerRow: number;
    readonly lastRow: number;
    readonly columns: number;
  } | null;
}

/** Google's default row count for a new tab. */
const DEFAULT_ROWS = 1000;

function cellData(c: SheetCell): unknown {
  return {
    userEnteredValue: { stringValue: c.text },
    userEnteredFormat: {
      textFormat: {
        bold: c.bold === true,
        italic: c.italic === true,
        ...(c.fontSize === undefined ? {} : { fontSize: c.fontSize }),
        ...(c.color === undefined ? {} : { foregroundColor: c.color }),
        ...(c.link === undefined ? {} : { link: { uri: c.link } }),
      },
      ...(c.background === undefined ? {} : { backgroundColor: c.background }),
      wrapStrategy: c.fit === 'wrap' ? 'WRAP' : c.fit === 'overflow' ? 'OVERFLOW_CELL' : 'CLIP',
      verticalAlignment: 'MIDDLE',
    },
  };
}

/**
 * The batchUpdate requests that make a tab hold exactly `layout`. Pure, so the
 * request Google receives is tested without Google.
 */
export function writeTabRequests(tab: SheetTab, layout: TabLayout): unknown[] {
  const { sheetId } = tab;
  const requests: unknown[] = [];
  if (layout.rows.length > tab.rowCount) {
    requests.push({
      appendDimension: { sheetId, dimension: 'ROWS', length: layout.rows.length - tab.rowCount },
    });
  }
  // A filter left from the last run would cover rows that may no longer be a table.
  requests.push({ clearBasicFilter: { sheetId } });
  // Every cell of the tab, values and formats: no row or style from the last run survives.
  requests.push({
    updateCells: { range: { sheetId }, fields: 'userEnteredValue,userEnteredFormat' },
  });
  requests.push({
    updateCells: {
      start: { sheetId, rowIndex: 0, columnIndex: 0 },
      rows: layout.rows.map((r) => ({ values: r.map(cellData) })),
      fields: 'userEnteredValue,userEnteredFormat',
    },
  });
  requests.push({
    updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: layout.frozenRows } },
      fields: 'gridProperties.frozenRowCount',
    },
  });
  layout.columnWidths.forEach((pixelSize, i) => {
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
        properties: { pixelSize },
        fields: 'pixelSize',
      },
    });
  });
  // EVERY ROW FITTED TO ITS CONTENT, and only AFTER the widths above: a wrapped
  // course code needs two lines in a 300px column and three in a narrower one, so
  // a height measured before the widths were set would be the wrong height. This
  // also pulls back a row left tall by a longer value last run, and one a reader
  // dragged taller by hand.
  requests.push({
    autoResizeDimensions: {
      dimensions: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: layout.rows.length },
    },
  });
  if (layout.filter !== null) {
    requests.push({
      setBasicFilter: {
        filter: {
          range: {
            sheetId,
            startRowIndex: layout.filter.headerRow,
            endRowIndex: layout.filter.lastRow + 1,
            startColumnIndex: 0,
            endColumnIndex: layout.filter.columns,
          },
        },
      },
    });
  }
  return requests;
}

export interface SpreadsheetInfo {
  readonly spreadsheetId: string;
  /** Google's own link to the spreadsheet. Read, never built: its host is not ours to write. */
  readonly spreadsheetUrl: string;
  readonly sheets: readonly SheetTab[];
}

export class SheetsRequestError extends GoogleRequestError {
  constructor(message: string, path: string, httpStatus: number | null) {
    super(message, path, httpStatus);
    this.name = 'SheetsRequestError';
  }
}

const sheetsError = (m: string, p: string, s: number | null) => new SheetsRequestError(m, p, s);

export class SheetsClient {
  constructor(
    private readonly config: SheetsClientConfig,
    private readonly http: GoogleHttp,
  ) {}

  /** The spreadsheet's link and tabs. */
  async getSpreadsheet(spreadsheetId: string): Promise<SpreadsheetInfo> {
    const path = `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`;
    const body = (await this.#request(
      'GET',
      path,
      new URLSearchParams({
        fields:
          'spreadsheetId,spreadsheetUrl,sheets.properties(sheetId,title,gridProperties.rowCount)',
      }),
    )) as {
      spreadsheetId?: unknown;
      spreadsheetUrl?: unknown;
      sheets?: unknown;
    } | null;
    if (
      typeof body?.spreadsheetId !== 'string' ||
      typeof body.spreadsheetUrl !== 'string' ||
      !Array.isArray(body.sheets)
    ) {
      throw new SheetsRequestError('Sheets get: no spreadsheet in the answer', path, 200);
    }
    const sheets: SheetTab[] = [];
    for (const s of body.sheets as Array<{
      properties?: { sheetId?: unknown; title?: unknown; gridProperties?: { rowCount?: unknown } };
    }>) {
      const p = s.properties;
      if (typeof p?.sheetId === 'number' && typeof p.title === 'string') {
        const rows = p.gridProperties?.rowCount;
        sheets.push({
          sheetId: p.sheetId,
          title: p.title,
          rowCount: typeof rows === 'number' ? rows : DEFAULT_ROWS,
        });
      }
    }
    return { spreadsheetId: body.spreadsheetId, spreadsheetUrl: body.spreadsheetUrl, sheets };
  }

  /** Adds a tab as the FIRST tab (newest month first). writeTab sets its look. */
  async addTab(spreadsheetId: string, title: string): Promise<SheetTab> {
    const body = (await this.#batchUpdate(spreadsheetId, [
      { addSheet: { properties: { title, index: 0 } } },
    ])) as {
      replies?: Array<{
        addSheet?: { properties?: { sheetId?: unknown; gridProperties?: { rowCount?: unknown } } };
      }>;
    } | null;
    const props = body?.replies?.[0]?.addSheet?.properties;
    const sheetId = props?.sheetId;
    if (typeof sheetId !== 'number') {
      throw new SheetsRequestError(
        'Sheets addSheet: no sheet in the answer',
        this.#batchPath(spreadsheetId),
        200,
      );
    }
    const rows = props?.gridProperties?.rowCount;
    return { sheetId, title, rowCount: typeof rows === 'number' ? rows : DEFAULT_ROWS };
  }

  /** Renames a tab - used once, on a new spreadsheet's default tab. */
  async renameTab(spreadsheetId: string, tab: SheetTab, title: string): Promise<SheetTab> {
    await this.#batchUpdate(spreadsheetId, [
      { updateSheetProperties: { properties: { sheetId: tab.sheetId, title }, fields: 'title' } },
    ]);
    return { ...tab, title };
  }

  /** Makes a tab hold exactly `layout` - cells, formats, frozen rows, widths, filter - in ONE request. */
  async writeTab(spreadsheetId: string, tab: SheetTab, layout: TabLayout): Promise<void> {
    await this.#batchUpdate(spreadsheetId, writeTabRequests(tab, layout));
  }

  #batchPath(spreadsheetId: string): string {
    return `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`;
  }

  #batchUpdate(spreadsheetId: string, requests: unknown[]): Promise<unknown> {
    return this.#request('POST', this.#batchPath(spreadsheetId), new URLSearchParams(), {
      requests,
    });
  }

  // #private: unreachable from outside, so no caller can point it elsewhere.
  #request(
    method: 'GET' | 'POST',
    path: string,
    query: URLSearchParams,
    json?: unknown,
  ): Promise<unknown> {
    return this.http.request(this.config.apiHost, method, path, query, json, 'Sheets', sheetsError);
  }
}
