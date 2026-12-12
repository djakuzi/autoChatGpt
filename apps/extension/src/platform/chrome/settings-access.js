'use strict';

// Only the worker instantiates this service. Revision zero is an unpublished legacy preview,
// never an authorization to initialize the vault. No fallback from a protected record.
function createSettingsAccess({ admission, lifecycle, legacy, protectedRepository, lockApi }) {
  const signal = 'settingsChangeRevision';

  async function check(revision) {
    if (!(await admission.authorize(revision))) throw Error('Settings access not authorized');
  }

  async function preview(revision, action, settings, expectedRevision) {
    return lockApi.request('auto-continue-settings-migration', async () => {
      await check(revision);
      const stored = await legacy.get(['settings', 'settingsVaultState', signal]);
      if (stored.settingsVaultState !== undefined)
        throw Error('Protected settings cannot use preview');
      const current = stored[signal] ?? 0;
      if (!Number.isSafeInteger(current) || current < 0) throw Error('Invalid settings revision');
      if (action === 'get') {
        await check(revision);
        return { settings: { ...DEFAULTS, ...stored.settings }, revision: current };
      }
      if (current !== expectedRevision || current >= Number.MAX_SAFE_INTEGER)
        throw Error('Settings revision conflict');
      await check(revision);
      await legacy.set({ settings, [signal]: current + 1 });
      await check(revision);
      return { settings, revision: current + 1 };
    });
  }

  async function execute(revision, action, settings, expectedRevision) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw Error('Invalid consent revision');
    await check(revision);
    if (action === 'set') {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings))
        throw Error('Invalid settings');
      if (
        Object.keys(settings).some((key) => !Object.hasOwn(DEFAULTS, key)) ||
        Object.keys(DEFAULTS).some((key) => !Object.hasOwn(settings, key)) ||
        validateSettings(settings)
      )
        throw Error('Invalid settings');
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        throw Error('Invalid settings revision');
    }
    if (revision === 0) return preview(revision, action, settings, expectedRevision);

    const authorize = () => lifecycle.authorize(revision);
    if (!(await authorize())) throw Error('Settings access not authorized');
    const { repository, storage } = protectedRepository(authorize);
    const marker = (await legacy.get('settingsVaultState')).settingsVaultState;
    if (marker === undefined) {
      if (action !== 'get') throw Error('Settings migration not ready');
      const { managerVaultState, smartJournalVaultState, orchestratorVaultState } =
        await legacy.get(['managerVaultState', 'smartJournalVaultState', 'orchestratorVaultState']);
      await storage.initialize({
        allowCreate:
          managerVaultState === undefined &&
          smartJournalVaultState === undefined &&
          orchestratorVaultState === undefined,
      });
    }
    const result =
      action === 'get'
        ? await repository.migrate()
        : await repository.set(settings, expectedRevision);
    await check(revision);
    if (action === 'set') {
      // Non-content notification only. A failed signal must never restore legacy plaintext.
      await legacy.set({ [signal]: 'vault:' + result.revision });
    }
    await check(revision);
    return result;
  }

  return Object.freeze({
    async get(revision) {
      const captured = revision === undefined ? await admission.capture() : revision;
      return lockApi.request('auto-continue-settings-access', () => execute(captured, 'get'));
    },
    set(revision, settings, expectedRevision) {
      return lockApi.request('auto-continue-settings-access', () =>
        execute(revision, 'set', settings, expectedRevision),
      );
    },
  });
}

function registerSettingsMessages(runtime, access) {
  const pages = ['popup.html', 'options.html', 'orchestrator.html'].map((name) =>
    runtime.getURL(name),
  );
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'GLOBAL_SETTINGS') return;
    if (
      sender.id !== runtime.id ||
      !pages.includes((sender.url || '').split('#')[0]) ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    )
      return;
    Promise.resolve()
      .then(async () => {
        if (!Number.isSafeInteger(message.privacyRevision) || message.privacyRevision < 0)
          throw Error('Invalid consent revision');
        if (message.action === 'get') return access.get(message.privacyRevision);
        if (message.action === 'set' && sender.url.split('#')[0] === runtime.getURL('options.html'))
          return access.set(message.privacyRevision, message.settings, message.expectedRevision);
        throw Error('Unknown settings action');
      })
      .then(
        (value) => respond({ ok: true, ...value }),
        () => respond({ ok: false }),
      );
    return true;
  });
}
