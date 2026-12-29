import { stream, type Row, type Workbook, type Worksheet } from 'exceljs';
import { PassThrough } from 'node:stream';
import type { SupportedLanguage } from '../../utils/locale.util';
import type { ExportReport } from '../export.constants';
import {
  buildAnalytics,
  buildCalendarRows,
  levelValue,
  type ExportJournal,
  type ExportTrade,
  type StatsRow,
} from './report-data';
import { SHEET_STRINGS, type SheetStrings } from './sheet-strings';
import { excelLocalDate } from './zoned-time';

/** Rows written between pauses that let output flow and other work run. */
const ROWS_PER_PAUSE = 250;

/**
 * Lets the zip stream flush and the event loop serve other requests every
 * few hundred rows, and stops the build once the file has passed its size
 * limit instead of writing the rest. The zip output trails the rows by its
 * buffers, so the stop comes a little after the limit, not at it.
 */
type Pacer = (row: number) => Promise<void>;

export interface WorkbookInput {
  reports: ExportReport[];
  language: SupportedLanguage;
  timeZone: string;
  range: { from: string; to: string };
  trades: ExportTrade[];
  journals: ExportJournal[];
}

/** Thrown when the file grows past its size limit while being written. */
export class WorkbookTooLargeError extends Error {
  constructor(
    readonly measured: number,
    readonly limit: number,
  ) {
    super('Workbook exceeds its size limit');
    this.name = 'WorkbookTooLargeError';
  }
}

/** Excel refuses longer cell text. */
const MAX_CELL_CHARS = 32_767;
const DATE_TIME = 'yyyy-mm-dd hh:mm';
const MONEY = '#,##0.00';

/**
 * Plain text for a cell: control characters XML can't carry are dropped and
 * very long notes are cut. Values are written as typed strings, never as
 * formulas, so text such as "=SUM(...)" in a note stays text.
 */
export function cellText(value: string | null | undefined): string {
  if (!value) return '';
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return clean.length > MAX_CELL_CHARS
    ? `${clean.slice(0, MAX_CELL_CHARS - 1)}…`
    : clean;
}

type Column = { title: string; width: number; numFmt?: string };

/**
 * A sheet whose rows are written out as they are added, so a large export
 * never holds the whole workbook in memory. Formats live on the columns,
 * which must be set before any row.
 */
function addSheet(wb: Workbook, name: string, columns?: Column[]): Worksheet {
  const sheet = wb.addWorksheet(name, {
    views: columns ? [{ state: 'frozen', ySplit: 1 }] : [],
  });
  if (!columns) return sheet;
  sheet.columns = columns.map((c) => ({
    header: c.title,
    width: c.width,
    style: c.numFmt ? { numFmt: c.numFmt } : {},
  }));
  const row = sheet.getRow(1);
  row.font = { bold: true };
  row.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFEDF5FF' },
  };
  row.commit();
  return sheet;
}

/** Adds and writes out one row. */
function put(sheet: Worksheet, values: unknown[], style?: (row: Row) => void) {
  const row = sheet.addRow(values);
  style?.(row);
  row.commit();
}

function finishSheet(sheet: Worksheet, rows: number, emptyText: string) {
  if (rows === 0) {
    put(sheet, [emptyText], (row) => (row.font = { italic: true }));
  }
  sheet.commit();
}

function statusLabel(s: SheetStrings, status: string): string {
  if (status === 'close') return s.statuses.closed;
  return status in s.statuses
    ? s.statuses[status as keyof SheetStrings['statuses']]
    : cellText(status);
}

async function tradeSheet(
  wb: Workbook,
  s: SheetStrings,
  input: WorkbookInput,
  pace: Pacer,
) {
  const t = s.trade;
  const sheet = addSheet(wb, s.sheets.trade_history, [
    { title: t.opened, width: 17, numFmt: DATE_TIME },
    { title: t.closed, width: 17, numFmt: DATE_TIME },
    { title: t.symbol, width: 11 },
    { title: t.side, width: 8 },
    { title: t.lot, width: 9 },
    { title: t.entry, width: 11 },
    { title: t.stopLoss, width: 11 },
    { title: t.takeProfit, width: 11 },
    { title: t.closePrice, width: 11 },
    { title: t.status, width: 9 },
    { title: t.pips, width: 8 },
    { title: t.rr, width: 7 },
    { title: t.pnl, width: 12, numFmt: MONEY },
    { title: t.currency, width: 9 },
    { title: t.source, width: 12 },
    { title: t.tags, width: 20 },
    { title: t.note, width: 40 },
    { title: t.reflection, width: 40 },
  ]);
  for (const [i, trade] of input.trades.entries()) {
    await pace(i);
    const side = trade.execution?.toLowerCase();
    put(sheet, [
      excelLocalDate(trade.createdAt, input.timeZone),
      excelLocalDate(trade.closedAt, input.timeZone),
      cellText(trade.symbol),
      side === 'buy' || side === 'sell' ? s.sides[side] : cellText(side),
      trade.lot,
      trade.entry,
      levelValue(trade.stopLoss),
      levelValue(trade.takeProfit),
      trade.closedPrice,
      statusLabel(s, trade.status),
      trade.pips,
      trade.rr,
      trade.pnl,
      cellText(trade.accountCurrency),
      trade.source === 'manual' || trade.source === 'file_import'
        ? s.sources[trade.source]
        : cellText(trade.source),
      cellText(trade.tags.join(', ')),
      cellText(trade.plainText),
      cellText(trade.reflectionPlainText),
    ]);
  }
  finishSheet(sheet, input.trades.length, s.emptySheet);
}

async function journalSheet(
  wb: Workbook,
  s: SheetStrings,
  input: WorkbookInput,
  pace: Pacer,
) {
  const j = s.journal;
  const yesNo = (v: boolean | null) => (v ? s.yes : s.no);
  const sheet = addSheet(wb, s.sheets.journal, [
    { title: j.created, width: 17, numFmt: DATE_TIME },
    { title: j.updated, width: 17, numFmt: DATE_TIME },
    { title: j.symbol, width: 11 },
    { title: j.title, width: 28 },
    { title: j.linkedTrade, width: 12 },
    { title: j.tags, width: 20 },
    { title: j.favorite, width: 9 },
    { title: j.pinned, width: 9 },
    { title: j.archived, width: 9 },
    { title: j.note, width: 60 },
    { title: j.reflection, width: 40 },
  ]);
  for (const [i, entry] of input.journals.entries()) {
    await pace(i);
    put(sheet, [
      excelLocalDate(entry.createdAt, input.timeZone),
      excelLocalDate(entry.updatedAt, input.timeZone),
      cellText(entry.symbol),
      cellText(entry.title),
      yesNo(!!entry.tradeId),
      cellText(entry.tags.join(', ')),
      yesNo(entry.isFavorite),
      yesNo(entry.isPinned),
      yesNo(entry.isArchived),
      cellText(entry.plainText),
      cellText(entry.reflectionPlainText),
    ]);
  }
  finishSheet(sheet, input.journals.length, s.emptySheet);
}

function calendarSheet(wb: Workbook, s: SheetStrings, input: WorkbookInput) {
  const c = s.calendar;
  const sheet = addSheet(wb, s.sheets.calendar, [
    { title: c.date, width: 12 },
    { title: c.currency, width: 9 },
    { title: c.closedTrades, width: 13 },
    { title: c.wins, width: 8 },
    { title: c.losses, width: 8 },
    { title: c.breakEven, width: 11 },
    { title: c.netPnl, width: 12, numFmt: MONEY },
    { title: c.pnlNotRecorded, width: 16 },
  ]);
  const rows = buildCalendarRows(input.trades, input.timeZone, input.range);
  for (const row of rows) {
    put(sheet, [
      row.date,
      row.currency ?? s.notRecorded,
      row.closedTrades,
      row.wins,
      row.losses,
      row.breakEven,
      row.netPnl,
      row.pnlNotRecorded,
    ]);
  }
  finishSheet(sheet, rows.length, s.emptySheet);
}

function statsCells(row: StatsRow) {
  return [
    row.closedTrades,
    row.wins,
    row.losses,
    row.winRate,
    row.netPnl,
    row.grossProfit,
    row.grossLoss,
    row.profitFactor,
    row.averageWin,
    row.averageLoss,
    row.largestWin,
    row.largestLoss,
    row.averageR,
    row.pnlNotRecorded,
  ];
}

function analyticsSheet(wb: Workbook, s: SheetStrings, input: WorkbookInput) {
  const a = s.analytics;
  const sheet = addSheet(wb, s.sheets.analytics);
  const { summary, bySymbol } = buildAnalytics(
    input.trades,
    input.timeZone,
    input.range,
  );
  const statTitles = [
    a.closedTrades,
    a.wins,
    a.losses,
    a.winRate,
    a.netPnl,
    a.grossProfit,
    a.grossLoss,
    a.profitFactor,
    a.averageWin,
    a.averageLoss,
    a.largestWin,
    a.largestLoss,
    a.averageR,
    a.pnlNotRecorded,
  ];
  sheet.columns = [
    { width: 12 },
    { width: 10 },
    ...statTitles.map(() => ({ width: 13 })),
  ];
  const section = (title: string, heads: string[]) => {
    put(sheet, [title], (row) => (row.font = { bold: true, size: 13 }));
    put(sheet, heads, (row) => {
      row.font = { bold: true };
      row.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFEDF5FF' },
      };
    });
  };
  const format = (offset: number) => (row: Row) => {
    row.getCell(offset + 4).numFmt = '0.0%';
    for (const i of [5, 6, 7, 9, 10, 11, 12]) {
      row.getCell(offset + i).numFmt = MONEY;
    }
  };
  if (!summary.length) {
    put(sheet, [a.empty], (row) => (row.font = { italic: true }));
    sheet.commit();
    return;
  }
  section(a.summaryTitle, [a.currency, ...statTitles]);
  for (const row of summary) {
    put(sheet, [row.currency, ...statsCells(row)], format(1));
  }
  put(sheet, []);
  section(a.bySymbolTitle, [a.symbol, a.currency, ...statTitles]);
  for (const row of bySymbol) {
    put(sheet, [row.symbol, row.currency, ...statsCells(row)], format(2));
  }
  sheet.commit();
}

const BUILDERS: Record<
  ExportReport,
  (
    wb: Workbook,
    s: SheetStrings,
    input: WorkbookInput,
    pace: Pacer,
  ) => void | Promise<void>
> = {
  trade_history: tradeSheet,
  journal: journalSheet,
  calendar: calendarSheet,
  analytics: analyticsSheet,
};

/** Order of sheets in the file, whatever order the trader picked them in. */
const ORDER: ExportReport[] = [
  'trade_history',
  'journal',
  'calendar',
  'analytics',
];

/**
 * One .xlsx with a sheet per chosen report (SCRUM-101). Rows are streamed
 * into the zip as they are written, and writing stops with
 * WorkbookTooLargeError as soon as the file passes `maxBytes`.
 */
export async function buildWorkbook(
  input: WorkbookInput,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Buffer> {
  const strings = SHEET_STRINGS[input.language];
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  out.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
    }
    if (!tooLarge) chunks.push(chunk);
  });
  const ended = new Promise<void>((resolve, reject) => {
    out.on('end', resolve);
    out.on('error', reject);
  });
  const wb = new stream.xlsx.WorkbookWriter({
    stream: out,
    useStyles: true,
    useSharedStrings: false,
  });
  wb.creator = 'Zenlot';
  wb.created = new Date();
  const pace: Pacer = async (row) => {
    if (row % ROWS_PER_PAUSE !== 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (tooLarge) throw new WorkbookTooLargeError(size, maxBytes);
  };
  try {
    for (const report of ORDER) {
      if (input.reports.includes(report)) {
        await BUILDERS[report](wb, strings, input, pace);
        await pace(0);
      }
    }
    await wb.commit();
    await ended;
  } catch (error) {
    out.destroy();
    throw error;
  }
  if (tooLarge) throw new WorkbookTooLargeError(size, maxBytes);
  return Buffer.concat(chunks);
}
