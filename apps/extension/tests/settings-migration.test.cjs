'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const context = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../src/platform/chrome/settings-migration.js'), 'utf8'),
  context,
);
const create = vm.runInContext('createGlobalSettingsRepository', context);

function fixture(initial) {
  const local = initial === undefined ? {} : { settings: structuredClone(initial) };
  let protectedValue;
  let reads = 0;
  let writes = 0;
  let allowed = true;
  let failWrite = false;
  let failRemove = false;
  let failReady = false;
  let changeDuringWrite;
  let queue = Promise.resolve();
  const defaults = { message: 'Дальше', delay: 3000, theme: 'system' };
  const validate = (value) =>
    typeof value.message !== 'string' || !Number.isInteger(value.delay) ? 'invalid' : null;
  const storage = {
    async get() {
      if (!allowed) throw Error('Vault access not authorized');
      return structuredClone(protectedValue);
    },
    async set(_namespace, _id, value) {
      if (failWrite) throw Error('Write failed');
      writes++;
      protectedValue = structuredClone(value);
      if (changeDuringWrite) local.settings = changeDuringWrite;
    },
  };
  const legacy = {
    async get() {
      reads++;
      return structuredClone(local);
    },
    async set(value) {
      if (failReady && value.settingsVaultState === 'v1:ready') throw Error('Ready failed');
      Object.assign(local, value);
    },
    async remove(key) {
      if (failRemove) throw Error('Remove failed');
      delete local[key];
    },
  };
  const lockApi = {
    request(_name, action) {
      const result = queue.then(action);
      queue = result.catch(() => {});
      return result;
    },
  };
  return {
    repository: () =>
      create({ storage, legacy, defaults, validate, authorize: () => allowed, lockApi }),
    local,
    protectedValue: () => protectedValue,
    reads: () => reads,
    writes: () => writes,
    loseRecord() {
      protectedValue = undefined;
    },
    changeOnWrite(value) {
      changeDuringWrite = value;
    },
    setConsent(value) {
      allowed = value;
    },
    failWrite(value) {
      failWrite = value;
    },
    failRemove(value) {
      failRemove = value;
    },
    failReady(value) {
      failReady = value;
    },
  };
}
const plain = (value) => JSON.parse(JSON.stringify(value));

test('settings cutover preserves fields and removes verified legacy data', async () => {
  const initial = { message: 'Приватная инструкция', delay: 42 };
  const model = fixture(initial);
  await assert.rejects(model.repository().get(), /not ready/);
  const result = await model.repository().migrate();
  assert.deepEqual(plain(result), { revision: 0, settings: { ...initial, theme: 'system' } });
  assert.deepEqual(model.local, { settingsVaultState: 'v1:ready' });
  assert.deepEqual(plain(await model.repository().get()), plain(result));
});

test('concurrent cutover is idempotent and uses one protected record', async () => {
  const model = fixture({ message: 'custom' });
  await Promise.all(Array.from({ length: 12 }, () => model.repository().migrate()));
  assert.equal(model.writes(), 1);
  assert.equal(model.local.settingsVaultState, 'v1:ready');
});

test('fresh installation persists defaults once', async () => {
  const model = fixture(undefined);
  const result = await model.repository().migrate();
  assert.equal(model.protectedValue().sourcePresent, false);
  assert.equal(result.settings.delay, 3000);
  assert.equal(model.local.settings, undefined);
});

test('invalid and unknown legacy fields remain intact', async () => {
  for (const value of [null, [], { delay: 'bad' }, { unknown: true }]) {
    const model = fixture(value);
    await assert.rejects(model.repository().migrate(), /settings/i);
    assert.equal(model.writes(), 0);
    assert.deepEqual(model.local.settings, value);
    assert.equal(model.local.settingsVaultState, undefined);
  }
});

test('legacy edits during or after staging never silently overwrite either copy', async () => {
  const model = fixture({ message: 'old' });
  model.changeOnWrite({ message: 'new' });
  await assert.rejects(model.repository().migrate(), /changed during staging/);
  assert.equal(model.local.settings.message, 'new');
  assert.equal(model.protectedValue().settings.message, 'old');
  await assert.rejects(model.repository().migrate(), /changed after staging/);
});

test('denied consent prevents reading and writing settings', async () => {
  const model = fixture({ message: 'private' });
  model.setConsent(false);
  await assert.rejects(model.repository().migrate(), /not authorized/);
  assert.equal(model.reads(), 0);
  assert.equal(model.writes(), 0);
  model.setConsent(true);
  await model.repository().migrate();
  model.setConsent(false);
  await assert.rejects(model.repository().get(), /not authorized/);
  await assert.rejects(model.repository().set({ message: 'new' }, 0), /not authorized/);
});

test('failed staging preserves legacy data and leaves no ready marker', async () => {
  const model = fixture({ message: 'private' });
  model.failWrite(true);
  await assert.rejects(model.repository().migrate(), /Write failed/);
  assert.equal(model.protectedValue(), undefined);
  assert.equal(model.local.settings.message, 'private');
  assert.equal(model.local.settingsVaultState, undefined);
});

test('cutover resumes after failed deletion without rewriting the protected copy', async () => {
  const model = fixture({ message: 'private' });
  model.failRemove(true);
  await assert.rejects(model.repository().migrate(), /Remove failed/);
  assert.equal(model.local.settingsVaultState, 'v1:committing');
  assert.equal(model.local.settings.message, 'private');
  await assert.rejects(model.repository().get(), /not ready/);
  model.failRemove(false);
  await model.repository().migrate();
  assert.equal(model.writes(), 1);
  assert.equal(model.local.settingsVaultState, 'v1:ready');
});

test('cutover resumes if the browser stopped after deletion but before ready marker', async () => {
  const model = fixture({ message: 'private' });
  model.failReady(true);
  await assert.rejects(model.repository().migrate(), /Ready failed/);
  assert.equal(model.local.settings, undefined);
  assert.equal(model.local.settingsVaultState, 'v1:committing');
  model.failReady(false);
  assert.equal((await model.repository().migrate()).settings.message, 'private');
  assert.equal(model.writes(), 1);
});

test('lost protected record and resurrected legacy settings fail closed', async () => {
  const model = fixture({ message: 'private' });
  await model.repository().migrate();
  model.local.settings = { message: 'old' };
  await assert.rejects(model.repository().get(), /not ready/);
  await assert.rejects(model.repository().migrate(), /not ready/);
  delete model.local.settings;
  model.loseRecord();
  await assert.rejects(model.repository().migrate(), /Protected settings missing/);
  assert.equal(model.writes(), 1);
});

test('revision conflicts prevent an old editor from overwriting newer settings', async () => {
  const model = fixture({ message: 'old' });
  await model.repository().migrate();
  const first = await model.repository().set({ message: 'new' }, 0);
  assert.equal(first.revision, 1);
  await assert.rejects(model.repository().set({ message: 'stale' }, 0), /revision conflict/);
  assert.equal((await model.repository().get()).settings.message, 'new');
  model.failWrite(true);
  await assert.rejects(model.repository().set({ message: 'failed' }, 1), /Write failed/);
  assert.equal((await model.repository().get()).revision, 1);
});
