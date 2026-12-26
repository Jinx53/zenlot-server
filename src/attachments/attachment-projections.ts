import type { Prisma } from '../../prisma/generated/prisma/client';

export const READY_ATTACHMENT_COUNT = {
  _count: { select: { attachments: { where: { status: 'ready' } } } },
} satisfies Prisma.journalInclude;

export const TRADE_JOURNAL_COUNT = {
  _count: {
    select: {
      attachments: { where: { status: 'ready' } },
      journal: true,
    },
  },
} satisfies Prisma.tradeInclude;

export const TRADE_HAS_OWN_CONTENT = {
  OR: [
    { plainText: { not: null } },
    { editorState: { not: null } },
    { reflectionPlainText: { not: null } },
    { reflection: { not: null } },
    { reflectedAt: { not: null } },
    { attachments: { some: { status: 'ready' } } },
  ],
} satisfies Prisma.tradeWhereInput;

export function withAttachmentCount<
  T extends { _count?: { attachments?: number } },
>(row: T) {
  const { _count, ...rest } = row;
  return { ...rest, attachmentCount: _count?.attachments ?? 0 };
}

export function withTradeJournalCount<
  T extends {
    plainText?: string | null;
    editorState?: string | null;
    reflection?: string | null;
    reflectionPlainText?: string | null;
    reflectedAt?: Date | null;
    _count?: { attachments?: number; journal?: number };
  },
>(row: T) {
  const attachmentCount = row._count?.attachments ?? 0;
  return {
    ...withAttachmentCount(row),
    hasJournal:
      hasTradeOwnedNote(row) || Boolean(attachmentCount || row._count?.journal),
  };
}

/** A blank note isn't a journal; a rich state can be nonempty even if plain text
 * was missing in a legacy record. A reflectedAt covers a tags-only reflection. */
export function hasTradeOwnedNote(row: {
  plainText?: string | null;
  editorState?: string | null;
  reflection?: string | null;
  reflectionPlainText?: string | null;
  reflectedAt?: Date | null;
}) {
  return Boolean(
    row.plainText?.trim() ||
    hasRichContent(row.editorState) ||
    row.reflection ||
    row.reflectionPlainText ||
    row.reflectedAt,
  );
}

function hasRichContent(state?: string | null): boolean {
  if (!state?.trim()) return false;
  try {
    const value = JSON.parse(state) as { root?: unknown };
    const visit = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false;
      const field = node as {
        type?: string;
        text?: string;
        children?: unknown[];
      };
      if (typeof field.text === 'string' && field.text.trim()) return true;
      if (Array.isArray(field.children)) return field.children.some(visit);
      return Boolean(
        field.type &&
        !['text', 'paragraph', 'root', 'linebreak', 'tab'].includes(field.type),
      );
    };
    // Unknown/malformed rich state is kept rather than silently discarded.
    return !value.root || visit(value.root);
  } catch {
    return true;
  }
}
