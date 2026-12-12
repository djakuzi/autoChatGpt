'use strict';

// Trusted repository. Before migration, all legacy settings writers must be quiesced.
// Consent changes/reset must use this lock before the Secure Storage lock.
function createGlobalSettingsRepository({
  storage,
  legacy,
  defaults,
  validate,
  authorize,
  lockApi = navigator.locks,
}) {
  const namespace = 'settings';
  const id = 'global';
  const version = 1;
  const marker = 'settingsVaultState';
  const committing = 'v1:committing';
  const ready = 'v1:ready';
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

  function normalize(value) {
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))
      throw Error('Invalid settings');
    const source = value || {};
    if (Object.keys(source).some((key) => !Object.hasOwn(defaults, key)))
      throw Error('Unknown settings field');
    const settings = Object.fromEntries(
      Object.keys(defaults).map((key) => [
        key,
        Object.hasOwn(source, key) ? source[key] : defaults[key],
      ]),
    );
    if (validate(settings)) throw Error('Invalid settings');
    return settings;
  }
  function snapshot(value) {
    return { version, sourcePresent: value !== undefined, revision: 0, settings: normalize(value) };
  }
  function verify(record) {
    if (
      record?.version !== version ||
      typeof record.sourcePresent !== 'boolean' ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 0 ||
      !same(record.settings, normalize(record.settings))
    )
      throw Error('Invalid protected settings');
    return record;
  }
  async function checkConsent() {
    if ((await authorize()) !== true) throw Error('Settings access not authorized');
  }
  function exclusive(action) {
    return lockApi.request('auto-continue-settings-migration', async () => {
      await checkConsent();
      return action();
    });
  }
  async function source() {
    await checkConsent();
    const state = await legacy.get(['settings', marker]);
    if (![undefined, committing, ready].includes(state[marker]))
      throw Error('Unknown settings migration state');
    return state;
  }
  async function protectedRecord() {
    const record = await storage.get(namespace, id);
    if (record === undefined) throw Error('Protected settings missing');
    return verify(record);
  }
  async function current() {
    const state = await source();
    if (state[marker] !== ready || state.settings !== undefined)
      throw Error('Settings migration not ready');
    return protectedRecord();
  }
  function publicValue(record) {
    return { revision: record.revision, settings: record.settings };
  }

  return Object.freeze({
    migrate() {
      return exclusive(async () => {
        let state = await source();
        if (state[marker] === ready) {
          const record = await current();
          await checkConsent();
          return publicValue(record);
        }
        if (state[marker] === undefined) {
          const stage = snapshot(state.settings);
          const existing = await storage.get(namespace, id);
          if (existing === undefined) await storage.set(namespace, id, stage);
          else if (!same(verify(existing), stage))
            throw Error('Legacy settings changed after staging');
          if (!same(await protectedRecord(), stage))
            throw Error('Settings staging verification failed');
          state = await source();
          if (state[marker] !== undefined || !same(snapshot(state.settings), stage))
            throw Error('Legacy settings changed during staging');
          await checkConsent();
          await legacy.set({ [marker]: committing });
        }
        // A crash before or after removing the legacy copy can resume here.
        const record = await protectedRecord();
        state = await source();
        if (state[marker] !== committing || record.revision !== 0)
          throw Error('Invalid settings cutover state');
        if (state.settings !== undefined) {
          if (!same(snapshot(state.settings), record))
            throw Error('Legacy settings changed during cutover');
          await checkConsent();
          await legacy.remove('settings');
        }
        state = await source();
        if (state[marker] !== committing || state.settings !== undefined)
          throw Error('Legacy settings cleanup failed');
        await checkConsent();
        await legacy.set({ [marker]: ready });
        return publicValue(record);
      });
    },
    get() {
      return exclusive(async () => {
        const record = await current();
        await checkConsent();
        return publicValue(record);
      });
    },
    set(settings, expectedRevision) {
      return exclusive(async () => {
        const previous = await current();
        if (previous.revision !== expectedRevision) throw Error('Settings revision conflict');
        if (previous.revision >= Number.MAX_SAFE_INTEGER)
          throw Error('Settings revision exhausted');
        if (settings === undefined) throw Error('Settings required');
        const record = {
          ...previous,
          revision: previous.revision + 1,
          settings: normalize(settings),
        };
        await checkConsent();
        await storage.set(namespace, id, record);
        return publicValue(record);
      });
    },
  });
}
