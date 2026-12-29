import { Logger } from '@nestjs/common';
import { buildMt4Statement } from '../../test/fixtures/import/mt4-statement.fixture';
import { parseStatementBytes } from './parser/parse-statement';
import type { PrismaService } from '../prisma/prisma.service';
import type { QuoteGateway } from '../quote/quote.gateway';
import type { PostTradeGradingService } from '../evaluation/post-trade-grading.service';
import { ImportPipelineService } from './import-pipeline.service';
import type { ImportConfig } from './import.config';
import { RECEIPT_STATUS as S } from './import.constants';
import { runParser } from './parser/parse-runner';
import type { ImportStorage } from './storage/import-storage';

jest.mock('./parser/parse-runner');

describe('ImportPipelineService parser startup', () => {
  const id = 'synthetic-receipt';
  const key = 'synthetic-private-object';
  const bytes = Buffer.from('synthetic report');
  const parser = jest.mocked(runParser);

  function setup() {
    const row = {
      id,
      userId: 'synthetic-user',
      storageKey: key as string | null,
      status: S.queued as string,
      attempts: 0,
      lastErrorCode: null as string | null,
      leaseOwner: null as string | null,
    };
    let loseLease = false;
    const updateMany = jest.fn(
      ({
        where,
        data,
      }: {
        where: { OR?: unknown; leaseOwner?: string };
        data: Partial<typeof row>;
      }) => {
        if (where.OR) {
          if (
            ![S.queued, S.failedRetryable].includes(
              row.status as typeof S.queued,
            )
          )
            return Promise.resolve({ count: 0 });
          row.attempts++;
        } else if (
          where.leaseOwner &&
          (loseLease || row.leaseOwner !== where.leaseOwner)
        ) {
          return Promise.resolve({ count: 0 });
        }
        for (const field of [
          'status',
          'storageKey',
          'lastErrorCode',
          'leaseOwner',
        ] as const) {
          if (field in data) Object.assign(row, { [field]: data[field] });
        }
        return Promise.resolve({ count: 1 });
      },
    );
    const prisma = {
      importReceipt: {
        updateMany,
        findUniqueOrThrow: jest.fn(() => Promise.resolve({ ...row })),
        findUnique: jest.fn(() => Promise.resolve({ ...row })),
      },
    };
    const storage = {
      get: jest.fn(() => Promise.resolve(bytes)),
      delete: jest.fn(() => Promise.resolve(undefined)),
    };
    const config = {
      maxRows: 10000,
      maxColumns: 32,
      parseTimeoutMs: 60000,
      parserMemoryMb: 128,
      accountKeySecret: 'synthetic',
    };
    const service = new ImportPipelineService(
      prisma as unknown as PrismaService,
      storage as unknown as ImportStorage,
      {} as QuoteGateway,
      config as ImportConfig,
      {} as PostTradeGradingService,
    );
    return {
      service,
      storage,
      row,
      loseLease: () => {
        loseLease = true;
      },
    };
  }

  beforeEach(() => {
    jest.resetAllMocks();
    parser.mockResolvedValue({ ok: false, code: 'parser_unavailable' });
  });
  afterEach(() => jest.restoreAllMocks());

  it('preserves the upload through retryable startup failure and succeeds after recovery', async () => {
    const { service, storage, row } = setup();
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    await service.parse(id);
    expect(row).toMatchObject({
      attempts: 1,
      status: S.failedRetryable,
      storageKey: key,
      lastErrorCode: 'parser_unavailable',
    });
    expect(storage.delete).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('parser unavailable before readiness'),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain(key);
    expect(JSON.stringify(log.mock.calls)).not.toContain(bytes.toString());

    const { html } = buildMt4Statement({ closedTrades: 5 });
    const parsed = parseStatementBytes(Buffer.from(html), {
      maxRows: 10000,
      maxCellsPerRow: 32,
      maxDepth: 256,
    });
    expect(parsed.ok).toBe(true);
    parser.mockResolvedValueOnce(parsed);
    const save = jest
      .spyOn(
        service as unknown as {
          savePreview: (...args: unknown[]) => Promise<void>;
        },
        'savePreview',
      )
      .mockImplementation(() => {
        row.status = S.previewReady;
        row.lastErrorCode = null;
        return Promise.resolve();
      });
    await service.parse(id);
    expect(parser).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      attempts: 2,
      status: S.previewReady,
      storageKey: null,
      lastErrorCode: null,
    });
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps ordinary invalid reports terminal without a deployment retry', async () => {
    const { service, storage, row } = setup();
    parser.mockResolvedValueOnce({ ok: false, code: 'unsupported_layout' });
    await service.parse(id);
    expect(row).toMatchObject({
      attempts: 1,
      status: S.failedTerminal,
      storageKey: null,
      lastErrorCode: 'unsupported_layout',
    });
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('retains raw bytes through two attempts, then deletes once on the third', async () => {
    const { service, storage, row } = setup();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    for (let attempt = 1; attempt <= 2; attempt++) {
      await service.parse(id);
      expect(row).toMatchObject({
        attempts: attempt,
        status: S.failedRetryable,
        storageKey: key,
      });
      expect(storage.delete).not.toHaveBeenCalled();
    }
    await service.parse(id);
    expect(row).toMatchObject({
      attempts: 3,
      status: S.failedTerminal,
      storageKey: null,
      lastErrorCode: 'parser_unavailable',
    });
    expect(storage.delete).toHaveBeenCalledWith(key);
    await service.parse(id);
    expect(parser).toHaveBeenCalledTimes(3);
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('does not delete a raw report after losing ownership of terminal transition', async () => {
    const { service, storage, row, loseLease } = setup();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    row.attempts = 2;
    parser.mockImplementationOnce(() => {
      loseLease();
      return Promise.resolve({ ok: false, code: 'parser_unavailable' });
    });
    await service.parse(id);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(row.storageKey).toBe(key);
  });
});
