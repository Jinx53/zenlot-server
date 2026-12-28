/**
 * Synthetic native MT4 desktop history report (SCRUM-94). Fake data only:
 * no real account, name or trade. It reproduces the structure and the row
 * counts of the private sample described in PRD §8.3 / TRD §13, so parser and
 * import tests can assert exact counts and the exact Closed Trade P/L.
 *
 * 530 closed trades (208 buy, 322 sell, 28 symbols), 35 cancelled pending
 * orders, 1,262 swap rows that name closed tickets, 1 History Archived row;
 * 33 trades without SL, 123 without TP, 24 with neither; exit markers
 * 343 [sl], 103 [tp], 2 stop-outs, 82 unspecified.
 */

const SYMBOLS = [
  'eurusd',
  'gbpusd',
  'usdjpy',
  'usdchf',
  'audusd',
  'nzdusd',
  'usdcad',
  'eurgbp',
  'eurjpy',
  'gbpjpy',
  'chfjpy',
  'audjpy',
  'cadjpy',
  'nzdjpy',
  'euraud',
  'eurcad',
  'eurchf',
  'eurnzd',
  'gbpaud',
  'gbpcad',
  'gbpchf',
  'gbpnzd',
  'audcad',
  'audchf',
  'audnzd',
  'cadchf',
  'nzdcad',
  'nzdchf',
];

export interface FixtureOptions {
  accountNumber?: string;
  currency?: string;
  /** Use only the first N closed trades (swaps follow their tickets). */
  closedTrades?: number;
  /** Extra raw <tr> rows appended inside Closed Transactions. */
  extraClosedRows?: string[];
}

export interface FixtureExpectation {
  closedTrades: number;
  buys: number;
  sells: number;
  symbols: number;
  cancelledOrders: number;
  swapRows: number;
  archivedHistory: number;
  noStopLoss: number;
  noTakeProfit: number;
  neither: number;
  exits: { sl: number; tp: number; stop_out: number; none: number };
  closedTradePl: string;
  firstTicket: number;
}

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
const mt4Time = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
/** MT4 groups thousands with a space and always shows two decimals. */
export const mt4Money = (cents: number) => {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(
    /\B(?=(\d{3})+(?!\d))/g,
    ' ',
  );
  return `${sign}${whole}.${String(abs % 100).padStart(2, '0')}`;
};

export function buildMt4Statement(opts: FixtureOptions = {}): {
  html: string;
  expected: FixtureExpectation;
} {
  const rand = prng(94);
  const total = Math.min(opts.closedTrades ?? 530, 530);
  const firstTicket = 50_000_000;
  const start = Date.UTC(2022, 11, 1, 9, 0, 0);
  const end = Date.UTC(2026, 9, 30, 18, 0, 0);
  const step = Math.floor((end - start) / 530);

  const closedRows: string[] = [];
  const exp: FixtureExpectation = {
    closedTrades: total,
    buys: 0,
    sells: 0,
    symbols: 0,
    cancelledOrders: 35,
    swapRows: 0,
    archivedHistory: 1,
    noStopLoss: 0,
    noTakeProfit: 0,
    neither: 0,
    exits: { sl: 0, tp: 0, stop_out: 0, none: 0 },
    closedTradePl: '0.00',
    firstTicket,
  };
  const usedSymbols = new Set<string>();
  let profitCents = 0;

  const cancelled = (k: number) => {
    const t = start + k * 40 * step;
    return `<tr bgcolor="#E0E0E0" align=right><td>${firstTicket + 900_000 + k}</td><td class=msdate nowrap>${mt4Time(t)}</td><td>${k % 2 ? 'sell limit' : 'buy stop'}</td><td class=mspt>0.10</td><td>eurusd</td><td style="mso-number-format:0\\.00000;">1.05120</td><td style="mso-number-format:0\\.00000;">0.00000</td><td style="mso-number-format:0\\.00000;">0.00000</td><td class=msdate nowrap>${mt4Time(t + 86_400_000)}</td><td style="mso-number-format:0\\.00000;">1.04880</td><td colspan=4 align=right>cancelled</td></tr>`;
  };

  for (let i = 0; i < total; i++) {
    const ticket = firstTicket + i;
    const symbol = SYMBOLS[i % SYMBOLS.length];
    usedSymbols.add(symbol);
    const jpy = symbol.endsWith('jpy');
    const digits = jpy ? 3 : 5;
    const pip = jpy ? 0.01 : 0.0001;
    const buy = (i * 7) % 530 < 208;
    const noSl = i < 33;
    const noTp = i < 24 || (i >= 33 && i < 132);
    const reason =
      i < 24 || (i >= 26 && i < 33) || (i >= 235 && i < 286)
        ? null
        : i === 24 || i === 25
          ? 'so'
          : i >= 132 && i < 235
            ? 'tp'
            : 'sl';
    const base = jpy ? 150 + (i % 7) : 1 + (i % 9) / 10;
    const entry = Number((base + rand() * (jpy ? 1 : 0.01)).toFixed(digits));
    const slPips = 10 + Math.floor(rand() * 40);
    const tpPips = 10 + Math.floor(rand() * 60);
    const dir = buy ? 1 : -1;
    const sl = noSl ? 0 : Number((entry - dir * slPips * pip).toFixed(digits));
    const tp = noTp ? 0 : Number((entry + dir * tpPips * pip).toFixed(digits));
    let movePips: number;
    if (reason === 'sl') movePips = -slPips;
    else if (reason === 'tp') movePips = tpPips;
    else if (reason === 'so') movePips = -(200 + Math.floor(rand() * 50));
    else movePips = Math.floor(rand() * 60) - 30;
    const exit = Number((entry + dir * movePips * pip).toFixed(digits));
    const lots = (1 + Math.floor(rand() * 50)) / 100;
    const cents = Math.round(movePips * lots * 10 * 100);
    profitCents += cents;
    const open = start + i * step + Math.floor(rand() * 3_600_000);
    const close = open + 60_000 + Math.floor(rand() * 2 * 86_400_000);
    const title =
      reason === 'sl'
        ? '[sl]'
        : reason === 'tp'
          ? '[tp]'
          : reason === 'so'
            ? 'so: 49.80%/512.40/1029.10'
            : '';

    if (buy) exp.buys++;
    else exp.sells++;
    if (noSl) exp.noStopLoss++;
    if (noTp) exp.noTakeProfit++;
    if (noSl && noTp) exp.neither++;
    exp.exits[reason === 'so' ? 'stop_out' : (reason ?? 'none')]++;

    const fmt = (n: number) => n.toFixed(digits);
    closedRows.push(
      `<tr bgcolor="${i % 2 ? '#E0E0E0' : '#FFFFFF'}" align=right><td title="${title}">${ticket}</td><td class=msdate nowrap>${mt4Time(open)}</td><td>${buy ? 'buy' : 'sell'}</td><td class=mspt>${lots.toFixed(2)}</td><td>${symbol}</td><td style="mso-number-format:0\\.${'0'.repeat(digits)};">${fmt(entry)}</td><td style="mso-number-format:0\\.${'0'.repeat(digits)};">${fmt(sl)}</td><td style="mso-number-format:0\\.${'0'.repeat(digits)};">${fmt(tp)}</td><td class=msdate nowrap>${mt4Time(close)}</td><td style="mso-number-format:0\\.${'0'.repeat(digits)};">${fmt(exit)}</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>${mt4Money(cents)}</td></tr>`,
    );
    if (i % 15 === 0 && i / 15 < 35) closedRows.push(cancelled(i / 15));
  }
  // Cancelled orders beyond the trades kept (subset fixtures keep all 35).
  for (let k = Math.ceil(total / 15); k < 35; k++)
    closedRows.push(cancelled(k));

  const swapRows: string[] = [];
  const swapCount = Math.round((1262 * total) / 530);
  for (let k = 0; k < swapCount; k++) {
    const ticket = firstTicket + ((k * 13) % total);
    const amount = -Math.floor(rand() * 500) + 50;
    swapRows.push(
      `<tr align=right><td>${firstTicket + 1_000_000 + k}</td><td class=msdate nowrap>${mt4Time(start + k * 3_600_000)}</td><td>balance</td><td colspan=10 align=left>Swap #${ticket}</td><td class=mspt>${mt4Money(amount)}</td></tr>`,
    );
  }
  exp.swapRows = swapCount;
  exp.symbols = usedSymbols.size;
  exp.closedTradePl = (profitCents / 100).toFixed(2);

  const archived = `<tr align=right><td>${firstTicket - 1}</td><td class=msdate nowrap>${mt4Time(start - 86_400_000)}</td><td>balance</td><td colspan=10 align=left>History Archived</td><td class=mspt>${mt4Money(1_250_000)}</td></tr>`;
  const deposit = `<tr align=right><td>${firstTicket - 2}</td><td class=msdate nowrap>${mt4Time(start)}</td><td>balance</td><td colspan=10 align=left>Deposit</td><td class=mspt>${mt4Money(100_000)}</td></tr>`;

  const html = `<html>
<head><title>Statement: ${opts.accountNumber ?? '12345678'} - Sample Trader</title>
<meta name="generator" content="client terminal">
<style type="text/css" media="screen">td { font: 8pt Tahoma,Arial; }</style>
<script>window.__mt4FixtureScriptRan = true;</script>
</head>
<body topmargin=1 marginheight=1>
<div align=center>
<div style="font: 20pt Times New Roman"><b>Sample Broker Ltd</b></div><br>
<table cellspacing=1 cellpadding=3 border=0>
<tr align=left><td colspan=2><b>Account: ${opts.accountNumber ?? '12345678'}</b></td><td colspan=5><b>Name: Sample Trader</b></td><td colspan=2><b>Currency: ${opts.currency ?? 'USD'}</b></td><td colspan=2><b>Leverage: 1:50</b></td><td colspan=3 align=right><b>2026 October 30, 21:45</b></td></tr>
<tr align=left><td colspan=13><b>Closed Transactions:</b></td></tr>
<tr align=center bgcolor="#C0C0C0"><td>Ticket</td><td nowrap>Open Time</td><td>Type</td><td>Size</td><td>Item</td><td>Price</td><td>S / L</td><td>T / P</td><td nowrap>Close Time</td><td>Price</td><td>Commission</td><td>Taxes</td><td>Swap</td><td>Profit</td></tr>
${archived}
${deposit}
${closedRows.join('\n')}
${swapRows.join('\n')}
${(opts.extraClosedRows ?? []).join('\n')}
<tr align=right><td colspan=10>&nbsp;</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>${mt4Money(profitCents)}</td></tr>
<tr align=left><td colspan=13><b>Open Trades:</b></td></tr>
<tr align=center bgcolor="#C0C0C0"><td>Ticket</td><td nowrap>Open Time</td><td>Type</td><td>Size</td><td>Item</td><td>Price</td><td>S / L</td><td>T / P</td><td></td><td>Price</td><td>Commission</td><td>Taxes</td><td>Swap</td><td>Profit</td></tr>
<tr align=right><td>${firstTicket + 2_000_000}</td><td class=msdate nowrap>2026.10.30 10:00:00</td><td>buy</td><td class=mspt>0.10</td><td>eurusd</td><td>1.08000</td><td>1.07000</td><td>1.09000</td><td>&nbsp;</td><td>1.08100</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>0.00</td><td class=mspt>10.00</td></tr>
<tr align=left><td colspan=13><b>Working Orders:</b></td></tr>
<tr align=left><td colspan=13><b>Summary:</b></td></tr>
<tr align=right><td colspan=3><b>Deposit/Withdrawal:</b></td><td colspan=2 class=mspt><b>1 000.00</b></td><td colspan=3><b>Credit Facility:</b></td><td class=mspt><b>0.00</b></td><td colspan=3><b>Closed Trade P/L:</b></td><td colspan=2 class=mspt><b>${mt4Money(profitCents)}</b></td></tr>
<tr align=right><td colspan=3><b>Balance:</b></td><td colspan=2 class=mspt><b>0.00</b></td><td colspan=3><b>Equity:</b></td><td class=mspt><b>0.00</b></td></tr>
</table>
</div></body></html>`;
  return { html, expected: exp };
}
