import { Inject, Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import axios from 'axios';
import { AvailableSymbols, fmpList } from './dto/quote-list.dto';
import { Server } from 'socket.io';
import { ConfigService } from '@nestjs/config';
import {
  Currencies,
  FxMarketQuote,
  FxMarketQuoteSnapshot,
  FxQuote,
  FxRate,
  FX_MARKET_QUOTE,
  FX_QUOTE,
} from './interface/quote.interface';

import { isProviderError, providerError } from './provider-error';

interface CachedConversionRate extends FxRate {
  /** Original successful fetch time, inherited by derived inverse rates. */
  at: number;
}

const forex_url = 'https://financialmodelingprep.com/stable';

@Injectable()
export class QuoteService {
  private readonly logger = new Logger(QuoteService.name);
  private availableForexCache: AvailableSymbols[] | null = null;
  private availableForexCachedAt = 0;
  private availableForexRetryAfter = 0;
  private availableForexRequest: Promise<AvailableSymbols[]> | null = null;

  /**
   * The forex pair list changes rarely, so cache it in-process and only re-hit
   * the upstream provider once per TTL window (SCRUM-16). Refreshing on a TTL —
   * rather than caching forever — is what lets a newly added pair appear without
   * a server restart, while keeping the list served instantly the rest of the time.
   */
  private static readonly AVAILABLE_FOREX_TTL_MS = 48 * 60 * 60 * 1000; // 48h
  private static readonly AVAILABLE_FOREX_RETRY_DELAY_MS = 60 * 1000; // 1 minute

  /**
   * The same quote→account conversion rate is resolved repeatedly for one trade:
   * the display exchange-rate path (get-exchange-rate) and the risk engine's
   * resolveExchangeRate, which re-runs on every debounced /risk/calculate. Caching
   * each base/quote for a short TTL (with single-flight de-dup) collapses those
   * redundant upstream calls into one and keeps the displayed rate and the rate
   * governance sizes on in sync. The one-shot entry quote (get-quote) and live
   * auto-close monitoring deliberately bypass this and call fxRate() directly.
   */
  private readonly fxRateCache = new Map<string, CachedConversionRate>();
  private readonly fxRateInflight = new Map<
    string,
    Promise<CachedConversionRate>
  >();
  private readonly fxRateRetryAfter = new Map<string, number>();
  private static readonly FX_RATE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  private static readonly FX_RATE_RETRY_DELAY_MS = 60 * 1000; // 1 minute
  // A provider outage may temporarily use a known-good rate, but never allow
  // that fallback to become an indefinitely refreshed value.
  private static readonly FX_RATE_MAX_STALE_MS = 60 * 60 * 1000; // 1 hour

  server: Server;

  constructor(
    @Inject(FX_QUOTE) private readonly fxQuote: FxQuote,
    @Inject(FX_MARKET_QUOTE) private readonly fxMarketQuote: FxMarketQuote,
    private readonly configService: ConfigService,
  ) {}

  async getFMPList(): Promise<fmpList[]> {
    const fmpClient = axios.create({
      method: 'get',
      baseURL: forex_url,
      timeout: 8000,
    });
    const fmpApiKey = this.configService.get<string>('FMP_API_KEY');
    if (!fmpApiKey) throw new Error('FMP API key is required');
    try {
      const { data } = await fmpClient.request<fmpList[]>({
        url: '/forex-list',
        params: {
          apikey: fmpApiKey,
        },
      });
      return data;
    } catch (error) {
      throw this.reportProviderError(
        'FMP forex list request failed',
        'getFMPList',
        error,
      );
    }
  }

  private reportProviderError(
    operation: string,
    context: string,
    error: unknown,
  ): Error {
    const failure = providerError(operation, error);
    this.logger.error(failure.message);
    Sentry.captureException(failure, { extra: { context } });
    return failure;
  }

  // This service can be expanded to include methods for fetching quotes, processing data, etc.
  // For now, it serves as a placeholder for future functionality related to quotes.
  async getAvailableForex(): Promise<AvailableSymbols[]> {
    const isFresh =
      this.availableForexCache !== null &&
      Date.now() - this.availableForexCachedAt <
        QuoteService.AVAILABLE_FOREX_TTL_MS;
    if (isFresh) {
      return this.availableForexCache as AvailableSymbols[];
    }
    if (
      this.availableForexCache !== null &&
      Date.now() < this.availableForexRetryAfter
    ) {
      return this.availableForexCache;
    }

    if (!this.availableForexRequest) {
      this.availableForexRequest = (async () => {
        try {
          const available = await this.getFMPList();
          // An empty provider payload is not a valid forex catalog. Preserve
          // the previous list and use the normal refresh-failure backoff.
          if (available.length === 0) {
            if (this.availableForexCache) {
              throw new Error('Upstream returned an empty forex list');
            }
            // Keep the cold-start response so the client can stop loading,
            // but do not cache it: the next request can try upstream again.
            this.logger.warn(
              'Upstream returned an empty forex list on cold start',
            );
            return [];
          }
          const data = available.map((data) => ({
            symbol: data.symbol,
            currency: data.toCurrency,
          }));

          this.availableForexCache = data;
          this.availableForexCachedAt = Date.now();
          this.availableForexRetryAfter = 0;
          return data;
        } catch (error) {
          if (this.availableForexCache) {
            this.availableForexRetryAfter =
              Date.now() + QuoteService.AVAILABLE_FOREX_RETRY_DELAY_MS;
            return this.availableForexCache;
          }

          if (!isProviderError(error)) {
            this.reportProviderError(
              'Forex list unavailable',
              'getAvailableForex',
              error,
            );
          }
          throw new Error('Failed to fetch available forex');
        } finally {
          this.availableForexRequest = null;
        }
      })();
    }

    return this.availableForexRequest;
  }

  clearAvailableForexCache() {
    this.availableForexCache = null;
    this.availableForexCachedAt = 0;
    this.availableForexRetryAfter = 0;
  }

  async refreshAvailableForex(): Promise<AvailableSymbols[]> {
    this.clearAvailableForexCache();

    try {
      return await this.getAvailableForex();
    } catch (error) {
      if (!this.availableForexCache) {
        this.reportProviderError(
          'Forex list refresh failed',
          'refreshAvailableForex',
          error,
        );
        throw new Error('Failed to fetch available forex');
      }

      return this.availableForexCache;
    }
  }

  async search(query: string): Promise<AvailableSymbols[]> {
    const quotes = await this.getAvailableForex();
    return quotes.filter(
      (item) =>
        item.symbol.toLowerCase().includes(query.toLowerCase()) ||
        item.currency.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    );
  }

  async quote(_symbol: string) {
    try {
      const data = await this.getAvailableForex();
      return data;
    } catch (error) {
      throw this.reportProviderError('Quote request failed', 'quote', error);
    }
  }

  async getMarketQuote(symbol: {
    base: string;
    quote: string;
  }): Promise<FxMarketQuoteSnapshot> {
    try {
      return await this.fxMarketQuote.getMarketQuote(symbol as Currencies);
    } catch (error) {
      throw this.reportProviderError(
        'Market quote request failed',
        'getMarketQuote',
        error,
      );
    }
  }

  /**
   * Raw quote straight from the provider (no caching). Used for the one-shot
   * entry-price quote (get-quote) and live auto-close monitoring, which must
   * always see the freshest price.
   */
  async fxRate(symbol: { base: string; quote: string }): Promise<FxRate> {
    try {
      const mapCurrency: Record<string, number> = {
        JPY: 3,
        XAG: 3,
        XAU: 2,
      };

      const { price, observedAt } = await this.fxQuote.fxRate(
        symbol as Currencies,
      );
      let cleanPrice = price.toFixed(5);
      if (mapCurrency[symbol.base] || mapCurrency[symbol.quote])
        cleanPrice = price.toFixed(
          mapCurrency[symbol.quote] ?? mapCurrency[symbol.base],
        );
      return {
        price: Number(cleanPrice),
        ...(observedAt !== undefined ? { observedAt } : {}),
      };
    } catch (error) {
      throw this.reportProviderError('FX rate request failed', 'fxRate', error);
    }
  }

  /**
   * Monetary conversion, not an entry quote: preserve provider precision.
   * The entry/market price formatting in fxRate remains untouched. Reject
   * unusable prices before they reach the cache or any risk/PnL calculation.
   */
  async fetchConversionRate(symbol: {
    base: string;
    quote: string;
  }): Promise<FxRate> {
    try {
      const { price, observedAt } = await this.fxQuote.fxRate(
        symbol as Currencies,
      );
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error('Invalid conversion rate returned');
      }
      return {
        price,
        ...(observedAt !== undefined ? { observedAt } : {}),
      };
    } catch (error) {
      throw this.reportProviderError('FX rate request failed', 'fxRate', error);
    }
  }

  /**
   * Public conversion response for the socket; keep the existing wire shape
   * and do not expose the cache's internal fetch time.
   */
  async cachedFxRate(symbol: { base: string; quote: string }): Promise<FxRate> {
    const { price, observedAt } = await this.cachedConversionRate(symbol);
    return { price, ...(observedAt !== undefined ? { observedAt } : {}) };
  }

  /** Precision-preserving 5-min TTL + single-flight conversion cache. */
  async cachedConversionRate(symbol: {
    base: string;
    quote: string;
  }): Promise<CachedConversionRate> {
    const key = `${symbol.base}/${symbol.quote}`.toUpperCase();
    const cached = this.fxRateCache.get(key);
    if (cached && Date.now() - cached.at < QuoteService.FX_RATE_TTL_MS) {
      return cached;
    }

    const retryAfter = this.fxRateRetryAfter.get(key);
    const retryCheckedAt = Date.now();
    if (
      cached &&
      retryAfter !== undefined &&
      retryCheckedAt < retryAfter &&
      retryCheckedAt - cached.at <= QuoteService.FX_RATE_MAX_STALE_MS
    ) {
      return cached;
    }

    const inflight = this.fxRateInflight.get(key);
    if (inflight) return inflight;

    const request = (async () => {
      try {
        const result = await this.fetchConversionRate(symbol);
        const snapshot = { ...result, at: Date.now() };
        this.fxRateCache.set(key, snapshot);
        this.fxRateRetryAfter.delete(key);
        return snapshot;
      } catch (error) {
        // A provider outage may use the last-known rate for a bounded period.
        // Neither the fallback nor inversion renews its original fetch time.
        if (
          cached &&
          Date.now() - cached.at <= QuoteService.FX_RATE_MAX_STALE_MS
        ) {
          this.fxRateRetryAfter.set(
            key,
            Date.now() + QuoteService.FX_RATE_RETRY_DELAY_MS,
          );
          return cached;
        }
        this.fxRateRetryAfter.delete(key);
        throw error;
      } finally {
        this.fxRateInflight.delete(key);
      }
    })();

    this.fxRateInflight.set(key, request);
    return request;
  }

  /** Stores a derived inverse rate with the source's existing fetch time. */
  cacheFxRate(
    symbol: { base: string; quote: string },
    price: number,
    source: CachedConversionRate,
  ): void {
    if (!Number.isFinite(price) || price <= 0) return;
    const key = `${symbol.base}/${symbol.quote}`.toUpperCase();
    // If another direct lookup just succeeded, prefer that fresher snapshot.
    const existing = this.fxRateCache.get(key);
    if (existing && existing.at > source.at) return;
    this.fxRateCache.set(key, { ...source, price });
    this.fxRateRetryAfter.delete(key);
  }
}
