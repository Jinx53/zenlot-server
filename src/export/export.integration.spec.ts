import { PrismaPg } from '@prisma/adapter-pg';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import type { EmailService } from '../email/email.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ExportConfig } from './export.config';
import { EXPORT_STATUS as S } from './export.constants';
import { BLANK_TEXT_PATTERN, isBlank } from './export-source';
import { ExportService } from './export.service';
import { signExportToken } from './export-token';
import { Workbook } from 'exceljs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalExportStorage,
  type ExportStorage,
} from './storage/export-storage';

const dbUrl = process.env.EXPORT_TEST_DB_URL ?? '';
// Only ever against an explicitly disposable local database.
const integration =
  process.env.EXPORT_INTEGRATION === '1' &&
  /^postgresql:\/\/scrum101:[^@]+@127\.0\.0\.1:\d+\/scrum101$/.test(dbUrl)
    ? describe
    : describe.skip;

const SECRET = 's'.repeat(40);

const config = (overrides: Partial<ExportConfig> = {}): ExportConfig => ({
  enabled: true,
  maxRows: 1_000,
  maxBytes: 5 * 1024 * 1024,
  maxTextChars: 1_000_000,
  maxRangeDays: 400,
  requestsPerHour: 100,
  maxQueued: 5,
  linkSecret: SECRET,
  publicBaseUrl: 'https://api.zenlot.net',
  downloadUrlTtlSeconds: 300,
  ...overrides,
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const until = async (check: () => boolean) => {
  while (!check()) await new Promise((r) => setTimeout(r, 5));
};

integration('Report export against PostgreSQL (SCRUM-101)', () => {
  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: dbUrl || 'postgresql://invalid@127.0.0.1:1/invalid',
      max: 20,
    }),
  });
  const users: string[] = [];

  const makeUser = async () => {
    const row = await db.user.create({
      data: {
        email: `scrum101-${randomUUID()}@example.invalid`,
        password: 'synthetic-only',
        fname: 'Synthetic',
        lname: 'Export QA',
        language: 'en',
        emailVerified: true,
        timezone: 'UTC',
        accountCurrency: 'USD',
        role: 'trader',
        tags: [],
        rules: {},
      },
    });
    users.push(row.id);
    return row;
  };

  const build = (cfg = config(), real?: ExportStorage) => {
    const storage = {
      put: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      signedDownloadUrl: jest
        .fn()
        .mockResolvedValue('https://r2.example/signed'),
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
      db as unknown as PrismaService,
      real ?? (storage as unknown as ExportStorage),
      email as unknown as EmailService,
      queue as unknown as Queue,
      cfg,
    );
    return { service, storage, email, queue };
  };

  const today = new Date().toISOString().slice(0, 10);
  const dto = {
    reports: ['trade_history' as const],
    from: today,
    to: today,
  };

  const queuedExport = async (userId: string) =>
    db.reportExport.create({
      data: {
        userId,
        reports: ['trade_history'],
        fromDate: today,
        toDate: today,
        timeZone: 'UTC',
        language: 'en',
        status: S.queued,
      },
    });

  afterEach(async () => {
    await db.reportExport.deleteMany({ where: { userId: { in: users } } });
  });

  afterAll(async () => {
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.reportExportObject.deleteMany({
      where: { userId: { in: users } },
    });
    await db.$disconnect();
  });

  it('never admits more than the global cap under simultaneous requests', async () => {
    const people = await Promise.all(Array.from({ length: 25 }, makeUser));
    const { service } = build(config({ maxQueued: 5 }));
    const results = await Promise.allSettled(
      people.map((u) => service.request(u.id, dto)),
    );
    const admitted = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r) =>
        r.status === 'rejected' &&
        (r.reason as { response?: { code?: string } }).response?.code ===
          'export_capacity',
    );
    expect(admitted).toHaveLength(5);
    expect(refused).toHaveLength(20);
    expect(
      await db.reportExport.count({
        where: { userId: { in: users }, status: S.queued },
      }),
    ).toBe(5);
  });

  it('lets only the newest of two overlapping attempts publish or send', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const { service, storage, email } = build();
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);

    const stale = service.generate(row.id, false);
    await until(() => storage.put.mock.calls.length > 0);
    await service.generate(row.id, false);
    paused.open();
    await stale;

    const [staleKey] = storage.put.mock.calls[0] as [string];
    const [currentKey] = storage.put.mock.calls[1] as [string];
    expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith(staleKey);
    expect(storage.delete).not.toHaveBeenCalledWith(currentKey);
    expect(
      await db.reportExport.findUnique({ where: { id: row.id } }),
    ).toMatchObject({
      status: S.sent,
      objectKey: currentKey,
      attempts: 2,
    });
  });

  it('keeps a sweep failure final when the attempt it failed resumes', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const { service, storage, email } = build();
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(row.id, false);
    await until(() => storage.put.mock.calls.length > 0);
    await service.sweep(new Date(Date.now() + 31 * 60_000));
    paused.open();
    await attempt;
    expect(email.sendReportExportReady).not.toHaveBeenCalled();
    expect(
      (await db.reportExport.findUnique({ where: { id: row.id } }))?.status,
    ).toBe(S.failed);
  });

  it('waits for an email change in progress and sends to the new address', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const { service, storage, email } = build();
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(row.id, false);
    await until(() => storage.put.mock.calls.length > 0);

    // The account's email changes in a transaction that is still open when
    // the worker tries to issue the link.
    const changed = gate();
    const commit = gate();
    const change = db.$transaction(
      async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: { email: `new-${user.email}` },
        });
        changed.open();
        await commit.opened;
      },
      { timeout: 20_000 },
    );
    await changed.opened;
    paused.open();
    // The worker is now blocked on the account row; nothing is sent yet.
    await new Promise((r) => setTimeout(r, 300));
    expect(email.sendReportExportReady).not.toHaveBeenCalled();
    commit.open();
    await change;
    await attempt;

    expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
    expect(email.sendReportExportReady.mock.calls[0][0]).toBe(
      `new-${user.email}`,
    );
  });

  it('sends nothing when deletion is scheduled while the file is built', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const { service, storage, email } = build();
    const paused = gate();
    storage.put.mockImplementationOnce(() => paused.opened);
    const attempt = service.generate(row.id, false);
    await until(() => storage.put.mock.calls.length > 0);
    await db.user.update({
      where: { id: user.id },
      data: { deletedAt: new Date() },
    });
    paused.open();
    await attempt;
    expect(email.sendReportExportReady).not.toHaveBeenCalled();
    expect(
      await db.reportExport.findUnique({ where: { id: row.id } }),
    ).toMatchObject({
      status: S.failed,
      errorCode: 'export_not_allowed',
      publishedAt: null,
    });
  });

  it('builds, stores and serves a real file end to end with local storage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'export-e2e-'));
    try {
      const user = await makeUser();
      const row = await queuedExport(user.id);
      const { service, email } = build(config(), new LocalExportStorage(dir));
      await service.generate(row.id, false);
      expect(email.sendReportExportReady).toHaveBeenCalledTimes(1);
      const sent = await db.reportExport.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect(sent.status).toBe(S.sent);
      const out = await service.download(
        signExportToken(SECRET, row.id, sent.expiresAt!),
      );
      expect(out.kind).toBe('file');
      const wb = new Workbook();
      await wb.xlsx.load(
        (out as { bytes: Buffer }).bytes as unknown as ArrayBuffer,
      );
      expect(wb.worksheets.map((w) => w.name)).toEqual(['Trade history']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a file recorded past account deletion, so a late upload is still deleted', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const files = new Set<string>();
    const { service, storage } = build();
    storage.delete.mockImplementation((key: string) => {
      files.delete(key);
      return Promise.resolve();
    });
    const paused = gate();
    storage.put.mockImplementationOnce(async (key: string) => {
      await paused.opened;
      files.add(key);
    });
    const attempt = service.generate(row.id, false);
    await until(() => storage.put.mock.calls.length > 0);
    const [key] = storage.put.mock.calls[0] as [string];

    // Account deletion: purge, then the real cascade.
    await service.purgeUser(user.id);
    await db.user.delete({ where: { id: user.id } });
    storage.delete.mockRejectedValueOnce(new Error('R2 down'));
    paused.open();
    await attempt;
    expect(files.has(key)).toBe(true);
    expect(
      await db.reportExportObject.findUnique({ where: { key } }),
    ).not.toBeNull();

    await service.sweep(new Date(Date.now() + 31 * 60_000));
    expect(files.has(key)).toBe(false);
    expect(
      await db.reportExportObject.findUnique({ where: { key } }),
    ).toBeNull();
  });

  it('refuses on the text the database measures, before reading any of it', async () => {
    const user = await makeUser();
    await db.journal.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        title: 'Big note',
        tags: [],
        plainText: 'x'.repeat(5_000),
      },
    });
    const row = await db.reportExport.create({
      data: {
        userId: user.id,
        reports: ['journal'],
        fromDate: today,
        toDate: today,
        timeZone: 'UTC',
        language: 'en',
        status: S.queued,
      },
    });
    const { service, storage, email } = build(config({ maxTextChars: 1_000 }));
    const reads = jest.spyOn(db.journal, 'findMany');
    await service.generate(row.id, false);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(storage.put).not.toHaveBeenCalled();
    expect(
      await db.reportExport.findUnique({ where: { id: row.id } }),
    ).toMatchObject({
      status: S.tooLarge,
      tooLargeReason: 'text',
      tooLargeLimit: 1_000,
    });
    expect(email.sendReportExportProblem).toHaveBeenCalled();
  });

  const textExport = (userId: string) =>
    db.reportExport.create({
      data: {
        userId,
        reports: ['journal'],
        fromDate: today,
        toDate: today,
        timeZone: 'UTC',
        language: 'en',
        status: S.queued,
      },
    });
  /** A rich editor state holding `text`. */
  const richState = (text: string) =>
    JSON.stringify({
      root: {
        children: [{ type: 'paragraph', children: [{ type: 'text', text }] }],
      },
    });
  /** A rich editor state of about `bytes` bytes, holding very little text. */
  const bigState = (bytes: number) =>
    JSON.stringify({
      root: {
        children: [
          { type: 'paragraph', children: [{ type: 'text', text: 'hi' }] },
        ],
        padding: 'x'.repeat(bytes),
      },
    });

  it('treats a whitespace-only note as blank, as the loader does, and refuses its large state unread', async () => {
    const user = await makeUser();
    await db.journal.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        title: 'T',
        tags: [],
        plainText: '\t\n\u00a0\u3000',
        editorState: bigState(50_000),
      },
    });
    const row = await textExport(user.id);
    // 100 characters of text allows 400 bytes of rich state.
    const { service, storage } = build(config({ maxTextChars: 100 }));
    const reads = jest.spyOn(db.journal, 'findMany');
    await service.generate(row.id, false);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(storage.put).not.toHaveBeenCalled();
    expect(
      await db.reportExport.findUnique({ where: { id: row.id } }),
    ).toMatchObject({
      status: S.tooLarge,
      tooLargeReason: 'text',
      // The rich state's byte limit.
      tooLargeLimit: 400,
    });
  });

  /**
   * Runs `write` from another connection, once, right after the export's own
   * read query whose SQL contains `after`, inside its snapshot.
   */
  const writeDuring = (after: string, write: () => Promise<unknown>) => {
    const real = db.$transaction.bind(db) as (
      ...a: unknown[]
    ) => Promise<unknown>;
    let done = false;
    return jest.spyOn(db, '$transaction').mockImplementationOnce(((
      fn: (tx: unknown) => Promise<unknown>,
      opts: unknown,
    ) =>
      real(
        (tx: Record<string, unknown>) =>
          fn(
            new Proxy(tx, {
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver) as unknown;
                if (prop !== '$queryRaw' || typeof value !== 'function')
                  return value;
                return async (...args: unknown[]) => {
                  const rows = await (
                    value as (...a: unknown[]) => Promise<unknown>
                  ).apply(target, args);
                  const sql = args[0] as { strings?: string[] } | string[];
                  const text = Array.isArray(sql)
                    ? sql.join('')
                    : String(sql?.strings?.join('') ?? '');
                  if (!done && text.includes(after)) {
                    done = true;
                    await write();
                  }
                  return rows;
                };
              },
            }),
          ),
        opts,
      )) as never);
  };

  /** The text of every cell of the stored workbook. */
  const storedText = async (put: jest.Mock) => {
    const wb = new Workbook();
    await wb.xlsx.load(put.mock.calls[0][1] as ArrayBuffer);
    const values: string[] = [];
    wb.eachSheet((sheet) =>
      sheet.eachRow((row) =>
        row.eachCell((cell) => values.push(String(cell.text ?? ''))),
      ),
    );
    return values;
  };

  it('reads a rich state as it was when sized, even if it grows before it is read', async () => {
    const user = await makeUser();
    const note = await db.journal.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        title: 'T',
        tags: [],
        plainText: '',
        editorState: richState('Small note'),
      },
    });
    const row = await textExport(user.id);
    // 100 characters allows 400 bytes of rich state: enough for the small one.
    const { service, storage } = build(config({ maxTextChars: 100 }));
    // Right after the batch is sized, another connection saves a 50 KB state.
    const spy = writeDuring('SUM(octet_length(', () =>
      db.journal.update({
        where: { id: note.id },
        data: { editorState: bigState(50_000) },
      }),
    );
    await service.generate(row.id, false);
    spy.mockRestore();
    expect(
      (await db.journal.findUniqueOrThrow({ where: { id: note.id } }))
        .editorState!.length,
    ).toBeGreaterThan(50_000);
    expect(
      (await db.reportExport.findUniqueOrThrow({ where: { id: row.id } }))
        .status,
    ).toBe(S.sent);
    // The file holds the state that was sized, not the one saved meanwhile.
    const text = await storedText(storage.put);
    expect(text).toContain('Small note');
    expect(text.join('').length).toBeLessThan(5_000);
  });

  it('reads plain text as it was when measured, even if it grows during the export', async () => {
    const user = await makeUser();
    const note = await db.journal.create({
      data: {
        userId: user.id,
        symbol: 'EURUSD',
        title: 'T',
        tags: [],
        plainText: 'hello',
      },
    });
    const row = await textExport(user.id);
    const { service, storage } = build(config({ maxTextChars: 1_000 }));
    // Right after the first measure, the note grows to 50,000 characters.
    const spy = writeDuring('length("plainText")', () =>
      db.journal.update({
        where: { id: note.id },
        data: { plainText: 'y'.repeat(50_000) },
      }),
    );
    await service.generate(row.id, false);
    spy.mockRestore();
    expect(
      (await db.reportExport.findUniqueOrThrow({ where: { id: row.id } }))
        .status,
    ).toBe(S.sent);
    const text = await storedText(storage.put);
    expect(text).toContain('hello');
    expect(text.some((t) => t.includes('yyyy'))).toBe(false);
  });

  it('agrees with JavaScript on which text is blank', async () => {
    const samples = [
      '',
      ' ',
      '\t',
      '\n',
      '\v',
      '\f',
      '\r',
      '\u00a0',
      '\u1680',
      '\u2000',
      '\u200a',
      '\u2028',
      '\u2029',
      '\u202f',
      '\u205f',
      '\u3000',
      '\ufeff',
      '\t \n\u3000',
      'a',
      ' a ',
      '\u200b',
      '\u0085',
      '\u180e',
      '-',
    ];
    for (const text of samples) {
      const [r] = await db.$queryRaw<{ blank: boolean }[]>`
        SELECT ${text} ~ ${BLANK_TEXT_PATTERN} AS blank`;
      expect({ text, blank: r.blank }).toEqual({ text, blank: !text.trim() });
      expect(isBlank(text)).toBe(!text.trim());
    }
  });

  it('revokes an issued link once the account email changes', async () => {
    const user = await makeUser();
    const row = await queuedExport(user.id);
    const { service, storage } = build();
    await service.generate(row.id, false);
    const sent = await db.reportExport.findUniqueOrThrow({
      where: { id: row.id },
    });
    const token = signExportToken(SECRET, row.id, sent.expiresAt!);
    expect(await service.download(token)).toMatchObject({ kind: 'redirect' });

    await db.user.update({
      where: { id: user.id },
      data: { email: `changed-${user.email}` },
    });
    expect(await service.download(token)).toMatchObject({
      kind: 'page',
      page: 'expired',
    });
    expect(storage.delete).toHaveBeenCalledWith(sent.objectKey);
    expect(
      (await db.reportExport.findUnique({ where: { id: row.id } }))?.status,
    ).toBe(S.expired);
  });
});
