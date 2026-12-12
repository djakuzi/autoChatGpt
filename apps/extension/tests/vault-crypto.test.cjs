'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');
const context = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob });
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../src/platform/chrome/vault-crypto.js'), 'utf8'),
  context,
);
const vault = vm.runInContext('createVaultCrypto()', context);
const fixture = vault.create();

test('vault restores Unicode records from structured-cloned keys without a password', async () => {
  const { keyset, session } = await fixture;
  const input = { prompt: 'Конфиденциальный тестовый текст', values: [1, null, true] };
  const record = await session.seal('tasks', 'task1', input);
  assert.ok(!JSON.stringify(record).includes(input.prompt));
  assert.deepEqual(Object.keys(session).sort(), ['index', 'open', 'seal']);
  const restored = await vault.restore(structuredClone(keyset));
  assert.equal(
    JSON.stringify(await restored.open('tasks', 'task1', record)),
    JSON.stringify(input),
  );
  assert.equal(await restored.index('chat', 'id1'), await session.index('chat', 'id1'));
});

test('both generated and cloned keys reject raw and JWK export', async () => {
  const { keyset } = await fixture;
  for (const keys of [keyset, structuredClone(keyset)]) {
    for (const key of [keys.dataKey, keys.indexKey]) {
      assert.equal(key.extractable, false);
      for (const format of ['raw', 'jwk'])
        await assert.rejects(webcrypto.subtle.exportKey(format, key));
    }
  }
});

test('vault rejects missing, unsupported or JSON-serialized keys', async () => {
  const { keyset } = await fixture;
  await assert.rejects(vault.restore(null), /Unsupported vault keyset/);
  await assert.rejects(vault.restore({ ...keyset, version: 1 }), /Unsupported vault keyset/);
  await assert.rejects(vault.restore({ ...keyset, dataKey: null }), /Invalid vault keys/);
  await assert.rejects(vault.restore(JSON.parse(JSON.stringify(keyset))), /Invalid vault keys/);
});

test('vault binds records to namespace and identity', async () => {
  const { session } = await fixture;
  const record = await session.seal('tasks', 'one', 'value');
  await assert.rejects(session.open('projects', 'one', record));
  await assert.rejects(session.open('tasks', 'two', record));
  await assert.rejects(session.open('tasks', 'one', { ...record, version: 1 }));
  await assert.rejects(session.seal('', 'one', 'value'), /Invalid vault label/);
  await assert.rejects(session.seal('tasks', 'one', undefined), /Invalid vault value/);
});

function tamper(value) {
  const bytes = Buffer.from(value, 'base64');
  bytes[0] ^= 1;
  return bytes.toString('base64');
}
test('vault detects tampering of ciphertext, nonce and keyset proof', async () => {
  const { keyset, session } = await fixture;
  const record = await session.seal('tasks', 'one', 'value');
  for (const field of ['ciphertext', 'iv']) {
    await assert.rejects(
      session.open('tasks', 'one', { ...record, [field]: tamper(record[field]) }),
    );
  }
  for (const field of ['check', 'vaultId', 'iv']) {
    await assert.rejects(vault.restore({ ...keyset, [field]: tamper(keyset[field]) }));
  }
});

test('vault uses fresh nonces and separated lookup namespaces', async () => {
  const { session } = await fixture;
  const records = await Promise.all(
    Array.from({ length: 64 }, () => session.seal('tasks', 'one', 'same')),
  );
  assert.equal(new Set(records.map((record) => record.iv)).size, records.length);
  assert.equal(new Set(records.map((record) => record.ciphertext)).size, records.length);
  assert.notEqual(await session.index('chat', 'one'), await session.index('project', 'one'));
  assert.notEqual(await session.index('chat', 'one'), await session.index('chat', 'two'));
});

test('vault rejects independently generated or mixed key pairs', async () => {
  const { keyset, session } = await fixture;
  const other = await vault.create();
  const record = await session.seal('tasks', 'one', 'value');
  await assert.rejects(other.session.open('tasks', 'one', record));
  await assert.rejects(vault.restore({ ...keyset, dataKey: other.keyset.dataKey }));
  await assert.rejects(
    vault.restore({ ...keyset, indexKey: other.keyset.indexKey }),
    /Vault key pair mismatch/,
  );
  assert.notEqual(await session.index('chat', 'one'), await other.session.index('chat', 'one'));
});

test('vault rejects extractable replacement keys', async () => {
  const { keyset } = await fixture;
  const dataKey = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  await assert.rejects(vault.restore({ ...keyset, dataKey }), /Invalid vault keys/);
});

test('chunked encoding preserves canonical Base64 and existing AES-GCM record format', async () => {
  const { keyset, session } = await fixture;
  const encoder = new TextEncoder();
  const context = encoder.encode(
    JSON.stringify(['auto-continue-vault', 2, 'record', keyset.vaultId, 'tasks', 'large']),
  );
  for (const size of [0, 1, 24557, 24558, 24559, 49152, 1048576]) {
    const value = 'x'.repeat(size);
    const record = await session.seal('tasks', 'large', value);
    const bytes = Buffer.from(record.ciphertext, 'base64');
    assert.equal(bytes.toString('base64'), record.ciphertext);
    const iv = Buffer.from(record.iv, 'base64');
    const algorithm = { name: 'AES-GCM', iv, additionalData: context, tagLength: 128 };
    const plaintext = encoder.encode(JSON.stringify(value));
    const previous = await webcrypto.subtle.encrypt(algorithm, keyset.dataKey, plaintext);
    assert.equal(Buffer.from(previous).toString('base64'), record.ciphertext);
    assert.equal(await session.open('tasks', 'large', record), value);
  }
});

test('vault round-trips a large single task record with Unicode artifacts', async () => {
  const { session } = await fixture;
  const input = {
    artifacts: Array.from({ length: 300 }, (_, index) => ({
      index,
      output: 'Ж'.repeat(32000),
    })),
  };
  const record = await session.seal('tasks', 'large-task', input);
  assert.ok(record.ciphertext.length > 24 * 1024 * 1024);
  assert.equal(
    JSON.stringify(await session.open('tasks', 'large-task', record)),
    JSON.stringify(input),
  );
});

test('vault rejects noncanonical and internally padded Base64 chunks', async () => {
  const { session } = await fixture;
  const record = await session.seal('tasks', 'large', 'x'.repeat(50000));
  const split = 32768;
  const invalid = [
    record.ciphertext.slice(0, split - 1) + '=' + record.ciphertext.slice(split),
    record.ciphertext + '\n',
    record.ciphertext.slice(1),
  ];
  for (const ciphertext of invalid)
    await assert.rejects(session.open('tasks', 'large', { ...record, ciphertext }));
});
