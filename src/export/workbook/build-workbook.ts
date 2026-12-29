import { Workbook, type Worksheet } from 'exceljs';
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

export interface WorkbookInput {
  reports: ExportReport[];
  language: SupportedLanguage;
  timeZone: string;
  range: { from: string; to: string };
  trades: ExportTrade[];
  journals: ExportJournal[];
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

function header(sheet: Worksheet, columns: { title: string; width: number }[]) {
  sheet.columns = columns.map((c) => ({ header: c.title, width: c.width }));
  const row = sheet.getRow(1);
  row.font = { bold: true };
  row.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFEDF5FF' },
  };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

function emptyNote(sheet: Worksheet, text: string) {
  if (sheet.rowCount <= 1) sheet.addRow([text]).font = { italic: true };
}

function statusLabel(s: SheetStrings, status: string): string {
  if (status === 'close') return s.statuses.closed;
  return status in s.statuses
    ? s.statuses[status as keyof SheetStrings['statuses']]
    : cellText(status);
}

function tradeSheet(wb: Workbook, s: SheetStrings, input: WorkbookInput) {
  const t = s.trade;
  const sheet = wb.addWorksheet(s.sheets.trade_history);
  header(sheet, [
    { title: t.opened, width: 17 },
    { title: t.closed, width: 17 },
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
    { title: t.pnl, width: 12 },
    { title: t.currency, width: 9 },
    { title: t.source, width: 12 },
    { title: t.tags, width: 20 },
    { title: t.note, width: 40 },
    { title: t.reflection, width: 40 },
  ]);
  for (const trade of input.trades) {
    const side = trade.execution?.toLowerCase();
    sheet.addRow([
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
  sheet.getColumn(1).numFmt = DATE_TIME;
  sheet.getColumn(2).numFmt = DATE_TIME;
  sheet.getColumn(13).numFmt = MONEY;
  emptyNote(sheet, s.emptySheet);
}

function journalSheet(wb: Workbook, s: SheetStrings, input: WorkbookInput) {
  const j = s.journal;
  const yesNo = (v: boolean | null) => (v ? s.yes : s.no);
  const sheet = wb.addWorksheet(s.sheets.journal);
  header(sheet, [
    { title: j.created, width: 17 },
    { title: j.updated, width: 17 },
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
  for (const entry of input.journals) {
    sheet.addRow([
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
  sheet.getColumn(1).numFmt = DATE_TIME;
  sheet.getColumn(2).numFmt = DATE_TIME;
  emptyNote(sheet, s.emptySheet);
}

function calendarSheet(wb: Workbook, s: SheetStrings, input: WorkbookInput) {
  const c = s.calendar;
  const sheet = wb.addWorksheet(s.sheets.calendar);
  header(sheet, [
    { title: c.date, width: 12 },
    { title: c.currency, width: 9 },
    { title: c.closedTrades, width: 13 },
    { title: c.wins, width: 8 },
    { title: c.losses, width: 8 },
    { title: c.breakEven, width: 11 },
    { title: c.netPnl, width: 12 },
    { title: c.pnlNotRecorded, width: 16 },
  ]);
  for (const row of buildCalendarRows(
    input.trades,
    input.timeZone,
    input.range,
  )) {
    sheet.addRow([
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
  sheet.getColumn(7).numFmt = MONEY;
  emptyNote(sheet, s.emptySheet);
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
  const sheet = wb.addWorksheet(s.sheets.analytics);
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
    sheet.addRow([title]).font = { bold: true, size: 13 };
    const head = sheet.addRow(heads);
    head.font = { bold: true };
    head.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFEDF5FF' },
    };
  };
  const format = (rowNumber: number, offset: number) => {
    const row = sheet.getRow(rowNumber);
    row.getCell(offset + 4).numFmt = '0.0%';
    for (const i of [5, 6, 7, 9, 10, 11, 12]) {
      row.getCell(offset + i).numFmt = MONEY;
    }
  };
  if (!summary.length) {
    sheet.addRow([a.empty]).font = { italic: true };
    return;
  }
  section(a.summaryTitle, [a.currency, ...statTitles]);
  for (const row of summary) {
    format(sheet.addRow([row.currency, ...statsCells(row)]).number, 1);
  }
  sheet.addRow([]);
  section(a.bySymbolTitle, [a.symbol, a.currency, ...statTitles]);
  for (const row of bySymbol) {
    format(
      sheet.addRow([row.symbol, row.currency, ...statsCells(row)]).number,
      2,
    );
  }
}

const BUILDERS: Record<
  ExportReport,
  (wb: Workbook, s: SheetStrings, input: WorkbookInput) => void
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

/** One .xlsx with a sheet per chosen report (SCRUM-101). */
export async function buildWorkbook(input: WorkbookInput): Promise<Buffer> {
  const strings = SHEET_STRINGS[input.language];
  const wb = new Workbook();
  wb.creator = 'Zenlot';
  wb.created = new Date();
  for (const report of ORDER) {
    if (input.reports.includes(report)) BUILDERS[report](wb, strings, input);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
