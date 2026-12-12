'use strict';

// One encrypted record for the four bounded collections; manager serialization owns read/modify/write.
// No tab messaging while this repository holds its lock.
function createManagerStorage({ admission, lifecycle, legacy, vault, lockApi }) {
  const keys = ['managerConfig', 'chatProfiles', 'savedProfiles', 'chatHistory'];
  const marker = 'managerVaultState';
  const signal = 'managerDataRevision';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
  function normalize(data) {
    const value = {
      managerConfig: data.managerConfig === undefined ? {} : data.managerConfig,
      chatProfiles: data.chatProfiles === undefined ? {} : data.chatProfiles,
      savedProfiles: data.savedProfiles === undefined ? {} : data.savedProfiles,
      chatHistory: data.chatHistory === undefined ? [] : data.chatHistory,
    };
    if (
      !object(value.managerConfig) ||
      !object(value.chatProfiles) ||
      !object(value.savedProfiles) ||
      !Array.isArray(value.chatHistory) ||
      Object.keys(value.chatProfiles).length > 200 ||
      Object.keys(value.savedProfiles).length > 30 ||
      value.chatHistory.length > 50
    )
      throw Error('Invalid manager data');
    return value;
  }
  async function check(revision) {
    if (!(await admission.authorize(revision))) throw Error('Manager access not authorized');
  }
  async function source() {
    return legacy.get([
      ...keys,
      marker,
      signal,
      'settingsVaultState',
      'smartJournalVaultState',
      'orchestratorVaultState',
    ]);
  }
  async function protectedRecord(storage) {
    const record = await storage.get('manager', 'persistent');
    if (
      record?.version !== 1 ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 0 ||
      !same(record.data, normalize(record.data))
    )
      throw Error('Protected manager data missing or invalid');
    return record;
  }
  async function migrate(storage, revision) {
    let old = await source();
    if (![undefined, 'committing', 'ready'].includes(old[marker]))
      throw Error('Unknown manager migration state');
    if (old[marker] === undefined) {
      if (old[signal] !== undefined) throw Error('Manager migration marker missing');
      await storage.initialize({
        allowCreate:
          old.settingsVaultState === undefined &&
          old.smartJournalVaultState === undefined &&
          old.orchestratorVaultState === undefined,
      });
      const stage = { version: 1, revision: 0, data: normalize(old) };
      const existing = await storage.get('manager', 'persistent');
      if (existing === undefined) await storage.set('manager', 'persistent', stage);
      else if (!same(existing, stage)) throw Error('Manager migration source changed');
      if (!same(await protectedRecord(storage), stage))
        throw Error('Manager migration verification failed');
      old = await source();
      if (old[marker] !== undefined || !same(normalize(old), stage.data))
        throw Error('Manager migration source changed');
      await check(revision);
      await legacy.set({ [marker]: 'committing' });
    }
    const record = await protectedRecord(storage);
    old = await source();
    if (old[marker] === 'committing') {
      if (
        record.revision !== 0 ||
        keys.some((key) => old[key] !== undefined && !same(old[key], record.data[key]))
      )
        throw Error('Manager migration source changed');
      await check(revision);
      await legacy.remove(keys);
      old = await source();
      if (old[marker] !== 'committing' || keys.some((key) => old[key] !== undefined))
        throw Error('Manager migration cleanup failed');
      await check(revision);
      await legacy.set({ [marker]: 'ready' });
    } else if (old[marker] !== 'ready' || keys.some((key) => old[key] !== undefined)) {
      throw Error('Manager migration not ready');
    }
    return record;
  }

  async function run(revision, patch) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw Error('Invalid consent revision');
    return lockApi.request('auto-continue-manager-storage', async () => {
      await check(revision);
      if (patch && Object.keys(patch).some((key) => !keys.includes(key)))
        throw Error('Unknown manager field');
      if (revision === 0) {
        const old = await source();
        if (old[marker] !== undefined || old[signal] !== undefined)
          throw Error('Protected manager data cannot use preview');
        const data = normalize({ ...old, ...patch });
        if (patch) {
          await check(revision);
          await legacy.set(patch);
        }
        await check(revision);
        return data;
      }
      const authorize = () => lifecycle.authorize(revision);
      if (!(await authorize())) throw Error('Manager access not authorized');
      const storage = vault(authorize);
      let record = await migrate(storage, revision);
      if (patch) {
        if (record.revision >= Number.MAX_SAFE_INTEGER) throw Error('Manager revision exhausted');
        record = {
          version: 1,
          revision: record.revision + 1,
          data: normalize({ ...record.data, ...patch }),
        };
        await check(revision);
        await storage.set('manager', 'persistent', record);
        await check(revision);
        await legacy.set({ [signal]: record.revision });
      }
      await check(revision);
      return record.data;
    });
  }

  return Object.freeze({
    async get(revision) {
      return run(revision === undefined ? await admission.capture() : revision);
    },
    async set(patch, revision) {
      return run(revision === undefined ? await admission.capture() : revision, patch);
    },
  });
}

function registerManagerStorageMessages(runtime, storage) {
  const pages = ['popup.html', 'dashboard.html'].map((name) => runtime.getURL(name));
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'MANAGER_DATA') return;
    if (
      sender.id !== runtime.id ||
      !pages.includes((sender.url || '').split('#')[0]) ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    )
      return;
    if (
      message.action !== 'get' ||
      !Number.isSafeInteger(message.privacyRevision) ||
      message.privacyRevision < 0
    ) {
      respond({ ok: false });
      return;
    }
    storage.get(message.privacyRevision).then(
      (data) =>
        respond({
          ok: true,
          data:
            sender.url.split('#')[0] === runtime.getURL('popup.html')
              ? { chatProfiles: data.chatProfiles, savedProfiles: data.savedProfiles }
              : { chatHistory: data.chatHistory },
        }),
      () => respond({ ok: false }),
    );
    return true;
  });
}
