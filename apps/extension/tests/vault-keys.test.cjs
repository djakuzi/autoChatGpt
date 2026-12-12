'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');
const context = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob });
for (const name of ['vault-crypto', 'vault-keys']) {
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../src/platform/chrome', name + '.js'), 'utf8'),
    context,
  );
}
const crypto = vm.runInContext('createVaultCrypto()', context);
const repository = vm.runInContext('createVaultKeyRepository', context);

// Model only: FIFO readwrite transactions, structured clone, commit and rollback.
// This does not substitute for IndexedDB or service worker tests in Chrome.
function databaseModel() {
  const records = new Map();
  let queue = Promise.resolve();
  let created = false;
  let failWrite = false;
  const api = {
    open() {
      const request = {};
      setImmediate(() => {
        request.result = {
          createObjectStore() {
            created = true;
          },
          close() {},
          transaction() {
            const pending = [];
            const tx = {
              abort() {
                aborted = true;
              },
              objectStore() {
                return {
                  get(key) {
                    const read = {};
                    pending.push((copy) => {
                      read.result = structuredClone(copy.get(key));
                      read.onsuccess?.();
                    });
                    return read;
                  },
                  add(value, key) {
                    pending.push((copy) => {
                      if (copy.has(key) || failWrite) throw Error('Simulated write failure');
                      copy.set(key, structuredClone(value));
                    });
                  },
                };
              },
            };
            let aborted = false;
            queue = queue.then(() => {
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
        if (!created) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  return {
    api,
    records,
    failNextWrites(value) {
      failWrite = value;
    },
  };
}

test('key repository requires explicit initialization of an empty database', async () => {
  const { api, records } = databaseModel();
  const repo = repository(crypto, api);
  await assert.rejects(repo.load(), /Vault keys missing/);
  assert.equal(records.size, 0);
  const session = await repo.load({ allowCreate: true });
  assert.equal(records.size, 2);
  assert.equal(typeof session.seal, 'function');
  assert.deepEqual(Object.keys(session).sort(), ['index', 'open', 'seal']);
});

test('key repository restores structured-cloned keys in a new instance', async () => {
  const { api, records } = databaseModel();
  const first = await repository(crypto, api).load({ allowCreate: true });
  const record = await first.seal('tasks', 'one', 'Приватный тест');
  const restored = await repository(crypto, api).load();
  assert.equal(await restored.open('tasks', 'one', record), 'Приватный тест');
  assert.equal(await restored.index('chat', 'one'), await first.index('chat', 'one'));
  for (const key of [records.get('active').dataKey, records.get('active').indexKey]) {
    assert.equal(key.extractable, false);
    await assert.rejects(webcrypto.subtle.exportKey('raw', key));
  }
});

test('concurrent initialization returns one persistent key pair', async () => {
  const { api, records } = databaseModel();
  const sessions = await Promise.all(
    Array.from({ length: 24 }, () => repository(crypto, api).load({ allowCreate: true })),
  );
  const ids = await Promise.all(sessions.map((session) => session.index('chat', 'one')));
  assert.equal(new Set(ids).size, 1);
  assert.equal(records.size, 2);
  const sealed = await sessions[0].seal('tasks', 'one', 'value');
  assert.equal(await sessions[23].open('tasks', 'one', sealed), 'value');
});

test('partial key loss or corruption never silently replaces existing keys', async () => {
  for (const key of ['active', 'identity']) {
    const { api, records } = databaseModel();
    const repo = repository(crypto, api);
    await repo.load({ allowCreate: true });
    records.delete(key);
    await assert.rejects(repo.load(), /Vault key identity missing or inconsistent/);
    await assert.rejects(
      repo.load({ allowCreate: true }),
      /Vault key identity missing or inconsistent/,
    );
    assert.equal(records.size, 1);
  }
  const { api, records } = databaseModel();
  const repo = repository(crypto, api);
  await repo.load({ allowCreate: true });
  records.get('active').dataKey = null;
  await assert.rejects(repo.load({ allowCreate: true }), /Invalid vault keys/);
  assert.equal(records.get('active').dataKey, null);
});

test('total loss fails closed unless the caller explicitly authorizes initialization', async () => {
  const { api, records } = databaseModel();
  const repo = repository(crypto, api);
  await repo.load({ allowCreate: true });
  records.clear();
  await assert.rejects(repo.load(), /Vault keys missing/);
  assert.equal(records.size, 0);
});

test('failed writes are rolled back and cannot return a usable session', async () => {
  const model = databaseModel();
  const repo = repository(crypto, model.api);
  model.failNextWrites(true);
  await assert.rejects(repo.load({ allowCreate: true }), /Simulated write failure/);
  assert.equal(model.records.size, 0);
  model.failNextWrites(false);
  await repo.load({ allowCreate: true });
  assert.equal(model.records.size, 2);
});
