import { randomUUID } from 'node:crypto';
import { AuditService } from '../../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { UserService } from '../../user/user.service';
import { AnalyticsDeletionService } from './analytics-deletion.service';

const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.ACCOUNT_DELETION_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('Mixpanel deletion with disposable PostgreSQL', () => {
  let db: PrismaService;
  let users: UserService;
  const mixpanel = { create: jest.fn(), status: jest.fn() };
  const env: Record<string, string> = {
    MIXPANEL_APP_TOKEN: 'app-token',
    MIXPANEL_TOKEN: 'server-token',
    MIXPANEL_DELETION_TOKEN: 'synthetic',
  };
  const newJob = () => {
    const job = new AnalyticsDeletionService(
      db,
      { get: (name: string) => env[name] } as never,
      mixpanel as never,
    );
    jest.spyOn(job as any, 'pause').mockResolvedValue(undefined);
    return job;
  };

  beforeAll(() => {
    db = new PrismaService();
    users = new UserService(
      db,
      {} as never,
      new AuditService(db),
      {} as never,
      { trackAccountDeleted: jest.fn() } as never,
      {} as never,
      {} as never,
    );
  });
  beforeEach(async () => {
    jest.resetAllMocks();
    await db.analyticsDeletion.deleteMany();
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  const makeUser = (due: boolean) =>
    db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fname: 'Fixture',
        lname: 'Test',
        role: 'trader',
        password: 'not-a-real-hash',
        language: 'en',
        tags: [],
        accountCurrency: 'usd',
        rules: {},
        deletedAt: due ? new Date('2026-01-01') : null,
        deleteScheduledFor: due ? new Date('2026-01-31') : null,
      },
    });
  const makeDue = () =>
    db.analyticsDeletion.updateMany({ data: { nextAttemptAt: new Date(0) } });

  it('follows a deleted account until nothing identifies it', async () => {
    const { id } = await makeUser(true);
    await users.permanentlyDeleteUser(id);

    expect(await db.user.findUnique({ where: { id } })).toBeNull();
    const rows = await db.analyticsDeletion.findMany({ where: { userId: id } });
    expect(rows.map((row) => row.project).sort()).toEqual(['app', 'server']);

    // Not due for an hour.
    await newJob().run();
    expect(mixpanel.create).not.toHaveBeenCalled();

    await makeDue();
    mixpanel.create.mockImplementation((access: { projectToken: string }) =>
      Promise.resolve(`task-${access.projectToken}`),
    );
    await Promise.all([newJob().run(), newJob().run()]);
    expect(mixpanel.create).toHaveBeenCalledTimes(2);

    await makeDue();
    mixpanel.status.mockResolvedValue('SUCCESS');
    await newJob().run();
    expect(await db.analyticsDeletion.findMany()).toEqual([
      expect.objectContaining({
        status: 'DONE',
        userId: null,
        trackingId: null,
      }),
      expect.objectContaining({
        status: 'DONE',
        userId: null,
        trackingId: null,
      }),
    ]);
  });

  it('records nothing for an account that is no longer due', async () => {
    const { id } = await makeUser(false);
    await users.permanentlyDeleteUser(id);
    expect(await db.user.findUnique({ where: { id } })).not.toBeNull();
    expect(await db.analyticsDeletion.count()).toBe(0);
  });

  it('keeps the account when the deletion cannot be recorded', async () => {
    const { id } = await makeUser(true);
    await db.$executeRawUnsafe(
      `ALTER TABLE "analyticsDeletion" ADD CONSTRAINT fixture_block CHECK ("project" <> 'server')`,
    );
    try {
      await expect(users.permanentlyDeleteUser(id)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe(
        `ALTER TABLE "analyticsDeletion" DROP CONSTRAINT fixture_block`,
      );
    }
    expect(await db.user.findUnique({ where: { id } })).not.toBeNull();
    expect(await db.analyticsDeletion.count()).toBe(0);
  });
});
