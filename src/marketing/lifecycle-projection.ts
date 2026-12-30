/**
 * Draft-only contract. Deliberately has no provider client, database access,
 * or network call. Existing v1 marketing consent does not authorize these
 * behavioral properties. Do not wire this into the contact reconciler yet.
 */
type LifecycleLanguage = 'en' | 'fr' | 'es' | 'hi';

export interface LifecycleEligibility {
  /** Dedicated configuration switch (must default to false). */
  projectionEnabled: boolean;
  /** Separate, explicit, current lifecycle privacy/consent notice. */
  lifecycleNoticeAccepted: boolean;
  accountActive: boolean;
  emailFingerprintMatches: boolean;
  /** Verified existing contact ID AND provider userId match. */
  providerIdentityMatches: boolean;
  localTradingTips: boolean;
  providerSubscribed: boolean;
  providerTradingTips: boolean;
  deletionPending: boolean;
}

export interface LifecycleSnapshot {
  language: unknown;
  /** From committed first-use markers, not client claims/current row counts. */
  hasTradePlan: boolean;
  hasJournal: boolean;
}

export interface LifecycleProjection {
  zenlotLanguage?: LifecycleLanguage;
  zenlotHasTradePlan: boolean;
  zenlotHasJournal: boolean;
}

export function projectLifecycle(
  eligibility: LifecycleEligibility,
  snapshot: LifecycleSnapshot,
): LifecycleProjection | null {
  if (
    !eligibility.projectionEnabled ||
    !eligibility.lifecycleNoticeAccepted ||
    !eligibility.accountActive ||
    !eligibility.emailFingerprintMatches ||
    !eligibility.providerIdentityMatches ||
    !eligibility.localTradingTips ||
    !eligibility.providerSubscribed ||
    !eligibility.providerTradingTips ||
    eligibility.deletionPending
  ) {
    return null;
  }
  const language = snapshot.language;
  const supported =
    language === 'en' ||
    language === 'fr' ||
    language === 'es' ||
    language === 'hi';
  return {
    ...(supported ? { zenlotLanguage: language } : {}),
    zenlotHasTradePlan: snapshot.hasTradePlan,
    zenlotHasJournal: snapshot.hasJournal,
  };
}
