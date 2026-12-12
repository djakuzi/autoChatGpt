const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const shared = fs.readFileSync('dist/settings.js', 'utf8');
const content = fs.readFileSync('dist/content.js', 'utf8');

test('settings validation and last non-empty line matching', () => {
  const c = vm.createContext({});
  vm.runInContext(shared, c);
  assert.equal(vm.runInContext('validateSettings(DEFAULTS)', c), null);
  assert.equal(vm.runInContext('DEFAULTS.automationMode', c), 'classic');
  assert.match(vm.runInContext("validateSettings({automationMode:'invalid'})", c), /режим/);
  assert.match(vm.runInContext('validateSettings({...DEFAULTS,maxIterations:0})', c), /Лимит/);
  assert.equal(vm.runInContext("matchesStop('TASK_COMPLETED\\nnot done',DEFAULTS)", c), false);
  assert.equal(
    vm.runInContext("matchesStop('first\\nГотово: TASK_COMPLETED\\n',DEFAULTS)", c),
    true,
  );
  assert.equal(
    vm.runInContext(
      "matchesStop('task_completed',{...DEFAULTS,caseSensitive:false,matchMode:'equals'})",
      c,
    ),
    true,
  );
  assert.equal(
    vm.runInContext("matchesStop('x TASK_COMPLETED',{...DEFAULTS,matchMode:'equals'})", c),
    false,
  );
  assert.doesNotThrow(() => vm.runInContext(shared, c)); // repeated injection
});

function fixture(fakeClock = false) {
  let now = 1000;
  let timerId = 0;
  const timers = new Map();
  class FixtureDate extends Date {
    static now() {
      return now;
    }
  }
  const runtime = {},
    events = {},
    sent = [];
  let tick,
    state = 'complete',
    body = 'Первый ответ',
    value = '',
    key = 'one',
    clicks = 0,
    serial = 0,
    confirmSend = true,
    sendEnabled = true,
    markerFormatted = false,
    online = true,
    editorPresent = true,
    retryPresent = false,
    retryChangesState = true,
    retryClicks = 0,
    noticeText = '',
    noticeUrgent = true,
    challengePresent = false;
  const sel = { removeAllRanges() {}, addRange() {} };
  const base = { isConnected: true, getClientRects: () => [1], closest: () => null };
  const editor = {
    ...base,
    get textContent() {
      return value;
    },
    get innerText() {
      return value;
    },
    querySelector: () => null,
    focus() {
      doc.activeElement = editor;
    },
    closest(s) {
      return s.includes('form[') ? form : s.includes('data-composer-markdown') ? editor : null;
    },
  };
  const button = {
    ...base,
    matches: (s) => s === ':enabled' && sendEnabled,
    closest: () => null,
    click() {
      sent.push(value);
      clicks++;
      if (confirmSend) {
        state = 'in_progress';
        key = 'send-' + clicks;
      }
      value = '';
    },
  };
  const retryButton = {
    ...base,
    innerText: 'Retry',
    getAttribute: () => null,
    matches: (selector) => selector === 'button:enabled',
    click() {
      retryClicks++;
      if (retryChangesState) state = 'in_progress';
    },
  };
  const notice = {
    ...base,
    matches: () => noticeUrgent,
    get innerText() {
      return noticeText;
    },
  };
  const map = { getAttribute: () => 'abc' };
  const turn = {
    ...base,
    getAttribute: (n) =>
      n === 'data-turn-key' ? key : n === 'data-talvt-turn-state' ? state : null,
    querySelectorAll: (s) =>
      s.includes('data-talvt')
        ? []
        : s.includes('data-final-response')
          ? [response]
          : s.startsWith('button, input') && retryPresent
            ? [retryButton]
            : [],
  };
  const paragraph = {
    ...base,
    children: [],
    closest: () => (markerFormatted ? paragraph : null),
    get innerText() {
      return body.trimEnd().split('\n').at(-1);
    },
  };
  const response = {
    ...base,
    matches: () => false,
    querySelectorAll: (s) => (s === 'p' ? [paragraph] : []),
    get innerText() {
      return body;
    },
  };
  const thread = {
    ...base,
    getAttribute: () => 'abc',
    querySelectorAll: (s) => (s === '[data-turn-key]' ? [turn] : []),
  };
  const form = {
    ...base,
    closest: (s) => (s.includes('data-map') ? map : null),
    querySelectorAll: (s) =>
      s.includes('data-composer-markdown')
        ? editorPresent
          ? [editor]
          : []
        : s === 'button[type="submit"]'
          ? [button]
          : [],
  };
  let domReads = 0;
  const doc = {
    documentElement: {},
    activeElement: null,
    querySelector: () => {
      domReads++;
      return null;
    },
    querySelectorAll: (s) => {
      domReads++;
      return s === 'form[data-chatgpt-composer]'
        ? [form]
        : s === '[data-chatgpt-conversation-selection-target]'
          ? [thread]
          : s.includes('[role="alert"]') && noticeText
            ? [notice]
            : s.includes('iframe[title*=') && challengePresent
              ? [base]
              : [];
    },
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    execCommand(cmd, _b, txt) {
      if (cmd === 'insertText') value = txt;
      if (cmd === 'delete') value = '';
      return true;
    },
    addEventListener: (n, fn) => (events[n] = fn),
  };
  class MO {
    constructor(fn) {
      tick = fn;
    }
    observe() {}
    disconnect() {}
  }
  let leaseHandler;
  let privacyRevision = 0;
  let privacyHandler;
  let privacyChanged;
  const c = vm.createContext({
    console,
    document: doc,
    location: { pathname: '/c/abc', hostname: 'chatgpt.com' },
    getComputedStyle: () => ({ visibility: 'visible' }),
    MutationObserver: MO,
    AbortController,
    Set,
    Map,
    Date: fakeClock ? FixtureDate : Date,
    Number,
    Object,
    Array,
    Boolean,
    String,
    RegExp,
    Promise,
    crypto: { randomUUID: () => `token-${++serial}` },
    setTimeout: fakeClock
      ? (fn, delay) => {
          const id = ++timerId;
          timers.set(id, { fn, at: now + delay });
          return id;
        }
      : setTimeout,
    clearTimeout: fakeClock ? (id) => timers.delete(id) : clearTimeout,
    queueMicrotask,
    window: {
      navigator: {
        get onLine() {
          return online;
        },
      },
      getSelection: () => sel,
      addEventListener() {},
      navigation: { addEventListener() {} },
    },
    chrome: {
      runtime: {
        id: 'fixture-extension',
        getURL: (file) => 'chrome-extension://fixture-extension/' + file,
        getManifest: () => ({}),
        onMessage: { addListener: (fn) => (runtime.listener = fn) },
        sendMessage: async (message) => {
          if (message.type === 'PRIVACY_ADMISSION') {
            if (privacyHandler) return privacyHandler(message);
            return privacyRevision === null
              ? { ok: false }
              : { ok: true, revision: privacyRevision };
          }
          return leaseHandler ? leaseHandler(message) : { ok: true };
        },
      },
      storage: { onChanged: { addListener: (fn) => (privacyChanged = fn) } },
    },
  });
  vm.runInContext(shared, c);
  // Drive the observer throttle with a deterministic clock; controller timers remain real.
  let observerTimer;
  c.observerTimeout = (fn) => {
    observerTimer = fn;
    return 'observer';
  };
  c.observerClear = () => {
    observerTimer = null;
  };
  vm.runInContext(content, c);
  vm.runInContext(
    fs
      .readFileSync('src/integrations/chatgpt/observer.js', 'utf8')
      .replaceAll('setTimeout(', 'observerTimeout(')
      .replaceAll('clearTimeout(', 'observerClear('),
    c,
  );
  async function message(type, settings, extra = {}, sender = {}) {
    return new Promise((resolve) => {
      runtime.listener({ type, settings, ...extra }, sender, resolve);
    });
  }
  return {
    message,
    advanceTime(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(id)) timer.fn();
      }
    },
    tick: () => {
      const flush = observerTimer;
      observerTimer = null;
      flush?.();
      tick();
    },
    setState(v) {
      state = v;
    },
    setKey(v) {
      key = v;
    },
    setBody(v) {
      body = v;
    },
    setMarkerFormatted(v) {
      markerFormatted = v;
    },
    setPath(v) {
      c.location.pathname = v;
    },
    setValue(v) {
      value = v;
    },
    setConfirmSend(v) {
      confirmSend = v;
    },
    setSendEnabled(v) {
      sendEnabled = v;
    },
    setOnline(v) {
      online = v;
    },
    setEditorPresent(v) {
      editorPresent = v;
    },
    setRetryPresent(v, changesState = true) {
      retryPresent = v;
      retryChangesState = changesState;
    },
    setNotice(v, urgent = true) {
      noticeText = v;
      noticeUrgent = urgent;
    },
    setChallenge(v) {
      challengePresent = v;
    },
    get retryClicks() {
      return retryClicks;
    },
    get clicks() {
      return clicks;
    },
    get domReads() {
      return domReads;
    },
    sent,
    get value() {
      return value;
    },
    setLeaseHandler(handler) {
      leaseHandler = handler;
    },
    setPrivacyHandler(handler) {
      privacyHandler = handler;
    },
    setPrivacyRevision(revision, notify = false) {
      privacyRevision = revision;
      if (notify) privacyChanged({ privacyStopPending: { newValue: {} } }, 'local');
    },
    event: (n, e) => events[n]?.(e),
  };
}

test('observes a generation, sends once, and stops on stop word', async () => {
  const f = fixture();
  let s = await f.message('START', { delay: 0, uiTimeout: 3000 });
  assert.equal(s.mode, 'running', JSON.stringify(s));
  f.setState('in_progress');
  f.tick();
  f.setState('complete');
  f.tick();
  await new Promise((r) => setImmediate(r));
  f.tick();
  s = await f.message('STATUS');
  assert.equal(f.clicks, 1);
  assert.equal(s.iterations, 1);
  f.setBody('Готово\nTASK_COMPLETED');
  f.setState('complete');
  f.tick();
  s = await f.message('STATUS');
  assert.equal(s.mode, 'stopped');
  assert.match(s.reason, /стоп-слово/);
  assert.equal(f.clicks, 1);
});

test('draft and navigation prevent a pending send', async () => {
  const f = fixture();
  await f.message('START', { delay: 1000, uiTimeout: 3000 });
  f.setState('in_progress');
  f.tick();
  f.setState('complete');
  f.tick();
  f.setValue('Мой черновик');
  f.event('beforeinput', { isTrusted: true, target: { closest: () => true } });
  let s = await f.message('STATUS');
  assert.equal(s.mode, 'stopped');
  assert.equal(f.clicks, 0);
  const g = fixture();
  await g.message('START', { delay: 1000, uiTimeout: 3000 });
  g.setState('in_progress');
  g.tick();
  g.setState('complete');
  g.tick();
  g.setPath('/c/other');
  g.tick();
  s = await g.message('STATUS');
  assert.equal(s.mode, 'stopped');
  assert.match(s.reason, /Диалог изменился/);
  assert.equal(g.clicks, 0);
});

test('pause delays sending and resumes with a fresh delay', async () => {
  const f = fixture();
  await f.message('START', { delay: 30, uiTimeout: 3000 });
  f.setState('in_progress');
  f.tick();
  await f.message('PAUSE');
  f.setState('complete');
  f.tick();
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(f.clicks, 0);
  let s = await f.message('RESUME');
  assert.equal(s.mode, 'running');
  assert.equal(f.clicks, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(f.clicks, 1);
  await f.message('STOP');
});

test('stops on manual cancellation without sending', async () => {
  const f = fixture();
  await f.message('START', { delay: 0, uiTimeout: 3000 });
  f.setState('cancelled');
  f.tick();
  const s = await f.message('STATUS');
  assert.equal(s.mode, 'stopped');
  assert.match(s.reason, /прервана/);
  assert.equal(f.clicks, 0);
});

test('refuses to start when the composer contains a draft', async () => {
  const f = fixture();
  f.setValue('Неотправленный текст');
  const status = await f.message('START', { delay: 0, uiTimeout: 3000 });
  assert.equal(status.mode, 'stopped');
  assert.equal(f.clicks, 0);
  assert.match(status.checks.find((item) => item.label === 'Поле ввода').detail, /черновик/);
});

test('does not send an old completed answer on start', async () => {
  const f = fixture();
  const status = await f.message('START', { delay: 0, uiTimeout: 3000 });
  assert.equal(status.mode, 'running');
  f.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.clicks, 0);
  await f.message('STOP');
});

async function settleSmart(f) {
  // Durable reservation and confirmation each cross a runtime message boundary.
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setImmediate(r));
    f.tick();
  }
}

test('Smart Task sends a single startup prompt through the existing composer', async () => {
  const f = fixture();
  f.setBody('Предыдущий ответ\nTASK_COMPLETED');
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  assert.match(f.sent[0], /^Продолжай работу над моей задачей самостоятельно\./);
  assert.match(f.sent[0], /TASK_COMPLETED/);
  assert.match(f.sent[0], /TASK_CONFIRMATION/);
  assert.equal((await f.message('STATUS')).iterations, 1);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  f.tick();
  assert.equal(f.clicks, 1);
  f.setBody('Инструкции приняты\nTASK_CONTINUE');
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  assert.equal(f.clicks, 2);
  assert.equal(f.sent[1], 'Дальше');
  f.setBody('Готово\nTASK_COMPLETED');
  f.setState('complete');
  await settleSmart(f);
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  assert.equal(f.clicks, 2);
});

test('Smart Task waits for an active generation before sending startup instructions', async () => {
  const f = fixture();
  f.setState('in_progress');
  await f.message('START', { automationMode: 'smart', delay: 0 });
  f.tick();
  assert.equal(f.clicks, 0);
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  assert.match(f.sent[0], /^Продолжай работу над моей задачей самостоятельно\./);
  await f.message('STOP');
});

test('Smart Task startup preserves drafts and rechecks the context after acquiring a lease', async () => {
  const f = fixture();
  f.setValue('User draft');
  assert.equal((await f.message('START', { automationMode: 'smart' })).mode, 'stopped');
  assert.equal(f.value, 'User draft');
  assert.equal(f.clicks, 0);
  f.setValue('');
  f.setLeaseHandler(async (message) => {
    if (message.type === 'LOCK_ACQUIRE') f.setValue('New draft');
    return { ok: true };
  });
  assert.equal((await f.message('START', { automationMode: 'smart' })).mode, 'stopped');
  assert.equal(f.value, 'New draft');
  assert.equal(f.clicks, 0);
});

test('Smart Task pause removes only its own unsent instructions and resumes once', async () => {
  const f = fixture();
  f.setSendEnabled(false);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  assert.match(f.value, /^Продолжай работу над моей задачей самостоятельно\./);
  assert.equal(f.clicks, 0);
  assert.equal((await f.message('PAUSE')).mode, 'paused');
  assert.equal(f.value, '');
  f.setSendEnabled(true);
  await f.message('RESUME');
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  await f.message('STOP');
});

test('Smart Task startup is not replayed after an uncertain submission', async () => {
  const f = fixture();
  f.setConfirmSend(false);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.clicks, 1);
  assert.equal((await f.message('STOP')).attemptUncertain, true);
  const restarted = await f.message('START', { automationMode: 'smart', delay: 0 });
  assert.equal(restarted.mode, 'stopped');
  assert.equal(restarted.attemptUncertain, true);
  assert.equal(f.clicks, 1);
});

async function smartResponse(f, body) {
  f.setBody(body);
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  return f.message('STATUS');
}

test('Smart Task requires explicit input and does not approve by resuming', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  let s = await smartResponse(f, 'Нужно подтверждение\nTASK_CONFIRMATION');
  assert.equal(s.mode, 'paused');
  assert.match(s.reason, /подтверждение/);
  assert.equal((await f.message('RESUME')).mode, 'paused');
  assert.equal(f.clicks, 1);
  f.setKey('manual-turn');
  f.setState('in_progress');
  f.tick();
  s = await smartResponse(f, 'Решение принято\nTASK_CONTINUE');
  assert.equal(s.mode, 'paused');
  assert.equal(f.clicks, 1);
  await f.message('RESUME');
  await settleSmart(f);
  assert.equal(f.clicks, 2);
  await f.message('STOP');
});

test('Smart Task clarifies formatted markers once, then pauses', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setMarkerFormatted(true);
  await smartResponse(f, 'TASK_COMPLETED');
  assert.equal(f.clicks, 2);
  assert.match(f.sent[1], /Уточни фактическое состояние/);
  const s = await smartResponse(f, 'TASK_COMPLETED');
  assert.equal(s.mode, 'paused');
  assert.match(s.reason, /уточнить статус/);
  assert.equal(f.clicks, 2);
  await f.message('STOP');
});

test('Smart Task recovers only twice and never sends after a blocked status', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  for (let i = 0; i < 2; i++) {
    await smartResponse(f, 'Ошибка\nTASK_ERROR');
    assert.match(f.sent.at(-1), /Разбери причину ошибки/);
  }
  assert.equal(f.clicks, 3);
  assert.equal((await smartResponse(f, 'TASK_ERROR')).mode, 'paused');
  assert.equal(f.clicks, 3);
  await f.message('STOP');
  const g = fixture();
  await g.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(g);
  const s = await smartResponse(g, 'TASK_BLOCKED');
  assert.equal(s.mode, 'stopped');
  assert.equal(g.clicks, 1);
});

test('Smart Task waits with backoff and does not spend checks on repeated DOM events', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  for (const [index, delay] of [15000, 30000, 60000, 120000, 120000].entries()) {
    const s = await smartResponse(f, 'CI выполняется\nTASK_WAITING');
    assert.match(s.phase, /ожидание события/);
    assert.equal(f.clicks, index + 1);
    f.tick();
    f.tick();
    f.advanceTime(delay - 1);
    f.tick();
    assert.equal(f.clicks, index + 1);
    f.advanceTime(1);
    await settleSmart(f);
    assert.equal(f.clicks, index + 2);
    assert.match(f.sent.at(-1), /Проверь доступным способом/);
  }
  const s = await smartResponse(f, 'TASK_WAITING');
  assert.equal(s.mode, 'paused');
  assert.match(s.reason, /лимит ожидания/);
  assert.equal(f.clicks, 6);
  await f.message('STOP');
});

test('Smart Task stops waiting after a late timer and respects pause and stop', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  await smartResponse(f, 'TASK_WAITING');
  await f.message('PAUSE');
  f.advanceTime(600000);
  f.tick();
  assert.equal(f.clicks, 1);
  const resumed = await f.message('RESUME');
  assert.equal(resumed.mode, 'paused');
  assert.match(resumed.reason, /лимит ожидания/);
  await f.message('STOP');
  f.advanceTime(600000);
  assert.equal(f.clicks, 1);
});

test('Smart Task never clicks while a durable reservation is pending or rejected', async () => {
  const f = fixture();
  let resolveReservation;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    resolveReservation = resolve;
  });
  f.setLeaseHandler(async (message) => {
    if (message.type === 'SMART_ATTEMPT_RESERVE') {
      entered();
      return gate;
    }
    return { ok: true };
  });
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await started;
  assert.equal(f.clicks, 0);
  assert.equal((await f.message('STOP')).attemptUncertain, true);
  resolveReservation({ ok: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.clicks, 0);
  const g = fixture();
  g.setLeaseHandler(async (message) =>
    message.type === 'SMART_ATTEMPT_RESERVE' ? { ok: false } : { ok: true },
  );
  await g.message('START', { automationMode: 'smart', delay: 0 });
  await new Promise((r) => setImmediate(r));
  assert.equal((await g.message('STATUS')).mode, 'stopped');
  assert.equal(g.clicks, 0);
});

test('Smart Task checks durable uncertainty after controller recreation', async () => {
  const f = fixture();
  let uncertain = true;
  f.setLeaseHandler(async (message) => {
    if (message.type === 'SMART_ATTEMPT_CHECK' && uncertain)
      return { ok: false, uncertain: true, reason: 'Unconfirmed' };
    if (message.type === 'SMART_ATTEMPT_REVIEW') uncertain = false;
    return { ok: true };
  });
  const stopped = await f.message('START', { automationMode: 'smart', delay: 0 });
  assert.equal(stopped.mode, 'stopped');
  assert.equal(stopped.attemptUncertain, true);
  assert.equal(f.clicks, 0);
  const extra = { expectedRoute: '/c/abc', acknowledged: true };
  assert.equal((await f.message('SMART_REVIEW_ATTEMPT', null, extra)).ok, false);
  const sender = {
    id: 'fixture-extension',
    url: 'chrome-extension://fixture-extension/popup.html',
  };
  const reviewed = await f.message('SMART_REVIEW_ATTEMPT', null, extra, sender);
  assert.equal(reviewed.ok, true);
  assert.equal((await f.message('STATUS')).attemptUncertain, false);
  assert.equal(f.clicks, 0);
});

test('continuation policy gives completion priority over the limit', () => {
  const c = vm.createContext({});
  vm.runInContext(shared, c);
  vm.runInContext(fs.readFileSync('src/core/automation/policy.js', 'utf8'), c);
  assert.match(
    vm.runInContext("continuationStopReason('TASK_COMPLETED', DEFAULTS, 20)", c),
    /стоп-слово/,
  );
  assert.match(vm.runInContext("continuationStopReason('more', DEFAULTS, 20)", c), /лимит/);
  assert.equal(vm.runInContext("continuationStopReason('more', DEFAULTS, 19)", c), null);
});

test('retains uncertain submission status and never retries on stop', async () => {
  const f = fixture();
  f.setConfirmSend(false);
  await f.message('START', { delay: 0, uiTimeout: 3000 });
  f.setState('in_progress');
  f.tick();
  f.setState('complete');
  f.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.clicks, 1);
  const pending = await f.message('STATUS');
  assert.equal(pending.iterations, 0);
  assert.equal(pending.attemptUncertain, true);
  const stopped = await f.message('STOP');
  assert.equal(stopped.mode, 'stopped');
  assert.equal(stopped.attemptUncertain, true);
  f.tick();
  assert.equal(f.clicks, 1);
  const restarted = await f.message('START', { delay: 0, uiTimeout: 3000 });
  assert.equal(restarted.attemptUncertain, false);
  await f.message('STOP');
});

test('unchanged log revisions omit payload and clear invalidates the revision', async () => {
  const f = fixture();
  const first = await f.message('START', { delay: 0 });
  assert.ok(first.logs.length);
  const same = await f.message('STATUS', undefined, {
    logInstanceId: first.instanceId,
    logRevision: first.logRevision,
    logLimit: 40,
  });
  assert.equal(same.logs, undefined);
  assert.equal(same.logCount, first.logs.length);
  const cleared = await f.message('CLEAR_LOG');
  assert.equal(cleared.logCount, 0);
  assert.ok(cleared.logRevision > first.logRevision);
  const changed = await f.message('STATUS', undefined, {
    logInstanceId: first.instanceId,
    logRevision: first.logRevision,
    logLimit: 40,
  });
  assert.equal(changed.logs.length, 0);
  await f.message('STOP');
});

test('popup log payload is bounded and unchanged polls are compact', async () => {
  const f = fixture();
  await f.message('START', { logLimit: 1000 });
  for (let i = 0; i < 75; i++) {
    await f.message('PAUSE');
    await f.message('RESUME');
  }
  const full = await f.message('STATUS');
  const limited = await f.message('STATUS', undefined, { logLimit: 40 });
  const unchanged = await f.message('STATUS', undefined, {
    logLimit: 40,
    logInstanceId: full.instanceId,
    logRevision: full.logRevision,
  });
  assert.ok(full.logs.length >= 150);
  assert.equal(limited.logs.length, 40);
  assert.equal(unchanged.logs, undefined);
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  console.log(
    'POPUP_PROFILE ' +
      JSON.stringify({
        events: full.logs.length,
        fullBytes: bytes(full),
        limitedBytes: bytes(limited),
        unchangedBytes: bytes(unchanged),
      }),
  );
  assert.ok(bytes(unchanged) < bytes(full) / 2);
  await f.message('STOP');
});

const draftSender = {
  id: 'fixture-extension',
  url: 'chrome-extension://fixture-extension/orchestrator.html',
};
const prepare = (f, extra = {}, sender = draftSender) =>
  f.message(
    'ORCHESTRATOR_PREPARE_DRAFT',
    null,
    { expectedRoute: '/c/abc', prompt: 'Task instructions', ...extra },
    sender,
  );

test('orchestrator prepares a draft without sending or starting automation', async () => {
  const f = fixture();
  assert.equal((await prepare(f)).ok, true);
  assert.equal(f.value, 'Task instructions');
  assert.equal(f.clicks, 0);
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  assert.equal((await prepare(f)).ok, false);
  assert.equal(f.value, 'Task instructions');
});

test('orchestrator draft rejects foreign source, route, existing draft and active generation', async () => {
  const f = fixture();
  assert.equal((await prepare(f, {}, {})).ok, false);
  assert.equal((await prepare(f, { expectedRoute: '/c/other' })).ok, false);
  f.setValue('User draft');
  assert.equal((await prepare(f)).ok, false);
  assert.equal(f.value, 'User draft');
  f.setValue('');
  f.setState('in_progress');
  assert.equal((await prepare(f)).ok, false);
  f.setState('complete');
  await f.message('START', {});
  assert.equal((await prepare(f)).ok, false);
  await f.message('STOP');
  assert.equal(f.clicks, 0);
});

test('orchestrator draft rechecks the editor after acquiring the shared lease', async () => {
  const f = fixture();
  let release;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  f.setLeaseHandler(async (message) => {
    if (message.type === 'LOCK_ACQUIRE') {
      entered();
      await gate;
    }
    return { ok: true };
  });
  const pending = prepare(f);
  await started;
  assert.equal((await prepare(f)).ok, false);
  f.setValue('New user draft');
  release();
  assert.equal((await pending).ok, false);
  assert.equal(f.value, 'New user draft');
  assert.equal(f.clicks, 0);
});

test('Smart Task uses configured markers through the DOM and controller', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0, smartCompletedMarker: 'DONE' });
  await settleSmart(f);
  assert.match(f.sent[0], /DONE —/);
  const status = await smartResponse(f, 'Готово\nDONE');
  assert.equal(status.mode, 'stopped');
  assert.match(status.reason, /DONE/);
  assert.equal(f.clicks, 1);
});

test('Smart Task continues a normal marker-free answer without a status prompt', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0, message: 'Ещё' });
  await settleSmart(f);
  await smartResponse(f, 'Изменил компоненты. Остались тесты.');
  assert.equal(f.clicks, 2);
  assert.equal(f.sent[1], 'Ещё');
  const result = await smartResponse(f, 'Готово\nTASK_COMPLETED');
  assert.equal(result.mode, 'stopped');
  assert.equal(f.clicks, 2);
});

test('Smart Task pauses repeated responses before sending another continuation', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  await smartResponse(f, 'Проверка ещё выполняется.');
  await smartResponse(f, 'Проверка  ещё выполняется.');
  assert.equal(f.clicks, 3);
  const result = await smartResponse(f, 'Проверка ещё выполняется.');
  assert.equal(result.mode, 'paused');
  assert.match(result.reason, /повторяющиеся ответы/);
  assert.equal(f.clicks, 3);
  await f.message('STOP');
});

test('Smart Task pauses a repeating pair of responses but not ordinary progress', async () => {
  const f = fixture();
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  for (const body of [
    'Первый этап.',
    'Второй этап.',
    'Первый этап.',
    'Второй этап.',
    'Первый этап.',
  ])
    await smartResponse(f, body);
  assert.equal(f.clicks, 6);
  const result = await smartResponse(f, 'Второй этап.');
  assert.equal(result.mode, 'paused');
  assert.equal(f.clicks, 6);
  await f.message('STOP');
});

test('Smart Task can skip startup and retain custom contextual prompt', async () => {
  const f = fixture();
  f.setBody('Продолжаю работу\nTASK_CONTINUE');
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    smartStartEnabled: false,
    smartStrategy: 'contextual',
    smartContinuePrompt: 'Продолжай с учётом {{completed}}.',
    smartCompletedMarker: 'DONE',
  });
  await settleSmart(f);
  assert.deepEqual(f.sent, ['Продолжай с учётом DONE.']);
  const result = await smartResponse(f, 'Готово\nDONE');
  assert.equal(result.mode, 'stopped');
  assert.equal(f.clicks, 1);
});

test('Smart Task pauses for marker-free replies when explicitly configured', async () => {
  const f = fixture();
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    smartMissingStatus: 'pause',
  });
  await settleSmart(f);
  const result = await smartResponse(f, 'Нужны дополнительные сведения.');
  assert.equal(result.mode, 'paused');
  assert.equal(f.clicks, 1);
  await f.message('STOP');
});

test('Smart Task waits offline and resumes without another startup', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  f.setOnline(false);
  f.tick();
  await settleSmart(f);
  let status = await f.message('STATUS');
  assert.equal(status.technicalRecovery.reason, 'Нет соединения');
  assert.equal(status.technicalRecovery.check, 1);
  f.advanceTime(10000);
  status = await f.message('STATUS');
  assert.equal(status.technicalRecovery.check, 2);
  assert.equal(status.technicalRecovery.dueAt, 31000);
  assert.equal(f.clicks, 1);
  f.setOnline(true);
  f.setBody('Продолжаю разработку');
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  assert.equal(f.clicks, 2);
  assert.equal(f.sent[1], 'Дальше');
  await f.message('STOP');
});

test('Smart Task resumes when the editor returns on the same completed turn', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setEditorPresent(false);
  f.setBody('Работа продолжается');
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  assert.equal(
    (await f.message('STATUS')).technicalRecovery.reason,
    'Редактор временно недоступен',
  );
  assert.equal(f.clicks, 1);
  f.setEditorPresent(true);
  f.tick();
  await settleSmart(f);
  assert.equal(f.clicks, 2);
  assert.equal(f.sent[1], 'Дальше');
  await f.message('STOP');
});

test('Smart Task retries one identified failed generation only after its recovery delay', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setBody('');
  f.setRetryPresent(true);
  f.setNotice('Network error. Please try again.');
  f.setState('error');
  f.tick();
  await settleSmart(f);
  assert.equal((await f.message('STATUS')).technicalRecovery.reason, 'Ошибка генерации');
  assert.equal(f.retryClicks, 0);
  f.advanceTime(9999);
  assert.equal(f.retryClicks, 0);
  f.advanceTime(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.retryClicks, 1);
  f.setRetryPresent(false);
  f.setNotice('');
  f.tick();
  f.setBody('Готово\nTASK_COMPLETED');
  f.setState('complete');
  await settleSmart(f);
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  assert.equal(f.clicks, 1);
  assert.equal(f.retryClicks, 1);
});

test('Smart Task never repeats an unconfirmed retry or bypasses a service limit', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0, uiTimeout: 3000 });
  await settleSmart(f);
  f.setBody('');
  f.setRetryPresent(true, false);
  f.setNotice('Network error.');
  f.setState('error');
  f.tick();
  await settleSmart(f);
  f.advanceTime(10000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.retryClicks, 1);
  f.advanceTime(3000);
  assert.match((await f.message('STATUS')).reason, /Повторная генерация не подтверждена/);
  assert.equal(f.retryClicks, 1);
  const g = fixture(true);
  await g.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(g);
  g.setBody('');
  g.setRetryPresent(true);
  g.setNotice('Rate limit. Try again later.');
  g.setState('error');
  g.tick();
  g.advanceTime(60000);
  assert.equal((await g.message('STATUS')).mode, 'stopped');
  assert.equal(g.retryClicks, 0);
});

test('Smart Task stops on explicit challenge and authentication notices', async () => {
  for (const notice of [
    'CAPTCHA required',
    'Verify you are human',
    'Security check',
    'Sign in again',
    'Session expired',
    'Authentication required',
    'Too many requests',
    'Quota exceeded',
    'Подтвердите, что вы человек',
    'Войдите снова',
  ]) {
    const f = fixture(true);
    await f.message('START', { automationMode: 'smart', delay: 0 });
    await settleSmart(f);
    f.setBody('');
    f.setRetryPresent(true);
    f.setNotice(notice);
    f.setState('error');
    f.tick();
    f.advanceTime(60000);
    assert.equal((await f.message('STATUS')).mode, 'stopped', notice);
    assert.equal(f.retryClicks, 0, notice);
    assert.equal(f.clicks, 1, notice);
  }
});

test('Smart Task does not retry unknown or ambiguous failures', async () => {
  for (const notice of [
    '',
    'Unrecognized service warning',
    'Something went wrong',
    'Error generating a response',
  ]) {
    const f = fixture(true);
    await f.message('START', { automationMode: 'smart', delay: 0 });
    await settleSmart(f);
    f.setBody('');
    f.setRetryPresent(true);
    f.setNotice(notice);
    f.setState('error');
    f.tick();
    f.advanceTime(60000);
    assert.equal((await f.message('STATUS')).mode, 'stopped', notice);
    assert.equal(f.retryClicks, 0, notice);
    assert.equal(f.clicks, 1, notice);
  }
});

test('Classic stops on unknown urgent notices but not unrelated status text', async () => {
  const f = fixture();
  await f.message('START', { delay: 0 });
  f.setNotice('Unrecognized service warning');
  f.tick();
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  assert.equal(f.clicks, 0);
  const g = fixture();
  await g.message('START', { delay: 0 });
  g.setNotice('Ordinary status update', false);
  g.tick();
  assert.equal((await g.message('STATUS')).mode, 'running');
  assert.equal(g.clicks, 0);
  await g.message('STOP');
});

test('visible challenge or sign-in control blocks a new run', async () => {
  const f = fixture(true);
  f.setChallenge(true);
  const status = await f.message('START', { delay: 0 });
  assert.equal(status.mode, 'stopped');
  assert.equal(f.clicks, 0);
});

test('visible challenge cancels Classic without sending', async () => {
  const f = fixture(true);
  await f.message('START', { delay: 0 });
  f.setChallenge(true);
  f.tick();
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  f.setChallenge(false);
  f.advanceTime(60000);
  assert.equal(f.clicks, 0);
});

test('challenge appearing during Retry delay prevents the scheduled retry', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setBody('');
  f.setRetryPresent(true);
  f.setNotice('Network error.');
  f.setState('error');
  f.tick();
  await settleSmart(f);
  assert.equal((await f.message('STATUS')).technicalRecovery.reason, 'Ошибка генерации');
  f.setChallenge(true);
  f.tick();
  f.advanceTime(60000);
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  assert.equal(f.retryClicks, 0);
  assert.equal(f.clicks, 1);
});

test('Smart Task recovery has a fixed budget and respects explicit stop', async () => {
  const f = fixture(true);
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    smartRecoveryChecks: 1,
    smartRecoveryDelay: 5,
  });
  await settleSmart(f);
  f.setOnline(false);
  f.tick();
  await settleSmart(f);
  f.advanceTime(5000);
  assert.match((await f.message('STATUS')).reason, /Исчерпаны проверки восстановления/);
  assert.equal(f.clicks, 1);
  const g = fixture(true);
  await g.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(g);
  g.setBody('');
  g.setRetryPresent(true);
  g.setNotice('Network error.');
  g.setState('error');
  g.tick();
  await g.message('STOP');
  g.advanceTime(60000);
  assert.equal(g.retryClicks, 0);
});

test('Smart Task does not recover by replaying a disconnected uncertain submission', async () => {
  const f = fixture(true);
  f.setConfirmSend(false);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  f.setOnline(false);
  f.tick();
  const status = await f.message('STATUS');
  assert.equal(status.mode, 'stopped');
  assert.equal(status.attemptUncertain, true);
  f.setOnline(true);
  f.advanceTime(60000);
  assert.equal(f.clicks, 1);
});

test('run deadline stops idle or paused automation without waiting for a DOM mutation', async () => {
  for (const paused of [false, true]) {
    const f = fixture(true);
    const started = await f.message('START', { maxRunMinutes: 1 });
    assert.equal(started.stateCode, 'awaiting');
    assert.equal(started.deadlineAt - started.startedAt, 60000);
    if (paused) assert.equal((await f.message('PAUSE')).stateCode, 'paused');
    f.advanceTime(59999);
    assert.notEqual((await f.message('STATUS')).mode, 'stopped');
    f.advanceTime(1);
    const stopped = await f.message('STATUS');
    assert.equal(stopped.stateCode, 'limit');
    assert.equal(stopped.stopCode, 'time_limit');
    assert.equal(stopped.endedAt - stopped.startedAt, 60000);
    assert.equal(f.clicks, 0);
    f.advanceTime(60000);
    assert.equal((await f.message('STATUS')).endedAt, stopped.endedAt);
  }
});

test('run deadline preempts a delayed send and preserves an uncertain submitted attempt', async () => {
  const f = fixture(true);
  await f.message('START', { maxRunMinutes: 1, delay: 120000 });
  f.setState('in_progress');
  f.tick();
  f.setBody('Продолжение');
  f.setState('complete');
  f.tick();
  assert.equal((await f.message('STATUS')).stateCode, 'delay');
  f.advanceTime(60000);
  assert.equal((await f.message('STATUS')).stopCode, 'time_limit');
  f.advanceTime(120000);
  assert.equal(f.clicks, 0);

  const g = fixture(true);
  g.setConfirmSend(false);
  await g.message('START', {
    automationMode: 'smart',
    delay: 0,
    maxRunMinutes: 1,
    uiTimeout: 120000,
  });
  await settleSmart(g);
  assert.equal(g.clicks, 1);
  g.advanceTime(60000);
  const stopped = await g.message('STATUS');
  assert.equal(stopped.stopCode, 'time_limit');
  assert.equal(stopped.stateCode, 'attention');
  assert.equal(stopped.attemptUncertain, true);
  assert.equal(g.clicks, 1);
});

test('completion and send limit are distinct terminal states in classic mode', async () => {
  const f = fixture(true);
  await f.message('START', { delay: 0, maxIterations: 1 });
  f.setState('in_progress');
  f.tick();
  f.setBody('Продолжение');
  f.setState('complete');
  f.tick();
  await settleSmart(f);
  assert.equal(f.clicks, 1);
  f.setState('complete');
  f.tick();
  assert.equal((await f.message('STATUS')).stopCode, 'iteration_limit');
  const g = fixture(true);
  await g.message('START', { delay: 0 });
  g.setState('in_progress');
  g.tick();
  g.setBody('TASK_COMPLETED');
  g.setState('complete');
  g.tick();
  assert.equal((await g.message('STATUS')).stateCode, 'completed');
  assert.equal(g.clicks, 0);
});

test('Smart Task restores confirmed settings and budgets without resending startup', async () => {
  const f = fixture(true);
  let checkpoint;
  f.setLeaseHandler(async (message) => {
    if (message.type === 'SMART_ATTEMPT_CONFIRM') checkpoint = message.checkpoint;
    return { ok: true };
  });
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    message: 'Ещё',
    maxRunMinutes: 5,
  });
  await settleSmart(f);
  assert.equal(checkpoint.turnKey, 'send-1');
  assert.equal(checkpoint.iterations, 1);
  assert.equal(checkpoint.deadlineAt, 301000);
  await f.message('STOP');

  const g = fixture(true);
  g.setKey(checkpoint.turnKey);
  g.setBody('Продолжаю работу');
  g.setLeaseHandler(async (message) =>
    message.type === 'SMART_CHECKPOINT_TAKE' ? { ok: true, checkpoint } : { ok: true },
  );
  const sender = {
    id: 'fixture-extension',
    url: 'chrome-extension://fixture-extension/popup.html',
  };
  const request = { expectedRoute: '/c/abc', expectedAttemptId: 'saved' };
  assert.equal((await g.message('SMART_RESTORE', null, request)).rejected, true);
  const restored = await g.message('SMART_RESTORE', null, request, sender);
  assert.equal(restored.mode, 'paused');
  assert.equal(restored.restored, true);
  assert.equal(restored.iterations, 1);
  assert.equal(restored.deadlineAt, 301000);
  assert.equal(g.clicks, 0);
  await g.message('RESUME');
  await settleSmart(g);
  assert.equal(g.sent[0], 'Ещё');
  await g.message('STOP');
});

test('Smart Task refuses a checkpoint for a different turn', async () => {
  const f = fixture(true);
  const sender = {
    id: 'fixture-extension',
    url: 'chrome-extension://fixture-extension/popup.html',
  };
  f.setLeaseHandler(async (message) =>
    message.type === 'SMART_CHECKPOINT_TAKE'
      ? { ok: false, reason: 'Сохранённый ход изменился.' }
      : { ok: true },
  );
  const result = await f.message(
    'SMART_RESTORE',
    null,
    { expectedRoute: '/c/abc', expectedAttemptId: 'saved' },
    sender,
  );
  assert.equal(result.mode, 'stopped');
  assert.equal(f.clicks, 0);
});

test('Smart Task waits for checkpoint invalidation before retrying a failed turn', async () => {
  const f = fixture(true);
  let invalidate;
  f.setLeaseHandler(async (message) =>
    message.type === 'SMART_CHECKPOINT_CLEAR'
      ? new Promise((resolve) => (invalidate = resolve))
      : { ok: true },
  );
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setBody('');
  f.setRetryPresent(true);
  f.setNotice('Network error.');
  f.setState('error');
  f.tick();
  await settleSmart(f);
  assert.equal(typeof invalidate, 'function');
  f.advanceTime(60000);
  assert.equal(f.retryClicks, 0);
  invalidate({ ok: true });
  await settleSmart(f);
  assert.equal((await f.message('STATUS')).technicalRecovery.reason, 'Ошибка генерации');
  f.advanceTime(10000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.retryClicks, 1);
  await f.message('STOP');
});

test('Smart Task disabled ordinary markers use the marker-free policy', async () => {
  const f = fixture();
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    smartDisabledMarkers: ['TASK_CONTINUE', 'TASK_COMPLETED', 'TASK_WAITING', 'TASK_ERROR'],
  });
  await settleSmart(f);
  for (const marker of ['TASK_CONTINUE', 'TASK_COMPLETED', 'TASK_WAITING', 'TASK_ERROR']) {
    const status = await smartResponse(f, 'Следующий результат\n' + marker);
    assert.equal(status.mode, 'running');
    assert.equal(f.sent.at(-1), 'Дальше');
  }
  assert.equal(f.clicks, 5);
  await f.message('STOP');
});

test('Smart Task disabled human-input and blocked statuses still pause safely', async () => {
  for (const marker of ['TASK_CONFIRMATION', 'TASK_NEEDS_INPUT', 'TASK_BLOCKED']) {
    const f = fixture();
    await f.message('START', {
      automationMode: 'smart',
      delay: 0,
      smartDisabledMarkers: [marker],
    });
    await settleSmart(f);
    const status = await smartResponse(f, 'Требуется вмешательство\n' + marker);
    assert.equal(status.mode, 'paused');
    assert.match(status.reason, /вмешательства/);
    assert.equal(f.clicks, 1);
    await f.message('STOP');
  }
});

test('Smart Task disabled completion follows explicit pause policy', async () => {
  const f = fixture();
  await f.message('START', {
    automationMode: 'smart',
    delay: 0,
    smartDisabledMarkers: ['TASK_COMPLETED'],
    smartMissingStatus: 'pause',
    smartCompletedMarker: 'DONE',
  });
  await settleSmart(f);
  const status = await smartResponse(f, 'Готово\nDONE');
  assert.equal(status.mode, 'paused');
  assert.equal(f.clicks, 1);
  await f.message('STOP');
});

test('content admission denies a fresh command before accessing the chat', async () => {
  const f = fixture();
  f.setPrivacyRevision(null);
  const reads = f.domReads;
  const denied = await f.message('STATUS');
  assert.equal(denied.rejected, true);
  assert.equal(denied.checks, undefined);
  assert.equal(denied.settings, undefined);
  assert.equal((await f.message('START', { delay: 0 })).rejected, true);
  assert.equal(f.domReads, reads);
  assert.equal(f.clicks, 0);
});

test('a consent change stops a live controller and a later revision does not revive it', async () => {
  const f = fixture();
  assert.equal((await f.message('START', { delay: 1000 })).mode, 'running');
  f.setState('in_progress');
  f.tick();
  f.setPrivacyRevision(null, true);
  f.setState('complete');
  f.tick();
  f.setPrivacyRevision(2);
  assert.equal((await f.message('RESUME')).rejected, true);
  assert.equal((await f.message('START', { delay: 0 })).rejected, true);
  assert.equal(f.clicks, 0);
});

test('content rejects a changed consent revision even without a storage event', async () => {
  const f = fixture();
  assert.equal((await f.message('STATUS')).mode, 'stopped');
  f.setPrivacyRevision(1);
  assert.equal((await f.message('START', { delay: 0 })).rejected, true);
  assert.equal(f.clicks, 0);
});

test('Classic checks consent again immediately before submitting a prepared message', async () => {
  const f = fixture();
  f.setSendEnabled(false);
  await f.message('START', { delay: 0 });
  f.setState('in_progress');
  f.tick();
  f.setState('complete');
  f.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.value, 'Дальше');
  f.setPrivacyRevision(null);
  f.setSendEnabled(true);
  f.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.clicks, 0);
  assert.equal(f.value, '');
  assert.equal((await f.message('STATUS')).rejected, true);
});

test('Smart Task retains a reservation when final admission is denied', async () => {
  const f = fixture();
  const journal = [];
  f.setLeaseHandler(async (message) => {
    journal.push(message.type);
    if (message.type === 'SMART_ATTEMPT_RESERVE') f.setPrivacyRevision(null);
    return { ok: true };
  });
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  assert.equal(f.clicks, 0);
  assert.equal(journal.filter((type) => type === 'SMART_ATTEMPT_RESERVE').length, 1);
  assert.ok(!journal.includes('SMART_ATTEMPT_CONFIRM'));
  assert.ok(!journal.includes('SMART_CHECKPOINT_CLEAR'));
  assert.equal((await f.message('START', { automationMode: 'smart' })).rejected, true);
});

test('a late final admission reply cannot submit after stop or a user draft edit', async () => {
  for (const edit of [false, true]) {
    const f = fixture();
    f.setSendEnabled(false);
    await f.message('START', { delay: 0 });
    f.setState('in_progress');
    f.tick();
    f.setState('complete');
    f.tick();
    await new Promise((resolve) => setImmediate(resolve));
    let release;
    f.setPrivacyHandler(() => new Promise((resolve) => (release = resolve)));
    f.setSendEnabled(true);
    f.tick();
    assert.equal(typeof release, 'function');
    assert.equal(f.clicks, 0);
    f.setPrivacyHandler(null);
    if (edit) {
      f.setValue('User draft');
      f.event('beforeinput', { isTrusted: true, target: { closest: () => true } });
    } else await f.message('STOP');
    release({ ok: true, revision: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.clicks, 0);
    assert.equal(f.value, edit ? 'User draft' : '');
  }
});

test('technical retry checks current consent after the recovery delay', async () => {
  const f = fixture(true);
  await f.message('START', { automationMode: 'smart', delay: 0 });
  await settleSmart(f);
  f.setBody('');
  f.setRetryPresent(true);
  f.setNotice('Network error.');
  f.setState('error');
  f.tick();
  await settleSmart(f);
  f.setPrivacyRevision(null);
  f.advanceTime(10000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.retryClicks, 0);
  assert.equal((await f.message('STATUS')).rejected, true);
});

test('a missing final admission reply times out without submitting', async () => {
  const f = fixture(true);
  f.setSendEnabled(false);
  await f.message('START', { delay: 0, uiTimeout: 3000 });
  f.setState('in_progress');
  f.tick();
  f.setState('complete');
  f.tick();
  await new Promise((resolve) => setImmediate(resolve));
  let release;
  f.setPrivacyHandler(() => new Promise((resolve) => (release = resolve)));
  f.setSendEnabled(true);
  f.tick();
  assert.equal(typeof release, 'function');
  f.advanceTime(3000);
  f.setPrivacyHandler(null);
  release({ ok: true, revision: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.clicks, 0);
  assert.equal((await f.message('STATUS')).mode, 'stopped');
});
