import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as bcrypt from 'bcryptjs';
import type { Queue } from 'bullmq';
import { AttachmentsService } from './attachments.service';
import type { PrismaService } from '../prisma/prisma.service';
import { prepareTradeDeletion } from './keep-trade-note';
import { TRADE_JOURNAL_COUNT } from './attachment-projections';
import { AttachmentCleanupProcessor } from './attachment-cleanup.processor';
import {
  S3AttachmentStorage,
  MAX_ATTACHMENT_BYTES,
} from './attachment-storage';
import type { AttachmentStorage } from './attachment-storage';

const dbUrl = process.env.ATTACHMENT_TEST_DB_URL ?? '';
const apiPort = Number(process.env.ATTACHMENT_TEST_API_PORT);
const storagePort = Number(process.env.ATTACHMENT_TEST_STORAGE_PORT);
const strictSignatures = process.env.ATTACHMENT_STRICT_SIGNATURE === '1';
// Explicit route + loopback DB + fixed disposable bucket, no fallback to any
// application environment variable. Cannot target an existing deployment.
const integration =
  process.env.ATTACHMENT_INTEGRATION === '1' &&
  /^postgresql:\/\/scrum86:[^@]+@127\.0\.0\.1:\d+\/scrum86$/.test(dbUrl) &&
  apiPort > 1024 &&
  apiPort <= 65535 &&
  storagePort > 1024 &&
  storagePort <= 65535
    ? describe
    : describe.skip;

type Reply = {
  code?: string;
  id?: string;
  accessToken?: string;
  uploadUrl?: string;
  url?: string;
  uploadHeaders?: Record<string, string>;
  status?: string;
  keptJournalId?: string;
  attachmentCount?: number;
  hasJournal?: boolean;
  tradeId?: string;
};

integration(
  'SCRUM-86 authenticated HTTP + real PostgreSQL and S3-compatible HTTP storage',
  () => {
    jest.setTimeout(60_000);
    let prisma: PrismaClient;
    let owner: string;
    let other: string;
    let ownerToken: string;
    let otherToken: string;
    let storage: S3AttachmentStorage;
    let storageClient: S3Client;
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    const pdf = Buffer.from('%PDF-1.7\n%%EOF');
    const port = () => `http://127.0.0.1:${apiPort}`;
    const call = async (
      method: string,
      path: string,
      token = ownerToken,
      body?: unknown,
    ) => {
      const response = await fetch(port() + path, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { accesstoken: token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = (await response.json()) as Reply;
      return { status: response.status, json };
    };
    const createAccount = async () => {
      const email = `scrum86-test-${randomUUID()}@example.invalid`;
      const password = 'Scrum86Local!123';
      const user = await prisma.user.create({
        data: {
          email,
          password: await bcrypt.hash(password, 10),
          fname: 'Disposable',
          lname: 'API test',
          tags: [],
          role: 'trader',
          language: 'en',
          accountCurrency: 'USD',
          emailVerified: true,
          rules: { forex: { take_profit: [], stop_loss: [] } },
        },
      });
      const login = await call('POST', '/auth/signin', '', { email, password });
      expect(login.status).toBeLessThan(300);
      return { id: user.id, token: login.json.accessToken! };
    };
    const journal = (userId = owner) =>
      prisma.journal.create({
        data: { userId, symbol: 'EURUSD', tags: [], plainText: 'Journal' },
      });
    const trade = (plainText: string | null = null) =>
      prisma.trade.create({
        data: {
          userId: owner,
          symbol: 'EURUSD',
          plainText,
          tags: ['plan'],
          entry: 1.1,
          lot: 0.02,
          pips: 20,
          execution: 'buy',
          accountCurrency: 'USD',
          exchangeRate: 1,
          rr: 2,
          risk: 1,
          reward: 2,
          status: 'closed',
          stopLoss: { value: 1.098, pips: 20 },
          takeProfit: { value: 1.104, pips: 40 },
        },
      });
    const start = (
      bytes: Buffer,
      mime: string,
      id: string = randomUUID(),
      token = ownerToken,
      name = 'file.test',
    ) =>
      call('POST', '/attachments/upload-url', token, {
        id,
        filename: name,
        contentType: mime,
        byteSize: bytes.length,
      });
    const put = async (upload: Reply, bytes: Buffer) => {
      const result = await fetch(upload.uploadUrl!, {
        method: 'PUT',
        headers: upload.uploadHeaders,
        body: Uint8Array.from(bytes),
      });
      expect(result.ok).toBe(true);
    };
    const complete = (
      id: string,
      target: { tradeId?: string; journalId?: string },
      token = ownerToken,
    ) => call('POST', `/attachments/${id}/complete`, token, target);
    async function attach(
      data: Buffer,
      mime: string,
      target: { tradeId?: string; journalId?: string },
    ) {
      const signed = await start(data, mime);
      expect(signed.status).toBe(201);
      await put(signed.json, data);
      const finished = await complete(signed.json.id!, target);
      expect(finished.status).toBe(201);
      return { id: signed.json.id!, signed: signed.json };
    }
    beforeAll(async () => {
      prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: dbUrl }),
      });
      const a = await createAccount(),
        b = await createAccount();
      owner = a.id;
      ownerToken = a.token;
      other = b.id;
      otherToken = b.token;
      const endpoint = `http://127.0.0.1:${storagePort}`;
      storage = new S3AttachmentStorage(
        new ConfigService({
          STORAGE_PROVIDER: 's3',
          STORAGE_BUCKET: 'scrum86-private',
          STORAGE_REGION: 'us-east-1',
          STORAGE_ENDPOINT: endpoint,
          STORAGE_ACCESS_KEY_ID: 'S3RVER',
          STORAGE_SECRET_ACCESS_KEY: 'S3RVER',
        }),
      );
      storageClient = new S3Client({
        endpoint,
        forcePathStyle: true,
        region: 'us-east-1',
        credentials: { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' },
        requestChecksumCalculation: 'WHEN_REQUIRED',
      });
    });
    afterAll(async () => {
      await prisma?.user.deleteMany({
        where: { id: { in: [owner, other].filter(Boolean) } },
      });
      await prisma?.$disconnect();
      storageClient?.destroy();
    });

    it('enforces authenticated ownership, stable attempts, immutable ready copy, signed access', async () => {
      const entry = await journal();
      const foreign = await journal(other);
      expect(
        (await call('GET', `/attachments?journalId=${entry.id}`, '')).status,
      ).toBe(401);
      const id = randomUUID();
      const begin = await start(png, 'image/png', id);
      expect(begin.status).toBe(201);
      expect((await start(png, 'image/png', id, otherToken)).status).toBe(404);
      await put(begin.json, png);
      expect((await complete(id, { journalId: foreign.id })).status).toBe(404);
      expect(
        (await complete(id, { journalId: entry.id }, otherToken)).status,
      ).toBe(404);
      expect((await complete(id, { journalId: entry.id })).status).toBe(201);
      expect((await complete(id, { journalId: entry.id })).status).toBe(201);
      expect((await start(png, 'image/png', id)).json.status).toBe('ready');
      expect(await prisma.journalAttachment.count({ where: { id } })).toBe(1);
      // A still-valid staging PUT may overwrite temporary bytes but cannot touch ready bytes.
      await put(begin.json, Buffer.alloc(png.length, 0));
      expect(
        (await call('GET', `/attachments/${id}/download`, otherToken)).status,
      ).toBe(404);
      expect(
        (await call('DELETE', `/attachments/${id}`, otherToken)).status,
      ).toBe(404);
      expect(
        (await call('GET', `/attachments?journalId=${entry.id}`, otherToken))
          .status,
      ).toBe(404);
      const signed = await call('GET', `/attachments/${id}/download`);
      const downloaded = await fetch(signed.json.url!);
      expect(
        new URL(signed.json.url!).searchParams.has(
          'response-content-disposition',
        ),
      ).toBe(false);
      expect(downloaded.headers.get('cache-control')).toContain('no-store');
      expect(downloaded.headers.get('content-disposition')).toContain(
        "filename*=UTF-8''file.test",
      );
      expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(png);
      const row = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id },
      });
      const expired = await getSignedUrl(
        storageClient,
        new GetObjectCommand({ Bucket: 'scrum86-private', Key: row.objectKey }),
        {
          expiresIn: 900,
          signingDate: new Date(Date.now() - 16 * 60 * 1000),
        },
      );
      expect((await fetch(expired)).ok).toBe(false);
      expect((await call('GET', `/attachments/${id}/download`)).status).toBe(
        200,
      );
    });

    it('checks declared and actual size, file signatures, and ten-file cap under concurrent finalizes', async () => {
      const entry = await journal();
      const tooLarge = await call(
        'POST',
        '/attachments/upload-url',
        ownerToken,
        {
          id: randomUUID(),
          filename: 'large.pdf',
          contentType: 'application/pdf',
          byteSize: MAX_ATTACHMENT_BYTES + 1,
        },
      );
      expect(tooLarge.json.code).toBe('ATTACHMENT_TOO_LARGE');
      const invalid = await start(pdf, 'image/png');
      await put(invalid.json, pdf);
      expect(
        (await complete(invalid.json.id!, { journalId: entry.id })).json.code,
      ).toBe('ATTACHMENT_INVALID_FILE');
      const bad = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: invalid.json.id! },
      });
      expect(await storage.head(bad.uploadKey)).toBeNull();
      expect(await storage.head(bad.objectKey)).toBeNull();
      const oversized = await start(pdf, 'application/pdf');
      const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
      pdf.copy(big);
      if (strictSignatures) {
        expect(
          new URL(oversized.json.uploadUrl!).searchParams
            .get('X-Amz-SignedHeaders')
            ?.split(';'),
        ).toContain('content-length');
        for (const payload of [Buffer.alloc(pdf.length - 1), big]) {
          expect(
            (
              await fetch(oversized.json.uploadUrl!, {
                method: 'PUT',
                headers: oversized.json.uploadHeaders,
                body: Uint8Array.from(payload),
              })
            ).status,
          ).toBe(403);
        }
        const row = await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: oversized.json.id! },
        });
        expect(await storage.head(row.uploadKey)).toBeNull();
        // Defense in depth against malformed objects from an unexpected
        // source: inject oversize bytes with privileged local storage access.
        await storageClient.send(
          new PutObjectCommand({
            Bucket: 'scrum86-private',
            Key: row.uploadKey,
            Body: big,
            ContentType: 'application/pdf',
          }),
        );
      } else {
        // S3rver does not implement cryptographic SigV4 checks; its acceptance
        // is useful only for demonstrating the server post-upload size guard.
        await put(oversized.json, big);
      }
      expect(
        (await complete(oversized.json.id!, { journalId: entry.id })).json.code,
      ).toBe('ATTACHMENT_TOO_LARGE');
      const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
      pdf.copy(exact);
      await attach(exact, 'application/pdf', { journalId: entry.id });
      for (let i = 0; i < 8; i++)
        await attach(png, 'image/png', { journalId: entry.id });
      const attempt1 = await start(png, 'image/png'),
        attempt2 = await start(png, 'image/png');
      await Promise.all([put(attempt1.json, png), put(attempt2.json, png)]);
      const results = await Promise.all([
        complete(attempt1.json.id!, { journalId: entry.id }),
        complete(attempt2.json.id!, { journalId: entry.id }),
      ]);
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      const refused = results.findIndex(
        (r) => r.json.code === 'ATTACHMENT_LIMIT',
      );
      expect(refused).toBeGreaterThanOrEqual(0);
      const rejected = refused === 0 ? attempt1 : attempt2;
      const accepted = refused === 0 ? attempt2 : attempt1;
      expect(
        await prisma.journalAttachment.count({
          where: { journalId: entry.id, status: 'ready' },
        }),
      ).toBe(10);
      expect(
        (await start(png, 'image/png', rejected.json.id)).json.status,
      ).toBe('uploaded');
      await call('DELETE', `/attachments/${accepted.json.id!}`);
      expect(
        (await complete(rejected.json.id!, { journalId: entry.id })).status,
      ).toBe(201);
      expect(
        await prisma.journalAttachment.count({
          where: { journalId: entry.id, status: 'ready' },
        }),
      ).toBe(10);
    });

    it('trade projection, legacy refusal, same-key Keep note, linked entries and retry', async () => {
      const t = await trade();
      const linked = await prisma.journal.create({
        data: {
          userId: owner,
          tradeId: t.id,
          symbol: 'EURUSD',
          tags: ['linked'],
          plainText: 'Linked note',
        },
      });
      const file = await attach(png, 'image/png', { tradeId: t.id });
      const prior = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: file.id },
      });
      const listing = await call('GET', '/journal');
      expect(
        (listing.json as unknown as Reply[]).filter((r) => r.id === t.id),
      ).toEqual([
        expect.objectContaining({ tradeId: t.id, attachmentCount: 1 }),
      ]);
      expect((await call('GET', `/trade/${t.id}`)).json).toMatchObject({
        attachmentCount: 1,
        hasJournal: true,
      });
      expect((await call('DELETE', `/trade/${t.id}`)).json.code).toBe(
        'TRADE_DELETE_UPDATE_REQUIRED',
      );
      expect(
        (
          await call(
            'DELETE',
            `/trade/${t.id}?journalDisposition=delete_everything&expectedHasJournal=false`,
          )
        ).json.code,
      ).toBe('TRADE_DELETE_JOURNAL_CHANGED');
      expect(
        await prisma.trade.findUnique({ where: { id: t.id } }),
      ).not.toBeNull();
      const keep = await call(
        'DELETE',
        `/trade/${t.id}?journalDisposition=keep_note`,
      );
      expect(keep.status).toBe(200);
      const kept = await prisma.journal.findUniqueOrThrow({
        where: { id: keep.json.keptJournalId! },
      });
      expect(kept).toMatchObject({
        tradeId: null,
        tags: ['plan'],
        plainText: '',
      });
      const moved = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: file.id },
      });
      expect(moved).toMatchObject({
        tradeId: null,
        journalId: kept.id,
        objectKey: prior.objectKey,
      });
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: prior.objectKey },
        }),
      ).toBeNull();
      expect(
        (await prisma.journal.findUniqueOrThrow({ where: { id: linked.id } }))
          .tradeId,
      ).toBeNull();
      expect(
        (await call('DELETE', `/trade/${t.id}?journalDisposition=keep_note`))
          .json.keptJournalId,
      ).toBe(kept.id);
      expect(
        (await call('GET', `/attachments/${file.id}/download`)).status,
      ).toBe(200);
      const noteOnly = await trade('Legacy note');
      expect((await call('DELETE', `/trade/${noteOnly.id}`)).status).toBe(200);
      const linkedOnly = await trade();
      await prisma.journal.create({
        data: {
          userId: owner,
          tradeId: linkedOnly.id,
          symbol: 'EURUSD',
          tags: [],
          plainText: 'Linked only',
        },
      });
      const count = await prisma.journal.count({ where: { userId: owner } });
      expect(
        (
          await call(
            'DELETE',
            `/trade/${linkedOnly.id}?journalDisposition=keep_note`,
          )
        ).json.keptJournalId,
      ).toBeUndefined();
      expect(await prisma.journal.count({ where: { userId: owner } })).toBe(
        count,
      );
    });

    it('cleanup preserves retained objects, retries deletions, handles expiry and account cascade', async () => {
      const t = await trade('Note');
      const keepFile = await attach(png, 'image/png', { tradeId: t.id });
      const kept = await call(
        'DELETE',
        `/trade/${t.id}?journalDisposition=keep_note`,
      );
      expect(kept.status).toBe(200);
      const keepKey = (
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: keepFile.id },
        })
      ).objectKey;
      const entry = await journal();
      const removeFile = await attach(pdf, 'application/pdf', {
        journalId: entry.id,
      });
      const removeKey = (
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: removeFile.id },
        })
      ).objectKey;
      expect((await call('DELETE', `/journal/${entry.id}`)).status).toBe(200);
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: removeKey },
        }),
      ).not.toBeNull();
      expect(await storage.head(removeKey)).not.toBeNull();
      let injected = false;
      const failing = {
        delete: async (key: string) => {
          if (key === removeKey && !injected) {
            injected = true;
            throw new Error('synthetic fault');
          }
          await storage.delete(key);
        },
      } satisfies Partial<AttachmentStorage> as AttachmentStorage;
      const cleanup = new AttachmentCleanupProcessor(
        prisma,
        {} as Queue,
        failing,
      );
      await cleanup.process({ name: 'delete-objects' });
      expect(
        (
          await prisma.attachmentDeletion.findUniqueOrThrow({
            where: { objectKey: removeKey },
          })
        ).attempts,
      ).toBe(1);
      expect(
        await prisma.journal.findUnique({ where: { id: entry.id } }),
      ).toBeNull();
      await prisma.attachmentDeletion.update({
        where: { objectKey: removeKey },
        data: { notBefore: new Date(0) },
      });
      await cleanup.process({ name: 'delete-objects' });
      expect(await storage.head(removeKey)).toBeNull();
      expect(await storage.head(keepKey)).not.toBeNull();
      const abandoned = await start(png, 'image/png');
      await put(abandoned.json, png);
      const pending = await prisma.journalAttachment.update({
        where: { id: abandoned.json.id! },
        data: {
          createdAt: new Date(Date.now() - 25 * 3600_000),
          uploadExpiresAt: new Date(Date.now() - 3600_000),
        },
      });
      expect((await start(png, 'image/png', pending.id)).json.code).toBe(
        'ATTACHMENT_UPLOAD_EXPIRED',
      );
      await cleanup.process({ name: 'expire-pending' });
      expect(
        await prisma.journalAttachment.findUnique({
          where: { id: pending.id },
        }),
      ).toBeNull();
      await cleanup.process({ name: 'delete-objects' });
      expect(await storage.head(pending.uploadKey)).toBeNull();
      expect(await storage.head(keepKey)).not.toBeNull();
      const doomed = await journal(other);
      const upload = await start(png, 'image/png', randomUUID(), otherToken);
      await put(upload.json, png);
      expect(
        (await complete(upload.json.id!, { journalId: doomed.id }, otherToken))
          .status,
      ).toBe(201);
      const doomedKey = (
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: upload.json.id! },
        })
      ).objectKey;
      await prisma.user.delete({ where: { id: other } });
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: doomedKey },
        }),
      ).not.toBeNull();
      await cleanup.process({ name: 'delete-objects' });
      expect(await storage.head(doomedKey)).toBeNull();
    });

    it('rejects late finalize after parent deletion and races same attempt IDs across accounts', async () => {
      // Make a new disposable account because account-delete test removed other.
      const b = await createAccount();
      other = b.id;
      otherToken = b.token;
      const t = await trade();
      const id = randomUUID();
      const options = await Promise.all([
        start(png, 'image/png', id),
        start(png, 'image/png', id, otherToken),
      ]);
      expect(options.map((r) => r.status).sort()).toEqual([201, 404]);
      const attempt = await start(png, 'image/png');
      await put(attempt.json, png);
      expect(
        (
          await call(
            'DELETE',
            `/trade/${t.id}?journalDisposition=delete_everything`,
          )
        ).status,
      ).toBe(200);
      expect(
        (await complete(attempt.json.id!, { tradeId: t.id })).json.code,
      ).toBe('ATTACHMENT_TARGET_UNAVAILABLE');
      const row = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: attempt.json.id! },
      });
      expect(row).toMatchObject({
        status: 'pending',
        tradeId: null,
        journalId: null,
      });
    });
    it('deduplicates a lost journal create response without overwriting a newer revision', async () => {
      const clientRequestId = 'draft-' + randomUUID();
      const body = {
        userId: owner,
        clientRequestId,
        symbol: 'EURUSD',
        tags: [],
        plainText: 'First draft',
      };
      const [a, b] = await Promise.all([
        call('POST', '/journal', ownerToken, body),
        call('POST', '/journal', ownerToken, body),
      ]);
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(a.json.id).toBe(b.json.id);
      await prisma.journal.update({
        where: { id: a.json.id! },
        data: { plainText: 'Edited later' },
      });
      const replay = await call('POST', '/journal', ownerToken, body);
      expect(replay.json).toMatchObject({
        id: a.json.id,
        plainText: 'Edited later',
        clientRequestReplayed: true,
      });
      expect(
        await prisma.journal.count({
          where: { userId: owner, clientRequestId },
        }),
      ).toBe(1);
      const separate = await call('POST', '/journal', otherToken, {
        ...body,
        userId: other,
      });
      expect(separate.status).toBe(201);
      expect(separate.json.id).not.toBe(a.json.id);
    });

    it('does not hold monetary or trade locks while storage verification waits, and refuses late publish', async () => {
      const t = await trade();
      const signed = await start(png, 'image/png');
      await put(signed.json, png);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let paused = false;
      const slow: AttachmentStorage = {
        signUpload: (...args) => storage.signUpload(...args),
        signDownload: (...args) => storage.signDownload(...args),
        promote: (...args) => storage.promote(...args),
        prefix: (...args) => storage.prefix(...args),
        delete: (...args) => storage.delete(...args),
        head: async (key) => {
          if (!paused) {
            paused = true;
            enter();
            await released;
          }
          return storage.head(key);
        },
      };
      const service = new AttachmentsService(
        prisma as unknown as PrismaService,
        new ConfigService({ ATTACHMENT_UPLOADS_ENABLED: 'true' }),
        slow,
      );
      const attempt = service.complete(owner, signed.json.id!, {
        tradeId: t.id,
      });
      const completion = attempt.then(
        () => 'unexpected success',
        (error: unknown) => error,
      );
      await entered;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deleted = await Promise.race([
          call(
            'DELETE',
            '/trade/' + t.id + '?journalDisposition=delete_everything',
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Trade deletion blocked by storage I/O')),
              2000,
            );
          }),
        ]);
        expect(deleted.status).toBe(200);
      } finally {
        if (timer) clearTimeout(timer);
        release();
      }
      expect(await completion).toMatchObject({
        response: { code: 'ATTACHMENT_TARGET_UNAVAILABLE' },
      });
      expect(
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: signed.json.id! },
        }),
      ).toMatchObject({ status: 'pending', tradeId: null, journalId: null });
    });

    it('rolls back interrupted Keep note, then preserves note/reflection/tags/photo; deletes everything separately', async () => {
      const t = await trade('Entry text');
      await prisma.trade.update({
        where: { id: t.id },
        data: {
          reflectionPlainText: 'Reflection text',
          reflectedAt: new Date(),
        },
      });
      const f = await attach(png, 'image/png', { tradeId: t.id });
      const row = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: f.id },
      });
      const count = await prisma.journal.count({ where: { userId: owner } });
      await expect(
        prisma.$transaction(async (tx) => {
          const snapshot = await tx.trade.findUniqueOrThrow({
            where: { id: t.id },
            include: TRADE_JOURNAL_COUNT,
          });
          await prepareTradeDeletion(tx, snapshot, 'keep_note');
          throw new Error('synthetic transaction failure');
        }),
      ).rejects.toThrow('synthetic transaction failure');
      expect(await prisma.journal.count({ where: { userId: owner } })).toBe(
        count,
      );
      expect(
        (
          await prisma.journalAttachment.findUniqueOrThrow({
            where: { id: f.id },
          })
        ).tradeId,
      ).toBe(t.id);
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: row.objectKey },
        }),
      ).toBeNull();
      expect((await call('DELETE', '/trade/' + t.id)).json.code).toBe(
        'TRADE_DELETE_UPDATE_REQUIRED',
      );
      const keep = await call(
        'DELETE',
        '/trade/' + t.id + '?journalDisposition=keep_note',
      );
      const note = await prisma.journal.findUniqueOrThrow({
        where: { id: keep.json.keptJournalId! },
      });
      expect(note.plainText).toBe(
        'Entry text\n\nReflection\n\nReflection text',
      );
      expect(note.tags).toEqual(['plan']);
      expect(
        (
          await prisma.journalAttachment.findUniqueOrThrow({
            where: { id: f.id },
          })
        ).objectKey,
      ).toBe(row.objectKey);
      const doomed = await trade('Delete everything');
      const linked = await prisma.journal.create({
        data: {
          userId: owner,
          tradeId: doomed.id,
          symbol: 'EURUSD',
          tags: [],
          plainText: 'Linked',
        },
      });
      const file = await attach(pdf, 'application/pdf', { tradeId: doomed.id });
      const doomedKey = (
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: file.id },
        })
      ).objectKey;
      expect(
        (
          await call(
            'DELETE',
            '/trade/' + doomed.id + '?journalDisposition=delete_everything',
          )
        ).status,
      ).toBe(200);
      expect(
        await prisma.trade.findUnique({ where: { id: doomed.id } }),
      ).toBeNull();
      expect(
        await prisma.journal.findUnique({ where: { id: linked.id } }),
      ).toBeNull();
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: doomedKey },
        }),
      ).not.toBeNull();
      expect(
        (await call('GET', '/attachments/' + file.id + '/download')).status,
      ).toBe(404);
    });
    it('retires canceled and expired attempt IDs, even if cancellation and initiation race', async () => {
      const entry = await journal();
      const id = randomUUID();
      const initiated = await start(png, 'image/png', id);
      expect(initiated.status).toBe(201);
      expect((await call('DELETE', '/attachments/' + id)).status).toBe(200);
      expect(
        (await call('DELETE', '/attachments/' + id, otherToken)).status,
      ).toBe(404);
      expect((await start(png, 'image/png', id)).json.code).toBe(
        'ATTACHMENT_UPLOAD_EXPIRED',
      );
      expect(
        (await start(png, 'image/png', id.toUpperCase(), otherToken)).json.code,
      ).toBe('ATTACHMENT_UPLOAD_EXPIRED');
      const raceId = randomUUID();
      await Promise.all([
        start(png, 'image/png', raceId),
        call('DELETE', '/attachments/' + raceId),
      ]);
      expect(
        await prisma.journalAttachment.findUnique({ where: { id: raceId } }),
      ).toBeNull();
      expect((await start(png, 'image/png', raceId)).json.code).toBe(
        'ATTACHMENT_UPLOAD_EXPIRED',
      );
      expect((await complete(id, { journalId: entry.id })).status).toBe(404);
    });

    it('rejects malformed filenames without exposing them in error content', async () => {
      for (const name of ['bad\u0000.png', 'bad\ud800.png']) {
        const signed = await start(
          png,
          'image/png',
          randomUUID(),
          ownerToken,
          name,
        );
        expect(signed.json.code).toBe('ATTACHMENT_INVALID_FILE');
      }
      const valid = await start(
        png,
        'image/png',
        randomUUID(),
        ownerToken,
        'Trade 📈.png',
      );
      expect(valid.status).toBe(201);
    });
    it('opens and edits an attachment-only trade journal through its projected journal ID', async () => {
      const t = await trade();
      const file = await attach(png, 'image/png', { tradeId: t.id });
      const detail = await call('GET', '/journal/' + t.id);
      expect(detail.json).toMatchObject({
        id: t.id,
        tradeId: t.id,
        attachmentCount: 1,
      });
      const written = await call('PUT', '/journal/' + t.id, ownerToken, {
        tradeId: t.id,
        plainText: 'Note added after photo',
      });
      expect(written.status).toBe(200);
      expect(
        await prisma.trade.findUniqueOrThrow({ where: { id: t.id } }),
      ).toMatchObject({ plainText: 'Note added after photo' });
      expect(
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: file.id },
        }),
      ).toMatchObject({ tradeId: t.id });
    });
    it('never reuses an uncertain copy destination, even if that copy finishes after retry', async () => {
      const entry = await journal();
      const signed = await start(png, 'image/png');
      await put(signed.json, png);
      let staleKey: string | undefined;
      const uncertain: AttachmentStorage = {
        signUpload: (...args) => storage.signUpload(...args),
        signDownload: (...args) => storage.signDownload(...args),
        prefix: (...args) => storage.prefix(...args),
        head: (...args) => storage.head(...args),
        delete: (...args) => storage.delete(...args),
        promote: async (source, candidate, etag, type, filename) => {
          staleKey = candidate;
          await storage.promote(source, candidate, etag, type, filename);
          throw new Error('Synthetic lost copy response');
        },
      };
      const cfg = new ConfigService({ ATTACHMENT_UPLOADS_ENABLED: 'true' });
      const bad = new AttachmentsService(
        prisma as unknown as PrismaService,
        cfg,
        uncertain,
      );
      await expect(
        bad.complete(owner, signed.json.id!, { journalId: entry.id }),
      ).rejects.toMatchObject({
        response: { code: 'ATTACHMENT_STORAGE_UNAVAILABLE' },
      });
      expect(staleKey).toBeDefined();
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: staleKey! },
        }),
      ).not.toBeNull();
      const good = new AttachmentsService(
        prisma as unknown as PrismaService,
        cfg,
        storage,
      );
      await good.complete(owner, signed.json.id!, { journalId: entry.id });
      const row = await prisma.journalAttachment.findUniqueOrThrow({
        where: { id: signed.json.id! },
      });
      expect(row.objectKey).not.toBe(staleKey);
      // The original request's destination remains separate even if it writes
      // after the second attempt verified and published good bytes.
      await put(signed.json, Buffer.alloc(png.length));
      const changed = await storage.head(row.uploadKey);
      await storage.promote(
        row.uploadKey,
        staleKey!,
        changed!.etag,
        row.contentType,
        row.filename,
      );
      const url = await good.download(owner, row.id);
      expect(Buffer.from(await (await fetch(url.url)).arrayBuffer())).toEqual(
        png,
      );
      expect(
        await prisma.attachmentDeletion.findUnique({
          where: { objectKey: row.objectKey },
        }),
      ).toBeNull();
    });
    it('bounds arbitrary missing cancellations per account and never poisons another owner', async () => {
      const unknown = randomUUID();
      expect((await call('DELETE', '/attachments/' + unknown)).status).toBe(
        404,
      );
      expect(
        await prisma.retiredAttachmentAttempt.findUnique({
          where: { id: unknown },
        }),
      ).toBeNull();
      expect(
        await prisma.attachmentCancellation.findUniqueOrThrow({
          where: { userId_attemptId: { userId: owner, attemptId: unknown } },
        }),
      ).toMatchObject({ userId: owner, attemptId: unknown });
      expect((await start(png, 'image/png', unknown)).json.code).toBe(
        'ATTACHMENT_UPLOAD_EXPIRED',
      );
      const independent = await start(png, 'image/png', unknown, otherToken);
      expect(independent.status).toBe(201);
      expect((await call('DELETE', '/attachments/' + unknown)).status).toBe(
        404,
      );
      expect(
        await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: unknown },
        }),
      ).toMatchObject({ userId: other });
      expect(
        (await call('DELETE', '/attachments/' + unknown, otherToken)).status,
      ).toBe(200);

      const account = await createAccount();
      try {
        const existing = await start(
          png,
          'image/png',
          randomUUID(),
          account.token,
        );
        const future = new Date(Date.now() + 24 * 3600_000);
        await prisma.attachmentCancellation.createMany({
          data: Array.from({ length: 99 }, () => ({
            userId: account.id,
            attemptId: randomUUID(),
            expiresAt: future,
          })),
        });
        const last = randomUUID(),
          excess = randomUUID();
        expect(
          (await call('DELETE', '/attachments/' + last, account.token)).status,
        ).toBe(404);
        expect(
          (await call('DELETE', '/attachments/' + excess, account.token))
            .status,
        ).toBe(404);
        expect(
          await prisma.attachmentCancellation.count({
            where: { userId: account.id },
          }),
        ).toBe(100);
        expect(
          await prisma.retiredAttachmentAttempt.findUnique({
            where: { id: excess },
          }),
        ).toBeNull();
        expect(
          (await start(png, 'image/png', excess, account.token)).json.code,
        ).toBe('ATTACHMENT_LIMIT');
        expect(
          (await start(png, 'image/png', existing.json.id, account.token))
            .status,
        ).toBe(201);
        await prisma.attachmentCancellation.updateMany({
          where: { userId: account.id },
          data: { expiresAt: new Date(0) },
        });
        const cleanup = new AttachmentCleanupProcessor(
          prisma,
          {} as Queue,
          storage,
        );
        await cleanup.process({ name: 'expire-pending' });
        expect(
          await prisma.attachmentCancellation.count({
            where: { userId: account.id },
          }),
        ).toBe(0);
        expect(
          (await start(png, 'image/png', excess, account.token)).status,
        ).toBe(201);
      } finally {
        await prisma.user.delete({ where: { id: account.id } });
      }
    });

    (strictSignatures ? it : it.skip)(
      'strict SigV4 rejects both shorter and longer bodies and permits exact-length legitimate retry',
      async () => {
        const entry = await journal();
        const issued = await start(png, 'image/png');
        expect(issued.status).toBe(201);
        expect(Object.keys(issued.json.uploadHeaders ?? {})).toEqual([
          'Content-Type',
        ]);
        const url = new URL(issued.json.uploadUrl!);
        expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
          expect.arrayContaining(['content-length', 'content-type', 'host']),
        );
        const attempt = await prisma.journalAttachment.findUniqueOrThrow({
          where: { id: issued.json.id! },
        });
        for (const size of [png.length - 1, png.length + 1]) {
          const response = await fetch(url, {
            method: 'PUT',
            headers: issued.json.uploadHeaders,
            body: Uint8Array.from(Buffer.alloc(size)),
          });
          expect(response.status).toBe(403);
          expect(await response.text()).toContain('SignatureDoesNotMatch');
        }
        expect(await storage.head(attempt.uploadKey)).toBeNull();
        await put(issued.json, png);
        expect((await storage.head(attempt.uploadKey))?.byteSize).toBe(
          png.length,
        );
        const renewed = await start(png, 'image/png', issued.json.id);
        await put(renewed.json, png);
        expect(
          (await complete(issued.json.id!, { journalId: entry.id })).status,
        ).toBe(201);
        const rejectedOverwrite = await fetch(url, {
          method: 'PUT',
          headers: issued.json.uploadHeaders,
          body: Uint8Array.from(Buffer.alloc(png.length + 1)),
        });
        expect(rejectedOverwrite.status).toBe(403);
        const signedDownload = await call(
          'GET',
          '/attachments/' + issued.json.id + '/download',
        );
        expect(
          Buffer.from(
            await (await fetch(signedDownload.json.url!)).arrayBuffer(),
          ),
        ).toEqual(png);
      },
    );
  },
);
