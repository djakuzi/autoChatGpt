const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('serializes competing tabs, moves and releases leases', async () => {
  let listener,
    stored = {},
    limit = 3,
    live = new Map([
      [1, 'a'],
      [2, 'b'],
    ]);
  const tabs = new Set([1, 2]);
  const unreachable = new Set();
  const chrome = {
    storage: {
      local: { get: async () => ({ managerConfig: { limit } }) },
      session: {
        get: async () => ({ locks: structuredClone(stored) }),
        set: async (o) => {
          stored = structuredClone(o.locks);
        },
      },
    },
    runtime: { onMessage: { addListener: (fn) => (listener = fn) } },
    tabs: {
      onRemoved: { addListener() {} },
      sendMessage: async (id, m) => {
        if (unreachable.has(id)) throw Error('The message port closed before a response.');
        if (!live.has(id))
          throw Error('Could not establish connection. Receiving end does not exist.');
        return { alive: live.get(id) === m.token };
      },
      get: async (id) => {
        if (!tabs.has(id)) throw Error('missing');
        return { id };
      },
    },
  };
  vm.runInNewContext(fs.readFileSync('src/platform/chrome/background.js', 'utf8'), {
    chrome,
    privacyAdmission: { capture: async () => 0, authorize: async () => true },
    managerConfig: (input) => input,
    managerStorage: { get: async () => ({ managerConfig: { limit } }) },
    Promise,
    Object,
  });
  const call = (tab, type, key, token) =>
    new Promise((resolve) =>
      listener({ type, key, token }, { tab: { id: tab }, frameId: 0 }, resolve),
    );
  const results = await Promise.all([
    call(1, 'LOCK_ACQUIRE', 'chat:x', 'a'),
    call(2, 'LOCK_ACQUIRE', 'chat:x', 'b'),
  ]);
  assert.equal(results.filter((x) => x.ok).length, 1);
  assert.equal(results[1].ok, false);
  assert.equal((await call(1, 'LOCK_MOVE', 'chat:y', 'a')).ok, true);
  assert.equal((await call(2, 'LOCK_ACQUIRE', 'chat:x', 'b')).ok, true);
  await call(1, 'LOCK_RELEASE', null, 'a');
  assert.equal(stored['chat:y'], undefined);
  assert.equal(stored['chat:x'].tabId, 2);
  unreachable.add(2);
  assert.equal((await call(1, 'LOCK_ACQUIRE', 'chat:x', 'a')).ok, false);
  unreachable.delete(2);
  live.delete(2);
  live.set(1, 'a');
  assert.equal((await call(1, 'LOCK_ACQUIRE', 'chat:x', 'a')).ok, true);
  assert.equal(stored['chat:x'].tabId, 1);
  limit = 1;
  live.set(2, 'b');
  assert.equal((await call(2, 'LOCK_ACQUIRE', 'chat:z', 'b')).ok, false);
  await call(1, 'LOCK_RELEASE', null, 'a');
  assert.equal((await call(2, 'LOCK_ACQUIRE', 'chat:z', 'b')).ok, true);
});

test('Smart Task durable journal survives worker restart and forbids replay of a reviewed turn', async () => {
  const local = { managerConfig: { limit: 3 } };
  const session = {};
  const storage = (data) => ({
    get: async () => structuredClone(data),
    set: async (value) => Object.assign(data, structuredClone(value)),
  });
  let listeners;
  let defaults;
  let revision = 0;
  let protectedRecord;
  const journal = () => protectedRecord?.data || local.smartAttempts;
  function boot() {
    listeners = [];
    const chrome = {
      storage: { local: storage(local), session: storage(session) },
      runtime: {
        id: 'test',
        getURL: (file) => 'chrome-extension://test/' + file,
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
      tabs: {
        onRemoved: { addListener() {} },
        get: async (id) => ({ id, active: id === 1, url: 'https://chatgpt.com/c/abc' }),
      },
    };
    const source = [
      'src/core/settings/settings.js',
      'src/core/sessions/model.js',
      'src/platform/chrome/background.js',
    ]
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    defaults = vm.runInNewContext(source + '\nDEFAULTS', {
      chrome,
      URL,
      managerStorage: { get: async () => structuredClone(local) },
      smartJournalStorage: {
        async get() {
          if (!protectedRecord) {
            protectedRecord = { revision: 0, data: structuredClone(local.smartAttempts) };
            delete local.smartAttempts;
          }
          return structuredClone(protectedRecord);
        },
        async set(_revision, expectedRevision, data) {
          assert.equal(expectedRevision, protectedRecord.revision);
          protectedRecord = { revision: expectedRevision + 1, data: structuredClone(data) };
        },
      },
      privacyAdmission: {
        capture: async () => revision,
        authorize: async (expected) => revision !== null && expected === revision,
      },
    });
  }
  const sender = { tab: { id: 1, url: 'https://chatgpt.com/c/abc' }, frameId: 0 };
  const call = (type, extra = {}, from = sender) =>
    new Promise((resolve) => {
      for (const listener of listeners) {
        if (listener({ type, key: 'chat:abc', token: 'a', ...extra }, from, resolve)) break;
      }
    });
  const first = { attemptId: 'attempt-1', turnKey: 'turn-1' };
  boot();
  assert.equal((await call('LOCK_ACQUIRE')).ok, true);
  assert.equal((await call('SMART_ATTEMPT_RESERVE', first)).ok, true);
  assert.equal(journal()['chat:abc'].state, 'reserved');
  assert.equal((await call('SMART_ATTEMPT_RESERVE', first)).ok, false);
  assert.equal((await call('SMART_ATTEMPT_RESERVE', { ...first, key: 'chat:other' })).ok, false);
  boot();
  revision = null;
  assert.equal((await call('SMART_ATTEMPT_CHECK')).ok, false);
  assert.equal((await call('LOCK_ACQUIRE')).ok, false);
  assert.equal(journal()['chat:abc'].state, 'reserved');
  revision = 1;
  assert.equal((await call('SMART_ATTEMPT_CHECK')).ok, false);
  // A new explicit run would obtain a new lease; the existing journal is not reset.
  assert.equal((await call('LOCK_RELEASE')).ok, true);
  assert.equal((await call('LOCK_ACQUIRE')).ok, true);
  assert.equal((await call('SMART_ATTEMPT_CHECK')).uncertain, true);
  assert.equal((await call('SMART_ATTEMPT_REVIEW')).ok, false);
  assert.equal((await call('SMART_ATTEMPT_REVIEW', { acknowledged: true })).ok, false);
  assert.equal(
    (await call('SMART_ATTEMPT_REVIEW', { acknowledged: true, expectedAttemptId: 'stale' })).ok,
    false,
  );
  assert.equal(
    (await call('SMART_ATTEMPT_REVIEW', { acknowledged: true, expectedAttemptId: first.attemptId }))
      .ok,
    true,
  );
  assert.equal(journal()['chat:abc'].state, 'reviewed');
  assert.equal((await call('SMART_ATTEMPT_RESERVE', first)).ok, false);
  const second = { attemptId: 'attempt-2', turnKey: 'turn-2' };
  assert.equal((await call('SMART_ATTEMPT_RESERVE', second)).ok, true);
  assert.equal((await call('SMART_ATTEMPT_CONFIRM', first)).ok, false);
  assert.equal((await call('SMART_ATTEMPT_CONFIRM', second)).ok, true);
  assert.equal(journal()['chat:abc'].state, 'confirmed');
  assert.equal((await call('SMART_ATTEMPT_CHECK')).ok, true);
  assert.equal((await call('SMART_ATTEMPT_RESERVE', second)).ok, false);
  assert.deepEqual(Object.keys(journal()['chat:abc']).sort(), [
    'at',
    'attemptId',
    'state',
    'turnKey',
  ]);

  const third = { attemptId: 'attempt-3', turnKey: 'turn-3' };
  const startedAt = Date.now() - 1000;
  const checkpoint = {
    version: 1,
    route: '/c/abc',
    turnKey: 'turn-4',
    settings: { ...defaults, automationMode: 'smart', maxRunMinutes: 5 },
    startedAt,
    deadlineAt: startedAt + 300000,
    iterations: 3,
    recoveryChecks: 1,
    smartState: { waitingSince: null, waitChecks: 0, errorRetries: 1, clarifications: 0 },
    response: 'Must not be stored',
  };
  assert.equal((await call('SMART_ATTEMPT_RESERVE', third)).ok, true);
  assert.equal((await call('SMART_ATTEMPT_CONFIRM', { ...third, checkpoint })).ok, true);
  assert.equal(journal()['chat:abc'].checkpoint.iterations, 3);
  assert.equal(journal()['chat:abc'].checkpoint.response, undefined);
  assert.equal(local.smartAttempts, undefined);
  const popup = { id: 'test', url: 'chrome-extension://test/popup.html', frameId: 0 };
  const view = (extra = {}) =>
    call('SMART_JOURNAL_VIEW', { tabId: 1, route: '/c/abc', privacyRevision: 1, ...extra }, popup);
  const summary = await view();
  assert.equal(summary.ok, true);
  assert.equal(summary.record.attemptId, third.attemptId);
  assert.equal(summary.record.checkpoint.valid, true);
  assert.equal(summary.record.checkpoint.settings, undefined);
  assert.equal((await view({ route: '/c/other' })).ok, false);
  assert.equal((await view({ tabId: 2 })).ok, false);
  assert.equal((await view({ privacyRevision: 0 })).ok, false);
  // Simulate browser restart (volatile leases gone, local journal retained).
  delete session.locks;
  boot();
  const claim = { expectedAttemptId: third.attemptId, turnKey: 'turn-4' };
  assert.equal((await call('SMART_CHECKPOINT_TAKE', claim)).ok, false);
  assert.equal((await call('LOCK_ACQUIRE')).ok, true);
  assert.equal((await call('SMART_CHECKPOINT_TAKE', { ...claim, turnKey: 'wrong' })).ok, false);
  const restored = await call('SMART_CHECKPOINT_TAKE', claim);
  assert.equal(restored.ok, true);
  assert.equal(restored.checkpoint.smartState.errorRetries, 1);
  assert.equal(restored.checkpoint.deadlineAt, checkpoint.deadlineAt);
  assert.equal(journal()['chat:abc'].checkpoint, undefined);
  assert.equal((await call('SMART_CHECKPOINT_TAKE', claim)).ok, false);
  assert.equal((await call('SMART_ATTEMPT_RESERVE', third)).ok, false);

  const fourth = { attemptId: 'attempt-4', turnKey: 'turn-4' };
  assert.equal((await call('SMART_ATTEMPT_RESERVE', fourth)).ok, true);
  assert.equal(
    (
      await call('SMART_ATTEMPT_CONFIRM', {
        ...fourth,
        checkpoint: { ...checkpoint, turnKey: 'turn-5', iterations: 4 },
      })
    ).ok,
    true,
  );
  assert.equal(
    (await call('SMART_CHECKPOINT_CLEAR', { expectedAttemptId: fourth.attemptId })).ok,
    true,
  );
  assert.equal(journal()['chat:abc'].checkpoint, undefined);

  const fifth = { attemptId: 'attempt-5', turnKey: 'turn-5' };
  assert.equal((await call('SMART_ATTEMPT_RESERVE', fifth)).ok, true);
  assert.equal(
    (
      await call('SMART_ATTEMPT_CONFIRM', {
        ...fifth,
        checkpoint: { ...checkpoint, turnKey: 'turn-6', iterations: 4 },
      })
    ).ok,
    true,
  );
  revision = null;
  assert.equal((await view()).ok, false);
  assert.equal(
    (await call('SMART_CHECKPOINT_CLEAR', { expectedAttemptId: fifth.attemptId })).ok,
    false,
  );
  assert.equal(journal()['chat:abc'].checkpoint.turnKey, 'turn-6');
  revision = 2;
  assert.equal((await call('LOCK_RELEASE')).ok, true);
  assert.equal((await call('LOCK_ACQUIRE')).ok, true);
  assert.equal((await view({ privacyRevision: 2 })).record.checkpoint, null);
  assert.equal(
    (
      await call('SMART_CHECKPOINT_TAKE', {
        expectedAttemptId: fifth.attemptId,
        turnKey: 'turn-6',
      })
    ).ok,
    false,
  );
});

test('privacy stop requires owner acknowledgement, lease release and idle Orchestrator', async () => {
  const local = { smartAttempts: { 'chat:x': { state: 'reserved', attemptId: 'a' } } };
  const session = { locks: { 'chat:x': { tabId: 1, token: 'lease' } } };
  let acknowledged = false;
  let idle = false;
  let workerIdle = false;
  let listener;
  const calls = [];
  const context = {
    managerStorage: { get: async () => ({ managerConfig: {} }) },
    privacyAdmission: { capture: async () => 0, authorize: async () => true },
    resetPrivacyManager: async () => true,
    orchestratorAccess: { stop: () => workerIdle, reset: () => workerIdle },
    drainPrivacyManager: async () => {
      calls.push('drain');
      return [1];
    },
    navigator: { locks: { request: async (_name, _options, fn) => fn(idle ? {} : null) } },
    chrome: {
      storage: {
        local: { get: async () => structuredClone(local) },
        session: {
          get: async () => structuredClone(session),
          set: async (value) => Object.assign(session, structuredClone(value)),
        },
      },
      runtime: { onMessage: { addListener: (fn) => (listener = fn) } },
      tabs: {
        query: async () => [{ id: 1 }, { id: 2 }],
        get: async (id) => ({ id }),
        sendMessage: async (id, message) => {
          assert.equal(message.type, 'PRIVACY_STOP');
          assert.equal(calls[0], 'drain');
          if (id === 2) throw Error('Receiving end does not exist');
          return { ok: acknowledged };
        },
        onRemoved: { addListener() {} },
      },
    },
  };
  vm.runInNewContext(fs.readFileSync('src/platform/chrome/background.js', 'utf8'), context);
  assert.equal(await context.stopPrivacyRuntime(), false);
  assert.equal(await context.resetPrivacyRuntime(), false);
  assert.equal(session.locks['chat:x'].token, 'lease');
  assert.equal(local.smartAttempts['chat:x'].state, 'reserved');
  const denied = await new Promise((resolve) =>
    listener(
      { type: 'LOCK_ACQUIRE', key: 'chat:y', token: 'new' },
      { tab: { id: 2 }, frameId: 0 },
      resolve,
    ),
  );
  assert.equal(denied.ok, false);
  acknowledged = true;
  idle = true;
  assert.equal(await context.stopPrivacyRuntime(), false);
  const released = await new Promise((resolve) =>
    listener({ type: 'LOCK_RELEASE', token: 'lease' }, { tab: { id: 1 }, frameId: 0 }, resolve),
  );
  assert.equal(released.ok, true);
  idle = false;
  assert.equal(await context.stopPrivacyRuntime(), false);
  assert.equal(await context.resetPrivacyRuntime(), false);
  idle = true;
  assert.equal(await context.stopPrivacyRuntime(), false);
  workerIdle = true;
  assert.equal(await context.stopPrivacyRuntime(), true);
  assert.equal(await context.resetPrivacyRuntime(), true);
  assert.equal(local.smartAttempts['chat:x'].state, 'reserved');
});
