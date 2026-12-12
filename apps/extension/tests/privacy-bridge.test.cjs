'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const context = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../src/platform/chrome/privacy-bridge.js'), 'utf8'),
  context,
);
const register = vm.runInContext('registerPrivacyConsentMessages', context);

function fixture() {
  let listener;
  const calls = [];
  const runtime = {
    id: 'test',
    getURL: (file) => 'chrome-extension://test/' + file,
    onMessage: {
      addListener(callback) {
        listener = callback;
      },
    },
  };
  const sender = { id: 'test', url: runtime.getURL('privacy.html'), frameId: 0 };
  const state = { policyVersion: '1.0', active: true, status: 'required', revision: 0 };
  register(
    runtime,
    {
      async get() {
        calls.push('get');
        return state;
      },
      async decide() {
        assert.fail('Use the lifecycle coordinator instead');
      },
      async recover(request) {
        calls.push(request);
        return { ...state, status: 'revoked', stopPending: false };
      },
    },
    'https://example.invalid/privacy',
    async (decision) => {
      calls.push(decision);
      return { ...state, status: decision.decision, revision: 1 };
    },
  );
  function send(message, from = sender) {
    return new Promise((resolve) => {
      if (listener({ type: 'PRIVACY_CONSENT', ...message }, from, resolve) !== true) resolve(null);
    });
  }
  return { send, sender, calls };
}

test('privacy bridge returns only the repository status and bundled policy link', async () => {
  const f = fixture();
  const reply = await f.send({ action: 'get' });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.status, 'required');
  assert.equal(reply.state.policyUrl, 'https://example.invalid/privacy');
  assert.deepEqual(f.calls, ['get']);
});

test('privacy bridge rejects all non-privacy senders and non-top-level frames', async () => {
  const f = fixture();
  for (const sender of [
    { ...f.sender, id: 'another' },
    { ...f.sender, url: 'https://chatgpt.com/c/test' },
    { ...f.sender, url: 'chrome-extension://test/options.html' },
    { ...f.sender, frameId: 1 },
    { ...f.sender, documentLifecycle: 'cached' },
  ]) {
    assert.equal(await f.send({ action: 'get' }, sender), null);
  }
  assert.deepEqual(f.calls, []);
});

test('privacy bridge forwards only an explicit decision to the coordinator', async () => {
  const f = fixture();
  const reply = await f.send({
    action: 'decide',
    decision: 'accepted',
    version: '1.0',
    expectedRevision: 0,
    policyUrl: 'https://other.invalid',
    active: false,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.state.status, 'accepted');
  assert.equal(reply.state.policyUrl, 'https://example.invalid/privacy');
  assert.equal(
    JSON.stringify(f.calls[0]),
    JSON.stringify({ decision: 'accepted', version: '1.0', expectedRevision: 0 }),
  );
});

test('privacy bridge rejects malformed actions without mutating consent', async () => {
  const f = fixture();
  for (const message of [
    { action: 'delete' },
    { action: 'decide', decision: true, version: '1.0', expectedRevision: 0 },
    { action: 'decide', decision: 'accepted', expectedRevision: 0 },
    { action: 'decide', decision: 'accepted', version: '1.0', expectedRevision: -1 },
  ]) {
    assert.equal((await f.send(message)).ok, false);
  }
  assert.deepEqual(f.calls, []);
});

test('only the privacy page can request revision-bound stop recovery', async () => {
  const f = fixture();
  const request = { action: 'recover', version: '1.0', expectedRevision: 2 };
  assert.equal(await f.send(request, { ...f.sender, frameId: 1 }), null);
  assert.equal((await f.send({ ...request, expectedRevision: -1 })).ok, false);
  assert.equal((await f.send({ action: 'recover' })).ok, false);
  assert.equal((await f.send(request)).state.status, 'revoked');
  assert.equal(JSON.stringify(f.calls), JSON.stringify([{ version: '1.0', expectedRevision: 2 }]));
});
