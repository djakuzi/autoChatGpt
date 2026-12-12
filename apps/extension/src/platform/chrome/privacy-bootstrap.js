'use strict';

// Strict release candidate: no legacy admission without explicit policy consent.
// Public distribution is separately gated by release-privacy-check and the approved policy.
(() => {
  const repository = createPrivacyConsentRepository({
    storage: chrome.storage.local,
    policy: { version: '1.0', active: true },
  });
  const lifecycle = createPrivacyLifecycle({
    repository,
    storage: chrome.storage.local,
    quiesce: () => globalThis.stopPrivacyRuntime(),
    reset: () => globalThis.resetPrivacyRuntime(),
  });
  globalThis.privacyAdmission = createPrivacyAdmission(lifecycle, { draftPreview: false });
  registerPrivacyAdmissionMessages(chrome.runtime, globalThis.privacyAdmission);
  registerPrivacyConsentMessages(
    chrome.runtime,
    lifecycle,
    'https://djakuzi.github.io/ChatForgeAI/docs/legal/privacy-policy/',
  );
  const keys = createVaultKeyRepository(createVaultCrypto());
  globalThis.globalSettingsAccess = createSettingsAccess({
    admission: globalThis.privacyAdmission,
    lifecycle,
    legacy: chrome.storage.local,
    lockApi: navigator.locks,
    protectedRepository(authorize) {
      const storage = createSecureStorage(keys, authorize);
      const repository = createGlobalSettingsRepository({
        storage,
        legacy: chrome.storage.local,
        defaults: DEFAULTS,
        validate: validateSettings,
        authorize,
      });
      return { repository, storage };
    },
  });
  registerSettingsMessages(chrome.runtime, globalThis.globalSettingsAccess);
  globalThis.managerStorage = createManagerStorage({
    admission: globalThis.privacyAdmission,
    lifecycle,
    legacy: chrome.storage.local,
    lockApi: navigator.locks,
    vault: (authorize) => createSecureStorage(keys, authorize),
  });
  registerManagerStorageMessages(chrome.runtime, globalThis.managerStorage);
  const orchestratorVault = (authorize) => createSecureStorage(keys, authorize);
  function orchestratorContext(signal) {
    const authorize = async (value) =>
      !signal.aborted && (await globalThis.privacyAdmission.authorize(value)) && !signal.aborted;
    return {
      authorize,
      admission: { authorize },
      lifecycle: { authorize },
      legacy: chrome.storage.local,
      source: (revision) =>
        createOrchestratorLegacySource({ authorize: () => authorize(revision) }),
      vault: orchestratorVault,
      lockApi: navigator.locks,
    };
  }
  globalThis.orchestratorAccess = createOrchestratorAccess({
    admission: globalThis.privacyAdmission,
    async advanceMigration(revision, signal) {
      const context = orchestratorContext(signal);
      const coordinator = createOrchestratorMigrationCoordinator({
        ...context,
        checkpoint: createOrchestratorMigrationCheckpoint(context),
        legacyMigration: createOrchestratorMigration({
          ...context,
          source: context.source(revision),
        }),
      });
      return coordinator.advance(revision);
    },
    async openStore(revision, signal) {
      const { authorize, admission, lifecycle: protectedLifecycle } = orchestratorContext(signal);
      if (!(await authorize(revision))) throw Error('Orchestrator access not authorized');
      const flags = await chrome.storage.local.get('orchestratorVaultState');
      if (flags.orchestratorVaultState !== 'ready')
        throw Error('Orchestrator migration incomplete');
      if (!(await authorize(revision))) throw Error('Orchestrator access not authorized');
      const records = createOrchestratorRecords({
        admission,
        lifecycle: protectedLifecycle,
        vault: orchestratorVault,
        lockApi: navigator.locks,
      });
      const request = async (url, options) => {
        if (!(await authorize(revision))) throw Error('Orchestrator access not authorized');
        const signals = options.signal ? [signal, options.signal] : [signal];
        return fetch(url, { ...options, signal: AbortSignal.any(signals) });
      };
      return protectedOrchestratorStoreApi(records, revision, authorize, request);
    },
  });
  registerOrchestratorMessages(chrome.runtime, globalThis.orchestratorAccess);
  globalThis.smartJournalStorage = createSmartJournalStorage({
    admission: globalThis.privacyAdmission,
    lifecycle,
    legacy: chrome.storage.local,
    lockApi: navigator.locks,
    vault: (authorize) => createSecureStorage(keys, authorize),
  });
})();
