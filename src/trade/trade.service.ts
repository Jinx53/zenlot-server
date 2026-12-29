import {
  BadRequestException,
  ConflictException,
  Injectable,
  Optional,
  NotFoundException,
} from '@nestjs/common';
import { CreateTradeDto } from './dto/create-trade.dto';
import { UpdateTradeDto } from './dto/update-trade.dto';
import { DateRangeDto } from './dto/date-range.dto';
import { SymbolDateRangeDto } from './dto/symbol-date-range.dto';
import { parseInclusiveDateRangeEnd } from '../utils/date-range.util';
import { MultiTradeDto } from './dto/multiple-properties.dto';
import { SearchTradeDto } from './dto/search-trade.dto';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, trade } from '../../prisma/generated/prisma/client';
import { RiskCalculationService } from '../risk/risk-calculation.service';
import { RiskCalculationError, validateManualLotSize } from '../risk/engine';
import { isRiskTracked } from '../risk/risk.mapper';
import { SETTLED_STATUSES, TradeLogService } from '../risk/trade-log.service';
import {
  NOT_APPLIED_EVIDENCE,
  UNKNOWN_EVIDENCE,
  mayHaveSettledBefore,
  SETTLEMENT_STATES,
  isUnprovenSettlement,
} from '../risk/settlement-evidence';
import { lockAccountCurrency } from '../risk/account-currency-integrity';
import {
  TRADE_JOURNAL_COUNT,
  TRADE_HAS_OWN_CONTENT,
  withTradeJournalCount,
} from '../attachments/attachment-projections';
import { TagLibraryService } from '../tags/tag-library.service';
import { validatedTags } from '../tags/tag-values';
import { assertTradeNoteHasNoTable } from '../journal/journal-tables.util';

/**
 * Fields whose change alters a trade's capital exposure or reward sizing, so a
 * change to any of them on an *open* trade requires the active risk figures
 * (`capitalExposure`/`capitalExposurePct`/`risk`/`reward`) to be recomputed
 * — otherwise the portfolio exposure snapshot keeps summing stale numbers.
 * The planned `rr` recorded when the trade was sized is intentionally excluded:
 * later stop management must not rewrite that grading baseline.
 */
const RISK_AFFECTING_FIELDS = [
  'entry',
  'stopLoss',
  'takeProfit',
  'lot',
  'execution',
  'symbol',
] as const;

const GEOMETRY_AFFECTING_FIELDS = [
  'entry',
  'stopLoss',
  'takeProfit',
  'execution',
] as const;

/**
 * Deleting reverses the amount only when the app can prove it was applied
 * in the current currency and balance; otherwise it asks for a balance review.
 * So the advice is to reconcile first, never to delete and re-log blindly.
 */
export const REOPEN_SETTLED_MESSAGE =
  'Cannot reopen this trade: its result may already be in your balance. Check your account balance first. Deleting the trade reverses its amount only when the app can confirm it was applied; otherwise it asks you to review the balance. Log the trade again only once the balance is right.';

/**
 * A closed trade may be reopened only when nothing it did can reach the
 * balance again (SCRUM-94). Verified or unproven settlement evidence blocks
 * it whatever the status says, so a settled trade relabelled as a neutral
 * close cannot be reopened and settled a second time.
 */
function assertReopenable(existing: trade): void {
  if (existing.balanceReviewRequired) {
    throw new BadRequestException(
      'Cannot reopen a closed trade while its balance is pending review.',
    );
  }
  const mayBeInBalance =
    existing.settlementState === SETTLEMENT_STATES.applied ||
    isUnprovenSettlement(existing);
  if (SETTLED_STATUSES.has(existing.status) || mayBeInBalance) {
    throw new BadRequestException(REOPEN_SETTLED_MESSAGE);
  }
}

@Injectable()
export class TradeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly riskCalculation: RiskCalculationService,
    private readonly tradeLog: TradeLogService,
    @Optional() private readonly tagLibrary?: TagLibraryService,
  ) {}

  async create(createTradeDto: CreateTradeDto) {
    const data = {
      ...createTradeDto,
      tags: validatedTags(createTradeDto.tags ?? []),
      stopLoss: JSON.parse(
        JSON.stringify(createTradeDto.stopLoss),
      ) as Prisma.InputJsonValue,
      takeProfit: JSON.parse(
        JSON.stringify(createTradeDto.takeProfit),
      ) as Prisma.InputJsonValue,
      // `isAutoClosed` is server-controlled: the client always submits the
      // default `false`, and only the auto-close job ever sets it true. Force it
      // here so a client cannot create an already-auto-closed trade.
      isAutoClosed: false,
    };
    if (this.tagLibrary && data.tags.length)
      return this.tagLibrary.mutate(createTradeDto.userId, data.tags, (tx) =>
        tx.trade.create({ data }),
      );
    return this.prisma.trade.create({ data });
  }

  async findAll(query: { userId: string }) {
    const userId: string = query.userId;
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where: { userId },
        orderBy: { createdAt: 'desc' },
      })
    ).map(withTradeJournalCount);
  }

  async findAllWithJournal(query: { userId: string }) {
    const trades = await this.prisma.trade.findMany({
      where: { userId: query.userId, ...TRADE_HAS_OWN_CONTENT },
      orderBy: { createdAt: 'desc' },
      include: TRADE_JOURNAL_COUNT,
    });
    return trades
      .map(withTradeJournalCount)
      .filter((trade) => trade.hasJournal);
  }

  async findOne(id: string) {
    const trade = this.prisma.trade.findUnique({
      where: {
        id,
      },
    });
    return trade;
  }

  async findOneForUser(id: string, userId: string) {
    const trade = await this.prisma.trade.findFirst({
      include: TRADE_JOURNAL_COUNT,
      where: {
        id,
        userId,
      },
    });
    if (!trade) {
      throw new NotFoundException('Trade not found');
    }
    return withTradeJournalCount(trade);
  }

  async findByDateRange(dto: DateRangeDto) {
    const startDate = new Date(dto.start);
    const endDate = parseInclusiveDateRangeEnd(dto.end);
    const userId = dto.userId;
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where: {
          userId: userId,
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
      })
    ).map(withTradeJournalCount);
  }

  async findByDateRangeBySymbol(dto: SymbolDateRangeDto) {
    const startDate = new Date(dto.start);
    const endDate = dto.end ? parseInclusiveDateRangeEnd(dto.end) : new Date();
    const symbol = dto.symbol;
    const userId = dto.userId;
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where: {
          userId: userId,
          symbol,
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
      })
    ).map(withTradeJournalCount);
  }

  async findBySymbol(dto: { symbol: string; userId: string }) {
    const { symbol, userId } = dto;
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where: {
          userId: userId,
          symbol,
        },
      })
    ).map(withTradeJournalCount);
  }

  async findByMultipleSymbols(dto: { symbols: string[]; userId: string }) {
    const { symbols, userId } = dto;
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where: {
          userId: userId,
          symbol: {
            in: symbols,
          },
        },
      })
    ).map(withTradeJournalCount);
  }

  async findByMultipleProperties(dto: MultiTradeDto) {
    const { userId, symbol, lot, pips, execution, status, start, end } = dto;
    const where: Prisma.tradeWhereInput = { userId: userId };

    if (symbol) where.symbol = symbol;
    if (lot) where.lot = lot;
    if (pips) where.pips = pips;
    if (execution) where.execution = execution;
    if (status) where.status = status;
    if (start || end) {
      where.createdAt = {};
      if (start) {
        where.createdAt.gte = new Date(start);
      }
      if (end) {
        where.createdAt.lte = parseInclusiveDateRangeEnd(end);
      }
    }
    return (
      await this.prisma.trade.findMany({ where, include: TRADE_JOURNAL_COUNT })
    ).map(withTradeJournalCount);
  }

  async search(dto: SearchTradeDto) {
    const {
      userId,
      query,
      queryTerms,
      symbol,
      execution,
      status,
      statuses,
      start,
      end,
    } = dto;
    const where: Prisma.tradeWhereInput = { userId };

    if (symbol) where.symbol = symbol;
    if (execution) where.execution = execution;
    if (statuses?.length) {
      where.status = { in: statuses };
    } else if (status) {
      where.status = status;
    }

    if (start || end) {
      where.createdAt = {};
      if (start) {
        where.createdAt.gte = new Date(start);
      }
      if (end) {
        where.createdAt.lte = parseInclusiveDateRangeEnd(end);
      }
    }

    const searchTerms = [query, ...(queryTerms ?? [])]
      .map((term) => term?.trim())
      .filter((term): term is string => Boolean(term));
    const uniqueSearchTerms = [...new Set(searchTerms)];

    if (uniqueSearchTerms.length) {
      where.OR = uniqueSearchTerms.flatMap((term) => [
        { symbol: { contains: term, mode: 'insensitive' } },
        { plainText: { contains: term, mode: 'insensitive' } },
        { reflectionPlainText: { contains: term, mode: 'insensitive' } },
        { execution: { contains: term, mode: 'insensitive' } },
        { status: { contains: term, mode: 'insensitive' } },
        {
          tags: {
            hasSome: [
              term,
              term.toLowerCase(),
              'emotion:custom:' + term,
              'emotion:custom:' + term.toLowerCase(),
            ],
          },
        },
      ]);
    }

    if (dto.tagAliases?.length) {
      where.OR = [...(where.OR ?? []), { tags: { hasSome: dto.tagAliases } }];
    }
    if (uniqueSearchTerms.length && dto.userId && this.tagLibrary) {
      const matching = await this.tagLibrary.searchSpellings(
        dto.userId,
        uniqueSearchTerms,
      );
      if (matching.length) where.OR?.push({ tags: { hasSome: matching } });
    }
    return (
      await this.prisma.trade.findMany({
        include: TRADE_JOURNAL_COUNT,
        where,
        orderBy: { createdAt: 'desc' },
      })
    ).map(withTradeJournalCount);
  }

  /**
   * Strips the read-only / server-controlled fields a client cannot set and
   * shapes the rest into Prisma update data. `isAutoClosed` is owned by the
   * auto-close job (which updates it directly), never by a client request.
   */
  private toUpdateData(
    updateTradeDto: UpdateTradeDto,
    preservePlannedRr = false,
  ): Prisma.tradeUpdateInput {
    // Trade notes can't hold tables (SCRUM-85). Every update, the manual
    // close included, builds its data here before writing anything.
    assertTradeNoteHasNoTable(updateTradeDto.editorState);
    const {
      id: _,
      createdAt,
      updatedAt,
      userId,
      accountCurrency: _accountCurrency,
      isAutoClosed: _isAutoClosed,
      tags: _legacyTags,
      ...updateData
    } = updateTradeDto;
    const { rr: _clientRr, ...updateDataWithoutRr } = updateData;
    const mutableUpdateData = preservePlannedRr
      ? updateDataWithoutRr
      : updateData;

    return {
      ...mutableUpdateData,
      stopLoss: mutableUpdateData.stopLoss as unknown as Prisma.InputJsonValue,
      takeProfit:
        mutableUpdateData.takeProfit as unknown as Prisma.InputJsonValue,
    };
  }

  async update(
    id: string,
    updateTradeDto: UpdateTradeDto,
    riskPatch?: Prisma.tradeUpdateInput,
    preservePlannedRr = false,
  ) {
    // `riskPatch` (server-recomputed exposure/sizing) is applied last so it wins
    // over the client-sent stop/target/lot values it derives from.
    const data: Prisma.tradeUpdateInput = {
      ...this.toUpdateData(updateTradeDto, preservePlannedRr),
      ...(riskPatch ?? {}),
    };
    return this.prisma.trade.update({ where: { id }, data });
  }

  async updateForUser(
    id: string,
    userId: string,
    updateTradeDto: UpdateTradeDto,
    language: string = 'en',
    supportsImported = false,
  ) {
    // Refused before the risk recompute or any settlement runs (SCRUM-85).
    assertTradeNoteHasNoTable(updateTradeDto.editorState);
    const existing = await this.findOneForUser(id, userId);
    if (existing.brokerExecutionKey) {
      assertBrokerTradeEdit(existing, updateTradeDto, supportsImported);
      // Tags change through the tag library endpoints, as for any trade.
      // The user-row lock serializes this note save with an import Undo.
      return this.prisma.$transaction(async (tx) => {
        await lockAccountCurrency(tx, userId);
        return tx.trade.update({
          where: { id },
          data: {
            ...(updateTradeDto.plainText !== undefined && {
              plainText: updateTradeDto.plainText,
            }),
            ...(updateTradeDto.editorState !== undefined && {
              editorState: updateTradeDto.editorState,
            }),
          },
        });
      });
    }
    const preservePlannedRr =
      existing.status === 'open' && isRiskTracked(existing);

    // An open trade moving to a PnL-settling status (closed_in_profit/
    // closed_in_loss/reached_tp/reached_sl) is a realized close. Delegate to the
    // risk module so PnL is computed and balance + drawdown settle atomically
    // with the close — the generic update path never settles. The neutral
    // 'closed' status is intentionally not in SETTLED_STATUSES, so a neutral
    // close still flows through the plain update below (no settlement, by design).
    const finalStatus = updateTradeDto.status ?? existing.status;

    // New/changed position quantities must respect the instrument step; an
    // unchanged historical quantity (including a fractional legacy lot) must
    // remain untouched even when the old client re-sends the full trade.
    const nextLot = updateTradeDto.lot ?? existing.lot;
    const nextSymbol = updateTradeDto.symbol ?? existing.symbol;
    if (
      (existing.status === 'open' || finalStatus === 'open') &&
      (nextLot !== existing.lot ||
        nextSymbol.toUpperCase() !== existing.symbol.toUpperCase())
    ) {
      try {
        validateManualLotSize(nextSymbol, nextLot);
      } catch (error) {
        if (error instanceof RiskCalculationError) {
          throw new BadRequestException(error.message);
        }
        throw error;
      }
    }

    // Reject attempts to reopen a trade that has already settled PnL. Allowing
    // this would let the same trade be closed again and settle PnL twice.
    // Settlement evidence decides, not only the current status: a settled
    // trade relabelled as a neutral close still carries its applied amount.
    if (finalStatus === 'open' && existing.status !== 'open') {
      assertReopenable(existing);
    }

    if (existing.status === 'open' && SETTLED_STATUSES.has(finalStatus)) {
      return this.tradeLog.settleManualClose(
        userId,
        existing,
        this.toUpdateData(updateTradeDto, preservePlannedRr),
        updateTradeDto.closedPrice ?? 0,
        language,
      );
    }

    // Both apply: a reopen that also resends risk fields still clears the old
    // result, and the risk re-size still runs.
    const settlementPatch = this.neutralSettlementPatch(existing, finalStatus);
    const recompute = await this.buildRiskRecompute(
      userId,
      existing,
      updateTradeDto,
    );
    const riskPatch =
      settlementPatch || recompute
        ? { ...(settlementPatch ?? {}), ...(recompute ?? {}) }
        : null;
    // A settled-status close with no evidence was closed by the previous
    // release after the migration: it may have settled. Relabelling it keeps
    // that warning instead of letting the new label read as unapplied.
    const keepsUnknownEvidence =
      existing.settlementState === null &&
      SETTLED_STATUSES.has(existing.status) &&
      finalStatus !== existing.status;
    const data: Prisma.tradeUpdateInput = {
      ...this.toUpdateData(updateTradeDto, preservePlannedRr),
      ...(riskPatch ?? {}),
      ...(keepsUnknownEvidence && {
        settlementState: SETTLEMENT_STATES.legacyUnknown,
      }),
      ...(existing.status === 'open' &&
      ['close', 'closed'].includes(finalStatus)
        ? { closedAt: new Date() }
        : {}),
    };
    return this.prisma.$transaction(async (tx) => {
      // The same user-row lock every settlement takes, so a realized close
      // cannot land between this check and the write.
      await lockAccountCurrency(tx, userId);
      const current = await tx.trade.findFirst({
        where: { id, userId },
        select: {
          status: true,
          settlementState: true,
          balanceReviewRequired: true,
          brokerExecutionKey: true,
        },
      });
      if (!current) throw new NotFoundException('Trade not found');
      // A stale edit never overwrites a status or settlement evidence that
      // changed after it was read, nor a broker execution an import linked
      // in the meantime (its broker fields are read-only).
      if (
        current.brokerExecutionKey !== existing.brokerExecutionKey ||
        current.status !== existing.status ||
        current.settlementState !== existing.settlementState ||
        current.balanceReviewRequired !== existing.balanceReviewRequired
      ) {
        throw new ConflictException({
          code: 'TRADE_CHANGED',
          message:
            'This trade changed while you were editing it. Refresh and try again.',
        });
      }
      return tx.trade.update({ where: { id }, data });
    });
  }

  /**
   * Settlement evidence for status changes that never settle (SCRUM-94): a
   * neutral close provably applied nothing to the balance, and a neutral
   * close reopened is unsettled again.
   */
  private neutralSettlementPatch(
    existing: Pick<
      trade,
      'status' | 'settlementState' | 'settledPnl' | 'pnl' | 'closedAt'
    >,
    to: string,
  ): Prisma.tradeUpdateInput | null {
    const from = existing.status;
    if (from === 'open' && to !== 'open') {
      // An open trade that may already have settled once keeps that on
      // record instead of reading as provably unapplied.
      return mayHaveSettledBefore(existing)
        ? { ...UNKNOWN_EVIDENCE }
        : { ...NOT_APPLIED_EVIDENCE };
    }
    if (from !== 'open' && to === 'open') {
      // A reopened trade has no result yet, so it never reads as one that
      // may have settled before.
      return {
        pnl: null,
        closedAt: null,
        settlementState: null,
        settledPnl: null,
        settledCurrency: null,
        settledAt: null,
        settledBalanceEpoch: null,
      };
    }
    return null;
  }

  /**
   * When an open, risk-engine-tracked trade has its entry / stop / target / lot
   * (or execution / symbol) edited, re-size it server-side so its stored capital
   * exposure stays accurate. The portfolio exposure snapshot
   * ({@link PortfolioService#getSnapshot}) sums each open trade's stored
   * `capitalExposure`/`capitalExposurePct`; without this recompute those figures
   * go stale on edit and the snapshot reports wrong exposure.
   *
   * Returns `null` (no recompute) when the edit can't or shouldn't change
   * exposure:
   *  - the trade is not (or is no longer) `open` — the snapshot only reads open
   *    trades, so a closed trade's exposure is historical;
   *  - no exposure-affecting field changed;
   *  - the trade predates the risk engine (it has no exposure figures) and so
   *    never contributed to exposure;
   *
   * Tracked trades fail the edit if recomputation fails. Persisting the primary
   * edit without its derived fields would leave portfolio exposure silently
   * stale.
   */
  private async buildRiskRecompute(
    userId: string,
    existing: trade,
    dto: UpdateTradeDto,
  ): Promise<Prisma.tradeUpdateInput | null> {
    const finalStatus = dto.status ?? existing.status;
    if (finalStatus !== 'open') return null;

    const changed = RISK_AFFECTING_FIELDS.some(
      (field) => dto[field] !== undefined,
    );
    if (!changed) return null;

    const existingStop = existing.stopLoss as unknown as { value: number };
    const existingTarget = existing.takeProfit as unknown as { value: number };

    const entry = dto.entry ?? existing.entry;
    const stopPrice = dto.stopLoss?.value ?? existingStop.value;
    const rawTarget = dto.takeProfit?.value ?? existingTarget.value;
    const lot = dto.lot ?? existing.lot;
    const execution = (dto.execution ?? existing.execution) as 'buy' | 'sell';
    const symbol = dto.symbol ?? existing.symbol;
    const targetPrice = rawTarget > 0 ? rawTarget : undefined;

    if (!isRiskTracked(existing)) {
      if (GEOMETRY_AFFECTING_FIELDS.some((field) => dto[field] !== undefined)) {
        this.riskCalculation.validateActiveTradeGeometry({
          symbol,
          execution,
          entry,
          stopPrice,
          targetPrice,
        });
      }
      return null;
    }

    const calculation = await this.riskCalculation.calculateActiveTrade(
      userId,
      existing.accountCurrency,
      {
        symbol,
        execution,
        entry,
        stopPrice,
        targetPrice,
        lot,
      },
    );

    const reward =
      calculation.rewardPips !== null
        ? calculation.rewardPips *
          calculation.pipValue *
          calculation.lotSizeRounded
        : 0;

    return {
      lot: calculation.lotSizeRounded,
      exchangeRate: calculation.exchangeRate,
      risk: calculation.actualCapitalExposure,
      reward,
      capitalExposure: calculation.actualCapitalExposure,
      capitalExposurePct: calculation.capitalExposurePct,
      // Keep the persisted stop/target pips consistent with the recompute.
      stopLoss: {
        value: calculation.stopPrice,
        pips: calculation.stopDistancePips,
      } as unknown as Prisma.InputJsonValue,
      takeProfit: {
        value: calculation.targetPrice ?? 0,
        pips: calculation.rewardPips ?? 0,
      } as unknown as Prisma.InputJsonValue,
    };
  }

  async remove(id: string) {
    return this.prisma.trade.delete({ where: { id } });
  }

  async removeForUser(id: string, userId: string) {
    const { count } = await this.prisma.trade.deleteMany({
      where: { id, userId },
    });
    if (count === 0) {
      throw new NotFoundException('Trade not found');
    }
    return { deleted: true };
  }
}

/** Fields a client may still send changed on a trade with a broker execution. */
const BROKER_TRADE_EDITABLE = new Set([
  'id',
  'tags',
  'plainText',
  'editorState',
  'createdAt',
  'updatedAt',
  'userId',
]);

const sameValue = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown) =>
    v instanceof Date ? v.toISOString() : v === undefined ? null : v;
  if (typeof b === 'number' && typeof a === 'string') return Number(a) === b;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

/**
 * A trade created or linked by an MT4 import keeps the broker's execution and
 * P&L (SCRUM-94): notes stay editable, the result does not, and a client that
 * predates imports gets an explicit upgrade-required error. Clients re-send
 * the whole trade, so only fields whose value actually changes are refused.
 */
function assertBrokerTradeEdit(
  existing: trade,
  dto: UpdateTradeDto,
  supportsImported: boolean,
): void {
  if (existing.source !== 'manual' && !supportsImported) {
    throw new ConflictException({
      code: 'TRADE_CONTRACT_UPGRADE_REQUIRED',
      message: 'Update Zenlot to edit trades imported from MetaTrader.',
    });
  }
  const current = existing as unknown as Record<string, unknown>;
  const changed = Object.entries(dto)
    .filter(
      ([key, value]) => value !== undefined && !BROKER_TRADE_EDITABLE.has(key),
    )
    .filter(([key, value]) => {
      if (key === 'closedAt' && typeof value === 'string') {
        return (
          new Date(value).getTime() !== (existing.closedAt?.getTime() ?? NaN)
        );
      }
      return !sameValue(value, current[key]);
    })
    .map(([key]) => key);
  if (changed.length) {
    throw new ConflictException({
      code: 'BROKER_TRADE_READ_ONLY',
      message:
        'This trade comes from your MetaTrader history. You can edit its notes.',
      fields: changed,
    });
  }
}
