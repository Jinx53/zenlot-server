import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '../../prisma/generated/prisma/client';
import { AuditRetentionService } from './audit-retention.service';

describe('AuditRetentionService', () => {
  const setup = (env: Record<string, string>) => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ count: 3 }]),
      $executeRaw: jest.fn().mockResolvedValue(3),
      auditLogHold: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = new AuditRetentionService(
      prisma as unknown as PrismaClient,
      new ConfigService(env),
    );
    return { prisma, service };
  };

  it('only counts unless deletion is switched on', async () => {
    const { prisma, service } = setup({});

    await expect(service.run()).resolves.toEqual({
      mode: 'dry-run',
      refreshes: 3,
      others: 3,
      held: 3,
    });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('does not touch the database when it is off', async () => {
    const { prisma, service } = setup({ AUDIT_RETENTION_MODE: 'off' });

    await service.run();

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('deletes nothing when a period is invalid', async () => {
    const { prisma, service } = setup({
      AUDIT_RETENTION_MODE: 'delete',
      AUDIT_RETENTION_MONTHS: '1',
    });

    await expect(service.run()).rejects.toThrow('AUDIT_RETENTION_MONTHS');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('keeps going until a batch comes back short', async () => {
    const { prisma, service } = setup({ AUDIT_RETENTION_MODE: 'delete' });
    prisma.$executeRaw
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(0);

    await expect(service.run()).resolves.toMatchObject({
      refreshes: 1_004,
      others: 0,
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
  });
});
