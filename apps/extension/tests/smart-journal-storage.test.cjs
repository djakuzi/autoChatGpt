'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync('src/platform/chrome/smart-journal-storage.js', 'utf8'), context);
const create = vm.runInContext('createSmartJournalStorage', context);

function fixture() {
  let revision = 1;
  let record;
  let failure = '';
  let allowCreate;
  let queue = Promise.resolve();
  const local = {
    smartAttempts: {
      'chat:x': { state: 'reserved', attemptId: 'attempt', turnKey: 'turn', at: 1 },
      'chat:y': {
        state: 'confirmed',
        attemptId: 'other',
        turnKey: 'previous',
        at: 2,
        checkpoint: { settings: { message: 'private prompt' } },
      },
    },
  };
  const clone = (value) => structuredClone(value);
  const legacy = {
    get: async () => clone(local),
    async set(value) {
      if (value.smartJournalVaultState === failure) throw Error('Fixture interruption');
      Object.assign(local, clone(value));
    },
    async remove(keys) {
      for (const key of keys) delete local[key];
    },
  };
  const admission = { authorize: async (r) => r === revision };
  function open() {
    return create({
      admission,
      lifecycle: admission,
      legacy,
      lockApi: {
        request(_name, action) {
          const result = queue.then(action, action);
          queue = result.catch(() => {});
          return result;
        },
      },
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

test('migration preserves reserved records and checkpoints after interrupted cleanup', async () => {
  const f = fixture();
  const original = structuredClone(f.local.smartAttempts);
  f.fail('ready');
  await assert.rejects(f.open().get(1), /interruption/);
  assert.equal(f.local.smartJournalVaultState, 'committing');
  assert.equal(f.local.smartAttempts, undefined);
  assert.deepEqual(f.record().data, original);
  f.fail('');
  const record = await f.open().get(1);
  assert.deepEqual(record.data, original);
  assert.equal(f.local.smartJournalVaultState, 'ready');
});

test('journal revision serializes competing writes without falling back to plaintext', async () => {
  const f = fixture();
  const store = f.open();
  const record = await store.get(1);
  const next = structuredClone(record.data);
  next['chat:x'].state = 'reviewed';
  const outcomes = await Promise.allSettled([
    store.set(1, record.revision, next),
    store.set(1, record.revision, record.data),
  ]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.record().data['chat:x'].state, 'reviewed');
  assert.equal(f.local.smartJournalRevision, 1);
  assert.equal(f.local.smartAttempts, undefined);
});

test('stale consent, preview and missing protected record fail closed', async () => {
  const f = fixture();
  await f.open().get(1);
  f.revision(2);
  await assert.rejects(f.open().get(1), /not authorized/);
  await assert.rejects(f.open().get(0), /Invalid consent revision/);
  f.loseRecord();
  await assert.rejects(f.open().get(2), /missing or invalid/);
  assert.equal(f.local.smartAttempts, undefined);
});

test('migration refuses changed source and prevents new key after manager cutover', async () => {
  const f = fixture();
  f.local.managerVaultState = 'ready';
  f.fail('committing');
  await assert.rejects(f.open().get(1), /interruption/);
  assert.equal(f.allowCreate(), false);
  f.local.smartAttempts['chat:x'].state = 'reviewed';
  f.fail('');
  await assert.rejects(f.open().get(1), /source changed/);
  assert.equal(f.local.smartAttempts['chat:x'].state, 'reviewed');
});

test('unknown journal state is not silently discarded during migration', async () => {
  const f = fixture();
  f.local.smartAttempts['chat:x'].state = 'unknown';
  await assert.rejects(f.open().get(1), /Invalid smart journal entry/);
  assert.equal(f.local.smartAttempts['chat:x'].state, 'unknown');
  assert.equal(f.local.smartJournalVaultState, undefined);
});

test('Orchestrator cutover prevents journal from creating replacement keys', async () => {
  const f = fixture();
  f.local.orchestratorVaultState = 'ready';
  await f.open().get(1);
  assert.equal(f.allowCreate(), false);
});
