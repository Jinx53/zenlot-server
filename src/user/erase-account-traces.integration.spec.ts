import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { UserService } from './user.service';

const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.ACCOUNT_DELETION_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('account deletion with disposable PostgreSQL', () => {
  let db: PrismaService;
  let service: UserService;

  beforeAll(() => {
    db = new PrismaService();
    service = new UserService(
      db,
      {} as never,
      new AuditService(db),
      {} as never,
      { trackAccountDeleted: jest.fn() } as never,
      {} as never,
      {} as never,
    );
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  const makeUser = async (due: boolean) => {
    const user = await db.user.create({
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
    const feedback = await db.feedback.create({
      data: {
        userId: user.id,
        email: user.email,
        subject: 's',
        message: 'm',
        type: 'feedback',
      },
    });
    const log = (action: string, resource: string, changes: object) =>
      db.auditLog.create({
        data: {
          userId: user.id,
          action,
          resource,
          resourceId: user.id,
          changes,
          ipAddress: '192.0.2.1',
          userAgent: 'Fixture phone',
        },
      });
    const profile = await log('USER_UPDATED', 'user', {
      updated: { fname: 'Old name' },
    });
    const operator = await log('BROADCAST_CREATED', 'adminBroadcast', {
      recipientCount: 2,
    });
    return { user, feedback, profile, operator };
  };

  const auditRow = (id: string) =>
    db.auditLog.findUniqueOrThrow({ where: { id } });

  it('erases the feedback and audit details of a due account only', async () => {
    const gone = await makeUser(true);
    const kept = await makeUser(false);

    await service.permanentlyDeleteUser(gone.user.id);

    expect(
      await db.user.findUnique({ where: { id: gone.user.id } }),
    ).toBeNull();
    expect(
      await db.feedback.findUnique({ where: { id: gone.feedback.id } }),
    ).toBeNull();
    expect(await auditRow(gone.profile.id)).toMatchObject({
      userId: null,
      action: 'USER_UPDATED',
      resourceId: gone.user.id,
      changes: null,
      ipAddress: null,
      userAgent: null,
    });
    expect(await auditRow(gone.operator.id)).toMatchObject({
      changes: { recipientCount: 2 },
      ipAddress: null,
      userAgent: null,
    });
    expect(
      await db.auditLog.count({
        where: { action: 'ACCOUNT_DELETED', resourceId: gone.user.id },
      }),
    ).toBe(1);

    expect(await auditRow(kept.profile.id)).toEqual(kept.profile);
    expect(
      await db.feedback.findUnique({ where: { id: kept.feedback.id } }),
    ).toEqual(kept.feedback);
  });

  it('erases nothing when the deletion was cancelled', async () => {
    const { user, feedback, profile } = await makeUser(false);

    await service.permanentlyDeleteUser(user.id);

    expect(await auditRow(profile.id)).toEqual(profile);
    expect(
      await db.feedback.findUnique({ where: { id: feedback.id } }),
    ).toEqual(feedback);
  });

  it('rolls the erasure back when the user row cannot be deleted', async () => {
    const { user, feedback, profile } = await makeUser(true);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fixture_block_delete() RETURNS trigger AS
      $$ BEGIN RAISE EXCEPTION 'blocked'; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER fixture_block BEFORE DELETE ON "user"
      FOR EACH ROW EXECUTE FUNCTION fixture_block_delete()`);
    try {
      await expect(service.permanentlyDeleteUser(user.id)).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER fixture_block ON "user"`);
      await db.$executeRawUnsafe(`DROP FUNCTION fixture_block_delete()`);
    }
    expect(await auditRow(profile.id)).toEqual(profile);
    expect(
      await db.feedback.findUnique({ where: { id: feedback.id } }),
    ).toEqual(feedback);
  });
});
