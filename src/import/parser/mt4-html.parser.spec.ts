import { buildMt4Statement } from '../../../test/fixtures/import/mt4-statement.fixture';
import { decodeStatement, sniffUnsupportedSignature } from './decode';
import {
  Mt4ParseError,
  parseMt4Statement,
  reportReconciles,
} from './mt4-html.parser';
import { parseReportDecimal } from './numbers';

describe('parseMt4Statement (native MT4 report)', () => {
  const { html, expected } = buildMt4Statement();
  const result = parseMt4Statement(html);

  it('classifies every closed trade in the full fixture', () => {
    expect(result.closedTrades).toHaveLength(expected.closedTrades);
    expect(result.held).toEqual([]);
    expect(result.closedTrades.filter((t) => t.side === 'buy')).toHaveLength(
      expected.buys,
    );
    expect(result.closedTrades.filter((t) => t.side === 'sell')).toHaveLength(
      expected.sells,
    );
    expect(new Set(result.closedTrades.map((t) => t.symbol)).size).toBe(
      expected.symbols,
    );
  });

  it('ignores cancelled orders, swaps, archived history, deposits and open trades', () => {
    expect(result.ignored).toEqual({
      cancelledOrders: expected.cancelledOrders,
      swapRows: expected.swapRows,
      archivedHistory: 1,
      otherBalanceRows: 1,
      openPositions: 1,
      workingOrders: 0,
      duplicateRows: 0,
      unknownRows: 0,
    });
  });

  it('reads exit markers and missing levels exactly', () => {
    const count = (f: (t: (typeof result.closedTrades)[number]) => boolean) =>
      result.closedTrades.filter(f).length;
    expect(count((t) => t.exitReason === 'sl')).toBe(expected.exits.sl);
    expect(count((t) => t.exitReason === 'tp')).toBe(expected.exits.tp);
    expect(count((t) => t.exitReason === 'stop_out')).toBe(
      expected.exits.stop_out,
    );
    expect(count((t) => t.exitReason === null)).toBe(expected.exits.none);
    expect(count((t) => t.stopLoss === '0')).toBe(expected.noStopLoss);
    expect(count((t) => t.takeProfit === '0')).toBe(expected.noTakeProfit);
    expect(count((t) => t.stopLoss === '0' && t.takeProfit === '0')).toBe(
      expected.neither,
    );
  });

  it('reconciles the summed profit with the report Closed Trade P/L exactly', () => {
    expect(result.totals.reportedClosedTradePl).toBe(
      parseReportDecimal(expected.closedTradePl),
    );
    expect(result.totals.closedTradeProfit).toBe(
      result.totals.reportedClosedTradePl,
    );
  });

  it('attributes every swap row to its closed ticket as information only', () => {
    expect(result.totals.unresolvedSwaps).toBe('0');
    expect(Object.keys(result.attributedSwaps).length).toBeGreaterThan(0);
    // Swap columns stay zero; balance swaps are tracked separately.
    expect(result.totals.swapColumn).toBe('0');
  });

  it('reads the header but keeps no name', () => {
    expect(result.header).toEqual({
      accountNumber: '12345678',
      currency: 'USD',
      company: 'Sample Broker Ltd',
    });
    expect(JSON.stringify(result)).not.toContain('Sample Trader');
  });

  it('never runs scripts in the report', () => {
    expect(
      (globalThis as Record<string, unknown>).__mt4FixtureScriptRan,
    ).toBeUndefined();
  });
});

describe('parseMt4Statement edge cases', () => {
  const row = (ticket: string, cells: string[], title = '') =>
    `<tr><td title="${title}">${ticket}</td>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
  const closed = (
    ticket: string,
    overrides: Partial<Record<string, string>> = {},
    title = '',
  ) => {
    const v = {
      open: '2024.03.10 01:30:00',
      type: 'buy',
      size: '0.10',
      item: 'eurusd',
      entry: '1.10000',
      sl: '1.09500',
      tp: '0.00000',
      close: '2024.03.11 09:00:00',
      exit: '1.10500',
      comm: '0.00',
      tax: '0.00',
      swap: '0.00',
      profit: '50.00',
      ...overrides,
    };
    return row(
      ticket,
      [
        v.open,
        v.type,
        v.size,
        v.item,
        v.entry,
        v.sl,
        v.tp,
        v.close,
        v.exit,
        v.comm,
        v.tax,
        v.swap,
        v.profit,
      ],
      title,
    );
  };

  it('holds conflicting duplicates and skips exact in-file duplicates', () => {
    const { html } = buildMt4Statement({
      closedTrades: 3,
      extraClosedRows: [
        closed('777'),
        closed('777'),
        closed('888'),
        closed('888', { profit: '51.00' }),
      ],
    });
    const r = parseMt4Statement(html);
    expect(r.ignored.duplicateRows).toBe(1);
    expect(
      r.held.filter((h) => h.reasonCode === 'conflicting_ticket'),
    ).toHaveLength(2);
    expect(r.closedTrades.map((t) => t.ticket)).toContain('777');
    expect(r.closedTrades.map((t) => t.ticket)).not.toContain('888');
  });

  it('holds malformed numbers and times instead of guessing', () => {
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [
        closed('901', { entry: 'abc' }),
        closed('902', { open: '10/03/2024' }),
        closed('903', { size: '0' }),
      ],
    });
    const r = parseMt4Statement(html);
    expect(r.held.map((h) => [h.ticket, h.reasonCode])).toEqual([
      ['901', 'invalid_number'],
      ['902', 'invalid_time'],
      ['903', 'non_positive_value'],
    ]);
  });

  it('holds numbers the database cannot store exactly (review)', () => {
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [
        closed('911', { profit: '10000000000000000.00' }),
        closed('912', { comm: '-0.001' }),
        closed('913', { entry: '1000000000' }),
        closed('914', { profit: '9999999999999999.99' }),
      ],
    });
    const r = parseMt4Statement(html);
    expect(r.held.map((h) => [h.ticket, h.reasonCode])).toEqual([
      ['911', 'value_out_of_range'],
      ['912', 'value_out_of_range'],
      ['913', 'value_out_of_range'],
    ]);
    // The largest value a Decimal(18, 2) column holds is still imported.
    expect(r.closedTrades.map((t) => t.ticket)).toContain('914');
  });

  it('adds up the commission, taxes and swap of the counted rows', () => {
    const base = parseMt4Statement(buildMt4Statement({ closedTrades: 3 }).html);
    const r = parseMt4Statement(
      buildMt4Statement({
        closedTrades: 3,
        extraClosedRows: [
          closed('970', { comm: '-7.00', tax: '-0.50', swap: '-1.25' }),
          closed('971', { comm: '-3.00', entry: 'abc' }),
        ],
      }).html,
    );
    expect(Number(r.totals.closedTradeCharges)).toBeCloseTo(
      Number(base.totals.closedTradeCharges) - 11.75,
      8,
    );
  });

  it('flags partial closes from the order comment', () => {
    const { html } = buildMt4Statement({
      closedTrades: 1,
      extraClosedRows: [closed('950', {}, 'to #951')],
    });
    expect(
      parseMt4Statement(html).closedTrades.find((t) => t.ticket === '950')
        ?.partialClose,
    ).toBe(true);
  });

  it('rejects documents that are not the native MT4 layout', () => {
    expect(() =>
      parseMt4Statement('<html><body><p>hello</p></body></html>'),
    ).toThrow(Mt4ParseError);
    expect(() =>
      parseMt4Statement(
        '<table><tr><td>Account: 1</td></tr><tr><td>Market</td><td>Realised P&L</td></tr></table>',
      ),
    ).toThrow('unsupported_layout');
  });

  it('enforces row, column and nesting limits', () => {
    const { html } = buildMt4Statement({ closedTrades: 20 });
    expect(() =>
      parseMt4Statement(html, {
        maxRows: 10,
        maxCellsPerRow: 32,
        maxDepth: 256,
      }),
    ).toThrow('too_many_rows');
    const wide = `<table><tr>${'<td>x</td>'.repeat(40)}</tr></table>`;
    expect(() => parseMt4Statement(wide)).toThrow('too_many_columns');
    const deep = `<table><tr><td>${'<div>'.repeat(400)}x${'</div>'.repeat(400)}</td></tr></table>`;
    expect(() => parseMt4Statement(deep)).toThrow('document_too_deep');
  });

  it('preserves implicit HTML table end tags and row/cell title markers', () => {
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [closed('950', {}, 'to #951 [tp]')],
    });
    const expected = parseMt4Statement(html);
    expect(parseMt4Statement(html.replace(/<\/td>|<\/tr>/gi, ''))).toEqual(
      expected,
    );
    expect(expected.closedTrades.find((t) => t.ticket === '950')).toMatchObject(
      {
        partialClose: true,
        exitReason: 'tp',
      },
    );
  });

  it('preserves inner-table text, company heading text and inert template behavior', () => {
    const { html } = buildMt4Statement({
      closedTrades: 2,
      extraClosedRows: [
        closed('956', {
          item: 'eur<table><tr><td>usd</td></tr></table>',
        }),
      ],
    });
    const result = parseMt4Statement(html);
    expect(result.closedTrades.find((t) => t.ticket === '956')?.symbol).toBe(
      'eurusd',
    );
    const companyTable = html.replace(
      'Sample Broker Ltd',
      '<table><tr><td>Sample Broker Ltd</td></tr></table>',
    );
    expect(parseMt4Statement(companyTable).header.company).toBe(
      'Sample Broker Ltd',
    );
    const template = html.replace(
      '</body>',
      '<template><table>' +
        '<tr><td>ignored</td></tr>'.repeat(100) +
        '</table></template></body>',
    );
    expect(
      parseMt4Statement(template, {
        maxRows: result.scannedRows,
        maxCellsPerRow: 32,
        maxDepth: 256,
      }),
    ).toEqual(result);
  });

  it('checks document-relative depth even after a row is compacted', () => {
    const { html } = buildMt4Statement({
      closedTrades: 1,
      extraClosedRows: [
        closed('957', {
          item: '<div>'.repeat(30) + 'eurusd' + '</div>'.repeat(30),
        }),
      ],
    });
    expect(() =>
      parseMt4Statement(html, {
        maxRows: 10000,
        maxCellsPerRow: 32,
        maxDepth: 32,
      }),
    ).toThrow('document_too_deep');
  });

  it('treats hostile markup as text and fetches nothing', () => {
    const { html } = buildMt4Statement({
      closedTrades: 1,
      extraClosedRows: [
        closed('960', {
          item: 'eurusd<img src="https://example.invalid/x.png" onerror="alert(1)">',
        }),
      ],
    });
    const r = parseMt4Statement(html);
    expect(r.closedTrades.find((t) => t.ticket === '960')?.symbol).toBe(
      'eurusd',
    );
  });
});

describe('decodeStatement', () => {
  it('decodes UTF-8, BOMs and declared windows-1252 deterministically', () => {
    expect(decodeStatement(Buffer.from('\ufeff<table>é', 'utf8'))).toBe(
      '<table>é',
    );
    const latin = Buffer.concat([
      Buffer.from('<meta charset="windows-1252"><table>'),
      Buffer.from([0xe9]),
    ]);
    expect(decodeStatement(latin)).toBe(
      '<meta charset="windows-1252"><table>é',
    );
    expect(decodeStatement(Buffer.from('\ufeff<t>', 'utf16le'))).toBe('<t>');
  });

  it('rejects undeclared invalid UTF-8 and unknown charsets', () => {
    expect(() =>
      decodeStatement(Buffer.from([0x3c, 0xff, 0xfe, 0xfd]).subarray(0)),
    ).toThrow();
    expect(() =>
      decodeStatement(Buffer.from('<meta charset="koi8-r"><table>')),
    ).toThrow();
  });

  it('recognises office, PDF and archive signatures whatever the extension', () => {
    expect(sniffUnsupportedSignature(Buffer.from('PK\u0003\u0004rest'))).toBe(
      'zip_or_office',
    );
    expect(sniffUnsupportedSignature(Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(sniffUnsupportedSignature(Buffer.from('<html>'))).toBeNull();
  });
});

describe('parseReportDecimal', () => {
  it.each([
    ['1 234.56', '1234.56'],
    ['-1\u00a0234.50', '-1234.5'],
    ['0.00', '0'],
    ['1.2.3', null],
    ['', null],
  ])('%s → %s', (raw, out) => {
    expect(parseReportDecimal(raw)).toBe(out);
  });
});

describe('reportReconciles', () => {
  const totals = (over: Partial<Parameters<typeof reportReconciles>[0]>) => ({
    reportedClosedTradePl: '100.00',
    closedTradeProfit: '100',
    closedTradeCharges: '0',
    commission: '0',
    taxes: '0',
    swapColumn: '0',
    attributedSwaps: '0',
    unresolvedSwaps: '0',
    ...over,
  });

  it('accepts a report whose total is the plain profit', () => {
    expect(reportReconciles(totals({ closedTradeCharges: '-7.5' }))).toBe(true);
  });

  it('accepts a report whose total includes commission, taxes and swap', () => {
    expect(
      reportReconciles(
        totals({ reportedClosedTradePl: '92.50', closedTradeCharges: '-7.5' }),
      ),
    ).toBe(true);
  });

  it('refuses a total that matches neither, or charges it could not read', () => {
    expect(
      reportReconciles(
        totals({ reportedClosedTradePl: '92.49', closedTradeCharges: '-7.5' }),
      ),
    ).toBe(false);
    expect(
      reportReconciles(
        totals({ reportedClosedTradePl: '92.50', closedTradeCharges: null }),
      ),
    ).toBe(false);
    expect(reportReconciles(totals({ reportedClosedTradePl: null }))).toBe(
      false,
    );
  });
});
