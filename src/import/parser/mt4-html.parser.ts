import { defaultTreeAdapter, html as htmlConstants, parse } from 'parse5';
import type { DefaultTreeAdapterTypes, TreeAdapter } from 'parse5';
import {
  fitsMoney,
  fitsPrice,
  parseReportDecimal,
  sumDecimals,
  toDecimal,
} from './numbers';

/**
 * Pure classifier/normalizer for the native MetaTrader 4 desktop history
 * report (Account History → Save as Report). PRD §8.4, TRD §6.
 *
 * parse5 builds an inert, row-compacted tree: no script runs, no link is
 * followed, no external resource is fetched and nothing is rendered. The layout is
 * recognised by structure (header, section headings, column headings), never
 * by file name.
 */

export const MT4_PARSER_VERSION = 'mt4-html-2';

export interface ParserLimits {
  maxRows: number;
  maxCellsPerRow: number;
  maxDepth: number;
}

export const DEFAULT_PARSER_LIMITS: ParserLimits = {
  maxRows: 10_000,
  maxCellsPerRow: 32,
  maxDepth: 256,
};

export type ExitReason = 'sl' | 'tp' | 'stop_out' | null;

/** A complete closed-trade row, values exactly as reported (decimal strings). */
export interface Mt4ClosedTrade {
  rowNumber: number;
  ticket: string;
  openTime: string; // broker wall clock, YYYY.MM.DD HH:MM[:SS]
  closeTime: string;
  side: 'buy' | 'sell';
  size: string;
  symbol: string; // original item text
  entryPrice: string;
  stopLoss: string; // "0" means no level
  takeProfit: string;
  exitPrice: string;
  commission: string;
  taxes: string;
  swap: string; // swap column (separate from attributed balance swaps)
  profit: string;
  exitReason: ExitReason;
  /** MT4 marks partial closes with "from #" / "to #" in the order comment. */
  partialClose: boolean;
}

export interface Mt4HeldRow {
  rowNumber: number;
  ticket: string | null;
  reasonCode: string;
}

export interface Mt4ParseResult {
  header: {
    accountNumber: string;
    currency: string;
    company: string | null;
  };
  closedTrades: Mt4ClosedTrade[];
  held: Mt4HeldRow[];
  /** Ticket → summed swap balance rows that name it. */
  attributedSwaps: Record<string, string>;
  ignored: {
    cancelledOrders: number;
    swapRows: number;
    archivedHistory: number;
    otherBalanceRows: number;
    openPositions: number;
    workingOrders: number;
    duplicateRows: number;
    unknownRows: number;
  };
  totals: {
    /** The report's own "Closed Trade P/L", or null if absent. */
    reportedClosedTradePl: string | null;
    /** Exact sum of every closed-trade row's profit (held rows included). */
    closedTradeProfit: string;
    /**
     * Commission, taxes and swap column of the same rows, so the report's
     * total can be checked against the net result. Null when a counted row's
     * charges were unreadable.
     */
    closedTradeCharges: string | null;
    commission: string;
    taxes: string;
    swapColumn: string;
    attributedSwaps: string;
    unresolvedSwaps: string;
  };
  scannedRows: number;
}

export class Mt4ParseError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Node {
  nodeName: string;
  value?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  content?: Node; // <template>
}

interface Row {
  rowNumber: number;
  cells: string[];
  exit: ReturnType<typeof exitReasonOf>;
}

interface CompactRow extends Omit<Row, 'rowNumber'> {
  /** Deepest visited cell descendant, relative to the row. */
  depth: number;
}

const CLOSED_HEADINGS = [
  'ticket',
  'open time',
  'type',
  'size',
  'item',
  'price',
  's / l',
  't / p',
  'close time',
  'price',
  'commission',
  'taxes',
  'swap',
  'profit',
];

const TIME_RE = /^\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}(:\d{2})?$/;

const text = (raw: string): string => raw.replace(/[\u00a0\s]+/g, ' ').trim();

const attr = (node: Node, name: string): string | undefined =>
  node.attrs?.find((a) => a.name === name)?.value;

function textContent(
  node: Node,
  depth: number,
  limits: ParserLimits,
  observeDepth?: (depth: number) => void,
  compacted?: WeakMap<Node, CompactRow>,
): string {
  observeDepth?.(depth);
  // A closed row cannot legitimately become part of a later cell/heading.
  // If malformed tree recovery moves it there, fail closed instead of
  // silently dropping text that has already been discarded.
  if (compacted?.has(node)) throw new Mt4ParseError('unsupported_layout');
  if (depth > limits.maxDepth) throw new Mt4ParseError('document_too_deep');
  if (node.nodeName === '#text') return node.value ?? '';
  if (node.nodeName === 'script' || node.nodeName === 'style') return '';
  let out = '';
  for (const child of node.childNodes ?? []) {
    out += textContent(child, depth + 1, limits, observeDepth, compacted);
  }
  return out;
}

/**
 * Keep the HTML5 parser's table recovery, entity decoding and tree order.
 * Once an ordinary HTML table row closes, retain only its extracted values
 * and discard its cell subtree. Formatting nodes/attributes then become
 * collectible instead of accumulating until the entire file is parsed.
 */
function extractRow(
  node: Node,
  limits: ParserLimits,
  compacted: WeakMap<Node, CompactRow>,
): CompactRow {
  const cells: string[] = [];
  const titles: string[] = [];
  let depth = 0;
  const rowTitle = attr(node, 'title');
  if (rowTitle) titles.push(rowTitle);
  for (const child of node.childNodes ?? []) {
    if (child.nodeName !== 'td' && child.nodeName !== 'th') continue;
    if (cells.length >= limits.maxCellsPerRow) {
      throw new Mt4ParseError('too_many_columns');
    }
    cells.push(
      text(
        textContent(
          child,
          1,
          limits,
          (d) => {
            depth = Math.max(depth, d);
          },
          compacted,
        ),
      ),
    );
    const title = attr(child, 'title');
    if (title) titles.push(title);
  }
  return { cells, exit: exitReasonOf(titles), depth };
}

function parseCompactTree(html: string, limits: ParserLimits) {
  const compacted = new WeakMap<Node, CompactRow>();
  let count = 0;
  type Parent = DefaultTreeAdapterTypes.ParentNode;
  const assertMutable = (node: Parent) => {
    if (compacted.has(node)) throw new Mt4ParseError('unsupported_layout');
  };
  const adapter: TreeAdapter<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    // Comment content is never used by the report classifier.
    createCommentNode: () => defaultTreeAdapter.createCommentNode(''),
    appendChild(parent, node) {
      assertMutable(parent);
      defaultTreeAdapter.appendChild(parent, node);
    },
    insertBefore(parent, node, reference) {
      assertMutable(parent);
      defaultTreeAdapter.insertBefore(parent, node, reference);
    },
    insertText(parent, value) {
      assertMutable(parent);
      defaultTreeAdapter.insertText(parent, value);
    },
    insertTextBefore(parent, value, reference) {
      assertMutable(parent);
      defaultTreeAdapter.insertTextBefore(parent, value, reference);
    },
    detachNode(node) {
      if (node.parentNode) assertMutable(node.parentNode);
      defaultTreeAdapter.detachNode(node);
    },
    adoptAttributes(node, attrs) {
      assertMutable(node);
      defaultTreeAdapter.adoptAttributes(node, attrs);
    },
    onItemPush: assertMutable,
    onItemPop(node) {
      if (node.tagName !== 'tr' || node.namespaceURI !== htmlConstants.NS.HTML)
        return;
      const parent = node.parentNode;
      if (
        !parent ||
        !('tagName' in parent) ||
        !['tbody', 'thead', 'tfoot'].includes(parent.tagName)
      )
        return;
      // Do not compact nested tables: their text may be part of an outer
      // cell. Likewise preserve content of a potential company heading.
      let ancestor: DefaultTreeAdapterTypes.ParentNode | null = parent;
      while (ancestor && 'tagName' in ancestor) {
        if (
          ancestor.namespaceURI !== htmlConstants.NS.HTML ||
          ![
            'tbody',
            'thead',
            'tfoot',
            'table',
            'div',
            'center',
            'body',
            'html',
          ].includes(ancestor.tagName) ||
          (ancestor.tagName === 'div' &&
            (attr(ancestor, 'style') ?? '').toLowerCase().includes('20pt'))
        )
          return;
        ancestor = ancestor.parentNode;
      }
      // Templates and detached trees aren't walked by the report classifier.
      if (ancestor?.nodeName !== '#document') return;
      if (count >= limits.maxRows) throw new Mt4ParseError('too_many_rows');
      const row = extractRow(node, limits, compacted);
      compacted.set(node, row);
      count++;
      node.childNodes = [];
      node.attrs = [];
    },
  };
  const doc = parse(html, { scriptingEnabled: false, treeAdapter: adapter });
  return { doc, compacted };
}

function collectRows(
  root: Node,
  limits: ParserLimits,
  compacted: WeakMap<Node, CompactRow>,
): {
  rows: Row[];
  company: string | null;
} {
  const rows: Row[] = [];
  let company: string | null = null;
  // Iterative walk with an explicit depth guard (no recursion on hostile nesting).
  const stack: { node: Node; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > limits.maxDepth) throw new Mt4ParseError('document_too_deep');
    if (node.nodeName === 'script' || node.nodeName === 'style') continue;
    if (node.nodeName === 'tr') {
      if (rows.length >= limits.maxRows)
        throw new Mt4ParseError('too_many_rows');
      const row = compacted.get(node) ?? extractRow(node, limits, compacted);
      if (depth + row.depth > limits.maxDepth)
        throw new Mt4ParseError('document_too_deep');
      rows.push({
        rowNumber: rows.length + 1,
        cells: row.cells,
        exit: row.exit,
      });
      continue;
    }
    if (company === null && node.nodeName === 'div') {
      const style = (attr(node, 'style') ?? '').toLowerCase();
      if (style.includes('20pt')) {
        const name = text(
          textContent(node, depth, limits, undefined, compacted),
        );
        if (name) company = name.slice(0, 120);
      }
    }
    const children = node.childNodes ?? (node.content ? [node.content] : []);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], depth: depth + 1 });
    }
  }
  return { rows, company };
}

function exitReasonOf(titles: string[]): {
  exitReason: ExitReason;
  partialClose: boolean;
} {
  const joined = titles.join(' ').toLowerCase();
  const partialClose = /\b(from|to) #\d+/.test(joined);
  if (joined.includes('[sl]')) return { exitReason: 'sl', partialClose };
  if (joined.includes('[tp]')) return { exitReason: 'tp', partialClose };
  if (titles.some((t) => t.trim().toLowerCase().startsWith('so:'))) {
    return { exitReason: 'stop_out', partialClose };
  }
  return { exitReason: null, partialClose };
}

type Section = 'none' | 'closed' | 'open' | 'working' | 'summary' | 'details';

function sectionOf(row: Row): Section | null {
  if (row.cells.length !== 1) return null;
  const heading = row.cells[0].toLowerCase().replace(/:$/, '');
  if (heading === 'closed transactions') return 'closed';
  if (heading === 'open trades') return 'open';
  if (heading === 'working orders') return 'working';
  if (heading === 'summary') return 'summary';
  if (heading === 'details') return 'details';
  return null;
}

/**
 * Classifies every row of a native MT4 report. Throws Mt4ParseError for an
 * unsupported layout or a breached limit; no partial result is returned.
 */
export function parseMt4Statement(
  html: string,
  limits: ParserLimits = DEFAULT_PARSER_LIMITS,
): Mt4ParseResult {
  if (!/<table[\s>]/i.test(html)) throw new Mt4ParseError('unsupported_layout');
  const { doc, compacted } = parseCompactTree(html, limits);
  const { rows, company } = collectRows(doc, limits, compacted);

  let accountNumber: string | null = null;
  let currency: string | null = null;
  for (const row of rows) {
    for (const cell of row.cells) {
      const account = /^account:\s*(\d{3,20})\b/i.exec(cell);
      if (account && !accountNumber) accountNumber = account[1];
      const cur = /^currency:\s*([a-z]{3})\b/i.exec(cell);
      if (cur && !currency) currency = cur[1].toUpperCase();
    }
    if (accountNumber && currency) break;
  }
  if (!accountNumber || !currency)
    throw new Mt4ParseError('unsupported_layout');

  const result: Mt4ParseResult = {
    header: { accountNumber, currency, company },
    closedTrades: [],
    held: [],
    attributedSwaps: {},
    ignored: {
      cancelledOrders: 0,
      swapRows: 0,
      archivedHistory: 0,
      otherBalanceRows: 0,
      openPositions: 0,
      workingOrders: 0,
      duplicateRows: 0,
      unknownRows: 0,
    },
    totals: {
      reportedClosedTradePl: null,
      closedTradeProfit: '0',
      closedTradeCharges: '0',
      commission: '0',
      taxes: '0',
      swapColumn: '0',
      attributedSwaps: '0',
      unresolvedSwaps: '0',
    },
    scannedRows: rows.length,
  };

  let section: Section = 'none';
  let sawClosedHeadings = false;
  const swapRows: { ticket: string; amount: string }[] = [];
  const byTicket = new Map<string, Mt4ClosedTrade>();
  const conflicted = new Set<string>();

  for (const row of rows) {
    const next = sectionOf(row);
    if (next) {
      section = next;
      continue;
    }
    if (section === 'summary') {
      row.cells.forEach((cell, i) => {
        if (/^closed trade p\/l:?$/i.test(cell)) {
          const value = row.cells
            .slice(i + 1)
            .map(parseReportDecimal)
            .find((v) => v !== null);
          if (value !== undefined) result.totals.reportedClosedTradePl = value;
        }
      });
      continue;
    }
    const ticket = /^\d+$/.test(row.cells[0] ?? '') ? row.cells[0] : null;
    if (section === 'open') {
      if (ticket) result.ignored.openPositions++;
      continue;
    }
    if (section === 'working') {
      if (ticket) result.ignored.workingOrders++;
      continue;
    }
    if (section !== 'closed') continue;

    if (!sawClosedHeadings) {
      const headings = row.cells.map((c) => c.toLowerCase());
      if (
        headings.length === CLOSED_HEADINGS.length &&
        headings.every((h, i) => h === CLOSED_HEADINGS[i])
      ) {
        sawClosedHeadings = true;
      }
      continue;
    }
    if (!ticket) continue; // totals and spacer rows
    const type = (row.cells[2] ?? '').toLowerCase();

    if (type === 'balance' || type === 'credit') {
      const comment = row.cells[3] ?? '';
      const amount = parseReportDecimal(row.cells[row.cells.length - 1] ?? '');
      const swap = /^swap\s*#\s*(\d+)/i.exec(comment);
      if (type === 'balance' && swap && amount !== null) {
        result.ignored.swapRows++;
        swapRows.push({ ticket: swap[1], amount });
      } else if (type === 'balance' && /history archived/i.test(comment)) {
        result.ignored.archivedHistory++;
      } else {
        result.ignored.otherBalanceRows++;
      }
      continue;
    }
    if (/^(buy|sell) (limit|stop)$/.test(type)) {
      result.ignored.cancelledOrders++;
      continue;
    }
    if (type !== 'buy' && type !== 'sell') {
      result.ignored.unknownRows++;
      continue;
    }
    if (row.cells.length !== 14) {
      result.held.push({
        rowNumber: row.rowNumber,
        ticket,
        reasonCode: 'malformed_row',
      });
      continue;
    }
    const [
      ,
      openTime,
      ,
      sizeRaw,
      item,
      entryRaw,
      slRaw,
      tpRaw,
      closeTime,
      exitRaw,
      commRaw,
      taxRaw,
      swapRaw,
      profitRaw,
    ] = row.cells;
    const nums = [
      sizeRaw,
      entryRaw,
      slRaw,
      tpRaw,
      exitRaw,
      commRaw,
      taxRaw,
      swapRaw,
      profitRaw,
    ].map(parseReportDecimal);
    const [size, entry, sl, tp, exit, commission, taxes, swapCol, profit] =
      nums;
    const hold = (reasonCode: string) =>
      result.held.push({ rowNumber: row.rowNumber, ticket, reasonCode });
    const addCharges = (sign: 1 | -1) => {
      const current = result.totals.closedTradeCharges;
      if (current === null) return;
      if (commission === null || taxes === null || swapCol === null) {
        result.totals.closedTradeCharges = null;
        return;
      }
      const charges = toDecimal(commission).plus(taxes).plus(swapCol);
      result.totals.closedTradeCharges = toDecimal(current)
        .plus(sign === 1 ? charges : charges.negated())
        .toFixed();
    };
    if (nums.some((n) => n === null)) {
      if (profit !== null) {
        result.totals.closedTradeProfit = sumDecimals([
          result.totals.closedTradeProfit,
          profit,
        ]);
        addCharges(1);
      }
      hold('invalid_number');
      continue;
    }
    result.totals.closedTradeProfit = sumDecimals([
      result.totals.closedTradeProfit,
      profit!,
    ]);
    addCharges(1);
    // A number the database can't store exactly is held, never rounded.
    if (
      ![commission, taxes, swapCol, profit].every((v) => fitsMoney(v!)) ||
      ![size, entry, sl, tp, exit].every((v) => fitsPrice(v!))
    ) {
      hold('value_out_of_range');
      continue;
    }
    if (!TIME_RE.test(openTime) || !TIME_RE.test(closeTime)) {
      hold('invalid_time');
      continue;
    }
    if (!(Number(size) > 0) || !(Number(entry) > 0) || !(Number(exit) > 0)) {
      hold('non_positive_value');
      continue;
    }
    if (Number(sl) < 0 || Number(tp) < 0) {
      hold('invalid_number');
      continue;
    }
    if (!item || item.length > 32) {
      hold('invalid_symbol');
      continue;
    }
    const trade: Mt4ClosedTrade = {
      rowNumber: row.rowNumber,
      ticket,
      openTime,
      closeTime,
      side: type,
      size: size!,
      symbol: item,
      entryPrice: entry!,
      stopLoss: sl!,
      takeProfit: tp!,
      exitPrice: exit!,
      commission: commission!,
      taxes: taxes!,
      swap: swapCol!,
      profit: profit!,
      ...row.exit,
    };
    const existing = byTicket.get(ticket);
    if (existing) {
      if (sameEconomics(existing, trade)) {
        result.ignored.duplicateRows++;
        // The duplicate's profit is not a second trade.
        result.totals.closedTradeProfit = toDecimal(
          result.totals.closedTradeProfit,
        )
          .minus(profit!)
          .toFixed();
        addCharges(-1);
      } else {
        conflicted.add(ticket);
        hold('conflicting_ticket');
      }
      continue;
    }
    byTicket.set(ticket, trade);
  }

  if (!sawClosedHeadings) throw new Mt4ParseError('unsupported_layout');

  for (const [ticket, trade] of byTicket) {
    if (conflicted.has(ticket)) {
      result.held.push({
        rowNumber: trade.rowNumber,
        ticket,
        reasonCode: 'conflicting_ticket',
      });
      continue;
    }
    result.closedTrades.push(trade);
  }
  result.closedTrades.sort((a, b) => a.rowNumber - b.rowNumber);
  result.held.sort((a, b) => a.rowNumber - b.rowNumber);

  const closedTickets = new Set([
    ...byTicket.keys(),
    ...result.held.map((h) => h.ticket).filter((t): t is string => !!t),
  ]);
  const unresolved: string[] = [];
  for (const { ticket, amount } of swapRows) {
    if (closedTickets.has(ticket)) {
      result.attributedSwaps[ticket] = sumDecimals([
        result.attributedSwaps[ticket] ?? '0',
        amount,
      ]);
    } else {
      unresolved.push(amount);
    }
  }
  const trades = result.closedTrades;
  result.totals.commission = sumDecimals(trades.map((t) => t.commission));
  result.totals.taxes = sumDecimals(trades.map((t) => t.taxes));
  result.totals.swapColumn = sumDecimals(trades.map((t) => t.swap));
  result.totals.attributedSwaps = sumDecimals(
    Object.values(result.attributedSwaps),
  );
  result.totals.unresolvedSwaps = sumDecimals(unresolved);
  return result;
}

function sameEconomics(a: Mt4ClosedTrade, b: Mt4ClosedTrade): boolean {
  const keys: (keyof Mt4ClosedTrade)[] = [
    'openTime',
    'closeTime',
    'side',
    'size',
    'symbol',
    'entryPrice',
    'exitPrice',
    'stopLoss',
    'takeProfit',
    'commission',
    'taxes',
    'swap',
    'profit',
  ];
  return keys.every((k) => a[k] === b[k]);
}

/**
 * MT4's summary "Closed Trade P/L" is the net result on most servers (profit
 * plus commission, taxes and swap) and the plain profit on others, so the
 * report reconciles when it matches either, exactly.
 */
export function reportReconciles(totals: Mt4ParseResult['totals']): boolean {
  const reported = totals.reportedClosedTradePl;
  if (reported === null) return false;
  const value = toDecimal(reported);
  if (value.eq(totals.closedTradeProfit)) return true;
  return (
    totals.closedTradeCharges !== null &&
    value.eq(
      toDecimal(totals.closedTradeProfit).plus(totals.closedTradeCharges),
    )
  );
}
