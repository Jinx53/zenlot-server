import { TradeReflectionController } from './trade-reflection.controller';
import { TradeReflectionService } from './trade-reflection.service';

/**
 * The reflection feed follows the imported-trade contract (SCRUM-94 review):
 * builds that do not send it never see imported trades in the list, its count
 * or hasClosedTrades.
 */
describe('needs-reflection and the imported-trade contract', () => {
  const setup = () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma = {
      trade: { findMany, count, findFirst },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    const service = new TradeReflectionService(prisma as never, {} as never);
    return { service, findMany, count, findFirst };
  };
  const now = new Date('2026-12-27T00:00:00Z');

  it('filters to manual trades for an older build', async () => {
    const { service, findMany, count, findFirst } = setup();
    await service.needsReflection('u1', {}, now);
    for (const call of [findMany, count, findFirst]) {
      expect(call.mock.calls[0][0].where).toMatchObject({ source: 'manual' });
    }
  });

  it('includes imported trades for a build that sends the contract', async () => {
    const { service, findMany, count, findFirst } = setup();
    await service.needsReflection('u1', {}, now, { includeImported: true });
    for (const call of [findMany, count, findFirst]) {
      expect(call.mock.calls[0][0].where.source).toBeUndefined();
    }
  });

  it('reads the contract header in the controller', () => {
    const needsReflection = jest.fn();
    const controller = new TradeReflectionController({
      needsReflection,
    } as never);
    controller.needsReflection(
      { user: { id: 'u1' }, headers: {} } as never,
      {} as never,
    );
    controller.needsReflection(
      {
        user: { id: 'u1' },
        headers: { 'x-zenlot-trade-contract': '2' },
      } as never,
      {} as never,
    );
    expect(needsReflection.mock.calls[0][3]).toEqual({
      includeImported: false,
    });
    expect(needsReflection.mock.calls[1][3]).toEqual({
      includeImported: true,
    });
  });
});
