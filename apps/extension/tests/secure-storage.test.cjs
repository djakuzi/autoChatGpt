'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');
const context = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob });
for (const name of ['vault-crypto', 'vault-keys', 'secure-storage']) {
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../src/platform/chrome', name + '.js'), 'utf8'),
    context,
  );
}
const crypto = vm.runInContext('createVaultCrypto()', context);
const createKeys = vm.runInContext('createVaultKeyRepository', context);
const createStorage = vm.runInContext('createSecureStorage', context);

// Model of durable commits and one origin-wide Web Lock. Not a real browser implementation.
function fixture() {
  const databases = new Map();
  let transactionQueue = Promise.resolve();
  let lockQueue = Promise.resolve();
  let consent = true;
  let failRecordWrite = false;
  let quotaFailure = false;
  const databaseApi = {
    open(name) {
      const request = {};
      setImmediate(() => {
        const fresh = !databases.has(name);
        if (fresh) databases.set(name, new Map());
        const records = databases.get(name);
        request.result = {
          createObjectStore() {},
          close() {},
          transaction() {
            let aborted = false;
            const pending = [];
            const read = (action) => {
              const result = {};
              pending.push((copy) => {
                result.result = structuredClone(action(copy));
                result.onsuccess?.();
              });
              return result;
            };
            const write = (value, key, add) => {
              pending.push((copy) => {
                if (add && copy.has(key)) throw Error('Duplicate key');
                if (quotaFailure && key.startsWith('record:')) {
                  const error = Error('Fixture disk quota exceeded');
                  error.name = 'QuotaExceededError';
                  throw error;
                }
                if (failRecordWrite && key.startsWith('record:')) throw Error('Write failed');
                copy.set(key, structuredClone(value));
              });
            };
            const tx = {
              abort() {
                aborted = true;
              },
              objectStore() {
                return {
                  get: (key) => read((copy) => copy.get(key)),
                  count: () => read((copy) => copy.size),
                  add: (value, key) => write(value, key, true),
                  put: (value, key) => write(value, key, false),
                  delete(key) {
                    pending.push((copy) => copy.delete(key));
                  },
                };
              },
            };
            transactionQueue = transactionQueue.then(() => {
              const copy = new Map(records);
              try {
                for (const operation of pending) {
                  if (aborted) break;
                  operation(copy);
                }
              } catch (error) {
                aborted = true;
                tx.error = error;
              }
              if (aborted) tx.onabort?.();
              else {
                records.clear();
                for (const [key, value] of copy) records.set(key, value);
                tx.oncomplete?.();
              }
            });
            return tx;
          },
        };
        if (fresh) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  const lockApi = {
    request(_name, action) {
      const result = lockQueue.then(action);
      lockQueue = result.catch(() => {});
      return result;
    },
  };
  return {
    keys: () => databases.get('auto-continue-vault-keys'),
    data: () => databases.get('auto-continue-vault-data'),
    storage: () =>
      createStorage(createKeys(crypto, databaseApi), () => consent, databaseApi, lockApi),
    setConsent(value) {
      consent = value;
    },
    quotaFailure(value) {
      quotaFailure = value;
    },
    failRecordWrite(value) {
      failRecordWrite = value;
    },
  };
}

test('secure storage requires consent and explicit initialization', async () => {
  const model = fixture();
  const storage = model.storage();
  model.setConsent(false);
  await assert.rejects(storage.initialize({ allowCreate: true }), /not authorized/);
  assert.equal(model.keys(), undefined);
  assert.equal(model.data(), undefined);
  model.setConsent(true);
  await assert.rejects(storage.get('tasks', 'one'), /not initialized/);
  await assert.rejects(storage.initialize(), /not initialized/);
  await storage.initialize({ allowCreate: true });
  assert.equal(await storage.get('tasks', 'one'), undefined);
  assert.equal(model.keys().size, 2);
});

test('secure storage persists only encrypted values and opaque record keys', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  const id = 'private-chat-identifier';
  const value = { prompt: 'Приватный промпт', result: ['result'] };
  await storage.set('tasks', id, value);
  const disk = JSON.stringify([...model.data()]);
  assert.ok(!disk.includes(id));
  assert.ok(!disk.includes(value.prompt));
  assert.ok(!disk.includes('result'));
  const restored = model.storage();
  await restored.initialize();
  assert.equal(JSON.stringify(await restored.get('tasks', id)), JSON.stringify(value));
  assert.equal(await restored.get('profiles', id), undefined);
  await restored.remove('tasks', id);
  assert.equal(await restored.get('tasks', id), undefined);
  assert.equal(model.data().get('meta').writes, 1);
});

test('concurrent clients share the same initialization and write budget', async () => {
  const model = fixture();
  const clients = Array.from({ length: 16 }, () => model.storage());
  await Promise.all(clients.map((client) => client.initialize({ allowCreate: true })));
  await Promise.all(clients.map((client, i) => client.set('tasks', String(i), i)));
  assert.equal(model.keys().size, 2);
  assert.equal(model.data().get('meta').writes, 16);
  assert.equal(model.data().size, 17);
  assert.deepEqual(
    await Promise.all(clients.map((client, i) => client.get('tasks', String(i)))),
    Array.from({ length: 16 }, (_, i) => i),
  );
});

test('existing data never permits silent replacement after key loss', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'value');
  model.keys().clear();
  await assert.rejects(storage.initialize({ allowCreate: true }), /Vault keys missing/);
  await assert.rejects(storage.get('tasks', 'one'), /Vault keys missing/);
  assert.equal(model.keys().size, 0);
  assert.equal(model.data().size, 2);
});

test('missing metadata or a mismatched key pair blocks access', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'value');
  const header = model.data().get('meta');
  model.data().delete('meta');
  await assert.rejects(storage.initialize({ allowCreate: true }), /metadata missing/);
  model.data().set('meta', { ...header, fingerprint: 'wrong' });
  await assert.rejects(storage.get('tasks', 'one'), /identity mismatch/);
  model.data().clear();
  await assert.rejects(storage.initialize({ allowCreate: true }), /metadata lost/);
  assert.equal(model.keys().size, 2);
});

test('revoked consent blocks subsequent operations without deleting data', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'value');
  model.setConsent(false);
  await assert.rejects(storage.get('tasks', 'one'), /not authorized/);
  await assert.rejects(storage.set('tasks', 'one', 'new'), /not authorized/);
  await assert.rejects(storage.remove('tasks', 'one'), /not authorized/);
  model.setConsent(true);
  assert.equal(await storage.get('tasks', 'one'), 'value');
});

test('failed writes consume budget but preserve the previously committed value', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'old');
  model.failRecordWrite(true);
  await assert.rejects(storage.set('tasks', 'one', 'new'), /Write failed/);
  assert.equal(await storage.get('tasks', 'one'), 'old');
  assert.equal(model.data().get('meta').writes, 2);
  model.failRecordWrite(false);
  await storage.set('tasks', 'one', 'new');
  assert.equal(await storage.get('tasks', 'one'), 'new');
});

test('exhausted budget rejects further encryption without deleting data', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'old');
  model.data().get('meta').writes = 1000000;
  await assert.rejects(storage.set('tasks', 'one', 'new'), /budget exhausted/);
  assert.equal(await storage.get('tasks', 'one'), 'old');
});

test('batch commits related encrypted records atomically and rejects stale expectations', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  const task = { prompt: 'private batch task', step: 1 };
  const summary = { title: 'private batch title', step: 1 };
  await storage.batch([
    { namespace: 'tasks', id: 'one', expected: undefined, value: task },
    { namespace: 'summaries', id: 'one', expected: undefined, value: summary },
  ]);
  assert.equal(model.data().get('meta').writes, 2);
  assert.ok(!JSON.stringify([...model.data()]).includes(task.prompt));
  assert.ok(!JSON.stringify([...model.data()]).includes(summary.title));
  await assert.rejects(
    storage.batch([
      { namespace: 'tasks', id: 'one', expected: task, value: { ...task, step: 2 } },
      { namespace: 'summaries', id: 'one', expected: undefined, remove: true },
    ]),
    /revision conflict/,
  );
  assert.equal((await storage.get('tasks', 'one')).step, 1);
  assert.equal((await storage.get('summaries', 'one')).step, 1);
  assert.equal(model.data().get('meta').writes, 2);
  await storage.batch([
    { namespace: 'tasks', id: 'one', expected: task, remove: true },
    { namespace: 'summaries', id: 'one', expected: summary, remove: true },
  ]);
  assert.equal(await storage.get('tasks', 'one'), undefined);
  assert.equal(await storage.get('summaries', 'one'), undefined);
  assert.equal(model.data().get('meta').writes, 2);
});

test('batch abort preserves deleted and updated records while consuming write budget', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'old task');
  await storage.set('summaries', 'one', 'old summary');
  model.failRecordWrite(true);
  await assert.rejects(
    storage.batch([
      { namespace: 'tasks', id: 'one', expected: 'old task', remove: true },
      { namespace: 'summaries', id: 'one', expected: 'old summary', value: 'new summary' },
    ]),
    /Write failed/,
  );
  assert.equal(await storage.get('tasks', 'one'), 'old task');
  assert.equal(await storage.get('summaries', 'one'), 'old summary');
  assert.equal(model.data().get('meta').writes, 3);
});

test('batch rejects duplicate records, missing expectations, exhausted budget and denied consent', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  const change = { namespace: 'tasks', id: 'one', expected: undefined, value: 'new' };
  await assert.rejects(storage.batch([change, change]), /Duplicate/);
  await assert.rejects(storage.batch([{ namespace: 'tasks', id: 'one', value: 'new' }]), /Invalid/);
  model.data().get('meta').writes = 1000000;
  await assert.rejects(storage.batch([change]), /budget exhausted/);
  model.setConsent(false);
  await assert.rejects(storage.batch([change]), /not authorized/);
  assert.equal(model.data().size, 1);
});

test('batch validates remaining budget and CAS before the cross-store hook', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('tasks', 'one', 'old');
  let calls = 0;
  const beforeCommit = async () => {
    calls++;
  };
  const change = { namespace: 'tasks', id: 'one', expected: 'old', value: 'new' };
  await assert.rejects(
    storage.batch([{ ...change, expected: 'wrong' }], { beforeCommit }),
    /revision conflict/,
  );
  model.data().get('meta').writes = 999998;
  await assert.rejects(
    storage.batch([change], { beforeCommit, minimumWrites: 3 }),
    /budget exhausted/,
  );
  assert.equal(calls, 0);
  assert.equal(model.data().get('meta').writes, 999998);
  await storage.batch([change], { beforeCommit, minimumWrites: 2 });
  assert.equal(calls, 1);
  assert.equal(model.data().get('meta').writes, 999999);
  assert.equal(await storage.get('tasks', 'one'), 'new');
});

test('quota failure after source hook preserves all previous Vault records and reserved budget', async () => {
  const model = fixture();
  const storage = model.storage();
  await storage.initialize({ allowCreate: true });
  await storage.set('migration', 'proof', 'verified proof');
  await storage.set('migration', 'checkpoint', 1);
  const changes = [
    { namespace: 'migration', id: 'proof', expected: 'verified proof', remove: true },
    { namespace: 'migration', id: 'checkpoint', expected: 1, value: 2 },
  ];
  let sourceReceipt = 0;
  const beforeCommit = async () => {
    sourceReceipt = 2;
  };
  model.quotaFailure(true);
  await assert.rejects(storage.batch(changes, { beforeCommit }), { name: 'QuotaExceededError' });
  assert.equal(sourceReceipt, 2);
  assert.equal(await storage.get('migration', 'proof'), 'verified proof');
  assert.equal(await storage.get('migration', 'checkpoint'), 1);
  assert.equal(model.data().get('meta').writes, 3);
  model.quotaFailure(false);
  await model.storage().batch(changes, { beforeCommit });
  assert.equal(sourceReceipt, 2);
  assert.equal(await storage.get('migration', 'proof'), undefined);
  assert.equal(await storage.get('migration', 'checkpoint'), 2);
  assert.equal(model.data().get('meta').writes, 4);
});
