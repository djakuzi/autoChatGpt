'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({
  DEFAULTS: { message: 'default' },
  validateSettings: (s) => typeof s.message !== 'string',
});
vm.runInContext(fs.readFileSync('src/platform/chrome/settings-access.js', 'utf8'), context);
const create = vm.runInContext('createSettingsAccess', context);
const register = vm.runInContext('registerSettingsMessages', context);

function fixture() {
  let revision = 0;
  let strict = false;
  let fail = false;
  let reads = 0;
  let initialized = 0;
  let allowCreate;
  let value = { settings: { message: 'protected' }, revision: 0 };
  const local = { settings: { message: 'legacy' } };
  const queues = new Map();
  const lockApi = {
    request(name, action) {
      const result = (queues.get(name) || Promise.resolve()).then(action);
      queues.set(
        name,
        result.catch(() => {}),
      );
      return result;
    },
  };
  const legacy = {
    async get() {
      reads++;
      return structuredClone(local);
    },
    async set(data) {
      Object.assign(local, structuredClone(data));
    },
  };
  const admission = {
    capture: async () => revision,
    authorize: async (r) => revision !== null && r === revision,
  };
  const lifecycle = { authorize: async (r) => strict && admission.authorize(r) };
  const access = create({
    admission,
    lifecycle,
    legacy,
    lockApi,
    protectedRepository(authorize) {
      return {
        storage: {
          async initialize(options) {
            allowCreate = options.allowCreate;
            assert.equal(await authorize(), true);
            initialized++;
          },
        },
        repository: {
          async migrate() {
            assert.equal(await authorize(), true);
            if (fail) throw Error('Vault missing');
            local.settingsVaultState = 'v1:ready';
            delete local.settings;
            return value;
          },
          async set(settings, expected) {
            assert.equal(await authorize(), true);
            if (expected !== value.revision) throw Error('Settings revision conflict');
            value = { settings, revision: expected + 1 };
            return value;
          },
        },
      };
    },
  });
  return {
    access,
    local,
    reads: () => reads,
    initialized: () => initialized,
    allowCreate: () => allowCreate,
    setRevision: (r) => (revision = r),
    strict: () => (strict = true),
    fail: () => (fail = true),
  };
}

test('draft access never creates vault keys and uses revision checks for writes', async () => {
  const f = fixture();
  assert.equal((await f.access.get(0)).settings.message, 'legacy');
  await f.access.set(0, { message: 'new' }, 0);
  await assert.rejects(f.access.set(0, { message: 'stale' }, 0), /revision conflict/);
  assert.equal(f.local.settings.message, 'new');
  assert.equal(f.initialized(), 0);
  f.local.settingsVaultState = 'v1:ready';
  await assert.rejects(f.access.get(0), /cannot use preview/);
});

test('denied or stale consent blocks access before reading storage', async () => {
  const f = fixture();
  f.setRevision(null);
  await assert.rejects(f.access.get(), /Invalid consent revision/);
  f.setRevision(2);
  await assert.rejects(f.access.get(1), /not authorized/);
  await assert.rejects(f.access.get(2), /not authorized/);
  assert.equal(f.reads(), 0);
});

test('protected branch uses verified migration and never falls back to plaintext', async () => {
  const f = fixture();
  f.setRevision(1);
  f.strict();
  await assert.rejects(f.access.set(1, { message: 'new' }, 0), /migration not ready/);
  assert.equal(f.initialized(), 0);
  assert.equal((await f.access.get(1)).settings.message, 'protected');
  assert.equal(f.initialized(), 1);
  assert.equal(f.local.settings, undefined);
  await f.access.set(1, { message: 'secret' }, 0);
  assert.equal(f.local.settingsChangeRevision, 'vault:1');
  f.fail();
  await assert.rejects(f.access.get(1), /Vault missing/);
  assert.equal(f.initialized(), 1);
  assert.equal(f.local.settings, undefined);
});

test('only trusted Options may write and requests carry the consent revision', async () => {
  let listener;
  const f = fixture();
  const runtime = {
    id: 'test',
    getURL: (file) => 'chrome-extension://test/' + file,
    onMessage: { addListener: (fn) => (listener = fn) },
  };
  register(runtime, f.access);
  const ask = (file, message, extra = {}) =>
    new Promise((resolve) => {
      const sender = { id: 'test', url: runtime.getURL(file), frameId: 0, ...extra };
      if (!listener({ type: 'GLOBAL_SETTINGS', ...message }, sender, resolve)) resolve(null);
    });
  const write = {
    action: 'set',
    privacyRevision: 0,
    settings: { message: 'new' },
    expectedRevision: 0,
  };
  assert.equal(await ask('privacy.html', write), null);
  assert.equal(await ask('options.html', write, { frameId: 1 }), null);
  assert.equal((await ask('popup.html', write)).ok, false);
  assert.equal((await ask('options.html', { ...write, privacyRevision: 1 })).ok, false);
  assert.equal((await ask('options.html', write)).ok, true);
  assert.equal(
    (await ask('orchestrator.html', { action: 'get', privacyRevision: 0 })).settings.message,
    'new',
  );
});

test('Orchestrator migration marker prevents settings from creating replacement keys', async () => {
  const f = fixture();
  f.setRevision(1);
  f.strict();
  f.local.orchestratorVaultState = 'copying';
  await f.access.get(1);
  assert.equal(f.allowCreate(), false);
});
