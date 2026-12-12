'use strict';

// Independent serialization: never hold the lease mutex while messaging a controller.
(() => {
  const alarm = 'multi-chat-queue';
  let chain = Promise.resolve();
  let timer = null;
  let timerAt = null;
  let alarmKnown = false;
  let privacyStopping = false;
  function serial(fn) {
    const result = chain.then(fn, fn);
    chain = result.catch(() => {});
    return result;
  }
  async function load() {
    return (
      (await chrome.storage.session.get('manager')).manager || {
        sessions: {},
        queue: [],
        nextAt: 0,
        revision: 0,
        tempProfiles: {},
      }
    );
  }
  async function save(state) {
    state.revision = (state.revision || 0) + 1;
    await chrome.storage.session.set({ manager: state });
  }
  async function preferences() {
    const data = await globalThis.managerStorage.get();
    const { settings } = await globalThis.globalSettingsAccess.get();
    return {
      config: managerConfig(data.managerConfig),
      settings,
      profiles: data.chatProfiles || {},
      presets: data.savedProfiles || {},
      history: data.chatHistory || [],
    };
  }
  async function tabs() {
    const list = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
    return list
      .map((tab) => ({
        id: tab.id,
        route: chatRoute(tab.url),
        title: (tab.title || 'ChatGPT').slice(0, 160),
      }))
      .filter((tab) => Number.isInteger(tab.id) && tab.route);
  }
  async function target(id, route) {
    const tab = await chrome.tabs.get(id);
    if (chatRoute(tab.url) !== route) throw Error('Вкладка закрыта или чат изменился.');
    return tab;
  }
  async function send(id, type, extra = {}) {
    return chrome.tabs.sendMessage(id, { type, ...extra });
  }
  async function connect(id) {
    await chrome.scripting.executeScript({
      target: { tabId: id },
      files: ['settings.js', 'content.js'],
    });
  }
  function summary(status) {
    return {
      mode: ['starting', 'running', 'paused', 'stopped'].includes(status.mode)
        ? status.mode
        : 'stopped',
      phase: String(status.phase || '').slice(0, 160),
      stateCode: Object.hasOwn(RUN_STATE_LABELS, status.stateCode) ? status.stateCode : null,
      stopCode: typeof status.stopCode === 'string' ? status.stopCode.slice(0, 40) : null,
      startedAt: Number.isFinite(status.startedAt) ? status.startedAt : null,
      endedAt: Number.isFinite(status.endedAt) ? status.endedAt : null,
      deadlineAt: Number.isFinite(status.deadlineAt) ? status.deadlineAt : null,
      nextActionAt: Number.isFinite(status.nextActionAt) ? status.nextActionAt : null,
      recoveryChecks: Number(status.recoveryChecks) || 0,
      reason: status.reason ? String(status.reason).slice(0, 300) : null,
      route: String(status.route || '').slice(0, 500),
      iterations: Number(status.iterations) || 0,
      maxIterations: Number(status.maxIterations) || 0,
      attemptUncertain: Boolean(status.attemptUncertain),
      ...(status.mode === 'running' && status.smartWaiting
        ? {
            smartWaiting: {
              dueAt: Number(status.smartWaiting.dueAt) || 0,
              check: Number(status.smartWaiting.check) || 0,
              limit: Number(status.smartWaiting.limit) || 0,
            },
          }
        : {}),
      ...(status.mode === 'running' && status.technicalRecovery
        ? {
            technicalRecovery: {
              reason: String(status.technicalRecovery.reason || '').slice(0, 100),
              dueAt: Number(status.technicalRecovery.dueAt) || 0,
              check: Number(status.technicalRecovery.check) || 0,
              limit: Number(status.technicalRecovery.limit) || 0,
            },
          }
        : {}),
      ...(status.mode === 'paused' && status.smartHold
        ? { smartHold: true, canResume: Boolean(status.canResume) }
        : {}),
      instanceId: String(status.instanceId || '').slice(0, 100),
      reportSequence: Number(status.reportSequence) || 0,
    };
  }
  async function record(state, id, status) {
    const next = summary(status);
    const previous = state.sessions[id];
    if (
      previous?.instanceId &&
      next.instanceId === previous.instanceId &&
      next.reportSequence < previous.reportSequence
    )
      return false;
    if (
      previous &&
      JSON.stringify(previous) === JSON.stringify(next) &&
      !state.queue.some((item) => item.id === Number(id))
    )
      return false;
    if (previous && activeMode(previous.mode) && next.mode === 'stopped') {
      const { history } = await preferences();
      history.unshift({ ...next, route: previous.route, endedAt: next.endedAt ?? Date.now() });
      await globalThis.managerStorage.set({ chatHistory: history.slice(0, 50) });
    }
    const previousKey = sessionKey(previous?.route, id);
    const nextKey = sessionKey(next.route, id);
    const temporary = state.tempProfiles?.['tab:' + id];
    if (
      temporary &&
      previous?.instanceId === next.instanceId &&
      activeMode(previous?.mode) &&
      activeMode(next.mode) &&
      previousKey.startsWith('tab:') &&
      nextKey.startsWith('chat:')
    ) {
      const { profiles } = await preferences();
      if (!Object.hasOwn(profiles, nextKey)) {
        profiles[nextKey] = { ...temporary, route: next.route };
        await globalThis.managerStorage.set({
          chatProfiles: Object.fromEntries(Object.entries(profiles).slice(-200)),
        });
      }
      delete state.tempProfiles['tab:' + id];
    }
    state.sessions[id] = next;
    if (activeMode(next.mode)) state.queue = state.queue.filter((item) => item.id !== Number(id));
    return true;
  }
  async function arm(state) {
    if (privacyStopping || !(await globalThis.privacyAdmission.authorize())) return;
    if (!state.queue.length && alarmKnown && timerAt === null) return;
    const config = state.queue.length
      ? managerConfig((await globalThis.managerStorage.get()).managerConfig)
      : null;
    const candidate = config && queueCandidate(state.queue, state.sessions, config.limit);
    const when = candidate ? state.nextAt : null;
    if (timer !== null && timerAt === when) return;
    clearTimeout(timer);
    timer = null;
    timerAt = when;
    await chrome.alarms.clear(alarm);
    alarmKnown = true;
    if (!candidate) return;
    const delay = Math.max(0, when - Date.now());
    // One-shot alarm survives worker suspension; short timer is best effort.
    await chrome.alarms.create(alarm, { when: Date.now() + Math.max(30000, delay) });
    timer = setTimeout(() => {
      timer = null;
      timerAt = null;
      serial(pump).catch(() => {});
    }, delay);
  }
  async function pump() {
    const revision = await globalThis.privacyAdmission.capture();
    if (privacyStopping || revision === null) return;
    const state = await load();
    const currentQueue = state.queue.filter((item) => item.privacyRevision === revision);
    if (currentQueue.length !== state.queue.length) {
      state.queue = currentQueue;
      await save(state);
    }
    const prefs = await preferences();
    const item = queueCandidate(state.queue, state.sessions, prefs.config.limit);
    if (!item || Date.now() < state.nextAt) {
      await arm(state);
      return;
    }
    state.queue.shift();
    state.nextAt = Date.now() + prefs.config.stagger;
    // Persist removal before sending: no replay after worker failure.
    await save(state);
    try {
      if (!(await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] })))
        throw Error('Доступ к ChatGPT отозван.');
      await target(item.id, item.route);
      await connect(item.id);
      await target(item.id, item.route);
      if (privacyStopping || !(await globalThis.privacyAdmission.authorize(revision)))
        throw Error('Обработка данных остановлена.');
      const status = await send(item.id, 'START', {
        expectedRoute: item.route,
        settings: item.settings,
      });
      if (!status || status.rejected) throw Error(status?.reason || 'Нет подтверждения запуска.');
      await record(state, item.id, status);
    } catch (error) {
      await record(state, item.id, {
        mode: 'stopped',
        route: item.route,
        reason: error.message,
        phase: 'Проверьте чат',
        stateCode: 'attention',
        stopCode: 'start_unconfirmed',
        endedAt: Date.now(),
        attemptUncertain: true,
      });
    }
    await save(state);
    await arm(state);
  }
  async function list() {
    const state = await load();
    const prefs = await preferences();
    const available = await tabs();
    const granted = await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] });
    // Refresh only known active controllers when the dashboard explicitly opens/refreshes.
    for (const id of Object.keys(state.sessions)) {
      if (!available.some((tab) => tab.id === Number(id))) {
        if (!granted) {
          try {
            const tab = await chrome.tabs.get(Number(id));
            if (!tab.url || chatRoute(tab.url)) {
              available.push({
                id: Number(id),
                route: chatRoute(tab.url) || state.sessions[id].route,
                title: tab.title || 'ChatGPT',
              });
            } else {
              delete state.sessions[id];
              continue;
            }
          } catch {
            delete state.sessions[id];
            continue;
          }
        } else {
          delete state.sessions[id];
          continue;
        }
      }
      if (!activeMode(state.sessions[id].mode)) continue;
      try {
        const status = await send(Number(id), 'SESSION_STATUS');
        if (status) await record(state, id, status);
        else throw Error('Нет ответа');
      } catch (error) {
        if (/Receiving end does not exist/i.test(error?.message || '')) {
          await record(state, id, {
            ...state.sessions[id],
            mode: 'stopped',
            stateCode: 'attention',
            stopCode: 'controller_lost',
            endedAt: Date.now(),
            nextActionAt: null,
            reason: 'Контроллер больше недоступен. Запустите вручную.',
          });
        } else {
          state.sessions[id].reason = 'Связь не подтверждена. Проверьте вкладку.';
        }
      }
    }
    await save(state);
    await arm(state);
    return {
      ...prefs,
      history: (await globalThis.managerStorage.get()).chatHistory || [],
      tabs: available,
      ...state,
    };
  }
  async function command(message) {
    const revision = await globalThis.privacyAdmission.capture();
    if (
      privacyStopping ||
      revision === null ||
      (message.privacyRevision ?? (revision === 0 ? 0 : null)) !== revision
    )
      throw Error('Обработка данных остановлена.');
    const state = await load();
    const prefs = await preferences();
    if (message.action === 'LIST') return list();
    if (message.action === 'CONFIG') {
      await globalThis.managerStorage.set({ managerConfig: managerConfig(message.config) });
    } else if (message.action === 'PROFILE') {
      const tab = await target(message.id, message.route);
      const key = sessionKey(chatRoute(tab.url), message.id);
      const settings = message.inherit
        ? null
        : automationSettings(prefs.settings, message.settings);
      const error = settings && validateSettings(settings);
      if (error) throw Error(error);
      const profiles = key.startsWith('tab:') ? (state.tempProfiles ||= {}) : prefs.profiles;
      if (message.remove) delete profiles[key];
      else
        profiles[key] = {
          name: String(message.name || '')
            .trim()
            .slice(0, 100),
          settings,
          route: message.route,
        };
      if (key.startsWith('chat:')) {
        const entries = Object.entries(profiles);
        await globalThis.managerStorage.set({
          chatProfiles: Object.fromEntries(entries.slice(-200)),
        });
      } else {
        state.tempProfiles = Object.fromEntries(Object.entries(profiles).slice(-100));
      }
    } else if (message.action === 'FORGET') {
      if (typeof message.key !== 'string' || !message.key.startsWith('chat:'))
        throw Error('Некорректный чат.');
      delete prefs.profiles[message.key];
      await globalThis.managerStorage.set({ chatProfiles: prefs.profiles });
    } else if (message.action === 'PRESET') {
      const name = String(message.name || '')
        .trim()
        .slice(0, 80);
      if (!name) throw Error('Введите название профиля.');
      if (message.remove) delete prefs.presets[name];
      else if (message.previousName !== undefined) {
        const previous = message.previousName;
        if (!Object.hasOwn(prefs.presets, previous)) throw Error('Профиль больше не существует.');
        if (previous !== name && Object.hasOwn(prefs.presets, name))
          throw Error('Профиль с таким названием уже существует.');
        prefs.presets = Object.fromEntries(
          Object.entries(prefs.presets).map(([key, value]) => [
            key === previous ? name : key,
            value,
          ]),
        );
      } else {
        if (message.createOnly) {
          if (Object.hasOwn(prefs.presets, name))
            throw Error('Профиль с таким названием уже существует.');
          if (Object.keys(prefs.presets).length >= 30) throw Error('Достигнут лимит профилей.');
        }
        const settings = automationSettings(prefs.settings, message.settings);
        const error = validateSettings(settings);
        if (error) throw Error(error);
        Object.defineProperty(prefs.presets, name, {
          value: settings,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      await globalThis.managerStorage.set({
        savedProfiles: Object.fromEntries(Object.entries(prefs.presets).slice(-30)),
      });
    } else if (message.action === 'START') {
      const available = await tabs();
      if (!(await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] })))
        throw Error('Разрешите доступ к ChatGPT.');
      const ids = [...new Set(message.ids || [])];
      if (ids.length > 100) throw Error('Выберите не более 100 чатов за один запуск.');
      for (const id of ids) {
        const tab = available.find((item) => item.id === id);
        if (
          !tab ||
          activeMode(state.sessions[id]?.mode) ||
          state.queue.some((item) => item.id === id)
        )
          continue;
        const key = sessionKey(tab.route, id);
        if (state.queue.some((item) => sessionKey(item.route, item.id) === key)) continue;
        if (
          Object.entries(state.sessions).some(
            ([otherId, session]) =>
              activeMode(session.mode) && sessionKey(session.route, otherId) === key,
          )
        )
          continue;
        const profile = key.startsWith('tab:') ? state.tempProfiles?.[key] : prefs.profiles[key];
        const settings = automationSettings(prefs.settings, profile?.settings);
        const error = validateSettings(settings);
        if (error) throw Error(error);
        if (state.queue.length >= 100) throw Error('Очередь заполнена.');
        state.queue.push({ id, route: tab.route, settings, privacyRevision: revision });
      }
    } else if (['PAUSE', 'RESUME', 'STOP', 'STOP_ALL'].includes(message.action)) {
      const type = message.action === 'STOP_ALL' ? 'STOP' : message.action;
      const ids =
        message.action === 'STOP_ALL'
          ? Object.keys(state.sessions).map(Number)
          : [...new Set(message.ids || [])];
      if (message.action === 'STOP_ALL') state.queue = [];
      else if (type === 'STOP') state.queue = state.queue.filter((item) => !ids.includes(item.id));
      if (type !== 'STOP' && !(await globalThis.privacyAdmission.authorize(revision)))
        throw Error('Обработка данных остановлена.');
      await save(state);
      for (const id of ids) {
        const session = state.sessions[id];
        if (!session || !activeMode(session.mode)) continue;
        try {
          if (type !== 'STOP' && !(await globalThis.privacyAdmission.authorize(revision)))
            throw Error('Обработка данных остановлена.');
          const status = await send(
            id,
            type,
            type === 'STOP' ? {} : { expectedRoute: session.route },
          );
          if (!status || status.rejected) throw Error(status?.reason || 'Нет ответа');
          await record(state, id, status);
        } catch {
          // Do not assume a failed message stopped a live controller.
          session.reason = 'Команда не подтверждена. Проверьте вкладку.';
        }
      }
    } else if (message.action === 'LOG') {
      const tab = await target(message.id, message.route);
      const status = await send(tab.id, 'STATUS');
      return { logs: (status?.logs || []).slice(-1000) };
    } else if (message.action === 'CLEAR_HISTORY') {
      await globalThis.managerStorage.set({ chatHistory: [] });
    } else throw Error('Неизвестная команда.');
    await save(state);
    await arm(state);
    return { ok: true };
  }
  // Drain the manager's own serialization before stopping controllers. Never hold the
  // lease mutex across tab messages. No automatic rearm after a privacy stop.
  globalThis.drainPrivacyManager = () => {
    privacyStopping = true;
    return serial(async () => {
      const state = await load();
      state.queue = [];
      state.nextAt = 0;
      await save(state);
      clearTimeout(timer);
      timer = timerAt = null;
      await chrome.alarms.clear(alarm);
      alarmKnown = true;
      return Object.entries(state.sessions)
        .filter(([, session]) => activeMode(session.mode))
        .map(([id]) => Number(id));
    });
  };
  // No scheduling, profile deletion or history writes during denied-state cleanup.
  globalThis.resetPrivacyManager = () =>
    serial(async () => {
      if (!privacyStopping) return false;
      const state = await load();
      if (state.queue.length) return false;
      for (const [id, session] of Object.entries(state.sessions)) {
        if (!activeMode(session.mode)) continue;
        state.sessions[id] = summary({
          ...session,
          mode: 'stopped',
          phase: 'Остановлено',
          stateCode: 'stopped',
          stopCode: 'user_stop',
          endedAt: Date.now(),
          nextActionAt: null,
          reason: 'Обработка данных остановлена. Новый запуск только вручную.',
        });
      }
      state.nextAt = 0;
      await save(state);
      privacyStopping = false;
      return true;
    });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'SESSION_REPORT' && sender.tab?.id && sender.frameId === 0) {
      serial(async () => {
        if (privacyStopping) return;
        const revision = await globalThis.privacyAdmission.capture();
        if (
          revision === null ||
          (message.privacyRevision ?? (revision === 0 ? 0 : null)) !== revision
        )
          throw Error('Обработка данных остановлена.');
        const state = await load();
        const snapshot = summary(message.snapshot || {});
        if (sender.documentLifecycle && sender.documentLifecycle !== 'active') return;
        if (!chatRoute('https://chatgpt.com' + snapshot.route)) {
          const previous = state.sessions[sender.tab.id];
          if (
            snapshot.mode !== 'stopped' ||
            !previous ||
            previous.instanceId !== snapshot.instanceId
          )
            return;
          snapshot.route = previous.route;
        }
        // Report from an old document must not recreate a removed tab.
        try {
          const tab = await chrome.tabs.get(sender.tab.id);
          const route = chatRoute(tab.url);
          if (
            route &&
            route !== (snapshot.route.replace(/\/+$/, '') || '/') &&
            snapshot.mode !== 'stopped'
          )
            return;
        } catch {
          return;
        }
        if (await record(state, sender.tab.id, snapshot)) await save(state);
        await arm(state);
      }).then(
        () => respond({ ok: true }),
        () => respond({ ok: false }),
      );
      return true;
    }
    if (message?.type !== 'MANAGER' || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    serial(() => command(message)).then(respond, (error) => respond({ error: error.message }));
    return true;
  });
  function remove(id) {
    serial(async () => {
      if (privacyStopping || !(await globalThis.privacyAdmission.authorize())) return;
      const state = await load();
      if (
        !state.sessions[id] &&
        !state.tempProfiles?.['tab:' + id] &&
        !state.queue.some((item) => item.id === id)
      )
        return;
      if (activeMode(state.sessions[id]?.mode)) {
        await record(state, id, {
          ...state.sessions[id],
          mode: 'stopped',
          stateCode: 'stopped',
          stopCode: 'page_closed',
          endedAt: Date.now(),
          nextActionAt: null,
          reason: 'Вкладка закрыта или перезагружена.',
        });
      }
      delete state.sessions[id];
      if (state.tempProfiles) delete state.tempProfiles['tab:' + id];
      state.queue = state.queue.filter((item) => item.id !== id);
      await save(state);
      await arm(state);
    }).catch(() => {});
  }
  chrome.tabs.onRemoved.addListener(remove);
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (change.status === 'loading' || change.discarded === true) remove(id);
    else if (change.url) {
      serial(async () => {
        if (privacyStopping || !(await globalThis.privacyAdmission.authorize())) return;
        const state = await load();
        const route = chatRoute(change.url);
        const next = state.queue.filter((item) => item.id !== id || item.route === route);
        const temporary = state.tempProfiles?.['tab:' + id];
        const migrating =
          activeMode(state.sessions[id]?.mode) &&
          temporary &&
          sessionKey(route, id).startsWith('chat:');
        if (temporary && temporary.route !== route && !migrating)
          delete state.tempProfiles['tab:' + id];
        else if (next.length === state.queue.length) return;
        state.queue = next;
        await save(state);
        await arm(state);
      }).catch(() => {});
    }
  });
  chrome.permissions.onRemoved.addListener((permissions) => {
    if (!permissions.origins?.includes('https://chatgpt.com/*')) return;
    serial(async () => {
      if (privacyStopping) return;
      const state = await load();
      state.queue = [];
      for (const [id, session] of Object.entries(state.sessions)) {
        if (!activeMode(session.mode)) continue;
        try {
          await record(state, id, await send(Number(id), 'STOP'));
        } catch {
          session.reason = 'Доступ отозван. Проверьте вкладку.';
        }
      }
      await save(state);
      await arm(state);
    }).catch(() => {});
  });
  chrome.alarms.onAlarm.addListener((event) => {
    if (event.name === alarm) {
      clearTimeout(timer);
      timer = null;
      timerAt = null;
      serial(pump).catch(() => {});
    }
  });
})();
