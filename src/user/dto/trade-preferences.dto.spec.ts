import { ValidationPipe } from '@nestjs/common';
import { TradePreferencesDto } from './trade-preferences.dto';

// Match the actual API global ValidationPipe (main.ts), including implicit conversion.
const pipe = new ValidationPipe({
  transform: true,
  transformOptions: { enableImplicitConversion: true },
  whitelist: true,
  forbidNonWhitelisted: true,
});
const check = (value: object) =>
  pipe.transform(value, {
    type: 'body',
    metatype: TradePreferencesDto,
  }) as Promise<TradePreferencesDto>;

describe('TradePreferencesDto', () => {
  it('accepts explicit false, empty arrays, and positive fractional distances', async () => {
    await expect(
      check({
        expectedProfileRevision: 0,
        togglePipValue: false,
        stopLoss: [],
        takeProfit: [1.25, 5],
      }),
    ).resolves.toMatchObject({
      expectedProfileRevision: 0,
      togglePipValue: false,
      stopLoss: [],
      takeProfit: [1.25, 5],
    });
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
    { togglePipValue: 'false' },
    { togglePipValue: 0 },
    { togglePipValue: 1 },
    { expectedProfileRevision: '0' },
    { expectedProfileRevision: true },
    { expectedProfileRevision: false },
    { expectedProfileRevision: null },
    { stopLoss: 1 },
    { takeProfit: ['1'] },
    { expectedProfileRevision: -1 },
    { expectedProfileRevision: 1.5 },
    { expectedProfileRevision: undefined },
    { accountCurrency: 'EUR' },
  ])('rejects invalid or unrelated fields %j', async (patch) => {
    await expect(
      check({ expectedProfileRevision: 0, stopLoss: [2], ...patch }),
    ).rejects.toThrow();
  });
});
