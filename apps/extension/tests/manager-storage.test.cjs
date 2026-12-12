'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync('src/platform/chrome/manager-storage.js', 'utf8'), context);
const create = vm.runInContext('createManagerStorage', context);
const register = vm.runInContext('registerManagerStorageMessages', context);

function fixture() {
  let revision = 1;
  let record;
  let failure = '';
  let allowCreate;
  const local = {
    managerConfig: { limit: 3 },
    chatProfiles: { 'chat:x': { name: 'Private chat' } },
    savedProfiles: { Example: { message: 'Private prompt' } },
    chatHistory: [{ route: '/c/x' }],
  };
  const clone = (value) => structuredClone(value);
  const legacy = {
    get: async () => clone(local),
    async set(value) {
      if (value.managerVaultState === failure) throw Error('Fixture interruption');
      Object.assign(local, clone(value));
    },
    async remove(keys) {
      for (const key of keys) delete local[key];
    },
  };
  const admission = { capture: async () => revision, authorize: async (r) => r === revision };
  function open() {
    return create({
      admission,
      lifecycle: admission,
      legacy,
      lockApi: { request: async (_name, action) => action() },
      vault: () => ({
        async initialize(options) {
          allowCreate = options.allowCreate;
        },
        get: async () => clone(record),
        set: async (_namespace, _id, value) => (record = clone(value)),
      }),
    });
  }
  return {
    open,
    local,
    record: () => record,
    loseRecord: () => (record = undefined),
    fail: (value) => (failure = value),
    revision: (value) => (revision = value),
    allowCreate: () => allowCreate,
  };
}

test('migration verifies the four collections and resumes after legacy removal', async () => {
  const f = fixture();
  const original = structuredClone(f.local);
  f.fail('ready');
  await assert.rejects(f.open().get(1), /interruption/);
  assert.equal(f.local.managerVaultState, 'committing');
  assert.equal(f.local.chatProfiles, undefined);
  assert.deepEqual(f.record().data, original);
  f.fail('');
  const store = f.open();
  assert.deepEqual(await store.get(1), original);
  assert.equal(f.local.managerVaultState, 'ready');
  await store.set({ chatHistory: [] }, 1);
  assert.deepEqual(f.record().data.chatProfiles, original.chatProfiles);
  assert.equal(f.record().revision, 1);
  assert.equal(f.local.managerDataRevision, 1);
  assert.equal(f.local.chatHistory, undefined);
});

test('missing protected data fails closed without recreating a legacy copy', async () => {
  const f = fixture();
  await f.open().get(1);
  f.loseRecord();
  await assert.rejects(f.open().get(1), /missing or invalid/);
  assert.equal(f.local.chatProfiles, undefined);
  f.revision(0);
  await assert.rejects(f.open().get(0), /cannot use preview/);
});

test('migration preserves plaintext on conflict and does not recreate keys after another cutover', async () => {
  const f = fixture();
  f.local.settingsVaultState = 'v1:ready';
  f.fail('committing');
  await assert.rejects(f.open().get(1), /interruption/);
  assert.equal(f.allowCreate(), false);
  f.local.chatProfiles['chat:x'].name = 'Changed';
  f.fail('');
  await assert.rejects(f.open().get(1), /source changed/);
  assert.equal(f.local.chatProfiles['chat:x'].name, 'Changed');
});

test('read-only message bridge limits data by page and rejects stale revisions', async () => {
  const f = fixture();
  let listener;
  const runtime = {
    id: 'test',
    getURL: (file) => 'chrome-extension://test/' + file,
    onMessage: { addListener: (fn) => (listener = fn) },
  };
  register(runtime, f.open());
  const ask = (file, extra = {}) =>
    new Promise((resolve) => {
      const message = { type: 'MANAGER_DATA', action: 'get', privacyRevision: 1, ...extra };
      const sender = { id: 'test', url: runtime.getURL(file), frameId: 0 };
      if (!listener(message, sender, resolve)) resolve(null);
    });
  assert.equal(await ask('options.html'), null);
  assert.equal((await ask('popup.html', { action: 'set' })).ok, false);
  assert.equal((await ask('popup.html', { privacyRevision: 0 })).ok, false);
  const popup = await ask('popup.html');
  assert.equal(popup.data.chatHistory, undefined);
  assert.equal(popup.data.chatProfiles['chat:x'].name, 'Private chat');
  const dashboard = await ask('dashboard.html');
  assert.equal(dashboard.data.chatProfiles, undefined);
  assert.equal(dashboard.data.chatHistory[0].route, '/c/x');
});

test('Orchestrator cutover prevents manager from creating replacement keys', async () => {
  const f = fixture();
  f.local.orchestratorVaultState = 'ready';
  await f.open().get(1);
  assert.equal(f.allowCreate(), false);
});
