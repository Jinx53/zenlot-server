import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TradePreferencesDto } from './trade-preferences.dto';

const check = (value: object) =>
  validate(plainToInstance(TradePreferencesDto, value), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('TradePreferencesDto', () => {
  it('accepts explicit false, empty arrays, and positive fractional distances', async () => {
    expect(
      await check({
        expectedProfileRevision: 0,
        togglePipValue: false,
        stopLoss: [],
        takeProfit: [1.25, 5],
      }),
    ).toEqual([]);
  });
  it.each([
    { stopLoss: [0] },
    { stopLoss: [-1] },
    { stopLoss: [Infinity] },
    { stopLoss: [NaN] },
    { stopLoss: ['1'] },
    { stopLoss: null },
    { stopLoss: [1, 1] },
    { takeProfit: [1, 2, 3, 4, 5, 6] },
    { togglePipValue: null },
    { togglePipValue: 'true' },
    { expectedProfileRevision: -1 },
    { expectedProfileRevision: 1.5 },
    { expectedProfileRevision: undefined },
    { accountCurrency: 'EUR' },
  ])('rejects invalid or unrelated fields %j', async (patch) => {
    expect(
      await check({ expectedProfileRevision: 0, stopLoss: [2], ...patch }),
    ).not.toEqual([]);
  });
});
