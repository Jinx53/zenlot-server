import { ConflictException } from '@nestjs/common';
import type { Prisma, trade } from '../../prisma/generated/prisma/client';
import { hasTradeOwnedNote } from './attachment-projections';

type ContentNode = Record<string, unknown>;
type SavedEditor = { root: ContentNode & { children: ContentNode[] } };

function textNode(text: string): ContentNode {
  return {
    type: 'text',
    version: 1,
    detail: 0,
    format: 0,
    mode: 'normal',
    style: '',
    text,
  };
}
function paragraph(text: string): ContentNode {
  return {
    type: 'paragraph',
    version: 1,
    children: text ? [textNode(text)] : [],
    direction: null,
    format: '',
    indent: 0,
    textFormat: 0,
    textStyle: '',
  };
}
function plainEditor(text: string): SavedEditor {
  return {
    root: {
      type: 'root',
      version: 1,
      direction: null,
      format: '',
      indent: 0,
      children: text.split('\n').map(paragraph),
    },
  };
}

function editor(state: string | null, text: string | null): SavedEditor {
  if (!state) return plainEditor(text ?? '');
  try {
    const parsed = JSON.parse(state) as SavedEditor;
    if (parsed.root.type !== 'root' || !Array.isArray(parsed.root.children))
      throw new Error();
    return parsed;
  } catch {
    // Never delete a trade with rich content we cannot safely preserve.
    throw new ConflictException({
      code: 'TRADE_KEEP_NOTE_INVALID',
      message: 'The note could not be safely kept. The trade was not deleted.',
    });
  }
}

/** Preserve existing editor bytes unchanged where there is no reflection.
 * Append the rich reflection as an independent section only when one exists. */
export function keptTradeNote(
  trade: Pick<
    trade,
    | 'plainText'
    | 'editorState'
    | 'reflection'
    | 'reflectionPlainText'
    | 'reflectedAt'
  >,
) {
  if (!trade.reflection && !trade.reflectionPlainText && !trade.reflectedAt) {
    return { plainText: trade.plainText ?? '', editorState: trade.editorState };
  }
  const note = editor(trade.editorState, trade.plainText);
  const reflection = editor(trade.reflection, trade.reflectionPlainText);
  const children = [
    ...note.root.children,
    {
      type: 'heading',
      version: 1,
      tag: 'h2',
      children: [textNode('Reflection')],
      direction: null,
      format: '',
      indent: 0,
    },
    ...reflection.root.children,
  ];
  return {
    plainText: [trade.plainText, 'Reflection', trade.reflectionPlainText]
      .filter(Boolean)
      .join('\n\n'),
    editorState: JSON.stringify({ ...note, root: { ...note.root, children } }),
  };
}

export type JournalDisposition = 'keep_note' | 'delete_everything';

export async function prepareTradeDeletion(
  tx: Prisma.TransactionClient,
  trade: trade & { _count: { attachments: number; journal: number } },
  disposition?: JournalDisposition,
  expectedHasJournal?: false,
) {
  const protectedContent = !!(
    trade._count.attachments ||
    trade._count.journal ||
    trade.reflection ||
    trade.reflectionPlainText ||
    trade.reflectedAt
  );
  if (
    expectedHasJournal === false &&
    (protectedContent || hasTradeOwnedNote(trade))
  ) {
    throw new ConflictException({
      code: 'TRADE_DELETE_JOURNAL_CHANGED',
      message:
        'This trade now has journal content. Refresh and choose what to keep.',
    });
  }
  if (protectedContent && !disposition) {
    throw new ConflictException({
      code: 'TRADE_DELETE_UPDATE_REQUIRED',
      message:
        'Update Zenlot before deleting this trade to choose what happens to its journal content.',
    });
  }
  if (disposition !== 'keep_note') return undefined;
  let keptJournalId: string | undefined;
  if (
    hasTradeOwnedNote(trade) ||
    trade._count.attachments ||
    trade.reflectionPlainText
  ) {
    const kept = await tx.journal.create({
      data: {
        userId: trade.userId,
        symbol: trade.symbol,
        tags: trade.tags,
        ...keptTradeNote(trade),
      },
      select: { id: true },
    });
    keptJournalId = kept.id;
    await tx.journalAttachment.updateMany({
      where: { tradeId: trade.id, userId: trade.userId, status: 'ready' },
      data: { tradeId: null, journalId: kept.id },
    });
  }
  // Existing linked journals are distinct notes. Preserve them without creating
  // a blank duplicate if there was no trade-owned content.
  await tx.journal.updateMany({
    where: { tradeId: trade.id, userId: trade.userId },
    data: { tradeId: null },
  });
  return keptJournalId;
}
