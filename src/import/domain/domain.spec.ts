import { isValidClockRule, toUtc } from './clock';
import { resolveSymbol } from './symbols';
import { normalizeTrade, fingerprintOf } from './normalize';
import type { Mt4ClosedTrade } from '../parser/mt4-html.parser';

describe('toUtc', () => {
  it('applies a fixed offset', () => {
    const r = toUtc('2024.01.15 12:00:00', {
      kind: 'fixed',
      offsetMinutes: 120,
    });
    expect(r).toEqual({ ok: true, utc: new Date('2024-01-15T10:00:00.000Z') });
  });

  it('applies IANA rules per timestamp, across daylight saving', () => {
    const zone = { kind: 'iana' as const, zone: 'Europe/Athens' };
    expect(toUtc('2024.01.15 12:00', zone)).toEqual({
      ok: true,
      utc: new Date('2024-01-15T10:00:00Z'),
    });
    expect(toUtc('2024.07.15 12:00', zone)).toEqual({
      ok: true,
      utc: new Date('2024-07-15T09:00:00Z'),
    });
  });

  it('holds repeated and skipped local times instead of guessing', () => {
    const zone = { kind: 'iana' as const, zone: 'America/New_York' };
    expect(toUtc('2024.11.03 01:30:00', zone)).toEqual({
      ok: false,
      reasonCode: 'ambiguous_local_time',
    });
    expect(toUtc('2024.03.10 02:30:00', zone)).toEqual({
      ok: false,
      reasonCode: 'nonexistent_local_time',
    });
  });

  it('rejects impossible calendar times', () => {
    expect(
      toUtc('2024.02.30 10:00:00', { kind: 'fixed', offsetMinutes: 0 }),
    ).toEqual({ ok: false, reasonCode: 'invalid_time' });
  });

  it('validates rules', () => {
    expect(isValidClockRule({ kind: 'fixed', offsetMinutes: 180 })).toBe(true);
    expect(isValidClockRule({ kind: 'fixed', offsetMinutes: 2000 })).toBe(
      false,
    );
    expect(isValidClockRule({ kind: 'iana', zone: 'Mars/Base' })).toBe(false);
    expect(isValidClockRule({ kind: 'iana', zone: 'Asia/Tokyo' })).toBe(true);
  });
});

describe('resolveSymbol', () => {
  it.each(['eurusd', 'EURUSD', 'EUR/USD', 'eur-usd', ' EUR USD '])(
    'resolves %s exactly',
    (raw) => {
      expect(resolveSymbol(raw)).toEqual({
        kind: 'resolved',
        instrument: 'EURUSD',
      });
    },
  );

  it.each(['EURUSD.m', 'EURUSDpro', 'm.EURUSD'])(
    'only proposes a suffixed %s',
    (raw) => {
      expect(resolveSymbol(raw)).toEqual({
        kind: 'proposed',
        instrument: 'EURUSD',
      });
    },
  );

  it('uses a confirmed per-link mapping', () => {
    expect(resolveSymbol('EURUSD.m', { 'EURUSD.m': 'EURUSD' })).toEqual({
      kind: 'resolved',
      instrument: 'EURUSD',
    });
  });

  it.each(['US30', 'XYZABC', 'EUREUR', 'SPX500'])('holds %s', (raw) => {
    expect(resolveSymbol(raw)).toEqual({ kind: 'unsupported' });
  });
});

describe('normalizeTrade', () => {
  const base: Mt4ClosedTrade = {
    rowNumber: 1,
    ticket: '123',
    openTime: '2024.01.15 12:00:00',
    closeTime: '2024.01.15 14:00:00',
    side: 'sell',
    size: '0.20',
    symbol: 'usdjpy',
    entryPrice: '150.000',
    stopLoss: '150.500',
    takeProfit: '0.000',
    exitPrice: '150.300',
    commission: '0.00',
    taxes: '0.00',
    swap: '0.00',
    profit: '-40.00',
    exitReason: 'sl',
    partialClose: false,
  };
  const ctx = {
    currency: 'usd',
    clockRule: { kind: 'fixed' as const, offsetMinutes: 120 },
    symbolMappings: {},
    attributedSwap: '-1.25',
  };

  it('keeps broker values, signed pips and level states without inventing a plan', () => {
    const n = normalizeTrade(base, ctx);
    expect(n).toMatchObject({
      executionKey: 'mt4:123',
      instrument: 'USDJPY',
      status: 'reached_sl',
      closedReason: 'broker_sl',
      realizedPips: -30,
      stopLoss: {
        state: 'set',
        value: 150.5,
        pips: 50,
        provenance: 'reported_at_close',
      },
      takeProfit: { state: 'none' },
      openedAt: '2024-01-15T10:00:00.000Z',
      closedAt: '2024-01-15T12:00:00.000Z',
      profit: '-40',
      attributedSwap: '-1.25',
      currency: 'USD',
      holdReason: null,
    });
  });

  it('labels outcome by broker P&L when no exit reason is reported', () => {
    expect(
      normalizeTrade({ ...base, exitReason: null, profit: '12.00' }, ctx)
        .status,
    ).toBe('closed_in_profit');
    expect(
      normalizeTrade({ ...base, exitReason: null, profit: '0.00' }, ctx).status,
    ).toBe('closed');
    const so = normalizeTrade({ ...base, exitReason: 'stop_out' }, ctx);
    expect([so.status, so.closedReason]).toEqual([
      'closed_in_loss',
      'broker_stop_out',
    ]);
  });

  it('holds unsupported symbols, partial closes and unconvertible times', () => {
    expect(normalizeTrade({ ...base, symbol: 'US30' }, ctx).holdReason).toBe(
      'unsupported_symbol',
    );
    expect(
      normalizeTrade({ ...base, partialClose: true }, ctx).holdReason,
    ).toBe('partial_close');
    expect(
      normalizeTrade(
        { ...base, openTime: '2024.03.10 02:30:00' },
        { ...ctx, clockRule: { kind: 'iana', zone: 'America/New_York' } },
      ).holdReason,
    ).toBe('nonexistent_local_time');
  });

  it('fingerprints economics only, canonically', () => {
    expect(fingerprintOf(base, 'USD')).toBe(
      fingerprintOf({ ...base, size: '0.2', rowNumber: 9 }, 'usd'),
    );
    expect(fingerprintOf(base, 'USD')).not.toBe(
      fingerprintOf({ ...base, profit: '-41.00' }, 'USD'),
    );
  });
});
