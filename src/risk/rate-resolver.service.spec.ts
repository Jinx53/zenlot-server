import { ServiceUnavailableException } from '@nestjs/common';
import { RateResolverService } from './rate-resolver.service';
import { QuoteService } from '../quote/quote.service';

// The resolver resolves the quote→account conversion rate through the cached
// path (cachedConversionRate), so the risk/governance recalcs share one upstream call.
function make(cachedConversionRate: jest.Mock, cacheFxRate = jest.fn()) {
  return new RateResolverService({
    cachedConversionRate,
    cacheFxRate,
  } as unknown as QuoteService);
}

describe('RateResolverService.resolveExchangeRate', () => {
  it('returns 1 and skips the rate service when quote === account', async () => {
    const cachedConversionRate = jest.fn();
    const rate = await make(cachedConversionRate).resolveExchangeRate(
      'EURUSD',
      'USD',
    );
    expect(rate).toBe(1);
    expect(cachedConversionRate).not.toHaveBeenCalled();
  });

  it('fetches the quote→account rate for a cross pair', async () => {
    const cachedConversionRate = jest.fn().mockResolvedValue({ price: 1.27 });
    const rate = await make(cachedConversionRate).resolveExchangeRate(
      'EURGBP',
      'USD',
    );
    expect(cachedConversionRate).toHaveBeenCalledWith({
      base: 'GBP',
      quote: 'USD',
    });
    expect(rate).toBeCloseTo(1.27, 6);
  });

  it('falls back to the inverse pair and inverts the rate', async () => {
    const cachedConversionRate = jest
      .fn()
      .mockRejectedValueOnce(new Error('no GBPUSD'))
      .mockResolvedValueOnce({ price: 0.7874, at: 1234 });
    const cacheFxRate = jest.fn();
    const rate = await make(
      cachedConversionRate,
      cacheFxRate,
    ).resolveExchangeRate('EURGBP', 'USD');
    expect(cachedConversionRate).toHaveBeenNthCalledWith(1, {
      base: 'GBP',
      quote: 'USD',
    });
    expect(cachedConversionRate).toHaveBeenNthCalledWith(2, {
      base: 'USD',
      quote: 'GBP',
    });
    expect(cacheFxRate).toHaveBeenCalledWith(
      { base: 'GBP', quote: 'USD' },
      1 / 0.7874,
      { price: 0.7874, at: 1234 },
    );
    expect(rate).toBeCloseTo(1 / 0.7874, 6);
  });

  it('reuses an inverted rate under the originally requested pair', async () => {
    const rates = new Map<string, number>([['USD/GBP', 0.8]]);
    const cachedConversionRate = jest.fn(
      ({ base, quote }: { base: string; quote: string }) => {
        const price = rates.get(`${base}/${quote}`);
        if (!price) return Promise.reject(new Error('unsupported pair'));
        return Promise.resolve({ price, at: 0 });
      },
    );
    const cacheFxRate = jest.fn(
      ({ base, quote }: { base: string; quote: string }, price: number) => {
        rates.set(`${base}/${quote}`, price);
      },
    );
    const resolver = make(cachedConversionRate, cacheFxRate);

    await resolver.resolveExchangeRate('EURGBP', 'USD');
    await resolver.resolveExchangeRate('EURGBP', 'USD');

    expect(cachedConversionRate).toHaveBeenCalledTimes(3);
    expect(cachedConversionRate).toHaveBeenLastCalledWith({
      base: 'GBP',
      quote: 'USD',
    });
  });

  it.each([0, -1, NaN, Infinity, Number.MIN_VALUE])(
    'rejects invalid inverse values %s rather than returning nonfinite money',
    async (price) => {
      const lookup = jest
        .fn()
        .mockResolvedValueOnce({ price: NaN, at: 0 })
        .mockResolvedValueOnce({ price, at: 0 });
      await expect(
        make(lookup).resolveExchangeRate('EURJPY', 'USD'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    },
  );

  it('throws ServiceUnavailable when both lookups fail', async () => {
    const cachedConversionRate = jest.fn().mockRejectedValue(new Error('down'));
    await expect(
      make(cachedConversionRate).resolveExchangeRate('EURGBP', 'USD'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
