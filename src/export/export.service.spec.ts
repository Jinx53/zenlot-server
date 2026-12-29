import type { Queue } from 'bullmq';
import { Workbook } from 'exceljs';
import type { EmailService } from '../email/email.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ExportConfig } from './export.config';
import { EXPORT_STATUS as S } from './export.constants';
import { ExportService } from './export.service';
import { recipientHash, signExportToken } from './export-token';
import type { ExportStorage } from './storage/export-storage';
import { journal, trade } from './workbook/fixtures';

const USER = '5d6a2f1e-1b2c-4d3e-8f90-123456789abc';
const EXPORT = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SECRET = 's'.repeat(40);

const config = (overrides: Partial<ExportConfig> = {}): ExportConfig => ({
  enabled: true,
  maxRows: 100,
  maxBytes: 5 * 1024 * 1024,
  maxTextChars: 1_000_000,
  maxRangeDays: 400,
  requestsPerHour: 3,
  maxQueued: 20,
  linkSecret: SECRET,
  publicBaseUrl: 'https://api.zenlot.net',
  downloadUrlTtlSeconds: 300,
  ...overrides,
});

type Rec = Record<string, unknown>;

/** Evaluates the subset of Prisma `where` the export service uses. */
function matches(r: Rec, where: Rec): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Rec[]).some((w) => matches(r, w));
    const cur = r[k] ?? null;
    if (v instanceof Date) {
      return cur instanceof Date && cur.getTime() === v.getTime();
    }
    if (v !== null && typeof v === 'object') {
      const op = v as Rec;
      if ('in' in op) return (op.in as unknown[]).includes(cur);
      if ('isEmpty' in op) {
        return (((cur as unknown[] | null) ?? []).length === 0) === op.isEmpty;
      }
      if ('not' in op) return cur !== op.not;
      if ('gt' in op) return cur !== null && (cur as Date) > (op.gt as Date);
      if ('lt' in op) return cur !== null && (cur as Date) < (op.lt as Date);
      if ('lte' in op) return cur !== null && (cur as Date) <= (op.lte as Date);
      if ('gte' in op) return cur !== null && (cur as Date) >= (op.gte as Date);
      return true;
    }
    return cur === v;
  });
}

function apply(r: Rec, data: Rec) {
  for (const [k, v] of Object.entries(data)) {
    const op = v !== null && typeof v === 'object' ? (v as Rec) : null;
    if (op && 'increment' in op) {
      r[k] = ((r[k] as number) ?? 0) + (op.increment as number);
    } else if (op && 'push' in op) {
      r[k] = [...((r[k] as unknown[]) ?? []), op.push];
    } else {
      r[k] = v;
    }
  }
}

const BLANK_EXPORT: Rec = {
  id: EXPORT,
  userId: USER,
  reports: ['trade_history', 'calendar'],
  fromDate: '2026-12-01',
  toDate: '2026-12-31',
  timeZone: 'UTC',
  language: 'fr',
  status: S.queued,
  errorCode: null,
  rowCount: null,
  byteSize: null,
  objectKey: null,
  attempts: 0,
  leaseToken: null,
  claimedAt: null,
  publishedAt: null,
  recipientHash: null,
  recipientAuthVersion: null,
  tooLargeReason: null,
  tooLargeMeasured: null,
  tooLargeLimit: null,
  createdAt: new Date(),
  completedAt: null,
  expiresAt: null,
  objectDeletedAt: null,
};

/** An in-memory reportExport table, so conditional updates really race. */
function exportTable(owner: () => Rec) {
  const rows = new Map<string, Rec>();
  const out = (r: Rec) => ({ ...r, user: owner() });
  const all = (where?: Rec) =>
    [...rows.values()].filter((r) => matches(r, where ?? {}));
  return {
    rows,
    seed(r: Rec = {}) {
      const rec: Rec = { ...BLANK_EXPORT, ...r };
      rows.set(rec.id as string, rec);
      return rec;
    },
    create: jest.fn(({ data }: { data: Rec }) => {
      const rec: Rec = { ...BLANK_EXPORT, createdAt: new Date(), ...data };
      rows.set(rec.id as string, rec);
      return Promise.resolve({ ...rec });
    }),
    findUnique: jest.fn(({ where }: { where: { id: string } }) => {
      const r = rows.get(where.id);
      return Promise.resolve(r ? out(r) : null);
    }),
    findFirst: jest.fn(({ where }: { where: Rec }) => {
      const r = all(where)[0];
      return Promise.resolve(r ? out(r) : null);
    }),
    findMany: jest.fn(({ where }: { where?: Rec } = {}) =>
      Promise.resolve(all(where).map(out)),
    ),
    count: jest.fn(({ where }: { where?: Rec } = {}) =>
      Promise.resolve(all(where).length),
    ),
    update: jest.fn(({ where, data }: { where: { id: string }; data: Rec }) => {
      const r = rows.get(where.id)!;
      apply(r, data);
      return Promise.resolve({ ...r });
    }),
    updateMany: jest.fn(({ where, data }: { where: Rec; data: Rec }) => {
      const hit = all(where);
      hit.forEach((r) => apply(r, data));
      return Promise.resolve({ count: hit.length });
    }),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
}

/** The file ledger: records survive their export, as in the database. */
function objectTable() {
  const rows = new Map<string, Rec>();
  const all = (where?: Rec) =>
    [...rows.values()].filter((r) => matches(r, where ?? {}));
  return {
    rows,
    create: jest.fn(({ data }: { data: Rec }) => {
      const rec: Rec = { createdAt: new Date(), lastDeletedAt: null, ...data };
      rows.set(rec.key as string, rec);
      return Promise.resolve({ ...rec });
    }),
    findMany: jest.fn(
      ({ where, take }: { where?: Rec; take?: number } = {}) => {
        // Ordered by (createdAt, key), as the service asks.
        const sorted = all(where).sort(
          (a, b) =>
            (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime() ||
            String(a.key).localeCompare(String(b.key)),
        );
        return Promise.resolve(
          sorted.slice(0, take ?? sorted.length).map((r) => ({ ...r })),
        );
      },
    ),
    updateMany: jest.fn(({ where, data }: { where: Rec; data: Rec }) => {
      const hit = all(where);
      hit.forEach((r) => apply(r, data));
      return Promise.resolve({ count: hit.length });
    }),
    deleteMany: jest.fn(({ where }: { where: Rec }) => {
      const hit = all(where);
      hit.forEach((r) => rows.delete(r.key as string));
      return Promise.resolve({ count: hit.length });
    }),
  };
}

/** Storage that holds files, so a late upload after a delete is visible. */
function fileStore() {
  const files = new Set<string>();
  return {
    files,
    put: jest.fn((key: string) => {
      files.add(key);
      return Promise.resolve();
    }),
    delete: jest.fn((key: string) => {
      files.delete(key);
      return Promise.resolve();
    }),
  };
}

function setup(cfg = config()) {
  const owner: Rec = {
    email: 'trader@example.com',
    emailVerified: true,
    fname: 'Ot',
    timezone: 'UTC',
    language: 'en',
    deletedAt: null,
    authVersion: 0,
  };
  const reportExport = exportTable(() => ({ ...owner }));
  const objects = objectTable();
  const prisma = {
    user: {
      findUnique: jest.fn(() => Promise.resolve({ ...owner })),
    },
    trade: {
      count: jest.fn().mockResolvedValue(5),
      findMany: jest.fn().mockResolvedValue([trade()]),
    },
    journal: {
      count: jest.fn().mockResolvedValue(2),
      findMany: jest.fn().mockResolvedValue([journal()]),
    },
    reportExport,
    reportExportObject: objects,
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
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
  return { service, prisma, storage, email, queue, owner };
}

/** A promise the test resolves itself, to pause a step mid-way. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

const KEY = new RegExp(`^exports/${EXPORT}/[0-9a-f-]{36}\\.xlsx$`);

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
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.failed,
      errorCode: 'export_unavailable',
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
    busy.prisma.reportExport.seed({ id: 'other', status: S.generating });
    await expectCode(busy.service.request(USER, dto()), 'export_in_progress');

    const limited = setup();
    const t = Date.now() - 10 * 60_000;
    for (const i of [0, 1, 2]) {
      limited.prisma.reportExport.seed({
        id: `old-${i}`,
        status: S.sent,
        createdAt: new Date(t + i),
      });
    }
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

  it('serializes admission across users before counting the global cap', async () => {
    const { service, prisma } = setup(config({ maxQueued: 1 }));
    prisma.reportExport.seed({
      id: 'someone-else',
      userId: 'other-user',
      status: S.queued,
      createdAt: new Date(Date.now() - 3 * 3_600_000),
    });
    await expect(service.request(USER, dto())).rejects.toMatchObject({
      status: 429,
      response: { code: 'export_capacity' },
    });
    const lock = prisma.$executeRaw.mock.invocationCallOrder[0];
    expect(lock).toBeLessThan(
      prisma.reportExport.count.mock.invocationCallOrder[0],
    );
    expect(prisma.$executeRaw.mock.calls[0][0].join('')).toContain(
      'pg_advisory_xact_lock',
    );
  });

  it('refuses when the source rows pass the cap, even for a small calendar', async () => {
    const { service, prisma } = setup();
    // 150 closed trades feed a 100-row cap, though the calendar has ~30 days.
    prisma.trade.count.mockResolvedValue(150);
    const from = new Date(Date.now() - 29 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    await expect(
      service.request(USER, dto({ reports: ['calendar'], from })),
    ).rejects.toMatchObject({
      status: 413,
      response: { code: 'export_too_large', totalRows: 150 },
    });
  });
});

const generating = (overrides: Rec = {}) => ({
  status: S.queued,
  ...overrides,
});

describe('ExportService.generate', () => {
  it('stores the file, emails a signed link and schedules its deletion', async () => {
    // A fixed clock: the job's delay is exactly what is left of the link.
    jest.useFakeTimers({
      now: new Date('2026-12-29T12:00:00Z'),
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'nextTick',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
    try {
      const { service, prisma, storage, email, queue } = setup();
      prisma.reportExport.seed(generating());
      await service.generate(EXPORT, false);

      const [key] = storage.put.mock.calls[0] as [string, Buffer];
      expect(key).toMatch(KEY);
      const lease = key.split('/')[2].replace('.xlsx', '');
      expect(queue.add).toHaveBeenCalledWith(
        'expire',
        { exportId: EXPORT, objectKey: key },
        expect.objectContaining({ jobId: `${EXPORT}__expire__${lease}` }),
      );
      const { delay } = queue.add.mock.calls[0][2] as { delay: number };
      const saved = prisma.reportExport.rows.get(EXPORT)!;
      expect((saved.expiresAt as Date).toISOString()).toBe(
        '2026-12-30T12:00:00.000Z',
      );
      expect(delay).toBe(24 * 3_600_000);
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
      expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
        status: S.sent,
        errorCode: null,
        objectKey: key,
        leaseToken: lease,
        recipientHash: recipientHash(SECRET, 'trader@example.com'),
        recipientAuthVersion: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('deletes the file when the email is refused', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.seed(generating());
    email.sendReportExportReady.mockResolvedValue(false);
    await service.generate(EXPORT, false);
    const [key] = storage.put.mock.calls[0] as [string];
    expect(storage.delete).toHaveBeenCalledWith(key);
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.emailFailed,
      errorCode: 'export_email_failed',
    });
  });

  it('refuses an export that grew past the cap and emails how to shrink it', async () => {
    const { service, prisma, storage, email } = setup(config({ maxRows: 1 }));
    prisma.reportExport.seed(generating());
    prisma.trade.findMany.mockResolvedValue([trade(), trade()]);
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'too_large', rowCount: 2, maxRows: 1 }),
    );
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.tooLarge);
  });

  it('stops loading once the note text passes its limit', async () => {
    const { service, prisma, storage, email } = setup(
      config({ maxTextChars: 10 }),
    );
    prisma.reportExport.seed(generating());
    prisma.trade.findMany.mockResolvedValue([
      trade({ plainText: 'a long trade note' }),
    ]);
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'too_large', rowCount: undefined }),
    );
  });

  it('stops writing once the file passes its size limit', async () => {
    const { service, prisma, storage, email } = setup(
      config({ maxBytes: 2_000 }),
    );
    prisma.reportExport.seed(generating());
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'too_large' }),
    );
  });

  it('reads calendar and analytics trades without any note text', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed(
      generating({ reports: ['calendar', 'analytics'] }),
    );
    await service.generate(EXPORT, false);
    const args = prisma.trade.findMany.mock.calls[0][0] as {
      select: Rec;
      where: Rec;
    };
    expect(args.select).not.toHaveProperty('plainText');
    expect(args.select).not.toHaveProperty('editorState');
    expect(args.where).toHaveProperty('closedAt');
  });

  it('retries a failure, then tells the trader on the last attempt', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.seed(generating());
    storage.put.mockRejectedValue(new Error('R2 down'));
    await expect(service.generate(EXPORT, false)).rejects.toThrow('R2 down');
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.queued,
      leaseToken: null,
    });
    expect(email.sendReportExportProblem).not.toHaveBeenCalled();
    await service.generate(EXPORT, true);
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'failed' }),
    );
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.failed);
  });

  it('does nothing for an export another worker already finished', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed(generating({ status: S.sent }));
    await service.generate(EXPORT, false);
    expect(storage.put).not.toHaveBeenCalled();
  });
});

describe('ExportService overlapping attempts', () => {
  it('lets only the newest attempt publish when a stalled one resumes after upload', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.seed(generating());
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);

    const first = service.generate(EXPORT, false);
    while (!storage.put.mock.calls.length) await tick();
    // The job is redelivered while the first attempt is still uploading.
    await service.generate(EXPORT, false);
    paused.open();
    await first;

    const [firstKey] = storage.put.mock.calls[0] as [string];
    const [secondKey] = storage.put.mock.calls[1] as [string];
    expect(firstKey).not.toBe(secondKey);
    expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith(firstKey);
    expect(storage.delete).not.toHaveBeenCalledWith(secondKey);
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.sent,
      objectKey: secondKey,
    });
  });

  it('skips the upload when a newer attempt took over during the build', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.seed(generating());
    const paused = gate();
    prisma.trade.findMany.mockImplementationOnce(async () => {
      await paused.opened;
      return [trade()];
    });
    const first = service.generate(EXPORT, false);
    while (!prisma.trade.findMany.mock.calls.length) await tick();
    await service.generate(EXPORT, false);
    paused.open();
    await first;
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
  });

  it('keeps a sweep failure final, even if the attempt it failed resumes', async () => {
    const { service, prisma, storage, email } = setup();
    prisma.reportExport.seed(generating());
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(EXPORT, false);
    while (!storage.put.mock.calls.length) await tick();

    await service.sweep(new Date(Date.now() + 31 * 60_000));
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.failed,
      leaseToken: null,
    });
    paused.open();
    await attempt;

    const [key] = storage.put.mock.calls[0] as [string];
    expect(storage.delete).toHaveBeenCalledWith(key);
    expect(email.sendReportExportReady).not.toHaveBeenCalled();
    expect(email.sendReportExportProblem).toHaveBeenCalledTimes(1);
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.failed);
  });
});

describe('ExportService recipient', () => {
  it('sends to the address the account holds when the link is issued', async () => {
    const { service, prisma, storage, email, owner } = setup();
    prisma.reportExport.seed(generating());
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(EXPORT, false);
    while (!storage.put.mock.calls.length) await tick();
    owner.email = 'new@example.com';
    paused.open();
    await attempt;
    expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
    expect(email.sendReportExportReady.mock.calls[0][0]).toBe(
      'new@example.com',
    );
    expect(prisma.reportExport.rows.get(EXPORT)?.recipientHash).toBe(
      recipientHash(SECRET, 'new@example.com'),
    );
    // The account row is share-locked while the link is issued.
    const locks = prisma.$queryRaw.mock.calls.map((c) =>
      (c[0] as string[]).join(''),
    );
    expect(locks.some((sql) => sql.includes('FOR SHARE'))).toBe(true);
  });

  it('sends nothing when the email is unverified or deletion is scheduled mid-way', async () => {
    for (const change of [
      (o: Rec) => (o.emailVerified = false),
      (o: Rec) => (o.deletedAt = new Date()),
    ]) {
      const { service, prisma, storage, email, owner } = setup();
      prisma.reportExport.seed(generating());
      const paused = gate();
      storage.put.mockImplementationOnce(() => paused.opened);
      const attempt = service.generate(EXPORT, false);
      while (!storage.put.mock.calls.length) await tick();
      change(owner);
      paused.open();
      await attempt;
      const [key] = storage.put.mock.calls[0] as [string];
      expect(email.sendReportExportReady).not.toHaveBeenCalled();
      expect(storage.delete).toHaveBeenCalledWith(key);
      expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
        status: S.failed,
        errorCode: 'export_not_allowed',
        publishedAt: null,
      });
    }
  });
});

describe('ExportService journal', () => {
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

  const tradeNote = (overrides: Rec) => ({
    id: 't1',
    createdAt: new Date('2026-12-02T10:00:00Z'),
    updatedAt: new Date('2026-12-02T10:00:00Z'),
    symbol: 'GBPUSD',
    tags: [],
    journalIsFavorite: false,
    plainText: null,
    reflectionPlainText: null,
    reflectedAt: null,
    _count: { attachments: 0 },
    ...overrides,
  });

  /** Answers each trade query by what it selects. */
  const tradeQueries = (data: {
    trades?: Rec[];
    notes?: Rec[];
    editorState?: Rec[];
    reflection?: Rec[];
  }) => {
    return ({ select }: { select: Rec }) =>
      Promise.resolve(
        select.journalIsFavorite
          ? (data.notes ?? [])
          : select.editorState
            ? (data.editorState ?? [])
            : select.reflection
              ? (data.reflection ?? [])
              : (data.trades ?? []),
      );
  };

  it('lists trade notes and reflections as journal entries, as the app does', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed(generating({ reports: ['journal'] }));
    prisma.trade.findMany.mockImplementation(
      tradeQueries({
        notes: [
          tradeNote({
            id: 't1',
            plainText: 'Waited for the retest',
            reflectionPlainText: 'Good patience',
          }),
          // Blank, with no rich content: drops out.
          tradeNote({ id: 't2', plainText: '   ' }),
        ],
      }),
    );
    await service.generate(EXPORT, false);
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.sent,
      // One standalone entry plus the trade with a real note.
      rowCount: 2,
    });
    const values = await sheetText(storage.put);
    expect(values).toEqual(
      expect.arrayContaining(['Waited for the retest', 'Good patience']),
    );
    // No rich state is read for a note that has plain text.
    const richReads = prisma.trade.findMany.mock.calls.filter(
      ([args]) => (args as { select: Rec }).select.editorState,
    );
    expect(richReads).toHaveLength(1);
    expect(
      (richReads[0][0] as { where: { id: { in: string[] } } }).where.id.in,
    ).toEqual(['t2']);
  });

  it('writes the rich text of journals saved without plain text', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed(generating({ reports: ['journal'] }));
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
    prisma.reportExport.seed(
      generating({ reports: ['trade_history', 'journal'] }),
    );
    prisma.journal.findMany.mockResolvedValue([]);
    prisma.trade.findMany.mockImplementation(
      tradeQueries({
        trades: [
          { ...trade(), id: 't1', plainText: '', reflectionPlainText: null },
        ],
        notes: [tradeNote({ id: 't2' })],
        editorState: [
          { id: 't1', editorState: richState('History note') },
          { id: 't2', editorState: richState('Legacy rich note') },
        ],
        reflection: [
          { id: 't1', reflection: richState('History reflection') },
          { id: 't2', reflection: richState('Legacy rich reflection') },
        ],
      }),
    );
    await service.generate(EXPORT, false);
    expect(await sheetText(storage.put)).toEqual(
      expect.arrayContaining([
        'History note',
        'History reflection',
        'Legacy rich note',
        'Legacy rich reflection',
      ]),
    );
  });

  it('reads the data from one read-only snapshot', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed(generating());
    await service.generate(EXPORT, false);
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: 'RepeatableRead' }),
    );
    expect(
      prisma.$executeRaw.mock.calls.map((c) => (c[0] as string[]).join('')),
    ).toContain('SET TRANSACTION READ ONLY');
  });

  it('reads and counts a rich trade note once when it shows in history and the journal', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed(
      generating({ reports: ['trade_history', 'journal'] }),
    );
    prisma.journal.findMany.mockResolvedValue([]);
    prisma.trade.findMany.mockImplementation(
      tradeQueries({
        trades: [
          { ...trade(), id: 't1', plainText: '', reflectionPlainText: 'kept' },
        ],
        notes: [tradeNote({ id: 't1', reflectionPlainText: 'kept' })],
        editorState: [{ id: 't1', editorState: richState('Shared rich note') }],
      }),
    );
    await service.generate(EXPORT, false);
    const richReads = prisma.trade.findMany.mock.calls.filter(
      ([args]) => (args as { select: Rec }).select.editorState,
    );
    expect(richReads).toHaveLength(1);
    expect(await sheetText(storage.put)).toContain('Shared rich note');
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
});

describe('ExportService.download', () => {
  const future = () => new Date(Date.now() + 3_600_000);
  const KEY_A = `exports/${EXPORT}/a.xlsx`;
  const issued = (overrides: Rec = {}) => ({
    status: S.sent,
    objectKey: KEY_A,
    publishedAt: new Date(),
    recipientHash: recipientHash(SECRET, 'trader@example.com'),
    recipientAuthVersion: 0,
    ...overrides,
  });

  it('redirects a valid link to a short-lived storage URL', async () => {
    const { service, prisma, storage } = setup();
    const expiresAt = future();
    prisma.reportExport.seed(issued({ expiresAt }));
    const out = await service.download(
      signExportToken(SECRET, EXPORT, expiresAt),
    );
    expect(out).toEqual({ kind: 'redirect', url: 'https://r2.example/signed' });
    expect(storage.signedDownloadUrl).toHaveBeenCalledWith(
      KEY_A,
      'zenlot-report-2026-12-01-to-2026-12-31.xlsx',
      300,
    );
  });

  it('works while the email is on its way', async () => {
    const { service, prisma } = setup();
    const expiresAt = future();
    prisma.reportExport.seed(issued({ status: S.generating, expiresAt }));
    expect(
      await service.download(signExportToken(SECRET, EXPORT, expiresAt)),
    ).toMatchObject({ kind: 'redirect' });
  });

  it('stops working for good once the account email changes or deletion starts', async () => {
    for (const change of [
      (o: Rec) => (o.email = 'new@example.com'),
      (o: Rec) => (o.deletedAt = new Date()),
      (o: Rec) => (o.emailVerified = false),
      // Same address, new sign-in details (password change or email away and back).
      (o: Rec) => (o.authVersion = 1),
    ]) {
      const { service, prisma, storage, owner } = setup();
      const expiresAt = future();
      prisma.reportExport.seed(issued({ expiresAt }));
      change(owner);
      expect(
        await service.download(signExportToken(SECRET, EXPORT, expiresAt)),
      ).toEqual({ kind: 'page', page: 'expired', language: 'fr' });
      expect(storage.signedDownloadUrl).not.toHaveBeenCalled();
      expect(storage.delete).toHaveBeenCalledWith(KEY_A);
      expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
        status: S.expired,
        errorCode: 'export_link_revoked',
      });
    }
  });

  it('tells the app whether an issued link still works, by the same checks as the download', async () => {
    const cases: [string, (o: Rec) => void, Rec, Rec][] = [
      [
        'a working link',
        () => {},
        {},
        { linkUsable: true, linkEndedReason: null, sentToCurrentEmail: true },
      ],
      [
        'new sign-in details at the same address',
        (o) => (o.authVersion = 2),
        { recipientAuthVersion: 1 },
        {
          linkUsable: false,
          linkEndedReason: 'access_changed',
          sentToCurrentEmail: true,
        },
      ],
      [
        'an email changed away and back',
        (o) => (o.authVersion = 2),
        {},
        {
          linkUsable: false,
          linkEndedReason: 'access_changed',
          sentToCurrentEmail: true,
        },
      ],
      [
        'a new address',
        (o) => (o.email = 'new@example.com'),
        {},
        {
          linkUsable: false,
          linkEndedReason: 'email_changed',
          sentToCurrentEmail: false,
        },
      ],
      [
        'a link past its 24 hours',
        () => {},
        { expiresAt: new Date(Date.now() - 1_000) },
        { linkUsable: false, linkEndedReason: 'expired' },
      ],
      [
        'a deleted file',
        () => {},
        { objectDeletedAt: new Date() },
        { linkUsable: false, linkEndedReason: 'expired' },
      ],
    ];
    for (const [label, change, row, expected] of cases) {
      const { service, prisma, owner } = setup();
      const expiresAt = future();
      prisma.reportExport.seed(issued({ expiresAt, ...row }));
      change(owner);
      expect({ label, ...(await service.status(USER, EXPORT)) }).toMatchObject({
        label,
        ...expected,
      });
      // Where the status says the link works, it downloads; where not, it doesn't.
      const out = await service.download(
        signExportToken(SECRET, EXPORT, (row.expiresAt as Date) ?? expiresAt),
      );
      expect({ label, kind: out.kind }).toEqual({
        label,
        kind: expected.linkUsable ? 'redirect' : 'page',
      });
    }
  });

  it('has no link state before a link is issued', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed({ status: S.queued });
    expect(await service.status(USER, EXPORT)).toMatchObject({
      linkUsable: null,
      linkEndedReason: null,
      sentToCurrentEmail: null,
    });
  });

  it('shows the expired page in the export language', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed({ language: 'es' });
    const out = await service.download(
      signExportToken(SECRET, EXPORT, new Date(Date.now() - 1000)),
    );
    expect(out).toEqual({ kind: 'page', page: 'expired', language: 'es' });
  });

  it('treats a deleted file, a superseded link or an unissued export as expired', async () => {
    const expiresAt = future();
    const token = signExportToken(SECRET, EXPORT, expiresAt);
    const cases = [
      issued({ status: S.expired, expiresAt }),
      issued({ objectDeletedAt: new Date(), expiresAt }),
      // The row now carries a different expiry than the one this link signed.
      issued({ expiresAt: new Date(expiresAt.getTime() + 5) }),
      issued({ status: S.generating, publishedAt: null, expiresAt }),
    ];
    for (const r of cases) {
      const { service, prisma, storage } = setup();
      prisma.reportExport.seed(r);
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
  const KEY_A = `exports/${EXPORT}/a.xlsx`;
  const KEY_B = `exports/${EXPORT}/b.xlsx`;

  it('deletes expired files and marks the link expired', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed({
      status: S.sent,
      objectKey: KEY_A,
      publishedAt: new Date(),
      expiresAt: new Date(Date.now() - 1000),
    });
    await service.sweep();
    expect(storage.delete).toHaveBeenCalledWith(KEY_A);
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.expired,
    });
    expect(prisma.reportExport.rows.get(EXPORT)?.objectDeletedAt).toBeTruthy();
    expect(prisma.reportExport.deleteMany).toHaveBeenCalled();
  });

  it('lets a stale expiry job delete only its own attempt’s file', async () => {
    const { service, prisma, storage } = setup();
    // A retry replaced the file and holds a fresh 24-hour expiry.
    prisma.reportExport.seed({
      status: S.sent,
      objectKey: KEY_B,
      publishedAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 3_600_000),
    });
    await service.expire(EXPORT, KEY_A);
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith(KEY_A);
    expect(prisma.reportExport.rows.get(EXPORT)).toMatchObject({
      status: S.sent,
      objectKey: KEY_B,
      objectDeletedAt: null,
    });
  });

  it('reschedules an expiry job that fires before its file’s expiry', async () => {
    const { service, prisma, storage, queue } = setup();
    const expiresAt = new Date(Date.now() + 3_600_000);
    prisma.reportExport.seed({
      status: S.sent,
      objectKey: KEY_B,
      publishedAt: new Date(),
      expiresAt,
    });
    await service.expire(EXPORT, KEY_B);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledWith(
      'expire',
      { exportId: EXPORT, objectKey: KEY_B },
      expect.objectContaining({
        jobId: `${EXPORT}__expire__at${expiresAt.getTime()}`,
      }),
    );
    const delay = (queue.add.mock.calls[0][2] as { delay: number }).delay;
    expect(delay).toBeGreaterThan(3_500_000);
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.sent);
  });

  it('still deletes the file of an account that is gone', async () => {
    const { service, storage } = setup();
    await service.expire(EXPORT, KEY_A);
    expect(storage.delete).toHaveBeenCalledWith(KEY_A);
    // A key outside this export's folder is never deleted.
    await service.expire(EXPORT, 'exports/someone-else/x.xlsx');
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('fails exports stuck in the queue and says so', async () => {
    const { service, prisma, email } = setup();
    prisma.reportExport.seed({
      status: S.queued,
      createdAt: new Date(Date.now() - 31 * 60_000),
    });
    await service.sweep();
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.failed);
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'trader@example.com',
      expect.objectContaining({ reason: 'failed', language: 'fr' }),
    );
  });

  it('leaves a running attempt alone until its lease is old', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed({
      status: S.generating,
      leaseToken: 'running',
      createdAt: new Date(Date.now() - 40 * 60_000),
      claimedAt: new Date(Date.now() - 5 * 60_000),
    });
    await service.sweep();
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.generating);
  });

  it('erases stored files when the account is deleted', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed({ status: S.sent, objectKey: KEY_A });
    await service.purgeUser(USER);
    expect(storage.delete).toHaveBeenCalledWith(KEY_A);
  });
});

describe('ExportService size refusals', () => {
  it('records which limit stopped the export, and shows it with a way forward', async () => {
    const cases: [ExportConfig, Rec, Rec][] = [
      [
        config({ maxRows: 1 }),
        { tooLargeReason: 'rows', tooLargeMeasured: 2, tooLargeLimit: 1 },
        { limitKind: 'rows', rowCount: 2 },
      ],
      [
        config({ maxTextChars: 5 }),
        { tooLargeReason: 'text', tooLargeLimit: 5 },
        { limitKind: 'text', rowCount: undefined },
      ],
      [
        config({ maxBytes: 2_000 }),
        { tooLargeReason: 'bytes', tooLargeLimit: 2_000 },
        { limitKind: 'bytes', maxBytes: 2_000, rowCount: undefined },
      ],
    ];
    for (const [cfg, stored, emailed] of cases) {
      const { service, prisma, email } = setup(cfg);
      prisma.reportExport.seed(generating());
      prisma.trade.findMany.mockResolvedValue([trade(), trade()]);
      await service.generate(EXPORT, false);
      const saved = prisma.reportExport.rows.get(EXPORT)!;
      expect(saved).toMatchObject({ status: S.tooLarge, ...stored });
      expect(saved.tooLargeMeasured as number).toBeGreaterThan(
        saved.tooLargeLimit as number,
      );
      expect(email.sendReportExportProblem).toHaveBeenCalledWith(
        'trader@example.com',
        expect.objectContaining({ reason: 'too_large', ...emailed }),
      );
      const view = await service.status(USER, EXPORT);
      expect(view.tooLarge).toMatchObject({
        reason: stored.tooLargeReason,
        limit: stored.tooLargeLimit,
        atLeast: saved.tooLargeMeasured,
      });
    }
  });

  it('suggests a range that fits from the receipt’s own dates', async () => {
    const { service, prisma } = setup();
    prisma.reportExport.seed({
      status: S.tooLarge,
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      tooLargeReason: 'bytes',
      tooLargeMeasured: 40_000_000,
      tooLargeLimit: 20_000_000,
    });
    expect((await service.status(USER, EXPORT)).tooLarge).toEqual({
      reason: 'bytes',
      atLeast: 40_000_000,
      limit: 20_000_000,
      suggestedDays: 15,
    });
  });
});

describe('ExportService file cleanup', () => {
  const LATE = 31 * 60_000;

  /** Uses a storage that keeps files, with an upload the test can hold. */
  const withFiles = (ctx: ReturnType<typeof setup>) => {
    const store = fileStore();
    ctx.storage.put.mockImplementation(store.put);
    ctx.storage.delete.mockImplementation(store.delete);
    return store;
  };

  /** 500 records of live links, then one file nothing points to, recorded last. */
  const liveThenOrphan = (ctx: ReturnType<typeof setup>) => {
    const store = withFiles(ctx);
    const base = Date.now() - 60 * 60_000;
    for (let i = 0; i < 500; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const key = `exports/${id}/11111111-1111-4111-8111-111111111111.xlsx`;
      ctx.prisma.reportExport.seed({
        ...BLANK_EXPORT,
        id,
        status: 'SENT',
        publishedAt: new Date(base),
        objectKey: key,
        objectDeletedAt: null,
        expiresAt: new Date(Date.now() + 12 * 3_600_000),
      });
      ctx.prisma.reportExportObject.rows.set(key, {
        key,
        exportId: id,
        userId: USER,
        createdAt: new Date(base + i),
        lastDeletedAt: null,
      });
      store.files.add(key);
    }
    const orphan =
      'exports/99999999-9999-4999-8999-999999999999/22222222-2222-4222-8222-222222222222.xlsx';
    ctx.prisma.reportExportObject.rows.set(orphan, {
      key: orphan,
      exportId: '99999999-9999-4999-8999-999999999999',
      userId: USER,
      createdAt: new Date(base + 1_000),
      lastDeletedAt: null,
    });
    store.files.add(orphan);
    return { store, orphan };
  };

  it('looks past 500 records of live links to the file behind them', async () => {
    const ctx = setup();
    const { store, orphan } = liveThenOrphan(ctx);
    await ctx.service.sweep();
    expect(store.files.has(orphan)).toBe(false);
    expect(ctx.prisma.reportExportObject.rows.has(orphan)).toBe(false);
    // Only the orphan was deleted; every live link keeps its file.
    expect(ctx.storage.delete).toHaveBeenCalledTimes(1);
    expect(store.files.size).toBe(500);
  });

  it('carries on from where the last sweep stopped', async () => {
    const pages = ExportService.CLEANUP_PAGES;
    ExportService.CLEANUP_PAGES = 1;
    try {
      const ctx = setup();
      const { store, orphan } = liveThenOrphan(ctx);
      await ctx.service.sweep();
      expect(store.files.has(orphan)).toBe(true);
      await ctx.service.sweep();
      expect(store.files.has(orphan)).toBe(false);
      expect(store.files.size).toBe(500);
    } finally {
      ExportService.CLEANUP_PAGES = pages;
    }
  });

  it('records each file before its upload starts', async () => {
    const ctx = setup();
    ctx.prisma.reportExport.seed(generating());
    ctx.storage.put.mockImplementationOnce((key: string) => {
      // The record already exists while the upload runs.
      expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(true);
      return Promise.resolve();
    });
    await ctx.service.generate(EXPORT, false);
    expect(ctx.storage.put).toHaveBeenCalledTimes(1);
  });

  it('keeps a file recorded when its delete fails, and the sweep deletes it later', async () => {
    const ctx = setup();
    const store = withFiles(ctx);
    ctx.prisma.reportExport.seed(generating());
    // The upload succeeds, issuing the link fails, and so does the delete.
    // Reading the data and recording the file succeed; issuing the link fails.
    ctx.prisma.$transaction
      .mockImplementationOnce((cb: (tx: unknown) => unknown) => cb(ctx.prisma))
      .mockImplementationOnce((cb: (tx: unknown) => unknown) => cb(ctx.prisma))
      .mockRejectedValueOnce(new Error('db blip'));
    ctx.storage.delete.mockRejectedValueOnce(new Error('R2 down'));
    await expect(ctx.service.generate(EXPORT, false)).rejects.toThrow(
      'db blip',
    );
    const [key] = ctx.storage.put.mock.calls[0] as [string];
    expect(store.files.has(key)).toBe(true);
    expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(true);

    await ctx.service.sweep();
    expect(store.files.has(key)).toBe(false);
    // Kept until no late upload of it can land, then dropped.
    expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(true);
    await ctx.service.sweep(new Date(Date.now() + LATE));
    expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(false);
  });

  it('catches a stale upload that lands after the sweep deleted its file', async () => {
    const ctx = setup();
    const store = withFiles(ctx);
    ctx.prisma.reportExport.seed(generating());
    const paused = gate();
    ctx.storage.put.mockImplementationOnce(async (key: string) => {
      await paused.opened;
      store.files.add(key);
    });
    const stale = ctx.service.generate(EXPORT, false);
    while (!ctx.storage.put.mock.calls.length) await tick();
    // A newer attempt takes over and sends; the sweep deletes the stale key.
    await ctx.service.generate(EXPORT, false);
    await ctx.service.sweep();
    const [staleKey] = ctx.storage.put.mock.calls[0] as [string];
    const [currentKey] = ctx.storage.put.mock.calls[1] as [string];

    // The stale upload now lands, and its own clean-up fails.
    ctx.storage.delete.mockRejectedValueOnce(new Error('R2 down'));
    paused.open();
    await stale;
    expect(store.files.has(staleKey)).toBe(true);
    expect(ctx.prisma.reportExportObject.rows.has(staleKey)).toBe(true);

    await ctx.service.sweep(new Date(Date.now() + LATE));
    expect(store.files.has(staleKey)).toBe(false);
    expect(store.files.has(currentKey)).toBe(true);
    expect(ctx.prisma.reportExportObject.rows.has(staleKey)).toBe(false);
  });

  it('catches an upload that lands after the account and its exports are gone', async () => {
    const ctx = setup();
    const store = withFiles(ctx);
    ctx.prisma.reportExport.seed(generating());
    const paused = gate();
    ctx.storage.put.mockImplementationOnce(async (key: string) => {
      await paused.opened;
      store.files.add(key);
    });
    const attempt = ctx.service.generate(EXPORT, false);
    while (!ctx.storage.put.mock.calls.length) await tick();
    const [key] = ctx.storage.put.mock.calls[0] as [string];

    // Account deletion: purge, then the cascade drops the export row.
    await ctx.service.purgeUser(USER);
    ctx.prisma.reportExport.rows.clear();
    ctx.storage.delete.mockRejectedValueOnce(new Error('R2 down'));
    paused.open();
    await attempt;
    expect(store.files.has(key)).toBe(true);
    expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(true);

    await ctx.service.sweep(new Date(Date.now() + LATE));
    expect(store.files.has(key)).toBe(false);
    expect(ctx.prisma.reportExportObject.rows.has(key)).toBe(false);
  });

  it('never deletes the file an attempt is still uploading', async () => {
    const { service, prisma, storage } = setup();
    prisma.reportExport.seed(generating());
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(EXPORT, false);
    while (!storage.put.mock.calls.length) await tick();
    await service.sweep();
    expect(storage.delete).not.toHaveBeenCalled();
    paused.open();
    await attempt;
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.sent);
  });

  it('deletes every recorded file on account deletion, and fails loudly if it can’t', async () => {
    const { service, prisma, storage } = setup();
    const keys = [`exports/${EXPORT}/a.xlsx`, `exports/${EXPORT}/b.xlsx`];
    prisma.reportExport.seed({ status: S.sent, objectKey: keys[1] });
    for (const key of keys) {
      prisma.reportExportObject.rows.set(key, {
        key,
        exportId: EXPORT,
        userId: USER,
        createdAt: new Date(),
        lastDeletedAt: null,
      });
    }
    storage.delete.mockRejectedValueOnce(new Error('R2 down'));
    await expect(service.purgeUser(USER)).rejects.toThrow('R2 down');
    await service.purgeUser(USER);
    expect(storage.delete).toHaveBeenCalledWith(keys[0]);
    expect(storage.delete).toHaveBeenCalledWith(keys[1]);
    // The records stay for the sweep, which outlives the account.
    expect(prisma.reportExportObject.rows.size).toBe(2);
  });
});

describe('ExportService delivery after the link is issued', () => {
  /** Runs `change` right after the transaction that issues the link. */
  const afterIssue = (ctx: ReturnType<typeof setup>, change: () => unknown) => {
    ctx.prisma.$transaction.mockImplementation(
      async (cb: (tx: unknown) => unknown) => {
        const result = await cb(ctx.prisma);
        const row = ctx.prisma.reportExport.rows.get(EXPORT);
        if (row?.publishedAt && !row.changed) {
          row.changed = true;
          await change();
        }
        return result;
      },
    );
  };

  it('sends nothing when the email changes, deletion starts or the sweep fails it after issuing', async () => {
    const changes: ((ctx: ReturnType<typeof setup>) => unknown)[] = [
      (ctx) => {
        ctx.owner.email = 'new@example.com';
        ctx.owner.authVersion = 1;
      },
      (ctx) => (ctx.owner.deletedAt = new Date()),
      (ctx) => ctx.service.sweep(new Date(Date.now() + 31 * 60_000)),
    ];
    for (const change of changes) {
      const ctx = setup();
      ctx.prisma.reportExport.seed(generating());
      afterIssue(ctx, () => change(ctx));
      await ctx.service.generate(EXPORT, false);
      expect(ctx.email.sendReportExportReady).not.toHaveBeenCalled();
      const [key] = ctx.storage.put.mock.calls[0] as [string];
      expect(ctx.storage.delete).toHaveBeenCalledWith(key);
      expect(ctx.prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.failed);
    }
  });

  it('ends an issued link when the account changes, even if the email changes back', async () => {
    const { service, prisma, owner, storage } = setup();
    const expiresAt = new Date(Date.now() + 3_600_000);
    prisma.reportExport.seed({
      status: S.sent,
      objectKey: `exports/${EXPORT}/a.xlsx`,
      publishedAt: new Date(),
      recipientHash: recipientHash(SECRET, 'trader@example.com'),
      recipientAuthVersion: 0,
      expiresAt,
    });
    // trader@ → other@ → trader@: the address matches again, the revision doesn't.
    owner.authVersion = 2;
    expect(
      await service.download(signExportToken(SECRET, EXPORT, expiresAt)),
    ).toMatchObject({ kind: 'page', page: 'expired' });
    expect(storage.signedDownloadUrl).not.toHaveBeenCalled();
  });

  it('sends problem emails to the account address as it is when they go', async () => {
    const { service, prisma, owner, email } = setup(config({ maxRows: 1 }));
    prisma.reportExport.seed(generating());
    prisma.trade.findMany.mockImplementation(async () => {
      owner.email = 'changed@example.com';
      return [trade(), trade()];
    });
    await service.generate(EXPORT, false);
    expect(email.sendReportExportProblem).toHaveBeenCalledWith(
      'changed@example.com',
      expect.objectContaining({ reason: 'too_large' }),
    );
  });
});

describe('ExportService sweep', () => {
  it('leaves an export alone if the worker published it after the sweep looked', async () => {
    const { service, prisma, email } = setup();
    prisma.reportExport.seed({
      status: S.generating,
      leaseToken: 'lease',
      claimedAt: new Date(Date.now() - 40 * 60_000),
    });
    const findMany = prisma.reportExport.findMany.getMockImplementation()!;
    let calls = 0;
    prisma.reportExport.findMany.mockImplementation(async (args) => {
      const out = await findMany(args);
      // Right after the sweep reads stuck exports, the worker publishes.
      if (++calls === 2) {
        prisma.reportExport.rows.get(EXPORT)!.publishedAt = new Date();
      }
      return out;
    });
    await service.sweep();
    expect(prisma.reportExport.rows.get(EXPORT)?.status).toBe(S.generating);
    expect(email.sendReportExportProblem).not.toHaveBeenCalled();
  });
});

describe('ExportService link lifetime', () => {
  const KEY_A = `exports/${EXPORT}/a.xlsx`;
  const seedIssued = (
    prisma: ReturnType<typeof setup>['prisma'],
    expiresAt: Date,
  ) =>
    prisma.reportExport.seed({
      status: S.sent,
      objectKey: KEY_A,
      publishedAt: new Date(),
      recipientHash: recipientHash(SECRET, 'trader@example.com'),
      recipientAuthVersion: 0,
      expiresAt,
    });

  it('never mints a storage URL that outlives the link', async () => {
    const { service, prisma, storage } = setup();
    const expiresAt = new Date(Date.now() + 15_500);
    seedIssued(prisma, expiresAt);
    await service.download(signExportToken(SECRET, EXPORT, expiresAt));
    const ttl = storage.signedDownloadUrl.mock.calls[0][2] as number;
    // Never longer than what is left of the link (allowing a slow test run).
    expect(ttl).toBeLessThanOrEqual(15);
    expect(ttl).toBeGreaterThanOrEqual(10);
  });

  it('treats a link with under a second left as expired', async () => {
    const { service, prisma, storage } = setup();
    const expiresAt = new Date(Date.now() + 400);
    seedIssued(prisma, expiresAt);
    expect(
      await service.download(signExportToken(SECRET, EXPORT, expiresAt)),
    ).toMatchObject({ kind: 'page', page: 'expired' });
    expect(storage.signedDownloadUrl).not.toHaveBeenCalled();
  });
});
