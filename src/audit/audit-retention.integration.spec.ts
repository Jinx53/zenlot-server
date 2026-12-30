import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuditRetentionService } from './audit-retention.service';

const localDb =
  /^postgresql:\/\/postgres:local_test_only@127\.0\.0\.1:\d+\/postgres$/.test(
    process.env.DATABASE_URL ?? '',
  );
const integration =
  process.env.AUDIT_RETENTION_INTEGRATION === '1' && localDb
    ? describe
    : describe.skip;

integration('security record retention with disposable PostgreSQL', () => {
  const now = new Date('2027-12-30T03:45:00.000Z');
  const yearAgo = new Date('2026-12-30T03:45:00.000Z');
  const ninetyDaysAgo = new Date('2027-10-01T03:45:00.000Z');
  const justBefore = (date: Date) => new Date(date.getTime() - 1);

  let db: PrismaService;
  beforeAll(() => {
    db = new PrismaService();
  });
  beforeEach(async () => {
    await db.auditLog.deleteMany();
    await db.auditLogHold.deleteMany();
  });
  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  const run = (mode: string) =>
    new AuditRetentionService(
      db,
      new ConfigService({ AUDIT_RETENTION_MODE: mode }),
    ).run(now);
  const add = (
    id: string,
    createdAt: Date,
    fields: { action?: string; resourceId?: string; ipAddress?: string } = {},
  ) =>
    db.auditLog.create({
      data: {
        id,
        createdAt,
        action: 'AUTH_SIGNIN_SUCCESS',
        resource: 'auth',
        ...fields,
      },
    });
  const remaining = async () =>
    (await db.auditLog.findMany({ orderBy: { id: 'asc' } })).map((r) => r.id);

  it('deletes rows older than their period and keeps the exact cut-off', async () => {
    const refresh = { action: 'AUTH_REFRESH_SUCCESS' };
    await add('signin-at-cutoff', yearAgo);
    await add('signin-older', justBefore(yearAgo));
    await add('signin-older-than-90-days', justBefore(ninetyDaysAgo));
    await add('refresh-at-cutoff', ninetyDaysAgo, refresh);
    await add('refresh-older', justBefore(ninetyDaysAgo), refresh);
    const all = await remaining();

    const counts = { refreshes: 1, others: 1, held: 0 };
    await expect(run('dry-run')).resolves.toEqual({
      mode: 'dry-run',
      ...counts,
    });
    expect(await remaining()).toEqual(all);

    await expect(run('delete')).resolves.toEqual({ mode: 'delete', ...counts });
    const kept = [
      'refresh-at-cutoff',
      'signin-at-cutoff',
      'signin-older-than-90-days',
    ];
    expect(await remaining()).toEqual(kept);

    await expect(run('delete')).resolves.toMatchObject({
      refreshes: 0,
      others: 0,
    });
    expect(await remaining()).toEqual(kept);
  });

  it('keeps rows under a hold until it ends', async () => {
    const [user, other] = [randomUUID(), randomUUID()];
    const old = justBefore(yearAgo);
    // userId is empty, as it is once the account has been deleted.
    await add('held-user', old, { resourceId: user });
    await add('held-ip', old, { ipAddress: '192.0.2.1' });
    await add('ended-hold', old, { resourceId: other });
    await add('no-hold', old, { ipAddress: '192.0.2.2' });
    const later = new Date('2028-03-01');
    await db.auditLogHold.createMany({
      data: [
        { owner: 'Fixture', userId: user, endsAt: later },
        { owner: 'Fixture', ipAddress: '192.0.2.1', endsAt: later },
        // Both fields set: neither row matches both.
        {
          owner: 'Fixture',
          userId: other,
          ipAddress: '192.0.2.2',
          endsAt: later,
        },
        { owner: 'Fixture', userId: other, endsAt: now },
      ],
    });

    await expect(run('delete')).resolves.toMatchObject({ others: 2, held: 2 });
    expect(await remaining()).toEqual(['held-ip', 'held-user']);
  });

  it('keeps everything under a hold with no user or address', async () => {
    await add('old', justBefore(yearAgo));
    await db.auditLogHold.create({
      data: { owner: 'Fixture', endsAt: new Date('2028-03-01') },
    });

    await expect(run('delete')).resolves.toMatchObject({ others: 0, held: 1 });
    expect(await remaining()).toEqual(['old']);
  });

  it('shares several batches between parallel runs without counting twice', async () => {
    await db.auditLog.createMany({
      data: Array.from({ length: 4_500 }, () => ({
        action: 'AUTH_SIGNIN_SUCCESS',
        resource: 'auth',
        createdAt: justBefore(yearAgo),
      })),
    });
    await add('recent', yearAgo);

    const runs = await Promise.all([run('delete'), run('delete')]);
    // A run can stop early while the other holds the last rows.
    const { others } = await run('delete');

    expect(runs[0].others + runs[1].others + others).toBe(4_500);
    expect(await remaining()).toEqual(['recent']);
  });
});
