import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, trade } from '../../prisma/generated/prisma/client';
import {
  TRADE_JOURNAL_COUNT,
  withTradeJournalCount,
} from '../attachments/attachment-projections';
import { PrismaService } from '../prisma/prisma.service';
import { TagLibraryService } from '../tags/tag-library.service';
import { applyTagDelta } from '../tags/tag-values';
import {
  TradeReflectionDto,
  NeedsReflectionDto,
} from './dto/trade-reflection.dto';

export const CLOSED_REFLECTION_STATUSES = [
  'close',
  'closed',
  'closed_in_profit',
  'closed_in_loss',
  'reached_tp',
  'reached_sl',
];
const WINDOW_MS = 20 * 24 * 60 * 60 * 1000;
const fields = {
  id: true,
  status: true,
  reflection: true,
  reflectionPlainText: true,
  reflectedAt: true,
  updatedAt: true,
  tags: true,
} satisfies Prisma.tradeSelect;
type ReflectionRow = Pick<trade, keyof typeof fields>;

function invalid(message = 'Invalid reflection editor content.') {
  return new BadRequestException({ code: 'REFLECTION_INVALID', message });
}

/** The native and web trade editors register only plain Lexical and list nodes.
 * Reject malformed/unsupported saved state, rather than accepting an editor
 * that cannot reopen or that would break the later Keep note conversion. */
export function validatedReflection(
  state: string | null,
  plainText: string | null,
): { reflection: string | null; reflectionPlainText: string | null } {
  if (state === null && plainText === null)
    return { reflection: null, reflectionPlainText: null };
  if (typeof state !== 'string' || typeof plainText !== 'string')
    throw invalid('Reflection requires both editor content and plain text.');
  if (state.length > 250000 || plainText.length > 50000) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object' || !('root' in parsed))
    throw invalid();
  const stack: { node: unknown; depth: number; parent?: string }[] = [
    { node: parsed.root, depth: 0 },
  ];
  let count = 0;
  while (stack.length) {
    const { node, depth, parent } = stack.pop()!;
    if (
      ++count > 20000 ||
      depth > 64 ||
      !node ||
      typeof node !== 'object' ||
      Array.isArray(node)
    )
      throw invalid();
    const n = node as Record<string, unknown>;
    const kind = n.type;
    if (typeof kind !== 'string' || n.version !== 1) throw invalid();
    if (!parent && kind !== 'root') throw invalid();
    if (parent === 'root' && !['paragraph', 'list'].includes(kind))
      throw invalid();
    if (parent === 'list' && kind !== 'listitem') throw invalid();
    if (parent === 'paragraph' && !['text', 'linebreak', 'tab'].includes(kind))
      throw invalid();
    if (
      parent === 'listitem' &&
      !['text', 'linebreak', 'tab', 'list', 'paragraph'].includes(kind)
    )
      throw invalid();
    if (['root', 'paragraph', 'list', 'listitem'].includes(kind)) {
      if (!Array.isArray(n.children)) throw invalid();
      if (
        (n.direction !== undefined &&
          n.direction !== null &&
          !['ltr', 'rtl'].includes(n.direction as string)) ||
        (n.format !== undefined &&
          (typeof n.format !== 'string' ||
            ![
              '',
              'left',
              'right',
              'center',
              'justify',
              'start',
              'end',
            ].includes(n.format))) ||
        (n.indent !== undefined &&
          (!Number.isSafeInteger(n.indent) ||
            (n.indent as number) < 0 ||
            (n.indent as number) > 64))
      )
        throw invalid();
      if (
        kind === 'list' &&
        (!['bullet', 'number', 'check'].includes(n.listType as string) ||
          !Number.isSafeInteger(n.start) ||
          (n.tag !== undefined && n.tag !== 'ul' && n.tag !== 'ol'))
      )
        throw invalid();
      if (
        kind === 'listitem' &&
        (!Number.isSafeInteger(n.value) ||
          (n.checked !== undefined && typeof n.checked !== 'boolean'))
      )
        throw invalid();
      for (const child of n.children)
        stack.push({ node: child, depth: depth + 1, parent: kind });
    } else if (kind === 'text' || kind === 'tab') {
      if (
        typeof n.text !== 'string' ||
        'children' in n ||
        (kind === 'tab' && n.text !== '\t') ||
        (n.format !== undefined &&
          (!Number.isSafeInteger(n.format) || (n.format as number) < 0)) ||
        (n.detail !== undefined &&
          (!Number.isSafeInteger(n.detail) || (n.detail as number) < 0)) ||
        (n.mode !== undefined &&
          !['normal', 'token', 'segmented'].includes(n.mode as string)) ||
        (n.style !== undefined &&
          (typeof n.style !== 'string' ||
            /url\s*\(|@import|expression\s*\(/i.test(n.style)))
      )
        throw invalid();
    } else if (kind === 'linebreak') {
      if ('children' in n) throw invalid();
    } else throw invalid();
  }
  // Mirror Lexical ElementNode.getTextContent: block children separate
  // with two line breaks; inline text/tab/linebreak preserve their content.
  // All nodes were validated above with bounded size/depth.
  const block = new Set(['root', 'paragraph', 'list', 'listitem']);
  const extract = (node: unknown): string => {
    const n = node as Record<string, unknown>;
    if (n.type === 'linebreak') return '\n';
    if (n.type === 'text' || n.type === 'tab') return n.text as string;
    const children = n.children as Record<string, unknown>[];
    return children
      .map(
        (child, i) =>
          extract(child) +
          (i < children.length - 1 && block.has(child.type as string)
            ? '\n\n'
            : ''),
      )
      .join('');
  };
  const text = extract(parsed.root);
  const normalize = (value: string) => value.replace(/\r\n/g, '\n').trim();
  if (normalize(text) !== normalize(plainText))
    throw invalid('Reflection text does not match editor content.');
  if (text.length > 50000) throw invalid();
  return text.trim()
    ? { reflection: state, reflectionPlainText: text }
    : { reflection: null, reflectionPlainText: null };
}

function response(row: ReflectionRow, changed: boolean, replayed = false) {
  const { status: _, ...rest } = row;
  return { ...rest, changed, ...(replayed ? { replayed: true } : {}) };
}

@Injectable()
export class TradeReflectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tags: TagLibraryService,
  ) {}

  async save(userId: string, id: string, dto: TradeReflectionDto) {
    const add = dto.addTags ?? [];
    const remove = dto.removeTags ?? [];
    const noteSupplied =
      dto.reflection !== undefined || dto.reflectionPlainText !== undefined;
    if (
      noteSupplied &&
      (dto.reflection === undefined ||
        dto.reflectionPlainText === undefined ||
        dto.baseReflectedAt === undefined)
    )
      throw invalid(
        'Reflection edits require both content fields and the current reflection revision.',
      );
    // Hash of exact request only, not a duplicated note/tag payload. Storing
    // both the request id and result allows delayed retry after newer edits.
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          reflection: dto.reflection,
          reflectionPlainText: dto.reflectionPlainText,
          baseReflectedAt: dto.baseReflectedAt,
          add,
          remove,
        }),
      )
      .digest('hex');
    const note = noteSupplied
      ? validatedReflection(dto.reflection!, dto.reflectionPlainText!)
      : undefined;

    return this.tags.mutate(userId, add, async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "trade" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
      if (!locked.length) throw new NotFoundException('Trade not found');
      const current = await tx.trade.findFirstOrThrow({
        where: { id, userId },
        select: fields,
      });
      if (!CLOSED_REFLECTION_STATUSES.includes(current.status))
        throw new ConflictException({
          code: 'REFLECTION_TRADE_NOT_CLOSED',
          message: 'Only closed trades can be reflected on.',
        });
      const receipt = await tx.tradeReflectionReceipt.findUnique({
        where: {
          tradeId_requestId: { tradeId: id, requestId: dto.clientRequestId },
        },
      });
      if (receipt) {
        if (receipt.digest !== digest)
          throw new ConflictException({
            code: 'REFLECTION_REQUEST_REUSED',
            message: 'Save request was already used with different content.',
          });
        return response(current, receipt.changed, true);
      }
      if (noteSupplied) {
        const expected =
          dto.baseReflectedAt === null
            ? null
            : new Date(dto.baseReflectedAt!).getTime();
        if (expected !== (current.reflectedAt?.getTime() ?? null))
          throw new ConflictException({
            code: 'REFLECTION_CONFLICT',
            message: 'Reflection changed. Refresh before saving.',
            reflectedAt: current.reflectedAt,
          });
      }
      const tags = applyTagDelta(current.tags, add, remove);
      const tagsChanged =
        tags.length !== current.tags.length ||
        tags.some((t, i) => t !== current.tags[i]);
      const noteChanged = Boolean(
        note &&
        (note.reflection !== current.reflection ||
          note.reflectionPlainText !== current.reflectionPlainText),
      );
      // A real first reflection may intentionally select a tag another
      // device has already added. Do not confuse that intent with Skip.
      const firstIntent =
        !current.reflectedAt &&
        (add.length > 0 || remove.length > 0 || Boolean(note?.reflection));
      const changed = tagsChanged || noteChanged || firstIntent;
      // Empty/unchanged note-only requests cannot mutate a trade on replay
      // (the note revision still guards against intervening edits). Do not
      // create durable receipt rows merely for arbitrary no-op UUIDs.
      // An explicit tag delta, even a redundant one, must retain its receipt:
      // otherwise a later History edit followed by retry could reapply it.
      if (!changed && !add.length && !remove.length)
        return response(current, false);
      const row = changed
        ? await tx.trade.update({
            where: { id, userId },
            data: {
              ...(noteChanged ? note : {}),
              ...(tagsChanged ? { tags } : {}),
              reflectedAt: new Date(
                Math.max(Date.now(), (current.reflectedAt?.getTime() ?? 0) + 1),
              ),
            },
            select: fields,
          })
        : current;
      await tx.tradeReflectionReceipt.create({
        data: { tradeId: id, requestId: dto.clientRequestId, digest, changed },
      });
      return response(row, changed);
    });
  }

  async needsReflection(
    userId: string,
    dto: NeedsReflectionDto,
    now = new Date(),
    { includeImported = false }: { includeImported?: boolean } = {},
  ) {
    const closedWhere = {
      userId,
      status: { in: CLOSED_REFLECTION_STATUSES },
      // The list, its count and hasClosedTrades all follow the same contract.
      ...(includeImported ? {} : { source: 'manual' }),
    };
    const where = {
      ...closedWhere,
      reflectedAt: null,
      closedAt: { gte: new Date(now.getTime() - WINDOW_MS), lte: now },
    };
    // One stable database snapshot for the list/count, including zero results.
    const [items, total, closed] = await this.prisma.$transaction(
      [
        this.prisma.trade.findMany({
          where,
          include: TRADE_JOURNAL_COUNT,
          orderBy: [{ closedAt: 'desc' }, { id: 'desc' }],
          skip: dto.offset ?? 0,
          take: dto.limit ?? 50,
        }),
        this.prisma.trade.count({ where }),
        this.prisma.trade.findFirst({
          where: closedWhere,
          select: { id: true },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return {
      items: items.map(withTradeJournalCount),
      total,
      hasClosedTrades: Boolean(closed),
    };
  }
}
