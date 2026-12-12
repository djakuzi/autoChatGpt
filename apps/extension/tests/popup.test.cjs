const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('an old STATUS reply cannot overwrite a command or start a second poll', async () => {
  const handlers = new Map();
  const renders = [];
  let interval;
  let resolvePoll;
  let polls = 0;
  let onChanged;
  const chrome = {
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}) },
      onChanged: {
        addListener(fn) {
          onChanged = fn;
        },
      },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://chatgpt.com/c/test' }],
      sendMessage: async (_id, message) => {
        if (message.type === 'START') return { mode: 'running' };
        polls++;
        if (polls === 1) return { mode: 'stopped' };
        return new Promise((resolve) => (resolvePoll = resolve));
      },
    },
    scripting: { executeScript: async () => {} },
    runtime: { getManifest: () => ({ background: { service_worker: 'background.js' } }) },
  };
  const document = {
    querySelector: (selector) => ({
      addEventListener: (_name, listener) => handlers.set(selector, listener),
    }),
  };
  vm.runInNewContext(fs.readFileSync('src/app/popup/popup.js', 'utf8'), {
    chrome,
    document,
    DEFAULTS: {},
    validateSettings: () => null,
    applyTheme() {},
    chatRoute: () => '/c/test',
    sessionKey: () => 'chat:test',
    automationSettings: () => ({}),
    requestGlobalSettings: async () => ({ settings: {}, revision: 0 }),
    requestManagerData: async () => ({}),
    createPrivacyPage: () => ({ check: async () => true, active: () => true, revision: () => 0 }),
    createPopupView: () => ({
      render: (status) => renders.push(status.mode),
      fail: (message) => assert.fail(message),
    }),
    setInterval: (callback) => (interval = callback),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renders.at(-1), 'stopped');
  const stale = interval();
  await interval();
  assert.equal(polls, 2);
  await handlers.get('#start')();
  assert.equal(renders.at(-1), 'running');
  resolvePoll({ mode: 'stopped' });
  await stale;
  assert.equal(renders.at(-1), 'running');
  const count = renders.length;
  onChanged({ manager: { newValue: { sessions: { 2: { mode: 'running' } } } } }, 'session');
  assert.equal(renders.length, count);
});

test('popup does not read settings or inject scripts when initial admission is denied', async () => {
  let reads = 0;
  let injections = 0;
  const chrome = {
    storage: {
      local: { get: async () => reads++ },
      session: { get: async () => reads++ },
      onChanged: { addListener() {} },
    },
    scripting: { executeScript: async () => injections++ },
  };
  vm.runInNewContext(fs.readFileSync('src/app/popup/popup.js', 'utf8'), {
    chrome,
    document: { querySelector: () => ({ addEventListener() {} }) },
    DEFAULTS: {},
    createPopupView: () => ({}),
    createPrivacyPage: () => ({ check: async () => false, active: () => false }),
    setInterval() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 0);
  assert.equal(injections, 0);
});
