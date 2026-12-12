'use strict';

// Only the dedicated top-level extension page may read or mutate consent.
// The worker owns the policy and the lifecycle coordinator; never trust a UI-supplied policy.
function registerPrivacyConsentMessages(
  runtime,
  repository,
  policyUrl,
  decide = repository.decide,
) {
  const page = runtime.getURL('privacy.html');
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'PRIVACY_CONSENT') return;
    if (
      sender.id !== runtime.id ||
      sender.url !== page ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    )
      return;
    Promise.resolve()
      .then(async () => {
        if (message.action === 'get') {
          return { ...(await repository.get()), policyUrl };
        }
        if (message.action === 'recover') {
          const { version, expectedRevision } = message;
          if (
            typeof version !== 'string' ||
            !Number.isSafeInteger(expectedRevision) ||
            expectedRevision < 0
          )
            throw Error('Invalid privacy recovery');
          return { ...(await repository.recover({ version, expectedRevision })), policyUrl };
        }
        if (message.action !== 'decide') throw Error('Unknown privacy action');
        const { decision, version, expectedRevision } = message;
        if (
          !['accepted', 'declined', 'revoked'].includes(decision) ||
          typeof version !== 'string' ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        )
          throw Error('Invalid privacy decision');
        return { ...(await decide({ decision, version, expectedRevision })), policyUrl };
      })
      .then(
        (state) => respond({ ok: true, state }),
        () => respond({ ok: false }),
      );
    return true;
  });
}
