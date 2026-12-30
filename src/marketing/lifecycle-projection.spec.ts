import { LifecycleEligibility, projectLifecycle } from './lifecycle-projection';

const eligible: LifecycleEligibility = {
  projectionEnabled: true,
  lifecycleNoticeAccepted: true,
  accountActive: true,
  emailFingerprintMatches: true,
  providerIdentityMatches: true,
  localTradingTips: true,
  providerSubscribed: true,
  providerTradingTips: true,
  deletionPending: false,
};

describe('draft lifecycle projection', () => {
  it.each(['en', 'fr', 'es', 'hi'])(
    'projects only allowed properties (%s)',
    (language) => {
      expect(
        projectLifecycle(eligible, {
          language,
          hasTradePlan: true,
          hasJournal: false,
        }),
      ).toEqual({
        zenlotLanguage: language,
        zenlotHasTradePlan: true,
        zenlotHasJournal: false,
      });
    },
  );

  it.each([
    'projectionEnabled',
    'lifecycleNoticeAccepted',
    'accountActive',
    'emailFingerprintMatches',
    'providerIdentityMatches',
    'localTradingTips',
    'providerSubscribed',
    'providerTradingTips',
  ] as const)('rejects missing %s', (gate) => {
    expect(
      projectLifecycle(
        { ...eligible, [gate]: false },
        { language: 'en', hasTradePlan: true, hasJournal: true },
      ),
    ).toBeNull();
  });

  it('rejects deletion and silently omits an unsupported language', () => {
    const snapshot = {
      language: 'unknown@example.com',
      hasTradePlan: false,
      hasJournal: true,
    };
    expect(
      projectLifecycle({ ...eligible, deletionPending: true }, snapshot),
    ).toBeNull();
    expect(projectLifecycle(eligible, snapshot)).toEqual({
      zenlotHasTradePlan: false,
      zenlotHasJournal: true,
    });
  });
});
