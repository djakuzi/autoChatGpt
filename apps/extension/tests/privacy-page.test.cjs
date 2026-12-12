'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture() {
  let reply = { ok: true, revision: 1 };
  let listener;
  let stops = 0;
  let closed = 0;
  const panels = [];
  const node = () => ({
    children: [],
    append(...children) {
      this.children.push(...children);
    },
    setAttribute() {},
    focus() {},
  });
  const document = {
    documentElement: { dataset: {} },
    body: { append: (panel) => panels.push(panel) },
    createElement: node,
    querySelectorAll: () => [{ close: () => closed++ }],
  };
  const chrome = {
    runtime: {
      sendMessage: async () => reply,
      getURL: (file) => 'chrome-extension://fixture/' + file,
    },
    storage: { onChanged: { addListener: (fn) => (listener = fn) } },
  };
  const context = vm.createContext({ document, chrome });
  for (const path of ['src/platform/chrome/privacy-client.js', 'src/app/privacy/page-gate.js'])
    vm.runInContext(fs.readFileSync(path, 'utf8'), context);
  const page = vm.runInContext('createPrivacyPage', context)(() => stops++);
  return {
    page,
    document,
    panels,
    stops: () => stops,
    closed: () => closed,
    setReply: (value) => (reply = value),
    change: (key) => listener({ [key]: {} }, 'local'),
  };
}

test('page is inert until admitted and denial exposes only the recovery panel', async () => {
  const f = fixture();
  assert.equal(f.document.body.inert, true);
  assert.equal(f.page.active(), false);
  f.setReply({ ok: false });
  assert.equal(await f.page.check(), false);
  assert.equal(f.document.documentElement.dataset.privacyAccess, 'blocked');
  assert.equal(f.document.body.inert, false);
  assert.equal(f.panels.length, 1);
  assert.equal(f.panels[0].children[2].href, 'chrome-extension://fixture/privacy.html');
  assert.equal(f.closed(), 1);
});

test('consent changes permanently halt an already admitted page', async () => {
  const f = fixture();
  assert.equal(await f.page.check(), true);
  assert.equal(f.page.active(), true);
  assert.equal(f.document.body.inert, false);
  f.change('settings');
  assert.equal(f.page.active(), true);
  f.change('privacyStopPending');
  f.change('privacyConsent');
  f.setReply({ ok: true, revision: 2 });
  assert.equal(await f.page.check(), false);
  assert.equal(f.page.active(), false);
  assert.equal(f.stops(), 1);
  assert.equal(f.panels.length, 1);
});

test('a later admission revision cannot reopen the same page', async () => {
  const f = fixture();
  assert.equal(await f.page.check(), true);
  f.setReply({ ok: true, revision: 2 });
  assert.equal(await f.page.check(), false);
  assert.equal(f.document.documentElement.dataset.privacyAccess, 'blocked');
  assert.equal(f.stops(), 1);
});
