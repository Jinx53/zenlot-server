import { decideReversal } from './settlement-evidence';

const current = { accountCurrency: 'USD', balanceEpoch: 0 };
const base = {
  settledPnl: null,
  settledCurrency: null,
  settledBalanceEpoch: null,
  pnl: 120,
};

describe('decideReversal for rows the migration left without evidence', () => {
  it('changes nothing for a legacy neutral close with no result', () => {
    expect(
      decideReversal(
        { ...base, pnl: null, status: 'closed', settlementState: null },
        current,
      ),
    ).toEqual({ kind: 'none' });
  });

  it('asks for review for a legacy neutral close that carries a result (review)', () => {
    // The previous release may have settled it, then relabelled it neutral.
    expect(
      decideReversal(
        { ...base, status: 'closed', settlementState: null },
        current,
      ),
    ).toEqual({ kind: 'review', reason: 'legacy_unknown' });
  });

  it('asks for review when the previous release later settled that close', () => {
    // Reopened and closed in profit by a server still on the old release.
    expect(
      decideReversal(
        { ...base, status: 'closed_in_profit', settlementState: null },
        current,
      ),
    ).toEqual({ kind: 'review', reason: 'legacy_unknown' });
  });

  it('changes nothing for a close the migration proved unapplied', () => {
    expect(
      decideReversal(
        {
          ...base,
          status: 'closed_in_loss',
          settlementState: 'verified_not_applied',
        },
        current,
      ),
    ).toEqual({ kind: 'none' });
  });
});
