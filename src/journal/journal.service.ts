import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateJournalDto } from './dto/create-journal.dto';
import { UpdateJournalDto } from './dto/update-journal.dto';
import { SearchJournalDto } from './dto/search-journal.dto';
import { IJournal } from './interfaces/journal.interface';
import { Prisma } from '../../prisma/generated/prisma/client';
import {
  READY_ATTACHMENT_COUNT,
  TRADE_HAS_OWN_CONTENT,
  withAttachmentCount,
  hasTradeOwnedNote,
} from '../attachments/attachment-projections';
import { TagLibraryService } from '../tags/tag-library.service';
import { validatedTags } from '../tags/tag-values';
import { parseInclusiveDateRangeEnd } from '../utils/date-range.util';
import { CLOSED_REFLECTION_STATUSES } from '../trade/trade-reflection.service';
import {
  JOURNAL_TABLE_MAX_COLUMNS,
  JOURNAL_TABLE_MAX_ROWS,
  appVersionSupportsTables,
  hasJournalTable,
  journalTableViolation,
  JOURNAL_TABLES_STANDALONE_ONLY,
} from './journal-tables.util';
//import { TradeService } from 'src/trade/trade.service';

const SAFE_JOURNAL_AUTHOR_SELECT = {
  id: true,
  fname: true,
  lname: true,
} satisfies Prisma.userSelect;

const SAFE_JOURNAL_AUTHOR_INCLUDE = {
  author: {
    select: SAFE_JOURNAL_AUTHOR_SELECT,
  },
} satisfies Prisma.journalInclude;

const SAFE_JOURNAL_AUTHOR_AND_TRADE_INCLUDE = {
  ...READY_ATTACHMENT_COUNT,
  ...SAFE_JOURNAL_AUTHOR_INCLUDE,
  trade: true,
} satisfies Prisma.journalInclude;

const JOURNAL_TRADE_PROJECTION = {
  id: true,
  status: true,
  execution: true,
  pnl: true,
} satisfies Prisma.tradeSelect;

const JOURNAL_DETAIL_INCLUDE = {
  ...SAFE_JOURNAL_AUTHOR_INCLUDE,
  ...READY_ATTACHMENT_COUNT,
  trade: { select: JOURNAL_TRADE_PROJECTION },
} satisfies Prisma.journalInclude;

const TRADE_NOTE_SELECT = {
  ...JOURNAL_TRADE_PROJECTION,
  userId: true,
  symbol: true,
  plainText: true,
  editorState: true,
  tags: true,
  createdAt: true,
  updatedAt: true,
  reflection: true,
  reflectionPlainText: true,
  reflectedAt: true,
  journalIsFavorite: true,
  ...READY_ATTACHMENT_COUNT,
} satisfies Prisma.tradeSelect;

type TradeNote = Prisma.tradeGetPayload<{ select: typeof TRADE_NOTE_SELECT }>;

function asTradeJournal(trade: TradeNote): IJournal {
  return {
    id: trade.id,
    tradeId: trade.id,
    userId: trade.userId,
    symbol: trade.symbol,
    plainText: trade.plainText ?? undefined,
    editorState: trade.editorState ?? undefined,
    reflection: trade.reflection,
    reflectionPlainText: trade.reflectionPlainText,
    reflectedAt: trade.reflectedAt,
    tags: trade.tags,
    attachmentCount: trade._count?.attachments ?? 0,
    createdAt: trade.createdAt,
    updatedAt: trade.updatedAt,
    isFavorite: trade.journalIsFavorite,
    trade: {
      id: trade.id,
      status: trade.status,
      execution: trade.execution,
      pnl: trade.pnl,
    },
  };
}

// Sort the joined list once, not each individual source independently. An id
// tie-breaker makes paging the complete client-side array deterministic.
function sortedJournals(
  rows: IJournal[],
  sort?: SearchJournalDto['sort'],
  outcome?: SearchJournalDto['outcome'],
) {
  const finite = outcome
    ? rows.filter(
        (row) =>
          typeof row.trade?.pnl === 'number' && Number.isFinite(row.trade.pnl),
      )
    : rows;
  return finite.sort((a, b) => {
    const time = a.createdAt.getTime() - b.createdAt.getTime();
    if (time) return sort === 'oldest' ? time : -time;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function journalTradeFilter(
  dto: SearchJournalDto,
): Prisma.tradeWhereInput | null {
  const predicates: Prisma.tradeWhereInput[] = [];
  if (dto.tradeStatus) {
    predicates.push({
      status: {
        in:
          dto.tradeStatus === 'open'
            ? ['open', 'pending']
            : CLOSED_REFLECTION_STATUSES,
      },
    });
  }
  if (dto.outcome) {
    // Only a persisted finite realized result on an explicitly closed trade
    // qualifies. A planned TP/SL, a missing PnL or a break-even is not a win/loss.
    predicates.push({
      status: { in: CLOSED_REFLECTION_STATUSES },
      pnl: dto.outcome === 'win' ? { gt: 0 } : { lt: 0 },
    });
  }
  if (dto.direction) predicates.push({ execution: dto.direction });
  if (!predicates.length) return null;
  if (dto.userId !== undefined) predicates.push({ userId: dto.userId });
  return { AND: predicates };
}

/** Error codes the app reads to explain a refused save (SCRUM-85). */
export const JOURNAL_SAVE_ERROR_CODES = {
  tablesStandaloneOnly: JOURNAL_TABLES_STANDALONE_ONLY,
  tableLimit: 'JOURNAL_TABLE_LIMIT',
  tablesUnsupportedVersion: 'JOURNAL_TABLES_UNSUPPORTED_VERSION',
  revisionRequired: 'JOURNAL_REVISION_REQUIRED',
  revisionConflict: 'JOURNAL_REVISION_CONFLICT',
} as const;

/**
 * Rules for a note that arrives with tables: tables live only in standalone
 * journals, stay within the size caps, never nest, and come from an app that
 * can keep them.
 */
function assertIncomingTablesAllowed(
  editorState: string,
  appVersion: string | undefined,
  tradeLinked: boolean,
) {
  if (tradeLinked) {
    throw new BadRequestException({
      code: JOURNAL_SAVE_ERROR_CODES.tablesStandaloneOnly,
      message: 'Tables can only be added to standalone journals.',
    });
  }
  const violation = journalTableViolation(editorState);
  if (violation) {
    throw new BadRequestException({
      code: JOURNAL_SAVE_ERROR_CODES.tableLimit,
      message:
        violation === 'nested'
          ? 'Tables cannot be placed inside other tables.'
          : violation === 'invalid'
            ? 'A table in this note is damaged. Delete it and add it again.'
            : `Tables can have at most ${JOURNAL_TABLE_MAX_COLUMNS} columns and ${JOURNAL_TABLE_MAX_ROWS} rows.`,
      limit: violation,
    });
  }
  assertAppKeepsTables(appVersion);
}

function assertAppKeepsTables(appVersion: string | undefined) {
  if (!appVersionSupportsTables(appVersion)) {
    throw new BadRequestException({
      code: JOURNAL_SAVE_ERROR_CODES.tablesUnsupportedVersion,
      message: 'Update Zenlot to save notes that contain tables.',
    });
  }
}

/** How many times a content save re-reads a note that changed under it. */
const MAX_CONTENT_WRITE_ATTEMPTS = 3;
const STALE_READ = Symbol('stale-read');

/**
 * The revision a write stores: now, or just after the revision it replaces
 * when the clock hasn't passed it yet, so revisions only ever move forward and
 * the one replaced can never match again.
 */
function nextRevision(previous: Date): Date {
  return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

function parseRevision(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

@Injectable()
export class JournalService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly tagLibrary?: TagLibraryService,
  ) {}

  async create(createJournalDto: CreateJournalDto) {
    const tags = validatedTags(createJournalDto.tags ?? []);
    const write = (tx: Prisma.TransactionClient) =>
      this.createWithClient(createJournalDto, tags, tx);
    try {
      if (this.tagLibrary)
        return await this.tagLibrary.mutate(
          createJournalDto.userId,
          tags,
          write,
        );
      return await write(this.prisma);
    } catch (error) {
      // The failed insert aborts a PostgreSQL transaction, even if Prisma's
      // P2002 is caught. Resolve the replay only after that transaction has
      // rolled back (including a concurrent writer on the older server).
      const requestId = createJournalDto.clientRequestId;
      if (
        requestId &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.prisma.journal.findFirst({
          where: {
            userId: createJournalDto.userId,
            clientRequestId: requestId,
          },
          include: SAFE_JOURNAL_AUTHOR_INCLUDE,
        });
        if (existing)
          return { ...existing, clientRequestReplayed: true as const };
      }
      throw error;
    }
  }

  private async createWithClient(
    createJournalDto: CreateJournalDto,
    tags: string[],
    client: Prisma.TransactionClient,
  ) {
    if (
      createJournalDto.editorState !== undefined &&
      hasJournalTable(createJournalDto.editorState)
    ) {
      assertIncomingTablesAllowed(
        createJournalDto.editorState,
        createJournalDto.appVersion,
        Boolean(createJournalDto.tradeId),
      );
    }

    if (createJournalDto.tradeId) {
      const trade = await client.trade.findFirst({
        where: {
          id: createJournalDto.tradeId,
          userId: createJournalDto.userId,
        },
        select: { id: true },
      });

      if (!trade) {
        throw new NotFoundException('Trade not found');
      }
    }

    const data = {
      ...(createJournalDto.clientRequestId
        ? { clientRequestId: createJournalDto.clientRequestId }
        : {}),
      userId: createJournalDto.userId,
      symbol: createJournalDto.symbol,
      title: createJournalDto.title,
      tags,
      tradeId: createJournalDto.tradeId,
      plainText: createJournalDto.plainText,
      editorState: createJournalDto.editorState,
      isPinned: createJournalDto.isPinned ?? false,
      isArchived: createJournalDto.isArchived ?? false,
    };
    const requestId = createJournalDto.clientRequestId;
    const replay = () =>
      client.journal.findFirst({
        where: { userId: createJournalDto.userId, clientRequestId: requestId },
        include: SAFE_JOURNAL_AUTHOR_INCLUDE,
      });
    if (requestId) {
      const existing = await replay();
      if (existing)
        return { ...existing, clientRequestReplayed: true as const };
    }
    return client.journal.create({
      data,
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async findAll(): Promise<IJournal[]> {
    return this.prisma.journal.findMany({
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
      orderBy: { createdAt: 'desc' },
    }) as unknown as IJournal[];
  }

  async findByUserId(userId: string): Promise<IJournal[]> {
    const tradeJournals = await this.prisma.trade.findMany({
      where: {
        userId,
        ...TRADE_HAS_OWN_CONTENT,
      },
      orderBy: { createdAt: 'desc' },
      select: TRADE_NOTE_SELECT,
    });

    const mappedTradeJournals: IJournal[] = tradeJournals
      .filter((trade) => hasTradeOwnedNote(trade) || trade._count?.attachments)
      .map(asTradeJournal);

    const journals = (
      await this.prisma.journal.findMany({
        where: { userId },
        include: SAFE_JOURNAL_AUTHOR_AND_TRADE_INCLUDE,
        orderBy: { createdAt: 'desc' },
      })
    ).map(withAttachmentCount) as unknown as IJournal[];

    return sortedJournals([...journals, ...mappedTradeJournals]);
  }

  async findOne(id: string) {
    const entry = await this.prisma.journal.findUnique({
      where: { id },
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
    if (!entry) throw new NotFoundException('Journal not found');
    return entry;
  }

  async findOneByUser(id: string, userId: string) {
    const entry = await this.prisma.journal.findFirst({
      where: { id, userId },
      include: JOURNAL_DETAIL_INCLUDE,
    });
    if (entry) return withAttachmentCount(entry);
    const trade = await this.prisma.trade.findFirst({
      where: { id, userId, ...TRADE_HAS_OWN_CONTENT },
      select: TRADE_NOTE_SELECT,
    });
    if (!trade || (!hasTradeOwnedNote(trade) && !trade._count.attachments))
      throw new NotFoundException('Journal not found');
    return asTradeJournal(trade);
  }

  async search(searchDto: SearchJournalDto): Promise<IJournal[]> {
    const where: Prisma.journalWhereInput = {};
    const tradeWhere: Prisma.tradeWhereInput = {
      AND: [TRADE_HAS_OWN_CONTENT],
    };

    // User filter
    if (searchDto.userId !== undefined) {
      where.userId = searchDto.userId;
      tradeWhere.userId = searchDto.userId;
    }

    // Symbol filter
    if (searchDto.symbol) {
      where.symbol = searchDto.symbol;
      tradeWhere.symbol = searchDto.symbol;
    }

    // Tags filter - array contains
    if (searchDto.tags && searchDto.tags.length > 0) {
      where.tags = {
        hasSome: searchDto.tags,
      };
      tradeWhere.tags = {
        hasSome: searchDto.tags,
      };
    }

    // Date range filter: existing end is inclusive; new day picker can send
    // the following local midnight as an exclusive instant.
    if (searchDto.end && searchDto.endExclusive) {
      throw new BadRequestException('Use either end or endExclusive, not both');
    }
    const start = searchDto.start ? new Date(searchDto.start) : undefined;
    const end = searchDto.end
      ? parseInclusiveDateRangeEnd(searchDto.end)
      : undefined;
    const endExclusive = searchDto.endExclusive
      ? new Date(searchDto.endExclusive)
      : undefined;
    if (
      [start, end, endExclusive].some(
        (date) => date !== undefined && !Number.isFinite(date.getTime()),
      )
    ) {
      throw new BadRequestException('Invalid date range');
    }
    if (start && endExclusive && start >= endExclusive) {
      throw new BadRequestException('Start must be before endExclusive');
    }
    if (searchDto.start || searchDto.end || searchDto.endExclusive) {
      where.createdAt = {};
      tradeWhere.createdAt = {};
      if (start) {
        where.createdAt.gte = start;
        tradeWhere.createdAt.gte = start;
      }
      if (end) {
        where.createdAt.lte = end;
        tradeWhere.createdAt.lte = end;
      }
      if (endExclusive) {
        where.createdAt.lt = endExclusive;
        tradeWhere.createdAt.lt = endExclusive;
      }
    }

    if (searchDto.isFavorite !== undefined) {
      where.isFavorite = searchDto.isFavorite;
      tradeWhere.journalIsFavorite = searchDto.isFavorite;
    }
    const tradeFilter = journalTradeFilter(searchDto);
    if (tradeFilter) {
      // A standalone note has no linked trade and cannot match these filters.
      where.trade = { is: tradeFilter };
      tradeWhere.AND = [TRADE_HAS_OWN_CONTENT, tradeFilter];
    }

    // Pinned filter
    if (searchDto.isPinned !== undefined) {
      where.isPinned = searchDto.isPinned;
    }

    // Archived filter
    if (searchDto.isArchived !== undefined) {
      where.isArchived = searchDto.isArchived;
    }

    // Text search in plainText, title, tags, or symbol
    if (searchDto.query || searchDto.tagAliases?.length) {
      const query = searchDto.query?.trim() ?? '';
      const keys = [
        ...new Set([
          ...(query
            ? [
                query,
                query.toLowerCase(),
                'emotion:custom:' + query,
                'emotion:custom:' + query.toLowerCase(),
              ]
            : []),
          ...(searchDto.tagAliases ?? []),
        ]),
      ];
      where.OR = [
        ...(query
          ? [
              { plainText: { contains: query, mode: 'insensitive' as const } },
              { symbol: { contains: query, mode: 'insensitive' as const } },
              { title: { contains: query, mode: 'insensitive' as const } },
            ]
          : []),
        { tags: { hasSome: keys } },
      ];
      tradeWhere.OR = [
        ...(query
          ? [
              { plainText: { contains: query, mode: 'insensitive' as const } },
              {
                reflectionPlainText: {
                  contains: query,
                  mode: 'insensitive' as const,
                },
              },
              { symbol: { contains: query, mode: 'insensitive' as const } },
            ]
          : []),
        { tags: { hasSome: keys } },
      ];
    }

    if (searchDto.userId && searchDto.query && this.tagLibrary) {
      const matching = await this.tagLibrary.searchSpellings(searchDto.userId, [
        searchDto.query,
      ]);
      if (matching.length) {
        where.OR?.push({ tags: { hasSome: matching } });
        tradeWhere.OR?.push({ tags: { hasSome: matching } });
      }
    }

    const journals = (
      await this.prisma.journal.findMany({
        where,
        include: JOURNAL_DETAIL_INCLUDE,
        orderBy: { createdAt: 'desc' },
      })
    ).map(withAttachmentCount) as unknown as IJournal[];

    const shouldIncludeTradeJournals =
      searchDto.isPinned === undefined && searchDto.isArchived === undefined;

    if (!shouldIncludeTradeJournals) {
      return sortedJournals(journals, searchDto.sort, searchDto.outcome);
    }

    const tradeJournals = await this.prisma.trade.findMany({
      where: tradeWhere,
      orderBy: { createdAt: 'desc' },
      select: TRADE_NOTE_SELECT,
    });

    const mappedTradeJournals: IJournal[] = tradeJournals
      .filter((trade) => hasTradeOwnedNote(trade) || trade._count?.attachments)
      .map(asTradeJournal);

    return sortedJournals(
      [...journals, ...mappedTradeJournals],
      searchDto.sort,
      searchDto.outcome,
    );
  }

  async setFavoriteByUser(id: string, userId: string, isFavorite: boolean) {
    // This metadata must not bump updatedAt: it is a content revision used
    // by journal table saves and trade workflows. An idempotent explicit
    // setting must not overwrite a concurrent note, attachments, or PnL.
    return this.prisma.$transaction(async (tx) => {
      const journals = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "journal" SET "isFavorite" = ${isFavorite}
        WHERE id = ${id} AND "userId" = ${userId} RETURNING id`;
      if (journals.length) return { id, isFavorite };

      // Legacy trade-owned notes use the trade id, but a bare trade with no
      // journal content cannot be favorited by this journal endpoint.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "trade" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
      if (!locked.length) throw new NotFoundException('Journal not found');
      const trade = await tx.trade.findFirst({
        where: { id, userId, ...TRADE_HAS_OWN_CONTENT },
        select: TRADE_NOTE_SELECT,
      });
      if (!trade || (!hasTradeOwnedNote(trade) && !trade._count.attachments)) {
        throw new NotFoundException('Journal not found');
      }
      await tx.$executeRaw`UPDATE "trade" SET "journalIsFavorite" = ${isFavorite} WHERE id = ${id} AND "userId" = ${userId}`;
      return { id, isFavorite };
    });
  }

  async updateByUser(id: string, userId: string, dto: UpdateJournalDto) {
    const write = (client: Prisma.TransactionClient) =>
      this.updateWithClient(id, userId, dto, client);
    if (this.tagLibrary && Array.isArray(dto.tags))
      return this.tagLibrary.mutate(userId, dto.tags, write);
    return write(this.prisma);
  }

  private async updateWithClient(
    id: string,
    userId: string,
    dto: UpdateJournalDto,
    client: Prisma.TransactionClient,
  ) {
    try {
      // Resolve the URL identity first. tradeId identifies a relationship,
      // not the record to mutate or a replacement relationship to write.
      for (let attempt = 1; ; attempt++) {
        const journal = await client.journal.findFirst({
          where: { id, userId },
          select: {
            tradeId: true,
            editorState: true,
            updatedAt: true,
            tags: true,
          },
        });
        if (!journal) break;
        const saved = await this.updateStandalone(
          id,
          userId,
          dto,
          journal,
          client,
        );
        if (saved !== STALE_READ) return saved;
        // The note changed between the read and the write (possibly gaining
        // a table): check it again as it is now.
        if (attempt >= MAX_CONTENT_WRITE_ATTEMPTS) {
          throw new ConflictException({
            code: JOURNAL_SAVE_ERROR_CODES.revisionConflict,
            message: 'This journal entry changed while it was being saved.',
            latest: await client.journal.findFirst({
              where: { id, userId },
              include: SAFE_JOURNAL_AUTHOR_INCLUDE,
            }),
          });
        }
      }

      // Legacy notes emitted by the list/search API have id === tradeId and
      // only exist for owned trades that already have note content.
      if (dto.tradeId !== id) {
        throw new NotFoundException('Journal not found');
      }
      if (dto.editorState !== undefined && hasJournalTable(dto.editorState)) {
        assertIncomingTablesAllowed(dto.editorState, dto.appVersion, true);
      }
      const where = { id, userId, ...TRADE_HAS_OWN_CONTENT };
      const trade = await client.trade.findFirst({
        where,
        select: { symbol: true, tags: true },
      });
      if (!trade) throw new NotFoundException('Journal not found');
      if (
        Boolean(dto.title?.trim()) ||
        dto.isPinned !== undefined ||
        dto.isArchived !== undefined ||
        (dto.symbol !== undefined && dto.symbol !== trade.symbol) ||
        (dto.tags !== undefined && !Array.isArray(dto.tags))
      ) {
        throw new BadRequestException(
          'Only note content and tags can be edited on legacy trade notes',
        );
      }

      const data: Prisma.tradeUpdateInput = {};
      // A legacy full-array request must never change trade tags.
      if (dto.plainText !== undefined) data.plainText = dto.plainText;
      if (dto.editorState !== undefined) data.editorState = dto.editorState;
      const note = await client.trade.update({
        where,
        data,
        select: {
          id: true,
          userId: true,
          symbol: true,
          tags: true,
          plainText: true,
          editorState: true,
          createdAt: true,
          updatedAt: true,
          journalIsFavorite: true,
        },
      });
      const { journalIsFavorite, ...content } = note;
      return { ...content, tradeId: note.id, isFavorite: journalIsFavorite };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException('Journal not found');
      }
      throw error;
    }
  }

  /**
   * Saves an edit to a standalone (or trade-linked) journal row as read in
   * `journal`. Returns STALE_READ when the write finds the row changed
   * since that read, so the caller can check it again.
   */
  private async updateStandalone(
    id: string,
    userId: string,
    dto: UpdateJournalDto,
    journal: {
      tradeId: string | null;
      editorState: string | null;
      updatedAt: Date;
      tags: string[];
    },
    client: Prisma.TransactionClient,
  ) {
    if (dto.tradeId !== undefined && dto.tradeId !== journal.tradeId) {
      throw new BadRequestException('Trade does not match the journal');
    }
    const data: Prisma.journalUpdateManyMutationInput = {};
    if (dto.symbol !== undefined) data.symbol = dto.symbol;
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.tags !== undefined)
      data.tags = validatedTags(dto.tags, journal.tags ?? []);
    if (dto.plainText !== undefined) data.plainText = dto.plainText;
    if (dto.editorState !== undefined) data.editorState = dto.editorState;
    if (dto.isPinned !== undefined) data.isPinned = dto.isPinned;
    if (dto.isArchived !== undefined) data.isArchived = dto.isArchived;

    // SCRUM-85: a content save on a note that has, or gains, a table must
    // come from an app that keeps tables and name the revision it edited.
    // The check is on the stored note as well as the incoming one: an
    // older app can damage one table and leave others in place, or drop
    // them all. Pin and archive leave the note's content alone.
    const incomingTables =
      dto.editorState !== undefined && hasJournalTable(dto.editorState);
    if (incomingTables) {
      assertIncomingTablesAllowed(
        dto.editorState!,
        dto.appVersion,
        Boolean(journal.tradeId),
      );
    }
    const writesContent =
      dto.editorState !== undefined || dto.plainText !== undefined;
    if (
      writesContent &&
      (incomingTables || hasJournalTable(journal.editorState))
    ) {
      assertAppKeepsTables(dto.appVersion);
      return await this.updateAtRevision(
        id,
        userId,
        journal.tradeId,
        dto.baseUpdatedAt,
        data,
        client,
      );
    }
    if (writesContent && dto.baseUpdatedAt !== undefined) {
      // A content save that names the revision it edited is checked against
      // that revision even with no table on either side, so a save made from
      // an older version can't overwrite a newer one, such as after two
      // devices both removed a note's last table. Older apps send no
      // revision and keep the check against the note as read below.
      return await this.updateAtRevision(
        id,
        userId,
        journal.tradeId,
        dto.baseUpdatedAt,
        data,
        client,
      );
    }

    // Pin, archive, title, symbol or tags only, or a content save on a note
    // that had no table when it was read. Write it only if the note is still
    // as read, so a table added meanwhile by another device can't be
    // overwritten by an app that can't keep it. One statement both writes and
    // returns the row, so the result is this save's content and revision,
    // never another save that landed just after. The revision always moves
    // forward from the one read: a table save can stamp a revision just ahead
    // of the clock, and a write that followed the clock instead could move it
    // back to a value an out-of-date save still holds.
    const saved = await this.updateIfUnchanged(
      { id, userId, tradeId: journal.tradeId, updatedAt: journal.updatedAt },
      { ...data, updatedAt: nextRevision(journal.updatedAt) },
      client,
    );
    return saved ?? STALE_READ;
  }

  /**
   * Updates the row only if it still matches `where` (including its
   * `updatedAt`) and returns it as written, in one statement. Null when it no
   * longer matches.
   */
  private async updateIfUnchanged(
    where: Prisma.journalWhereUniqueInput,
    data: Prisma.journalUpdateManyMutationInput,
    client: Prisma.TransactionClient,
  ) {
    try {
      return await client.journal.update({
        where,
        data,
        include: SAFE_JOURNAL_AUTHOR_INCLUDE,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Writes the edit only if the note is still at the revision the app started
   * from, in one statement that also returns the written row, so two saves of the same revision can't both
   * land. A stale or missing revision is refused and the latest note goes
   * back with the conflict, so the app can show it without losing its draft.
   */
  private async updateAtRevision(
    id: string,
    userId: string,
    tradeId: string | null,
    baseUpdatedAt: string | undefined,
    data: Prisma.journalUpdateManyMutationInput,
    client: Prisma.TransactionClient,
  ) {
    const base = parseRevision(baseUpdatedAt);
    if (!base) {
      throw new BadRequestException({
        code: JOURNAL_SAVE_ERROR_CODES.revisionRequired,
        message: 'Reload this journal entry before saving it.',
      });
    }
    const saved = await this.updateIfUnchanged(
      { id, userId, tradeId, updatedAt: base },
      { ...data, updatedAt: nextRevision(base) },
      client,
    );
    if (saved) return saved;
    const latest = await client.journal.findFirst({
      where: { id, userId },
      include: SAFE_JOURNAL_AUTHOR_INCLUDE,
    });
    if (!latest) throw new NotFoundException('Journal not found');
    throw new ConflictException({
      code: JOURNAL_SAVE_ERROR_CODES.revisionConflict,
      message: 'This journal entry changed since you started editing it.',
      latest,
    });
  }

  remove(id: string) {
    return this.prisma.journal.delete({ where: { id } });
  }

  async removeByUser(id: string, userId: string) {
    const { count } = await this.prisma.journal.deleteMany({
      where: { id, userId },
    });
    if (count === 0) {
      throw new NotFoundException('Journal not found');
    }
    return { deleted: true };
  }
}
