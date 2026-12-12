'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('src/platform/chrome/privacy-admission.js', 'utf8');
const create = vm.runInNewContext(source + '\ncreatePrivacyAdmission');

function fixture() {
  let state = { active: true, status: 'required', revision: 0, stopPending: false };
  let fail = false;
  const lifecycle = {
    async get() {
      if (fail) throw Error('storage unavailable');
      return { ...state };
    },
    async authorize(revision) {
      return (
        state.active &&
        state.status === 'accepted' &&
        state.stopPending === false &&
        state.revision === revision
      );
    },
  };
  return {
    create: (options) => create(lifecycle, options),
    set: (patch) => (state = { ...state, ...patch }),
    fail: () => (fail = true),
  };
}

test('strict admission requires active explicit consent and a valid revision', async () => {
  const f = fixture();
  const gate = f.create();
  assert.equal(await gate.capture(), null);
  f.set({ status: 'accepted', revision: 1 });
  assert.equal(await gate.capture(), 1);
  assert.equal(await gate.authorize(0), false);
  assert.equal(await gate.authorize(1), true);
  f.set({ active: false });
  assert.equal(await gate.authorize(), false);
});

test('new worker sees persistent revocation and cannot reuse an old revision', async () => {
  const f = fixture();
  const gate = f.create();
  f.set({ status: 'accepted', revision: 1 });
  assert.equal(await gate.capture(), 1);
  f.set({ stopPending: true });
  assert.equal(await f.create().capture(), null);
  f.set({ stopPending: false, status: 'revoked', revision: 2 });
  assert.equal(await f.create().capture(), null);
  f.set({ status: 'accepted', revision: 3 });
  assert.equal(await gate.authorize(1), false);
  assert.equal(await gate.authorize(3), true);
});

test('inactive draft preview is confined to the untouched initial state', async () => {
  const f = fixture();
  f.set({ active: false });
  assert.equal(await f.create().capture(), null);
  const gate = f.create({ draftPreview: true });
  assert.equal(await gate.capture(), 0);
  f.set({ stopPending: true });
  assert.equal(await gate.capture(), null);
  f.set({ stopPending: false, revision: 1 });
  assert.equal(await gate.capture(), null);
  f.set({ revision: 0, status: 'invalid' });
  assert.equal(await gate.capture(), null);
});

test('missing or malformed state and storage errors fail closed', async () => {
  const f = fixture();
  const gate = f.create({ draftPreview: true });
  for (const revision of [null, 0, -1, 1.5, '1']) {
    f.set({ active: true, status: 'accepted', revision });
    assert.equal(await gate.capture(), null);
  }
  f.set({ revision: 1, stopPending: undefined });
  assert.equal(await gate.capture(), null);
  f.fail();
  assert.equal(await gate.authorize(), false);
});

test('admission messages accept only own top-level active pages or ChatGPT content scripts', async () => {
  const f = fixture();
  f.set({ status: 'accepted', revision: 3 });
  const register = vm.runInNewContext(source + '\nregisterPrivacyAdmissionMessages', { URL });
  let listener;
  const runtime = {
    id: 'test',
    getURL: (file) => 'chrome-extension://test/' + file,
    onMessage: { addListener: (fn) => (listener = fn) },
  };
  register(runtime, f.create());
  const page = { id: 'test', url: runtime.getURL('options.html') + '#general' };
  const chat = { id: 'test', tab: { id: 2 }, frameId: 0, url: 'https://chatgpt.com/c/abc' };
  const ask = (sender, extra = {}) =>
    new Promise((resolve) => {
      if (!listener({ type: 'PRIVACY_ADMISSION', ...extra }, sender, resolve)) resolve(null);
    });
  assert.equal((await ask(page)).revision, 3);
  assert.equal((await ask(chat)).revision, 3);
  assert.equal((await ask(chat, { expectedRevision: 2 })).ok, false);
  assert.equal((await ask(chat, { expectedRevision: '3' })).ok, false);
  for (const sender of [
    { ...chat, id: 'other' },
    { ...chat, frameId: 1 },
    { ...chat, url: 'https://chatgpt.com.example.org/c/abc' },
    { ...chat, documentLifecycle: 'cached' },
    { ...page, url: runtime.getURL('privacy.html') },
  ]) {
    assert.equal(await ask(sender), null);
  }
  f.set({ stopPending: true });
  assert.equal((await ask(chat)).ok, false);
});
