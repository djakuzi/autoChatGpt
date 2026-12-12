const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const sources = [
  'src/core/settings/settings.js',
  'src/core/sessions/model.js',
  'src/platform/chrome/sessions.js',
]
  .map((path) => fs.readFileSync(path, 'utf8'))
  .join('\n');

function fixture(size, limit = 3) {
  let listener;
  let nextTimer;
  let permitted = true;
  let privacyRevision = 0;
  let localReads = 0;
  const local = { managerConfig: { limit, stagger: 0 } };
  const session = {};
  const records = new Map(
    Array.from({ length: size }, (_, i) => [
      i + 1,
      { id: i + 1, url: 'https://chatgpt.com/c/chat-' + i, title: 'Chat ' + i },
    ]),
  );
  const controllers = new Map();
  const starts = [];
  let maxActive = 0;
  let sent = 0;
  const events = {};
  const clone = (value) => structuredClone(value);
  function storage(object) {
    return {
      get: async () => {
        if (object === local) localReads++;
        return clone(object);
      },
      set: async (value) => Object.assign(object, clone(value)),
    };
  }
  function event(name) {
    return {
      addListener: (fn) => {
        events[name] = fn;
      },
    };
  }
  function status(id, mode, reason = null) {
    const previous = controllers.get(id);
    const value = {
      mode,
      route: new URL(records.get(id).url).pathname,
      iterations: 0,
      maxIterations: 20,
      reason,
      phase: mode,
      instanceId: 'i' + id,
      reportSequence: (previous?.reportSequence || 0) + 1,
    };
    controllers.set(id, value);
    return clone(value);
  }
  const chrome = {
    storage: { local: storage(local), session: storage(session) },
    runtime: {
      onMessage: {
        addListener: (fn) => {
          listener = fn;
        },
      },
      getURL: () => 'chrome-extension://test/',
      getManifest: () => ({ background: { service_worker: 'background.js' } }),
    },
    permissions: { contains: async () => permitted, onRemoved: event('permission') },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: event('alarm') },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: async () => clone([...records.values()]),
      get: async (id) => {
        if (!records.has(id)) throw Error('missing tab');
        return clone(records.get(id));
      },
      onRemoved: event('remove'),
      onUpdated: event('updated'),
      sendMessage: async (id, message) => {
        sent++;
        if (message.type === 'START') {
          assert.equal(message.expectedRoute, new URL(records.get(id).url).pathname);
          starts.push({ id, settings: clone(message.settings) });
          const value = status(id, 'running');
          maxActive = Math.max(
            maxActive,
            [...controllers.values()].filter(
              (item) => item.mode === 'running' || item.mode === 'paused',
            ).length,
          );
          return value;
        }
        if (message.type === 'STOP') return status(id, 'stopped', 'Остановлено');
        if (message.type === 'PAUSE') return status(id, 'paused');
        if (message.type === 'RESUME') return status(id, 'running');
        return clone(controllers.get(id));
      },
    },
  };
  const context = {
    chrome,
    globalSettingsAccess: { get: async () => ({ settings: clone(local.settings || {}) }) },
    managerStorage: {
      get: async () => storage(local).get(),
      set: async (patch) => storage(local).set(patch),
    },
    privacyAdmission: {
      capture: async () => privacyRevision,
      authorize: async (expected) =>
        privacyRevision !== null && (expected === undefined || expected === privacyRevision),
    },
    URL,
    structuredClone,
    setTimeout: (fn) => {
      nextTimer = fn;
      return 1;
    },
    clearTimeout: () => {
      nextTimer = null;
    },
  };
  vm.runInNewContext(sources, context);
  const call = (action, extra = {}) =>
    new Promise((resolve) =>
      listener(
        { type: 'MANAGER', action, privacyRevision, ...extra },
        { url: 'chrome-extension://test/dashboard.html' },
        resolve,
      ),
    );
  const report = (id, snapshot, revision = privacyRevision) =>
    new Promise((resolve) =>
      listener(
        { type: 'SESSION_REPORT', snapshot, privacyRevision: revision },
        { tab: { id }, frameId: 0 },
        resolve,
      ),
    );
  async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; nextTimer && i < 100; i++) {
      const fn = nextTimer;
      nextTimer = null;
      fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return {
    call,
    drainPrivacy: () => context.drainPrivacyManager(),
    resetPrivacy: () => context.resetPrivacyManager(),
    setPrivacyRevision: (revision) => (privacyRevision = revision),
    localReads: () => localReads,
    report,
    flush,
    records,
    controllers,
    starts,
    local,
    session,
    events,
    status,
    revoke: () => {
      permitted = false;
      events.permission({ origins: ['https://chatgpt.com/*'] });
    },
    get maxActive() {
      return maxActive;
    },
    get messages() {
      return sent;
    },
  };
}

for (const size of [1, 5, 10, 20]) {
  test('bounded queue for ' + size + ' chats', async () => {
    global.gc?.();
    const heapBefore = process.memoryUsage().heapUsed;
    const cpuBefore = process.cpuUsage();
    const started = performance.now();
    const f = fixture(size);
    await f.call('START', { ids: [...f.records.keys()] });
    await f.flush();
    assert.equal(f.starts.length, Math.min(3, size));
    assert.equal(f.session.manager.queue.length, Math.max(0, size - 3));
    while (f.session.manager.queue.length) {
      const active = Object.entries(f.session.manager.sessions)
        .filter(([, s]) => s.mode === 'running')
        .map(([id]) => Number(id));
      await f.call('STOP', { ids: active });
      await f.flush();
    }
    assert.equal(f.starts.length, size);
    assert.ok(f.maxActive <= 3);
    assert.equal(new Set(f.starts.map((item) => item.id)).size, size);
    await f.call('STOP', { ids: [...f.records.keys()] });
    await f.flush();
    assert.equal(f.session.manager.queue.length, 0);
    assert.equal(f.local.chatHistory.length, size);
    const elapsedMs = performance.now() - started;
    const cpu = process.cpuUsage(cpuBefore);
    global.gc?.();
    console.log(
      'MANAGER_PROFILE ' +
        JSON.stringify({
          chats: size,
          peak: f.maxActive,
          messages: f.messages,
          elapsedMs,
          cpuMicros: cpu.user + cpu.system,
          heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
          sessionBytes: Buffer.byteLength(JSON.stringify(f.session.manager)),
          gc: Boolean(global.gc),
        }),
    );
    console.log(
      'Manager workload: ' +
        size +
        ' chats, peak ' +
        f.maxActive +
        ', ' +
        f.messages +
        ' controller messages',
    );
  });
}

test('pause holds a slot; stop cancels queued chat; stale report cannot resurrect', async () => {
  const f = fixture(3, 1);
  await f.call('START', { ids: [1, 2, 3] });
  await f.flush();
  const stale = f.controllers.get(1);
  await f.call('PAUSE', { ids: [1] });
  await f.flush();
  assert.equal(f.starts.length, 1);
  await f.call('STOP', { ids: [1, 2] });
  await f.report(1, stale);
  await f.flush();
  assert.equal(f.session.manager.sessions[1].mode, 'stopped');
  assert.deepEqual(
    f.starts.map((item) => item.id),
    [1, 3],
  );
});

test('per-chat settings are snapshotted, duplicate routes are skipped and navigation cancels queue', async () => {
  const f = fixture(4, 1);
  f.records.get(4).url = f.records.get(2).url;
  const route = new URL(f.records.get(2).url).pathname;
  await f.call('PROFILE', {
    id: 2,
    route,
    name: 'Custom',
    settings: { message: 'Continue', maxIterations: 45 },
  });
  await f.call('START', { ids: [1, 2, 3, 4] });
  await f.flush();
  assert.equal(f.session.manager.queue.length, 2);
  await f.call('PROFILE', { id: 2, route, name: 'Changed', settings: { message: 'New' } });
  f.records.get(3).url = 'https://chatgpt.com/c/other';
  f.events.updated(3, { url: f.records.get(3).url });
  await f.call('STOP', { ids: [1] });
  await f.flush();
  assert.equal(f.starts.length, 2);
  assert.equal(f.starts[1].settings.message, 'Continue');
  assert.equal(f.starts[1].settings.maxIterations, 45);
});

test('revoking access cancels queue and stops managed runs', async () => {
  const f = fixture(3, 1);
  await f.call('START', { ids: [1, 2, 3] });
  await f.flush();
  f.revoke();
  await f.flush();
  assert.equal(f.session.manager.queue.length, 0);
  assert.equal(f.session.manager.sessions[1].mode, 'stopped');
  assert.match((await f.call('START', { ids: [2] })).error, /Разрешите/);
});

test('temporary chat settings do not survive tab removal or browser restart', async () => {
  const f = fixture(1);
  f.records.get(1).url = 'https://chatgpt.com/';
  await f.call('PROFILE', {
    id: 1,
    route: '/',
    name: 'Temporary',
    settings: { message: 'Temporary' },
  });
  assert.equal(f.local.chatProfiles, undefined);
  assert.equal(f.session.manager.tempProfiles['tab:1'].name, 'Temporary');
  f.records.delete(1);
  f.events.remove(1);
  await f.flush();
  assert.equal(f.session.manager.tempProfiles['tab:1'], undefined);
});

test('stop all clears pending work even when no selected tabs are supplied', async () => {
  const f = fixture(5, 1);
  await f.call('START', { ids: [1, 2, 3, 4, 5] });
  await f.flush();
  await f.call('STOP_ALL');
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.equal(f.session.manager.queue.length, 0);
  assert.equal(f.session.manager.sessions[1].mode, 'stopped');
});

test('canonical creation migrates only its temporary profile', async () => {
  const f = fixture(1);
  f.records.get(1).url = 'https://chatgpt.com/';
  await f.call('PROFILE', {
    id: 1,
    route: '/',
    name: 'New chat',
    settings: { message: 'Continue' },
  });
  await f.call('START', { ids: [1] });
  await f.flush();
  f.records.get(1).url = 'https://chatgpt.com/g/project/c/canonical';
  await f.report(1, f.status(1, 'running'));
  assert.equal(f.local.chatProfiles['chat:canonical'].name, 'New chat');
  assert.equal(f.local.chatProfiles['chat:canonical'].route, '/g/project/c/canonical');
  assert.equal(f.session.manager.tempProfiles['tab:1'], undefined);
});

test('identical session reports do not rewrite storage or wake an empty queue', async () => {
  const f = fixture(1);
  await f.call('START', { ids: [1] });
  await f.flush();
  const snapshot = f.controllers.get(1);
  await f.report(1, snapshot);
  const revision = f.session.manager.revision;
  await f.report(1, snapshot);
  await f.report(1, snapshot);
  assert.equal(f.session.manager.revision, revision);
});

test('Smart Task profile and preset preserve individual policy snapshots', async () => {
  const f = fixture(2, 1);
  const route = new URL(f.records.get(2).url).pathname;
  const settings = {
    automationMode: 'smart',
    smartGuidance: 'Проверяй тесты.',
    smartCompletedMarker: 'DONE',
    smartBlockedMarker: 'BLOCKED',
    smartStrategy: 'contextual',
    smartMissingStatus: 'pause',
    smartRecoveryEnabled: false,
    smartRecoveryChecks: 4,
    maxRunMinutes: 90,
    smartRecoveryDelay: 20,
    smartRecoveryBackoff: false,
    smartStartEnabled: false,
    smartContinuePrompt: 'Проверь результат: {{completed}}.',
    smartWaitInitial: 8,
    smartWaitMax: 45,
    smartWaitChecks: 4,
    smartWaitMinutes: 3,
    smartErrorRetries: 0,
    smartClarifications: 2,
  };
  await f.call('PRESET', { name: 'Smart', settings });
  await f.call('PROFILE', { id: 2, route, settings, name: 'Smart chat' });
  await f.call('START', { ids: [1, 2] });
  await f.flush();
  assert.equal(f.starts[0].settings.automationMode, 'classic');
  await f.call('PROFILE', { id: 2, route, settings: { ...settings, smartWaitInitial: 10 } });
  await f.call('STOP', { ids: [1] });
  await f.flush();
  for (const [key, value] of Object.entries(settings)) {
    assert.equal(f.starts[1].settings[key], value);
    assert.equal(f.local.savedProfiles.Smart[key], value);
  }
  await f.call('STOP', { ids: [2] });
});

test('history statistics distinguish limits, uncertain stops and legacy outcomes', () => {
  const stats = vm.runInNewContext(
    fs.readFileSync('src/core/sessions/model.js', 'utf8') +
      `\nhistoryStats([
      { stopCode: 'completed', iterations: 3, startedAt: 1000, endedAt: 4000 },
      { stopCode: 'time_limit', iterations: 2, startedAt: 5000, endedAt: 9000 },
      { stateCode: 'completed', attemptUncertain: true, iterations: 1, recoveryChecks: 2 },
      { stopCode: 'user_stop' },
      { reason: 'Найдено стоп-слово', iterations: 4 },
      { stateCode: 'error', recoveryChecks: 1 }
    ])`,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(stats)), {
    total: 6,
    completed: 2,
    limit: 1,
    attention: 2,
    other: 1,
    iterations: 10,
    duration: 7000,
    timed: 2,
    recoveryChecks: 3,
  });
});

test('preset creation and rename preserve marker settings and reject collisions', async () => {
  const f = fixture(1);
  const settings = { automationMode: 'smart', smartDisabledMarkers: ['TASK_WAITING'] };
  assert.ok((await f.call('PRESET', { name: 'First', settings, createOnly: true })).ok);
  assert.ok((await f.call('PRESET', { name: 'First', createOnly: true })).error);
  assert.ok((await f.call('PRESET', { name: 'Second', settings: { message: 'Other' } })).ok);
  assert.ok((await f.call('PRESET', { name: 'Second', previousName: 'First' })).error);
  assert.ok((await f.call('PRESET', { name: 'Renamed', previousName: 'First' })).ok);
  assert.equal(f.local.savedProfiles.First, undefined);
  assert.deepEqual(f.local.savedProfiles.Renamed.smartDisabledMarkers, ['TASK_WAITING']);
  assert.equal(f.local.savedProfiles.Renamed.automationMode, 'smart');
  assert.equal(f.local.savedProfiles.Second.message, 'Other');
  assert.ok((await f.call('PRESET', { name: 'Renamed', remove: true })).ok);
  assert.equal(f.local.savedProfiles.Renamed, undefined);
});

test('chat profile persistence retains disabled markers and rejects a stale route', async () => {
  const f = fixture(1);
  const settings = { automationMode: 'smart', smartDisabledMarkers: ['TASK_COMPLETED'] };
  assert.ok((await f.call('PROFILE', { id: 1, route: '/c/chat-0', settings })).ok);
  assert.deepEqual(f.local.chatProfiles['chat:chat-0'].settings.smartDisabledMarkers, [
    'TASK_COMPLETED',
  ]);
  assert.ok((await f.call('PROFILE', { id: 1, route: '/c/other', settings })).error);
  assert.equal(f.local.chatProfiles['chat:other'], undefined);
});

test('privacy drain cancels queued starts without evicting active session metadata', async () => {
  const f = fixture(3, 1);
  await f.call('START', { ids: [1, 2, 3] });
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.equal(f.session.manager.queue.length, 2);
  const ids = await f.drainPrivacy();
  assert.equal(JSON.stringify(ids), '[1]');
  assert.equal(f.session.manager.queue.length, 0);
  assert.equal(f.session.manager.sessions[1].mode, 'running');
  await f.report(1, f.status(1, 'stopped'));
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.match((await f.call('START', { ids: [2] })).error, /остановлена/);
});

test('privacy admission rejects manager requests before reading preferences', async () => {
  const f = fixture(2);
  f.setPrivacyRevision(null);
  const reads = f.localReads();
  assert.match((await f.call('LIST')).error, /остановлена/);
  assert.match((await f.call('START', { ids: [1, 2] })).error, /остановлена/);
  await f.flush();
  assert.equal(f.localReads(), reads);
  assert.equal(f.starts.length, 0);
});

test('queued starts from an older consent revision are never replayed', async () => {
  const f = fixture(3, 1);
  await f.call('START', { ids: [1, 2, 3] });
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.equal(f.session.manager.queue.length, 2);
  f.setPrivacyRevision(1);
  await f.call('STOP', { ids: [1] });
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.equal(f.session.manager.queue.length, 0);
});

test('confirmed privacy reset never replays old starts or accepts old reports', async () => {
  const f = fixture(3, 1);
  await f.call('START', { ids: [1, 2, 3] });
  await f.flush();
  assert.equal(await f.resetPrivacy(), false);
  const old = f.status(1, 'running');
  await f.drainPrivacy();
  f.setPrivacyRevision(null);
  assert.equal(await f.resetPrivacy(), true);
  assert.equal(f.session.manager.sessions[1].mode, 'stopped');
  assert.equal(f.session.manager.queue.length, 0);
  assert.match((await f.call('START', { ids: [2] })).error, /остановлена/);
  f.setPrivacyRevision(2);
  assert.equal((await f.report(1, old, 0)).ok, false);
  assert.match((await f.call('START', { ids: [2], privacyRevision: 0 })).error, /остановлена/);
  await f.flush();
  assert.equal(f.starts.length, 1);
  assert.ok((await f.call('START', { ids: [2] })).ok);
  await f.flush();
  assert.equal(f.starts.length, 2);
});
