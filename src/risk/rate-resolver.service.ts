import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { QuoteService } from '../quote/quote.service';

/**
 * Resolves the quote-currency → account-currency exchange rate used by the
 * risk engine's money math. Mirrors the app's existing convention:
 * fxRate({ base: quoteCurrency, quote: accountCurrency }) — i.e. how many units
 * of the account currency one unit of the pair's quote currency is worth.
 */
@Injectable()
export class RateResolverService {
  private readonly logger = new Logger(RateResolverService.name);

  constructor(private readonly quoteService: QuoteService) {}

  /**
   * Returns the quote→account rate (1.0 when the quote currency already is the
   * account currency). Falls back to the inverse pair, then throws so the caller
   * can surface a clear retry message rather than sizing a trade on a wrong rate
   * (spec §11.1).
   */
  async resolveExchangeRate(
    symbol: string,
    accountCurrency: string,
  ): Promise<number> {
    return this.resolveCurrencyRate(symbol.slice(3, 6), accountCurrency, {
      symbol,
    });
  }

  /** How many units of `to` one unit of `from` is worth, with the same
   * inverse fallback and failure behaviour as {@link resolveExchangeRate}. */
  async resolveCurrencyRate(
    from: string,
    to: string,
    context: Record<string, string> = {},
  ): Promise<number> {
    const quote = from.toUpperCase();
    const account = to.toUpperCase();
    if (quote === account) return 1;

    try {
      const { price } = await this.quoteService.cachedConversionRate({
        base: quote,
        quote: account,
      });
      if (Number.isFinite(price) && price > 0) return price;
    } catch (error) {
      this.logger.warn(`fxRate ${quote}/${account} failed; trying inverse`);
      Sentry.captureException(error, {
        extra: {
          ...context,
          accountCurrency: account,
          context: 'resolveExchangeRate',
        },
      });
    }

    try {
      const source = await this.quoteService.cachedConversionRate({
        base: account,
        quote,
      });
      const invertedPrice = 1 / source.price;
      if (
        Number.isFinite(source.price) &&
        source.price > 0 &&
        Number.isFinite(invertedPrice) &&
        invertedPrice > 0
      ) {
        this.quoteService.cacheFxRate(
          { base: quote, quote: account },
          invertedPrice,
          source,
        );
        return invertedPrice;
      }
    } catch (error) {
      Sentry.captureException(error, {
        extra: {
          ...context,
          accountCurrency: account,
          context: 'resolveExchangeRate.inverse',
        },
      });
    }

    throw new ServiceUnavailableException(
      'Live rate unavailable. Refresh to retry.',
    );
  }
}
