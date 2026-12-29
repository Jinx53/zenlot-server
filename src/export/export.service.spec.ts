import type { Queue } from 'bullmq';
import { Workbook } from 'exceljs';
import type { EmailService } from '../email/email.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ExportConfig } from './export.config';
import { EXPORT_STATUS as S } from './export.constants';
import { ExportService } from './export.service';
import { signExportToken } from './export-token';
import type { ExportStorage } from './storage/export-storage';
import { journal, trade } from './workbook/fixtures';

const USER = '5d6a2f1e-1b2c-4d3e-8f90-123456789abc';
const EXPORT = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SECRET = 's'.repeat(40);

const config = (overrides: Partial<ExportConfig> = {}): ExportConfig => ({
  enabled: true,
  maxRows: 100,
  maxBytes: 5 * 1024 * 1024,
  maxRangeDays: 400,
  requestsPerHour: 3,
  maxQueued: 20,
  linkSecret: SECRET,
  publicBaseUrl: 'https://api.zenlot.net',
  downloadUrlTtlSeconds: 300,
  ...overrides,
});

function setup(cfg = config()) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue({
        email: 'trader@example.com',
        emailVerified: true,
        timezone: 'UTC',
        language: 'en',
        deletedAt: null,
      }),
    },
    trade: {
      count: jest.fn().mockResolvedValue(5),
      findMany: jest.fn().mockResolvedValue([trade()]),
    },
    journal: {
      count: jest.fn().mockResolvedValue(2),
      findMany: jest.fn().mockResolvedValue([journal()]),
    },
    reportExport: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn().mockImplementation(({ data }) => ({
        id: EXPORT,
        errorCode: null,
        rowCount: null,
        createdAt: new Date(),
        expiresAt: null,
        ...data,
      })),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
    cb(prisma),
  );
  const storage = {
    put: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    signedDownloadUrl: jest.fn().mockResolvedValue('https://r2.example/signed'),
    read: jest.fn(),
    healthy: jest.fn().mockResolvedValue(true),
  };
  const email = {
    sendReportExportReady: jest.fn().mockResolvedValue(true),
    sendReportExportProblem: jest.fn().mockResolvedValue(true),
    supportAddress: jest.fn().mockReturnValue('support@zenlot.net'),
  };
  const queue = { add: jest.fn().mockResolvedValue({}) };
  const service = new ExportService(
    prisma as unknown as PrismaService,
    storage as unknown as ExportStorage,
    email as unknown as EmailService,
    queue as unknown as Queue,
    cfg,
  );
  return { service, prisma, storage, email, queue };
}

const today = new Date().toISOString().slice(0, 10);
const dto = (overrides = {}) => ({
  reports: ['trade_history', 'journal'] as ('trade_history' | 'journal')[],
  from: '2026-01-01',
  to: today,
  ...overrides,
});

const expectCode = async (p: Promise<unknown>, code: string) => {
  await expect(p).rejects.toMatchObject({ response: { code } });
};

describe('ExportService.request', () => {
  it('queues an export and says where the link goes', async () => {
    const { service, queue, prisma } = setup();
    const out = await service.request(USER, dto());
    expect(out).toMatchObject({
      id: EXPORT,
      status: S.queued,
      email: 'trader@example.com',
      linkHours: 24,
    });
    expect(prisma.reportExport.create.mock.calls[0][0].data).toMatchObject({
      userId: USER,
      reports: ['trade_history', 'journal'],
      timeZone: 'UTC',
      language: 'en',
    });
    expect(queue.add).toHaveBeenCalledWith(
      'generate',
      { exportId: EXPORT },
      { jobId: `${EXPORT}__generate` },
    );
  });

  it('frees the export slot when the job cannot be queued', async () => {
    const { service, prisma, queue } = setup();
    queue.add.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.request(USER, dto())).rejects.toMatchObject({
      status: 503,
      response: { code: 'export_unavailable', retryAfterSeconds: 60 },
    });
    expect(prisma.reportExport.update).toHaveBeenCalledWith({
      where: { id: EXPORT },
      data: expect.objectContaining({
        status: S.failed,
        errorCode: 'export_unavailable',
      }),
    });
  });

  it('stays off until enabled with a secret and public URL', async () => {
    for (const cfg of [
      config({ enabled: false }),
      config({ linkSecret: null }),
      config({ publicBaseUrl: null }),
    ]) {
      await expectCode(
        setup(cfg).service.request(USER, dto()),
        'export_disabled',
      );
    }
    expect(
      await setup(config({ enabled: false })).service.capabilities(),
    ).toMatchObject({
      enabled: false,
    });
  });

  it('only sends to a verified account email', async () => {
    const { service, prisma } = setup();
    prisma.user.findUnique.mockResolvedValue({
      email: 'trader@example.com',
      emailVerified: false,
      timezone: 'UTC',
      language: 'en',
      deletedAt: null,
    });
    await expectCode(service.request(USER, dto()), 'export_email_not_verified');
  });

  it('checks the date range', async () => {
    const { service } = setup();
    await expectCode(
      service.request(USER, dto({ from: '2026-05-02', to: '2026-05-01' })),
      'export_range_invalid',
    );
    await expectCode(
      service.request(USER, dto({ from: '2026-02-31', to: '2026-02-31' })),
      'export_range_invalid',
    );
    await expectCode(
      service.request(USER, dto({ from: '2099-01-01', to: '2099-01-02' })),
      'export_range_in_future',
    );
    await expectCode(
      service.request(USER, dto({ from: '2020-01-01' })),
      'export_range_too_long',
    );
  });

  it('refuses an export over the row cap with a way forward', async () => {
    const { service, prisma } = setup();
    // Trades in range, then trades with their own notes (journal entries).
    prisma.trade.count.mockResolvedValueOnce(180).mockResolvedValueOnce(5);
    prisma.journal.count.mockResolvedValue(15);
    const from = new Date(Date.now() - 99 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    await expect(service.request(USER, dto({ from }))).rejects.toMatchObject({
      status: 413,
      response: {
        code: 'export_too_large',
        totalRows: 200,
        maxRows: 100,
        rowsByReport: { trade_history: 180, journal: 20 },
        suggestedDays: 50,
        largestReport: 'trade_history',
      },
    });
    expect(prisma.reportExport.create).not.toHaveBeenCalled();
  });

  it('allows one export at a time and a few an hour', async () => {
    const busy = setup();
    busy.prisma.reportExport.count.mockResolvedValueOnce(1);
    await expectCode(busy.service.request(USER, dto()), 'export_in_progress');

    const limited = setup();
    const t = Date.now() - 10 * 60_000;
    limited.prisma.reportExport.findMany.mockResolvedValue([
      { createdAt: new Date(t) },
      { createdAt: new Date(t + 1) },
      { createdAt: new Date(t + 2) },
    ]);
    await expect(limited.service.request(USER, dto())).rejects.toMatchObject({
      status: 429,
      response: { code: 'export_rate_limited' },
    });
    const retry = (
      (await limited.service.request(USER, dto()).catch((e) => e)) as {
        response: { retryAfterSeconds: number };
      }
    ).response.retryAfterSeconds;
    expect(retry).toBeGreaterThan(49 * 60);
    expect(retry).toBeLessThanOrEqual(50 * 60);
  });
});

const row = (overrides = {}) => ({
  id: EXPORT,
  userId: USER,
  reports: ['trade_history', 'calendar'],
  fromDate: '2026-12-01',
  toDate: '2026-12-31',
  timeZone: 'UTC',
  language: 'fr',
  status: S.generating,
  objectKey: null,
  objectDeletedAt: null,
  expiresAt: null,
  user: {
    email: 'trader@example.com',
    emailVerified: true,
    fname: 'Ot',
    deletedAt: null,
  },
  ...overrides,
});

describe('ExportService.generate', () => {
  it('stores the file, emails a signed link and schedules its deletion', async () => {
    const { service, prisma, storage, email, queue } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(row());
    await service.generate(EXPORT, false);

    expect(storage.put).toHaveBeenCalledWith(
      `exports/${EXPORT}.xlsx`,
      expect.any(Buffer),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'expire',
      { exportId: EXPORT },
      expect.objectContaining({
        jobId: `${EXPORT}__expire`,
        delay: 24 * 3_600_000,
      }),
    );
    const [to, details] = email.sendReportExportReady.mock.calls[0];
    expect(to).toBe('trader@example.com');
    expect(details).toMatchObject({
      reportNames: ['Historique des trades', 'Calendrier'],
      language: 'fr',
      fromDate: '2026-12-01',
    });
    expect(details.downloadUrl).toMatch(
      new RegExp(
        `^https://api\\.zenlot\\.net/export/v1/download\\?token=${EXPORT}\\.\\d+\\.`,
      ),
    );
    const expiresIn = details.expiresAt.getTime() - Date.now();
    expect(expiresIn).toBeGreaterThan(24 * 3_600_000 - 60_000);
    expect(prisma.reportExport.update).toHaveBeenLastCalledWith({
      where: { id: EXPORT },
      data: expect.objectContaining({ status: S.sent, errorCode: null }),
    });
  });

  it('deletes the file when the email is refused', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(row());
    email.sendReportExportReady.mockResolvedValue(false);
    await service.generate(EXPORT, false);
    expect(storage.delete).toHaveBeenCalledWith(`exports/${EXPORT}.xlsx`);
    expect(prisma.reportExport.update).toHaveBeenLastCalledWith({
      where: { id: EXPORT },
      data: expect.objectContaining({
        status: S.emailFailed,
        errorCode: 'export_email_failed',
      }),
    });
  });

  it('refuses an export that grew past the cap and emails how to shrink it', async () => {
    const { service, prisma, storage, email } = setup(config({ maxRows: 1 }));
    prisma.reportExport.findUnique.mockResolvedValue(row());
    prisma.trade.findMany.mockResolvedValue([trade(), trade()]);
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'too_large', maxRows: 1 }),
    );
  });

  it('retries a failure, then tells the trader on the last attempt', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(row());
    storage.put.mockRejectedValue(new Error('R2 down'));
    await expect(service.generate(EXPORT, false)).rejects.toThrow('R2 down');
    expect(email.sendReportExportProblem).not.toHaveBeenCalled();
    await service.generate(EXPORT, true);
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'failed' }),
    );
  });

  it('does nothing for an export another worker already finished', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.updateMany.mockResolvedValue({ count: 0 });
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
  });
});

describe('ExportService journal and retries', () => {
  it('lists trade notes and reflections as journal entries, as the app does', async () => {
    const { service, prisma, email } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(
      row({ reports: ['journal'] }),
    );
    prisma.trade.findMany.mockResolvedValue([
      {
        id: 't1',
        createdAt: new Date('2026-12-02T10:00:00Z'),
        updatedAt: new Date('2026-12-02T10:00:00Z'),
        symbol: 'GBPUSD',
        tags: [],
        journalIsFavorite: true,
        plainText: 'Waited for the retest',
        editorState: null,
        reflection: null,
        reflectionPlainText: 'Good patience',
        reflectedAt: null,
        _count: { attachments: 0 },
      },
      {
        id: 't2',
        createdAt: new Date('2026-12-03T10:00:00Z'),
        updatedAt: new Date('2026-12-03T10:00:00Z'),
        symbol: 'USDJPY',
        tags: [],
        journalIsFavorite: false,
        plainText: '   ',
        editorState: null,
        reflection: null,
        reflectionPlainText: null,
        reflectedAt: null,
        _count: { attachments: 0 },
      },
    ]);
    await service.generate(EXPORT, false);
    expect(prisma.trade.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: USER, OR: expect.any(Array) }),
      }),
    );
    expect(prisma.reportExport.update).toHaveBeenCalledWith({
      where: { id: EXPORT },
      // One standalone entry plus the trade with a real note; a blank one drops out.
      data: expect.objectContaining({ rowCount: 2 }),
    });
    expect(email.sendReportExportReady).toHaveBeenCalled();
  });

  const richState = (line: string) =>
    JSON.stringify({
      root: {
        type: 'root',
        children: [
          { type: 'paragraph', children: [{ type: 'text', text: line }] },
        ],
      },
    });

  const sheetText = async (put: jest.Mock): Promise<string[]> => {
    const wb = new Workbook();
    await wb.xlsx.load(put.mock.calls[0][1] as unknown as ArrayBuffer);
    const values: string[] = [];
    wb.eachSheet((sheet) =>
      sheet.eachRow((r) => r.eachCell((cell) => values.push(cell.text))),
    );
    return values;
  };

  it('writes the rich text of journals saved without plain text', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(
      row({ reports: ['journal'] }),
    );
    prisma.trade.findMany.mockResolvedValue([]);
    prisma.journal.findMany
      .mockResolvedValueOnce([{ ...journal(), id: 'j1', plainText: null }])
      .mockResolvedValueOnce([
        { id: 'j1', editorState: richState('Rich only') },
      ]);
    await service.generate(EXPORT, false);
    expect(prisma.journal.findMany).toHaveBeenLastCalledWith({
      where: { userId: USER, id: { in: ['j1'] }, editorState: { not: null } },
      select: { id: true, editorState: true },
    });
    expect(await sheetText(storage.put)).toContain('Rich only');
  });

  it('writes the rich text of trade notes and reflections without plain text', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(
      row({ reports: ['trade_history', 'journal'] }),
    );
    prisma.journal.findMany.mockResolvedValue([]);
    prisma.trade.findMany
      // Trade history.
      .mockResolvedValueOnce([
        { ...trade(), id: 't1', plainText: '', reflectionPlainText: null },
      ])
      // The trade's own entry for the journal sheet.
      .mockResolvedValueOnce([
        {
          id: 't2',
          createdAt: new Date('2026-12-02T10:00:00Z'),
          updatedAt: new Date('2026-12-02T10:00:00Z'),
          symbol: 'GBPUSD',
          tags: [],
          journalIsFavorite: false,
          plainText: null,
          editorState: richState('Legacy rich note'),
          reflection: richState('Legacy rich reflection'),
          reflectionPlainText: null,
          reflectedAt: null,
          _count: { attachments: 0 },
        },
      ])
      // Rich text for the trade history row.
      .mockResolvedValueOnce([
        {
          id: 't1',
          editorState: richState('History note'),
          reflection: richState('History reflection'),
        },
      ]);
    await service.generate(EXPORT, false);
    const values = await sheetText(storage.put);
    expect(values).toEqual(
      expect.arrayContaining([
        'History note',
        'History reflection',
        'Legacy rich note',
        'Legacy rich reflection',
      ]),
    );
  });

  it('counts closed trades of every closed status for the calendar', async () => {
    const { service, prisma } = setup();
    await service.countRows(
      USER,
      ['calendar'],
      { from: '2026-12-01', to: '2026-12-31' },
      'UTC',
    );
    expect(prisma.trade.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: {
          in: [
            'close',
            'closed',
            'closed_in_profit',
            'closed_in_loss',
            'reached_tp',
            'reached_sl',
          ],
        },
      }),
    });
  });

  it('clears an earlier delete when a retry stores a new file', async () => {
    const { service, prisma, queue } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(row());
    queue.add.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.generate(EXPORT, false)).rejects.toThrow('redis down');
    expect(prisma.reportExport.update).toHaveBeenCalledWith({
      where: { id: EXPORT },
      data: expect.objectContaining({
        status: S.queued,
        objectDeletedAt: null,
      }),
    });
    await service.generate(EXPORT, false);
    expect(prisma.reportExport.update).toHaveBeenCalledWith({
      where: { id: EXPORT },
      data: expect.objectContaining({
        objectKey: `exports/${EXPORT}.xlsx`,
        objectDeletedAt: null,
      }),
    });
  });
});

describe('ExportService.download', () => {
  const future = () => new Date(Date.now() + 3_600_000);

  it('redirects a valid link to a short-lived storage URL', async () => {
    const { service, prisma, storage } = setup();
    const expiresAt = future();
    prisma.reportExport.findUnique.mockResolvedValue(
      row({ status: S.sent, objectKey: `exports/${EXPORT}.xlsx`, expiresAt }),
    );
    const out = await service.download(
      signExportToken(SECRET, EXPORT, expiresAt),
    );
    expect(out).toEqual({ kind: 'redirect', url: 'https://r2.example/signed' });
    expect(storage.signedDownloadUrl).toHaveBeenCalledWith(
      `exports/${EXPORT}.xlsx`,
      'zenlot-report-2026-12-01-to-2026-12-31.xlsx',
      300,
    );
  });

  it('shows the expired page in the export language', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.findUnique.mockResolvedValue({ language: 'es' });
    const out = await service.download(
      signExportToken(SECRET, EXPORT, new Date(Date.now() - 1000)),
    );
    expect(out).toEqual({ kind: 'page', page: 'expired', language: 'es' });
  });

  it('treats a deleted file or a superseded link as expired', async () => {
    const expiresAt = future();
    const token = signExportToken(SECRET, EXPORT, expiresAt);
    const key = `exports/${EXPORT}.xlsx`;
    const cases = [
      row({ status: S.expired, objectKey: key, expiresAt }),
      row({
        status: S.sent,
        objectKey: key,
        objectDeletedAt: new Date(),
        expiresAt,
      }),
      // The row now carries a different expiry than the one this link signed.
      row({
        status: S.sent,
        objectKey: key,
        expiresAt: new Date(expiresAt.getTime() + 5),
      }),
    ];
    for (const r of cases) {
      const { service, prisma, storage } = setup();
      prisma.reportExport.findUnique.mockResolvedValue(r);
      expect(await service.download(token)).toMatchObject({
        kind: 'page',
        page: 'expired',
        language: 'fr',
      });
      expect(storage.signedDownloadUrl).not.toHaveBeenCalled();
    }
  });

  it('shows the invalid page for a tampered link', async () => {
    const { service } = setup();
    expect(await service.download('nope')).toEqual({
      kind: 'page',
      page: 'invalid',
      language: null,
    });
  });
});

describe('ExportService cleanup', () => {
  it('deletes expired files and marks the link expired', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.findMany
      .mockResolvedValueOnce([{ id: EXPORT }])
      .mockResolvedValueOnce([]);
    prisma.reportExport.findUnique.mockResolvedValue({
      id: EXPORT,
      objectKey: `exports/${EXPORT}.xlsx`,
      objectDeletedAt: null,
      status: S.sent,
    });
    await service.sweep();
    expect(storage.delete).toHaveBeenCalledWith(`exports/${EXPORT}.xlsx`);
    expect(prisma.reportExport.update).toHaveBeenCalledWith({
      where: { id: EXPORT },
      data: { status: S.expired },
    });
    expect(prisma.reportExport.deleteMany).toHaveBeenCalled();
  });

  it('still deletes the file of an account that is gone', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.findUnique.mockResolvedValue(null);
    await service.expire(EXPORT);
    expect(storage.delete).toHaveBeenCalledWith(`exports/${EXPORT}.xlsx`);
  });

  it('fails exports stuck in the queue and says so', async () => {
    const { service, prisma, email } = setup();
    prisma.reportExport.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { ...row({ status: S.queued }), objectKey: null },
      ]);
    await service.sweep();
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'failed', language: 'fr' }),
    );
  });

  it('erases stored files when the account is deleted', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.findMany.mockResolvedValue([
      { id: EXPORT, objectKey: `exports/${EXPORT}.xlsx` },
    ]);
    await service.purgeUser(USER);
    expect(storage.delete).toHaveBeenCalledWith(`exports/${EXPORT}.xlsx`);
  });
});
