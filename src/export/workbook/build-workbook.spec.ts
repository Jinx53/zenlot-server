import { Workbook } from 'exceljs';
import { randomBytes } from 'node:crypto';
import {
  buildWorkbook,
  cellText,
  WorkbookTooLargeError,
} from './build-workbook';
import { journal, trade } from './fixtures';

const range = { from: '2026-12-01', to: '2026-12-31' };

async function read(bytes: Buffer) {
  const wb = new Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  return wb;
}

describe('buildWorkbook', () => {
  it('writes one sheet per chosen report, in a fixed order', async () => {
    const bytes = await buildWorkbook({
      reports: ['analytics', 'trade_history', 'calendar', 'journal'],
      language: 'en',
      timeZone: 'America/Toronto',
      range,
      trades: [trade()],
      journals: [journal()],
    });
    const wb = await read(bytes);
    expect(wb.worksheets.map((s) => s.name)).toEqual([
      'Trade history',
      'Journal',
      'Calendar',
      'Analytics',
    ]);
    const trades = wb.getWorksheet('Trade history')!;
    expect(trades.getRow(1).getCell(3).value).toBe('Symbol');
    expect(trades.getRow(2).getCell(3).value).toBe('EURUSD');
    expect(trades.getRow(2).getCell(4).value).toBe('Buy');
    expect(trades.getRow(2).getCell(13).value).toBe(250);
    expect(trades.getRow(2).getCell(10).value).toBe('Closed');
    // 14:00 UTC is 09:00 in Toronto; stored as the local wall clock.
    expect((trades.getRow(2).getCell(1).value as Date).toISOString()).toBe(
      '2026-12-01T09:00:00.000Z',
    );
    const calendar = wb.getWorksheet('Calendar')!;
    expect(calendar.getRow(2).values).toEqual([
      undefined,
      '2026-12-01',
      'USD',
      1,
      1,
      0,
      0,
      250,
      0,
    ]);
  });

  it('includes only the chosen reports, with headings in the user language', async () => {
    const wb = await read(
      await buildWorkbook({
        reports: ['journal'],
        language: 'fr',
        timeZone: 'UTC',
        range,
        trades: [],
        journals: [journal({ tradeId: 'abc' })],
      }),
    );
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Journal']);
    const sheet = wb.getWorksheet('Journal')!;
    expect(sheet.getRow(1).getCell(1).value).toBe('Création');
    expect(sheet.getRow(2).getCell(5).value).toBe('Oui');
  });

  it('says so in an empty sheet', async () => {
    const wb = await read(
      await buildWorkbook({
        reports: ['trade_history', 'analytics'],
        language: 'es',
        timeZone: 'UTC',
        range,
        trades: [],
        journals: [],
      }),
    );
    expect(
      wb.getWorksheet('Historial de operaciones')!.getRow(2).getCell(1).value,
    ).toBe('No hay nada registrado en este período.');
    expect(wb.getWorksheet('Estadísticas')!.getRow(1).getCell(1).value).toBe(
      'No hay operaciones cerradas en este período.',
    );
  });

  it('keeps formula-looking notes as text', async () => {
    const wb = await read(
      await buildWorkbook({
        reports: ['trade_history'],
        language: 'en',
        timeZone: 'UTC',
        range,
        trades: [trade({ plainText: '=HYPERLINK("http://x","y")' })],
        journals: [],
      }),
    );
    const cell = wb.getWorksheet('Trade history')!.getRow(2).getCell(17);
    expect(cell.value).toBe('=HYPERLINK("http://x","y")');
    expect(cell.formula).toBeUndefined();
  });

  it('cleans control characters and cuts text Excel cannot hold', () => {
    expect(cellText('a\u0001b\nc')).toBe('ab\nc');
    const long = cellText('x'.repeat(40_000));
    expect(long).toHaveLength(32_767);
    expect(long.endsWith('…')).toBe(true);
    expect(cellText(null)).toBe('');
  });

  it('names each close status and shows trade reflections in the journal', async () => {
    const wb = await read(
      await buildWorkbook({
        reports: ['trade_history', 'journal'],
        language: 'en',
        timeZone: 'UTC',
        range,
        trades: [
          trade({ status: 'reached_sl' }),
          trade({ status: 'closed_in_profit' }),
        ],
        journals: [
          journal({ tradeId: 't1', reflectionPlainText: 'Stayed patient' }),
        ],
      }),
    );
    const trades = wb.getWorksheet('Trade history')!;
    expect(trades.getRow(2).getCell(10).value).toBe('Stop loss hit');
    expect(trades.getRow(3).getCell(10).value).toBe('Closed in profit');
    const journalSheet = wb.getWorksheet('Journal')!;
    expect(journalSheet.getRow(1).getCell(11).value).toBe('Reflection');
    expect(journalSheet.getRow(2).getCell(11).value).toBe('Stayed patient');
  });

  it('stops writing rows soon after the file passes its size limit', async () => {
    let visited = 0;
    const trades = Array.from({ length: 8_000 }, () => {
      // Random text, so compression can't hide the size.
      const t = trade({ plainText: randomBytes(100).toString('hex') });
      return new Proxy(t, {
        get(target, prop, receiver) {
          if (prop === 'symbol') visited++;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    });
    await expect(
      buildWorkbook(
        {
          reports: ['trade_history'],
          language: 'en',
          timeZone: 'UTC',
          range,
          trades,
          journals: [],
        },
        40_000,
      ),
    ).rejects.toBeInstanceOf(WorkbookTooLargeError);
    expect(visited).toBeGreaterThan(0);
    // The zip output trails the rows a little, then the build stops.
    expect(visited).toBeLessThan(4_000);
  });
});
