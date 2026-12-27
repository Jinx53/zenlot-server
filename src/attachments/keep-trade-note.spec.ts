import { ConflictException } from '@nestjs/common';
import { keptTradeNote, prepareTradeDeletion } from './keep-trade-note';
import type { Prisma, trade } from '../../prisma/generated/prisma/client';

describe('Keep trade journal', () => {
  const base = {
    id: 'trade',
    userId: 'owner',
    symbol: 'EURUSD',
    tags: ['plan'],
    journalIsFavorite: true,
    plainText: null,
    editorState: null,
    reflection: null,
    reflectionPlainText: null,
    reflectedAt: null,
    _count: { attachments: 0, journal: 0 },
  } as unknown as trade & { _count: { attachments: number; journal: number } };
  function mockTx() {
    const journal = {
      create: jest.fn().mockResolvedValue({ id: 'kept' }),
      updateMany: jest.fn(),
    };
    const journalAttachment = { updateMany: jest.fn() };
    return {
      journal,
      journalAttachment,
      tx: { journal, journalAttachment } as unknown as Prisma.TransactionClient,
    };
  }
  it.each([
    { _count: { attachments: 1, journal: 0 } },
    { _count: { attachments: 0, journal: 1 } },
    { reflectedAt: new Date() },
  ])('refuses protected older delete', async (patch) => {
    const { tx, journal, journalAttachment } = mockTx();
    await expect(
      prepareTradeDeletion(tx, { ...base, ...patch }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(journal.create).not.toHaveBeenCalled();
    expect(journalAttachment.updateMany).not.toHaveBeenCalled();
  });
  it('protects stale no-journal confirmation', async () => {
    const { tx } = mockTx();
    await expect(
      prepareTradeDeletion(
        tx,
        { ...base, plainText: 'new note' },
        'delete_everything',
        false,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('moves attachment-only content and preserves tags', async () => {
    const { tx, journal, journalAttachment } = mockTx();
    await expect(
      prepareTradeDeletion(
        tx,
        { ...base, _count: { attachments: 1, journal: 0 } },
        'keep_note',
      ),
    ).resolves.toBe('kept');
    expect(journal.create).toHaveBeenCalledWith({
      data: {
        userId: 'owner',
        symbol: 'EURUSD',
        tags: ['plan'],
        isFavorite: true,
        plainText: '',
        editorState: null,
      },
      select: { id: true },
    });
    expect(journalAttachment.updateMany).toHaveBeenCalledWith({
      where: { tradeId: 'trade', userId: 'owner', status: 'ready' },
      data: { tradeId: null, journalId: 'kept' },
    });
  });
  it('unlinks linked-only journals without creating a spurious blank', async () => {
    const { tx, journal } = mockTx();
    await expect(
      prepareTradeDeletion(
        tx,
        { ...base, _count: { attachments: 0, journal: 1 } },
        'keep_note',
      ),
    ).resolves.toBeUndefined();
    expect(journal.create).not.toHaveBeenCalled();
    expect(journal.updateMany).toHaveBeenCalledWith({
      where: { tradeId: 'trade', userId: 'owner' },
      data: { tradeId: null },
    });
  });
  it('keeps note and reflection separately', () => {
    const kept = keptTradeNote({
      ...base,
      plainText: 'Entry note',
      reflectionPlainText: 'Reflection text',
      reflectedAt: new Date(),
    });
    expect(kept.plainText).toBe('Entry note\n\nReflection\n\nReflection text');
    expect(kept.editorState).toContain('"type":"paragraph"');
    expect(kept.editorState).not.toContain('"type":"heading"');
    expect(kept.editorState).toContain('"format":1');
    expect(kept.editorState).toContain('Reflection text');
  });
  it.each([
    ['fr-CA', 'Réflexion'],
    ['es_MX', 'Reflexión'],
    ['hi-IN', 'समीक्षा'],
    ['unknown', 'Reflection'],
  ])(
    'keeps the original note and reflection with %s localized heading',
    (language, heading) => {
      const kept = keptTradeNote(
        {
          ...base,
          plainText: 'Entry',
          reflectionPlainText: 'Review',
          reflectedAt: new Date(),
        },
        language,
      );
      expect(kept.plainText).toBe('Entry\n\n' + heading + '\n\nReview');
      expect(kept.editorState).toContain(heading);
      expect(kept.editorState).toContain('Entry');
      expect(kept.editorState).toContain('Review');
    },
  );
  it('does not delete content unparseable for safe keep', () => {
    expect(() =>
      keptTradeNote({
        ...base,
        editorState: 'corrupt',
        reflectionPlainText: 'Reflection text',
      }),
    ).toThrow(ConflictException);
  });
});
