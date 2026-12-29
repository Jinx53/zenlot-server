import {
  hasTradeOwnedNote,
  READY_ATTACHMENT_COUNT,
  TRADE_HAS_OWN_CONTENT,
} from '../attachments/attachment-projections';
import { Prisma } from '../../prisma/generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { CLOSED_TRADE_STATUSES, type ExportReport } from './export.constants';
import { editorStateText } from './workbook/editor-text';
import {
  tradeNoteAsJournal,
  type ExportJournal,
  type ExportTrade,
} from './workbook/report-data';

/** Rows read per query. */
const PAGE = 2_000;
/** Rich editor states read per query; each can be large, so few at a time. */
const RICH_BATCH = 50;
/** Excel's cell limit: text past it is never written, so never kept. */
const MAX_CELL_CHARS = 32_767;

/**
 * The source data grew past a limit while loading: too many rows, or too
 * much note text. `measured` is how far it got when it stopped, so it is a
 * lower bound.
 */
export class SourceTooLargeError extends Error {
  constructor(
    readonly reason: 'rows' | 'text',
    readonly measured: number,
    readonly limit: number,
  ) {
    super('Export source data exceeds its limit');
    this.name = 'SourceTooLargeError';
  }
}

/**
 * Counts what an export loads and stops it, before more is read, once the
 * rows or the text pass their limits. Data that changed after the request's
 * count is caught here too.
 */
export class LoadBudget {
  rows = 0;
  chars = 0;

  constructor(
    private readonly maxRows: number,
    private readonly maxChars: number,
    /** Rich editor JSON read to recover blank notes, in bytes. */
    private readonly maxRichBytes = maxChars * 4,
  ) {}

  /** The database's measure of everything the export would read. */
  /** Rich state bytes about to be read, counted before they are fetched. */
  richRead = 0;

  checkRich(bytes: number) {
    this.richRead += bytes;
    if (this.richRead > this.maxRichBytes) {
      throw new SourceTooLargeError('text', this.richRead, this.maxRichBytes);
    }
  }

  checkTotals(chars: number, richBytes: number) {
    if (chars > this.maxChars) {
      throw new SourceTooLargeError('text', chars, this.maxChars);
    }
    if (richBytes > this.maxRichBytes) {
      throw new SourceTooLargeError('text', richBytes, this.maxRichBytes);
    }
  }

  addRows(n: number) {
    this.rows += n;
    if (this.rows > this.maxRows) {
      throw new SourceTooLargeError('rows', this.rows, this.maxRows);
    }
  }

  text(value: string | null | undefined): string | null {
    if (!value) return value ?? null;
    const kept =
      value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value;
    this.chars += kept.length;
    if (this.chars > this.maxChars) {
      throw new SourceTooLargeError('text', this.chars, this.maxChars);
    }
    return kept;
  }
}

/**
 * The characters JavaScript's `trim()` removes, written so PostgreSQL's
 * regular expressions read them the same way. A note made only of these is
 * blank: its text comes from the rich state instead. The database's measure
 * and the loader both use this one definition.
 */
export const BLANK_TEXT_PATTERN =
  '^[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]*$';
const BLANK_TEXT = new RegExp(BLANK_TEXT_PATTERN);

export const isBlank = (value: string | null | undefined) =>
  !value || BLANK_TEXT.test(value);

function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
const page = (cursor: string | undefined) => ({
  orderBy: ORDER,
  take: PAGE,
  ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
});

const TRADE_BASE_SELECT = {
  id: true,
  createdAt: true,
  closedAt: true,
  symbol: true,
  execution: true,
  lot: true,
  entry: true,
  stopLoss: true,
  takeProfit: true,
  closedPrice: true,
  status: true,
  pips: true,
  rr: true,
  pnl: true,
  accountCurrency: true,
  source: true,
  tags: true,
} as const;

const TRADE_TEXT_SELECT = {
  ...TRADE_BASE_SELECT,
  plainText: true,
  reflectionPlainText: true,
} as const;

/** A trade's own note or reflection; rich states are read only when needed. */
const TRADE_NOTE_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  symbol: true,
  tags: true,
  journalIsFavorite: true,
  plainText: true,
  reflectionPlainText: true,
  reflectedAt: true,
  ...READY_ATTACHMENT_COUNT,
} as const;

const JOURNAL_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  symbol: true,
  title: true,
  tradeId: true,
  tags: true,
  isFavorite: true,
  isPinned: true,
  isArchived: true,
  plainText: true,
} as const;

type Window = { gte: Date; lt: Date };
type RichField = 'editorState' | 'reflection';
type Rich = { text: string; content: boolean };

/** How long one export's read may hold its snapshot. */
export const EXPORT_LOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * Reads what one export needs (SCRUM-101) under a LoadBudget, from one
 * read-only snapshot of the database: the measure taken first is exactly
 * what the pages then return, so text saved while the export runs can
 * neither slip past the budget nor change between a size check and a read.
 */
export class ExportSource {
  constructor(private readonly prisma: PrismaService) {}

  load(
    userId: string,
    reports: ExportReport[],
    window: Window,
    budget: LoadBudget,
  ): Promise<{ trades: ExportTrade[]; journals: ExportJournal[] }> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return new SnapshotReader(tx as unknown as PrismaService).load(
          userId,
          reports,
          window,
          budget,
        );
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: EXPORT_LOAD_TIMEOUT_MS,
        maxWait: 10_000,
      },
    );
  }
}

/**
 * Reads in pages inside one snapshot. Calendar and analytics read closed
 * trades without any note text; rich editor states are read only for rows
 * with no plain text, a few at a time, sized before they are read, reduced to
 * their text straight away and never read twice.
 */
class SnapshotReader {
  /** Rich states already reduced to text, by model, field and row. */
  private readonly reduced = new Map<string, Rich | null>();

  constructor(private readonly prisma: PrismaService) {}

  async load(
    userId: string,
    reports: ExportReport[],
    window: Window,
    budget: LoadBudget,
  ): Promise<{ trades: ExportTrade[]; journals: ExportJournal[] }> {
    await this.checkText(userId, reports, window, budget);
    const trades = await this.trades(userId, reports, window, budget);
    if (!reports.includes('journal')) return { trades, journals: [] };
    const journals = [
      ...(await this.journals(userId, window, budget)),
      ...(await this.tradeNotes(userId, window, budget)),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return { trades, journals };
  }

  private async trades(
    userId: string,
    reports: ExportReport[],
    window: Window,
    budget: LoadBudget,
  ): Promise<ExportTrade[]> {
    const history = reports.includes('trade_history');
    const summary =
      reports.includes('calendar') || reports.includes('analytics');
    if (!history && !summary) return [];
    const out: ExportTrade[] = [];
    let cursor: string | undefined;
    for (;;) {
      const rows: Array<ExportTrade & { id: string }> = history
        ? await this.prisma.trade.findMany({
            where: {
              userId,
              OR: [{ createdAt: window }, { closedAt: window }],
            },
            select: TRADE_TEXT_SELECT,
            ...page(cursor),
          })
        : (
            await this.prisma.trade.findMany({
              // Calendar and analytics only use trades closed in the range.
              where: {
                userId,
                status: { in: CLOSED_TRADE_STATUSES },
                closedAt: window,
              },
              select: TRADE_BASE_SELECT,
              ...page(cursor),
            })
          ).map((t) => ({ ...t, plainText: null, reflectionPlainText: null }));
      budget.addRows(rows.length);
      if (history) {
        for (const t of rows) {
          t.plainText = budget.text(t.plainText);
          t.reflectionPlainText = budget.text(t.reflectionPlainText);
        }
        await this.fillFromRich(
          userId,
          'trade',
          rows,
          'plainText',
          'editorState',
          budget,
        );
        await this.fillFromRich(
          userId,
          'trade',
          rows,
          'reflectionPlainText',
          'reflection',
          budget,
        );
      }
      out.push(...rows);
      if (rows.length < PAGE) return out;
      cursor = rows[rows.length - 1].id;
    }
  }

  private async journals(
    userId: string,
    window: Window,
    budget: LoadBudget,
  ): Promise<ExportJournal[]> {
    const out: ExportJournal[] = [];
    let cursor: string | undefined;
    for (;;) {
      const rows = await this.prisma.journal.findMany({
        where: { userId, createdAt: window },
        select: JOURNAL_SELECT,
        ...page(cursor),
      });
      budget.addRows(rows.length);
      for (const j of rows) {
        j.title = budget.text(j.title);
        j.plainText = budget.text(j.plainText);
      }
      await this.fillFromRich(
        userId,
        'journal',
        rows,
        'plainText',
        'editorState',
        budget,
      );
      out.push(...rows);
      if (rows.length < PAGE) return out;
      cursor = rows[rows.length - 1].id;
    }
  }

  /** Trade notes and reflections show as journal entries in the app too. */
  private async tradeNotes(
    userId: string,
    window: Window,
    budget: LoadBudget,
  ): Promise<ExportJournal[]> {
    const out: ExportJournal[] = [];
    let cursor: string | undefined;
    for (;;) {
      const rows = await this.prisma.trade.findMany({
        where: { userId, createdAt: window, ...TRADE_HAS_OWN_CONTENT },
        select: TRADE_NOTE_SELECT,
        ...page(cursor),
      });
      // An upper bound: a trade whose only content is an empty editor drops out.
      budget.addRows(rows.length);
      const notes = await this.rich(
        userId,
        'trade',
        'editorState',
        rows.filter((t) => isBlank(t.plainText)).map((t) => t.id),
        budget,
      );
      const reflections = await this.rich(
        userId,
        'trade',
        'reflection',
        rows.filter((t) => isBlank(t.reflectionPlainText)).map((t) => t.id),
        budget,
      );
      for (const t of rows) {
        const note = notes.get(t.id);
        const reflection = reflections.get(t.id);
        // As the app decides (hasTradeOwnedNote), without keeping the states.
        const owned =
          hasTradeOwnedNote({
            plainText: t.plainText,
            reflectionPlainText: t.reflectionPlainText,
            reflectedAt: t.reflectedAt,
          }) ||
          !!note?.content ||
          !!reflection;
        if (!owned && t._count.attachments === 0) continue;
        out.push(
          tradeNoteAsJournal({
            ...t,
            plainText: isBlank(t.plainText)
              ? note?.text || t.plainText
              : budget.text(t.plainText),
            reflectionPlainText: isBlank(t.reflectionPlainText)
              ? reflection?.text || t.reflectionPlainText
              : budget.text(t.reflectionPlainText),
          }),
        );
      }
      if (rows.length < PAGE) return out;
      cursor = rows[rows.length - 1].id;
    }
  }

  /**
   * Measures, in the database, all the text this export would read: full
   * lengths (not cut to a cell), and the rich states that blank notes would
   * fall back to. Nothing is read when it is over the limit, so no page can
   * hold more text than the budget allows. Rows saved after this check still
   * count against the budget as they load.
   */
  private async checkText(
    userId: string,
    reports: ExportReport[],
    window: Window,
    budget: LoadBudget,
  ) {
    const history = reports.includes('trade_history');
    const journal = reports.includes('journal');
    if (!history && !journal) return;
    const totals: {
      chars: bigint | number | null;
      rich: bigint | number | null;
    }[] = [];
    // Trade notes are read for trade history (opened or closed in range) and,
    // as journal entries, for trades opened in range: the first covers both.
    const tradeWindow = history
      ? Prisma.sql`(("createdAt" >= ${window.gte} AND "createdAt" < ${window.lt}) OR ("closedAt" >= ${window.gte} AND "closedAt" < ${window.lt}))`
      : Prisma.sql`("createdAt" >= ${window.gte} AND "createdAt" < ${window.lt})`;
    totals.push(
      ...(await this.prisma.$queryRaw<typeof totals>`
        SELECT
          COALESCE(SUM(COALESCE(length("plainText"), 0) + COALESCE(length("reflectionPlainText"), 0)), 0) AS chars,
          COALESCE(SUM(
            CASE WHEN COALESCE("plainText", '') ~ ${BLANK_TEXT_PATTERN} THEN COALESCE(octet_length("editorState"), 0) ELSE 0 END +
            CASE WHEN COALESCE("reflectionPlainText", '') ~ ${BLANK_TEXT_PATTERN} THEN COALESCE(octet_length("reflection"), 0) ELSE 0 END
          ), 0) AS rich
        FROM "trade" WHERE "userId" = ${userId} AND ${tradeWindow}`),
    );
    if (journal) {
      totals.push(
        ...(await this.prisma.$queryRaw<typeof totals>`
          SELECT
            COALESCE(SUM(COALESCE(length("plainText"), 0) + COALESCE(length("title"), 0)), 0) AS chars,
            COALESCE(SUM(CASE WHEN COALESCE("plainText", '') ~ ${BLANK_TEXT_PATTERN} THEN COALESCE(octet_length("editorState"), 0) ELSE 0 END), 0) AS rich
          FROM "journal"
          WHERE "userId" = ${userId} AND "createdAt" >= ${window.gte} AND "createdAt" < ${window.lt}`),
      );
    }
    const sum = (k: 'chars' | 'rich') =>
      totals.reduce((n, t) => n + Number(t?.[k] ?? 0), 0);
    budget.checkTotals(sum('chars'), sum('rich'));
  }

  /** Fills `field` from the rich state for the rows where it is blank. */
  private async fillFromRich<
    K extends 'plainText' | 'reflectionPlainText',
    T extends { id: string } & Record<K, string | null>,
  >(
    userId: string,
    model: 'trade' | 'journal',
    rows: T[],
    field: K,
    rich: RichField,
    budget: LoadBudget,
  ) {
    const blank = rows.filter((r) => isBlank(r[field]));
    if (!blank.length) return;
    const found = await this.rich(
      userId,
      model,
      rich,
      blank.map((r) => r.id),
      budget,
    );
    for (const row of blank) {
      const text = found.get(row.id)?.text;
      if (text) (row as Record<K, string | null>)[field] = text;
    }
  }

  /**
   * Text of one rich field for the given rows, a few states per query; each
   * state is reduced to its text as soon as it arrives.
   */
  private async rich(
    userId: string,
    model: 'trade' | 'journal',
    field: RichField,
    ids: string[],
    budget: LoadBudget,
  ): Promise<Map<string, Rich>> {
    const out = new Map<string, Rich>();
    const table = Prisma.raw(model === 'journal' ? '"journal"' : '"trade"');
    const column = Prisma.raw(
      field === 'reflection' ? '"reflection"' : '"editorState"',
    );
    const cacheKey = (id: string) => `${model}:${field}:${id}`;
    // A state already read (a trade's note for both history and journal) is
    // reused, never read or counted again.
    const unread: string[] = [];
    for (const id of ids) {
      if (!this.reduced.has(cacheKey(id))) unread.push(id);
      else {
        const hit = this.reduced.get(cacheKey(id));
        if (hit) out.set(id, hit);
      }
    }
    for (const chunk of batches(unread, RICH_BATCH)) {
      // Size the states before reading them, in the same snapshot, so no
      // state is read past the budget.
      const [size] = await this.prisma.$queryRaw<
        { bytes: bigint | number | null }[]
      >`
        SELECT COALESCE(SUM(octet_length(${column})), 0) AS bytes
        FROM ${table} WHERE "userId" = ${userId} AND "id" IN (${Prisma.join(chunk)})`;
      budget.checkRich(Number(size?.bytes ?? 0));
      for (const id of chunk) this.reduced.set(cacheKey(id), null);
      const rows: { id: string; state: string | null }[] =
        model === 'journal'
          ? (
              await this.prisma.journal.findMany({
                where: {
                  userId,
                  id: { in: chunk },
                  editorState: { not: null },
                },
                select: { id: true, editorState: true },
              })
            ).map((r) => ({ id: r.id, state: r.editorState }))
          : field === 'editorState'
            ? (
                await this.prisma.trade.findMany({
                  where: {
                    userId,
                    id: { in: chunk },
                    editorState: { not: null },
                  },
                  select: { id: true, editorState: true },
                })
              ).map((r) => ({ id: r.id, state: r.editorState }))
            : (
                await this.prisma.trade.findMany({
                  where: {
                    userId,
                    id: { in: chunk },
                    reflection: { not: null },
                  },
                  select: { id: true, reflection: true },
                })
              ).map((r) => ({ id: r.id, state: r.reflection }));
      for (const row of rows) {
        const rich = {
          text: budget.text(editorStateText(row.state)) ?? '',
          content:
            field === 'editorState'
              ? hasTradeOwnedNote({ editorState: row.state })
              : !!row.state,
        };
        this.reduced.set(cacheKey(row.id), rich);
        out.set(row.id, rich);
      }
    }
    return out;
  }
}
