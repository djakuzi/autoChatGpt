'use strict';
(() => {
  const INSTANCE = '__chatgptAutoContinueController_v1__';
  if (globalThis[INSTANCE]) return;
  let mode = 'stopped',
    reason = 'Запуск ещё не выполнялся',
    phase = 'Остановлено',
    stateCode = 'ready',
    stopCode = null,
    startedAt = null,
    endedAt = null,
    deadlineAt = null,
    deadlineTimer = null,
    iterations = 0,
    settings = { ...DEFAULTS };
  let scheduledAt = null;
  let smartStartupPending = false;
  let recovery = null;
  let recoveryChecks = 0;
  let checkpointId = null;
  let checkpointClearing = null;
  let restoredTurn = null;
  let smartState = smartTaskInitialState(),
    smartHold = false;
  let moving = false,
    token = null,
    route = null,
    boundPath = null,
    unsubscribe = null,
    timer = null,
    generation = null,
    pending = null,
    attempt = null,
    manual = null,
    creation = null,
    runningRefresh = false,
    again = false,
    verified = false,
    attemptUncertain = false;
  let lastReport = '',
    reportSequence = 0,
    logRevision = 0;
  const instanceId = crypto.randomUUID();
  const logs = [],
    localThreads = new Map();
  const {
    S,
    interrupted,
    visible,
    all,
    path,
    allowed,
    context,
    text,
    draft,
    blocked,
    checks,
    readFinalResponse,
    readSmartTaskStatus,
    retryControl,
    rememberLocal,
  } = createChatGptAdapter({ localThreads, getCreation: () => creation });
  function keyFor(r) {
    return r.id ? `chat:${r.id}` : `new:${token}`;
  }
  function add(message, detail = false, level = detail ? 'debug' : 'info') {
    if (detail && !settings.debug) return;
    logs.push({ time: Date.now(), message, level });
    logRevision++;
    while (logs.length > settings.logLimit) logs.shift();
  }
  function setPhase(value, code) {
    phase = value;
    stateCode = code;
  }
  function timeExpired() {
    if (deadlineAt === null || Date.now() < deadlineAt) return false;
    stop('Достигнут лимит времени запуска.', 'time_limit');
    return true;
  }
  function armDeadline() {
    clearTimeout(deadlineTimer);
    if (deadlineAt === null || mode === 'stopped') return;
    deadlineTimer = setTimeout(
      () => {
        if (!timeExpired()) armDeadline();
      },
      Math.max(0, deadlineAt - Date.now()),
    );
  }
  function clock() {
    clearTimeout(timer);
    timer = null;
    scheduledAt = null;
  }
  function schedule(when) {
    if (timer !== null && scheduledAt === when) return;
    clock();
    scheduledAt = when;
    timer = setTimeout(
      () => {
        timer = null;
        scheduledAt = null;
        refresh();
      },
      Math.max(0, when - Date.now()),
    );
  }
  const composer = createChatGptComposer({ visible, text });
  let draftLease = null;
  let privacyHalted = false;
  let effectCheck = null;
  const privacy = createPrivacyClient(chrome.runtime, () => {
    privacyHalted = true;
    stop('Обработка данных остановлена.', 'user_stop');
  });

  // A fresh worker reply is usable only for this exact effect and run. Re-run
  // inspection after the await; never retain a DOM button across the boundary.
  function cancelEffectCheck() {
    if (effectCheck) clearTimeout(effectCheck.timer);
    effectCheck = null;
  }

  function authorizeEffect(kind, subject) {
    if (effectCheck?.kind === kind && effectCheck.subject === subject) return;
    cancelEffectCheck();
    const request = { kind, subject, token, timer: null };
    effectCheck = request;
    request.timer = setTimeout(() => {
      if (effectCheck === request) privacy.halt();
    }, settings.uiTimeout);
    privacy.check().then(
      (allowed) => {
        if (effectCheck !== request) return;
        cancelEffectCheck();
        if (
          allowed &&
          !privacyHalted &&
          mode === 'running' &&
          token === request.token &&
          (kind === 'submit' ? attempt === subject : recovery === subject)
        )
          refresh(request);
      },
      () => privacy.halt(),
    );
  }

  async function prepareDraft(message) {
    const reject = (reason) => ({ ok: false, reason });
    if (privacyHalted || mode !== 'stopped' || draftLease || attemptUncertain)
      return reject('Остановите автоматизацию и проверьте предыдущую отправку.');
    if (
      typeof message.prompt !== 'string' ||
      !message.prompt.trim() ||
      message.prompt.length > 200000
    )
      return reject('Некорректный размер промпта. Используйте ручное копирование.');
    function ready(ctx) {
      return (
        location.hostname === 'chatgpt.com' &&
        ctx.route.id &&
        ctx.route.path === message.expectedRoute &&
        ctx.thread &&
        ctx.editor &&
        ctx.state === 'complete' &&
        !ctx.busy &&
        !draft(ctx.editor) &&
        !blocked(ctx)
      );
    }
    const before = context();
    if (!ready(before)) return reject('Чат не готов или уже содержит черновик.');
    const own = crypto.randomUUID();
    draftLease = own;
    try {
      const lease = await chrome.runtime.sendMessage({
        type: 'LOCK_ACQUIRE',
        key: keyFor(before.route),
        token: own,
      });
      if (!lease?.ok) return reject(lease?.reason || 'Не удалось получить блокировку чата.');
      if (!(await privacy.check())) return reject('Обработка данных остановлена.');
      const current = context();
      if (
        draftLease !== own ||
        mode !== 'stopped' ||
        !ready(current) ||
        current.editor !== before.editor ||
        current.key !== before.key
      )
        return reject('Чат изменился до подготовки черновика.');
      current.editor.focus({ preventScroll: true });
      const fresh = context();
      if (
        draftLease !== own ||
        !ready(fresh) ||
        fresh.editor !== current.editor ||
        fresh.key !== current.key
      )
        return reject('Поле ввода изменилось до подготовки черновика.');
      const result = composer.insert(fresh.editor, message.prompt);
      if (result.reason === 'focus' || !composer.matchesMultiline(fresh.editor, message.prompt))
        return reject('Ввод не подтверждён. Проверьте черновик вручную; повтор не выполнялся.');
      return { ok: true };
    } catch {
      return reject('Не удалось подтвердить подготовку. Проверьте поле ввода вручную.');
    } finally {
      if (draftLease === own) draftLease = null;
      releaseLease(own);
    }
  }
  // One explicit orchestrator turn, sharing the normal controller's chat lease.
  function connectOrchestrator(port) {
    if (
      port.name !== 'orchestrator-turn' ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender?.url !== chrome.runtime.getURL('orchestrator.html')
    )
      return;
    let cancelled = false;
    let disconnected = false;
    let started = false;
    port.onDisconnect.addListener(() => {
      cancelled = true;
      disconnected = true;
    });
    port.onMessage.addListener(async (message) => {
      if (started) return;
      started = true;
      let own = null;
      let acquired = false;
      const events = new AbortController();
      const sleep = () => new Promise((resolve) => setTimeout(resolve, 300));
      const check = () => {
        if (cancelled || privacyHalted) throw Error('Автоматическая передача остановлена.');
        chrome.runtime.getManifest();
        const ctx = context();
        if (ctx.route.path !== message.expectedRoute || location.hostname !== 'chatgpt.com')
          throw Error('Назначенный чат изменился.');
        const barrier = blocked(ctx);
        if (barrier) throw Error(barrier);
        if (interrupted.has(ctx.state)) throw Error('Генерация прервана.');
        return ctx;
      };
      try {
        if (!(await privacy.check())) throw Error('Обработка данных остановлена.');
        if (
          mode !== 'stopped' ||
          draftLease ||
          attemptUncertain ||
          typeof message.prompt !== 'string' ||
          !message.prompt.trim() ||
          message.prompt.length > 200000
        )
          throw Error('Чат занят, отправка неоднозначна или промпт некорректен.');
        own = crypto.randomUUID();
        draftLease = own;
        const loadingDeadline = Date.now() + 30000;
        let before;
        while (Date.now() < loadingDeadline) {
          if (!(await privacy.check())) throw Error('Обработка данных остановлена.');
          before = check();
          if (before.route.id && before.thread && before.editor && before.state === 'complete')
            break;
          if (before.busy || before.state === 'in_progress')
            throw Error('В назначенном чате уже выполняется генерация.');
          await sleep();
        }
        if (
          !before?.route.id ||
          !before.thread ||
          !before.key ||
          !before.editor ||
          before.state !== 'complete' ||
          before.busy ||
          draft(before.editor)
        )
          throw Error('Чат не готов или содержит пользовательский черновик.');
        const lease = await chrome.runtime.sendMessage({
          type: 'LOCK_ACQUIRE',
          key: keyFor(before.route),
          token: own,
        });
        if (!lease?.ok) throw Error(lease?.reason || 'Не удалось заблокировать чат.');
        acquired = true;
        if (!(await privacy.check())) throw Error('Обработка данных остановлена.');
        const onEdit = (event) => {
          if (event.isTrusted && event.target.closest?.(S.editor)) cancelled = true;
        };
        document.addEventListener('beforeinput', onEdit, { capture: true, signal: events.signal });
        document.addEventListener('compositionstart', onEdit, {
          capture: true,
          signal: events.signal,
        });
        document.addEventListener(
          'click',
          (event) => {
            if (event.isTrusted && event.target.closest?.(S.send + ', ' + S.stop)) cancelled = true;
          },
          { capture: true, signal: events.signal },
        );
        window.addEventListener('pagehide', () => (cancelled = true), { signal: events.signal });
        let ctx = check();
        if (
          draftLease !== own ||
          mode !== 'stopped' ||
          !sameTurn(before, ctx) ||
          ctx.editor !== before.editor ||
          ctx.state !== 'complete' ||
          ctx.busy ||
          draft(ctx.editor)
        )
          throw Error('Чат изменился перед подготовкой сообщения.');
        ctx.editor.focus({ preventScroll: true });
        ctx = check();
        if (
          !sameTurn(before, ctx) ||
          ctx.editor !== before.editor ||
          ctx.state !== 'complete' ||
          ctx.busy ||
          draft(ctx.editor)
        )
          throw Error('Поле ввода изменилось.');
        const inserted = composer.insert(ctx.editor, message.prompt);
        if (inserted.reason === 'focus') throw Error('Не удалось установить фокус редактора.');
        const draftDeadline = Date.now() + 1500;
        const sendDeadline = Date.now() + 12000;
        let confirmed = false;
        let sent = false;
        while (Date.now() < sendDeadline) {
          if (!(await privacy.check())) throw Error('Обработка данных остановлена.');
          ctx = check();
          if (
            draftLease !== own ||
            !sameTurn(before, ctx) ||
            ctx.editor !== before.editor ||
            ctx.state !== 'complete' ||
            ctx.busy
          )
            throw Error('Чат изменился перед отправкой.');
          if (!composer.matchesMultiline(ctx.editor, message.prompt)) {
            if (confirmed || Date.now() >= draftDeadline)
              throw Error(
                `Черновик не совпадает с промптом (ожидалось ${message.prompt.length}, отображается ${ctx.editor.innerText.length} символов). Проверьте его вручную; повторного ввода не было.`,
              );
            await sleep();
            continue;
          }
          confirmed = true;
          const buttons = all(ctx.form, S.send).filter(
            (button) => button.matches(':enabled') && !button.closest('[aria-disabled="true"]'),
          );
          if (buttons.length === 1) {
            sent = true;
            buttons[0].click();
            break;
          }
          await sleep();
        }
        if (!sent) throw Error('Кнопка отправки недоступна. Черновик сохранён.');
        const confirmationDeadline = Date.now() + 30000;
        const responseDeadline = Date.now() + 20 * 60 * 1000;
        let turnKey = null;
        let stable = '';
        let stableAt = 0;
        while (Date.now() < responseDeadline) {
          if (!(await privacy.check())) throw Error('Обработка данных остановлена.');
          ctx = check();
          if (ctx.key && ctx.key !== before.key) {
            if (turnKey && turnKey !== ctx.key) throw Error('Ход диалога изменился.');
            turnKey = ctx.key;
          }
          if (!turnKey && Date.now() > confirmationDeadline)
            throw Error('Отправка не подтверждена. Не повторяйте её без проверки.');
          if (turnKey && ctx.key === turnKey && ctx.state === 'complete' && !ctx.busy) {
            const code = all(ctx.turn, S.body).flatMap((body) => all(body, 'pre code'));
            const response =
              code.length === 1 ? code[0].innerText.trim() : readFinalResponse(ctx.turn);
            if (response !== stable) {
              stable = response;
              stableAt = Date.now();
            } else if (stable && Date.now() - stableAt >= 1200) {
              if (stable.length > 200000)
                throw Error('Ответ превышает лимит JSON: 200000 символов.');
              port.postMessage({ ok: true, response: stable });
              return;
            }
          } else {
            stable = '';
          }
          await sleep();
        }
        throw Error('Истёк лимит ожидания ответа. Проверьте чат вручную.');
      } catch (error) {
        if (!disconnected) {
          try {
            port.postMessage({ ok: false, reason: error.message });
          } catch {}
        }
      } finally {
        events.abort();
        if (draftLease === own) draftLease = null;
        if (acquired) releaseLease(own);
      }
    });
  }

  function durableSmartRoute(ctx) {
    return Boolean(
      ctx.route.id &&
      !ctx.route.id.startsWith('local-chatgpt:') &&
      ctx.id === ctx.route.id &&
      ctx.thread &&
      ctx.key,
    );
  }
  async function smartJournal(type, own, ctx, id, extra = {}) {
    try {
      return await chrome.runtime.sendMessage({
        type,
        token: own,
        key: keyFor(ctx.route),
        ...(id ? { attemptId: id, turnKey: ctx.key } : {}),
        ...extra,
      });
    } catch {
      return { ok: false, reason: 'Smart Task: журнал отправки недоступен.' };
    }
  }
  function clearCheckpoint() {
    if (checkpointClearing) return checkpointClearing;
    if (!checkpointId || !token || !route?.id) return Promise.resolve(true);
    const own = token;
    const id = checkpointId;
    checkpointClearing = smartJournal('SMART_CHECKPOINT_CLEAR', own, { route }, null, {
      expectedAttemptId: id,
    }).then((result) => {
      if (token === own) {
        checkpointClearing = null;
        if (result?.ok && checkpointId === id) checkpointId = null;
      }
      return Boolean(result?.ok);
    });
    return checkpointClearing;
  }
  async function reviewSmartAttempt(message) {
    if (privacyHalted || mode !== 'stopped' || draftLease || message.acknowledged !== true)
      return { ok: false, reason: 'Smart Task: остановите запуск и подтвердите ручную проверку.' };
    const before = context();
    if (!durableSmartRoute(before) || before.route.path !== message.expectedRoute)
      return { ok: false, reason: 'Smart Task: не удалось подтвердить текущий чат.' };
    const own = crypto.randomUUID();
    draftLease = own;
    try {
      const lease = await chrome.runtime.sendMessage({
        type: 'LOCK_ACQUIRE',
        key: keyFor(before.route),
        token: own,
      });
      if (!lease?.ok) return { ok: false, reason: lease?.reason };
      if (!(await privacy.check())) return { ok: false, reason: 'Обработка данных остановлена.' };
      const fresh = context();
      if (
        !durableSmartRoute(fresh) ||
        !sameTurn(before, fresh) ||
        fresh.state !== 'complete' ||
        blocked(fresh) ||
        fresh.busy
      )
        return { ok: false, reason: 'Smart Task: чат изменился или требует внимания.' };
      const result = await smartJournal('SMART_ATTEMPT_REVIEW', own, fresh, null, {
        acknowledged: true,
        expectedAttemptId: message.expectedAttemptId,
      });
      if (!privacyHalted && result?.ok && sameTurn(fresh, context())) {
        attemptUncertain = false;
        reason = 'Smart Task: попытка проверена вручную. Повтор того же хода запрещён.';
        report();
      }
      return result;
    } catch {
      return { ok: false, reason: 'Smart Task: не удалось завершить ручную проверку.' };
    } finally {
      if (draftLease === own) draftLease = null;
      releaseLease(own);
    }
  }
  function releaseAttempt() {
    const owned = attempt;
    attempt = null;
    composer.release(owned, owned?.message);
  }
  function releaseLease(old) {
    try {
      chrome.runtime.sendMessage({ type: 'LOCK_RELEASE', token: old }).catch(() => {});
    } catch {}
  }
  function stop(why = 'Остановлено пользователем', code = 'error') {
    if (mode === 'stopped') return;
    cancelEffectCheck();
    const old = token;
    // Keep an eligible checkpoint on pagehide only; all intentional stops invalidate it.
    const clearing = code !== 'page_closed' ? clearCheckpoint() : checkpointClearing;
    checkpointId = checkpointClearing = restoredTurn = null;
    moving = false;
    mode = 'stopped';
    reason = why;
    stopCode = code;
    endedAt = Date.now();
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
    setPhase(
      'Остановлено',
      code === 'completed'
        ? 'completed'
        : ['time_limit', 'iteration_limit'].includes(code)
          ? 'limit'
          : ['user_stop', 'manual_stop', 'navigation', 'page_closed'].includes(code)
            ? 'stopped'
            : code === 'blocked'
              ? 'attention'
              : 'error',
    );
    unsubscribe?.();
    unsubscribe = null;
    clock();
    pending = generation = manual = creation = null;
    smartStartupPending = false;
    recovery = null;
    smartHold = false;
    attemptUncertain = Boolean(attempt?.phase === 'submitted' || attempt?.reservationStarted);
    releaseAttempt();
    add(
      why,
      false,
      code === 'completed' ? 'success' : stateCode === 'stopped' ? 'info' : 'warning',
    );
    if (old) {
      if (clearing) clearing.finally(() => releaseLease(old));
      else releaseLease(old);
    }
    token = null;
    route = null;
    boundPath = null;
    report();
  }
  function smartWaiting() {
    const plan = pending?.smartPlan;
    if (mode !== 'running' || phase !== 'Smart Task: ожидание события' || !plan) return {};
    return {
      smartWaiting: {
        dueAt: plan.dueAt,
        check: plan.decision.nextState.waitChecks,
        limit: settings.smartWaitChecks,
      },
    };
  }
  function recoveryStatus() {
    return mode === 'running' && recovery
      ? {
          technicalRecovery: {
            reason: recovery.reason,
            dueAt: recovery.dueAt,
            check: recovery.check,
            limit: settings.smartRecoveryChecks,
          },
        }
      : {};
  }
  function snapshot() {
    return {
      mode,
      phase,
      stateCode:
        mode === 'paused'
          ? smartHold
            ? 'attention'
            : 'paused'
          : mode === 'stopped' && attemptUncertain
            ? 'attention'
            : stateCode,
      stopCode,
      startedAt,
      endedAt,
      deadlineAt,
      nextActionAt: mode === 'running' ? scheduledAt : null,
      recoveryChecks,
      reason,
      iterations,
      maxIterations: settings.maxIterations,
      route: boundPath || path().path,
      attemptUncertain: attemptUncertain || attempt?.phase === 'submitted',
      ...smartWaiting(),
      ...recoveryStatus(),
      ...(smartHold ? { smartHold: true, canResume: Boolean(pending || generation) } : {}),
      ...(restoredTurn ? { restored: true } : {}),
    };
  }
  function report() {
    if (moving || privacyHalted) return;
    const current = snapshot();
    const signature = JSON.stringify(current);
    if (signature === lastReport) return;
    lastReport = signature;
    const sequence = ++reportSequence;
    try {
      chrome.runtime
        .sendMessage({
          type: 'SESSION_REPORT',
          privacyRevision: privacy.revision(),
          snapshot: { ...current, instanceId, reportSequence },
        })
        .then(
          (result) => {
            if (result?.ok === false && reportSequence === sequence) lastReport = '';
          },
          () => {
            if (reportSequence === sequence) lastReport = '';
          },
        );
    } catch {
      lastReport = '';
    }
  }
  function status(options = {}) {
    if (privacyHalted)
      return { mode: 'stopped', rejected: true, reason: 'Обработка данных остановлена.' };
    if (mode !== 'stopped') timeExpired();
    report();
    let ctx;
    try {
      ctx = context();
    } catch {}
    return {
      ...snapshot(),
      currentTurnKey: ctx?.key || null,
      canRestoreTurn: Boolean(ctx?.state === 'complete' && !ctx.busy),
      instanceId,
      reportSequence,
      verified,
      logRevision,
      logCount: logs.length,
      ...(options.logInstanceId === instanceId && options.logRevision === logRevision
        ? {}
        : { logs: logs.slice(-Math.max(1, Math.min(1000, Number(options.logLimit) || 1000))) }),
      route: ctx?.route.path || location.pathname,
      checks: ctx ? checks(ctx) : [],
      settings: {
        automationMode: settings.automationMode,
        message: settings.message,
        delay: settings.delay,
        stopWord: settings.stopWord,
        maxRunMinutes: settings.maxRunMinutes,
        smartCompletedMarker: settings.smartCompletedMarker,
        smartStrategy: settings.smartStrategy,
        smartStartEnabled: settings.smartStartEnabled,
        ...(mode !== 'stopped' && settings.automationMode === 'smart'
          ? { smartContinuation: smartTaskContinuationPrompt('TASK_CONTINUE', settings) }
          : {}),
      },
    };
  }
  async function begin(s, restoreId = null) {
    if (privacyHalted || mode !== 'stopped' || draftLease) return status();
    startedAt = endedAt = deadlineAt = null;
    recoveryChecks = 0;
    settings = restoreId ? { ...DEFAULTS, automationMode: 'smart' } : { ...DEFAULTS, ...s };
    checkpointId = checkpointClearing = restoredTurn = null;
    stateCode = 'attention';
    stopCode = null;
    const err = validateSettings(settings);
    if (err) {
      reason = err;
      return status();
    }
    if (settings.automationMode === 'smart' && attemptUncertain) {
      reason = 'Проверьте неподтверждённую отправку вручную перед новым запуском.';
      return status();
    }
    const ctx = context();
    if (restoreId && (!durableSmartRoute(ctx) || ctx.state !== 'complete' || ctx.busy)) {
      reason = 'Для восстановления нужен тот же завершённый ход. Проверьте чат.';
      return status();
    }
    if (location.hostname !== 'chatgpt.com' || !allowed(ctx.route.path)) {
      reason = 'Откройте поддерживаемый чат на chatgpt.com.';
      return status();
    }
    if (!ctx.editor || draft(ctx.editor) || (ctx.route.id && !ctx.thread) || blocked(ctx)) {
      reason = 'Проверка чата не пройдена. Посмотрите подробности ниже.';
      return status();
    }
    token = crypto.randomUUID();
    const own = token;
    mode = 'starting';
    setPhase('Проверка', 'preparing');
    reason = null;
    startedAt = Date.now();
    endedAt = null;
    deadlineAt = settings.maxRunMinutes ? startedAt + settings.maxRunMinutes * 60000 : null;
    armDeadline();
    route = ctx.route;
    boundPath = route.path;
    iterations = 0;
    verified = false;
    attemptUncertain = false;
    logs.length = 0;
    logRevision++;
    report();
    let lease;
    try {
      lease = await chrome.runtime.sendMessage({
        type: 'LOCK_ACQUIRE',
        key: keyFor(route),
        token: own,
      });
    } catch {
      lease = { ok: false };
    }
    if (token !== own || mode !== 'starting') {
      if (lease?.ok) releaseLease(own);
      return status();
    }
    if (timeExpired()) return status();
    if (!lease?.ok) {
      stop(lease?.reason || 'Не удалось получить блокировку чата.');
      return status();
    }
    let checkpoint = null;
    if (
      settings.automationMode === 'smart' &&
      ctx.route.id &&
      !ctx.route.id.startsWith('local-chatgpt:')
    ) {
      const journal = restoreId
        ? await smartJournal('SMART_CHECKPOINT_TAKE', own, ctx, null, {
            expectedAttemptId: restoreId,
            turnKey: ctx.key,
          })
        : await smartJournal('SMART_ATTEMPT_CHECK', own, ctx, null, { discardCheckpoint: true });
      if (token !== own || mode !== 'starting') return status();
      if (!journal?.ok) {
        stop(journal?.reason || 'Smart Task: не удалось проверить журнал отправки.');
        attemptUncertain = Boolean(journal?.uncertain);
        return status();
      }
      if (restoreId) {
        checkpoint = journal.checkpoint;
        if (
          !validSmartCheckpoint(checkpoint) ||
          checkpoint.route !== ctx.route.path ||
          checkpoint.turnKey !== ctx.key
        ) {
          stop('Сохранённая сессия недействительна.', 'blocked');
          return status();
        }
        settings = { ...DEFAULTS, ...checkpoint.settings };
        startedAt = checkpoint.startedAt;
        deadlineAt = checkpoint.deadlineAt;
        iterations = checkpoint.iterations;
        armDeadline();
      }
    }
    if (!(await privacy.check()) || token !== own || mode !== 'starting') return status();
    if (timeExpired()) return status();
    // Re-check after the asynchronous lock acquisition and journal check.
    const fresh = context();
    if (
      fresh.route.path !== route.path ||
      !fresh.editor ||
      draft(fresh.editor) ||
      blocked(fresh) ||
      (route.id && !fresh.thread) ||
      (checkpoint && (!sameTurn(ctx, fresh) || fresh.state !== 'complete' || fresh.busy))
    ) {
      stop('Чат изменился во время запуска. Проверьте его и запустите снова.');
      return status();
    }
    mode = checkpoint ? 'paused' : 'running';
    smartStartupPending =
      !checkpoint && settings.automationMode === 'smart' && settings.smartStartEnabled;
    // With pre-existing instructions, explicitly START from the current completed turn.
    // Classic still waits for a new generation.
    if (
      settings.automationMode === 'smart' &&
      !smartStartupPending &&
      fresh.route.id &&
      fresh.key &&
      fresh.state === 'complete' &&
      !fresh.busy
    )
      pending = { ...fresh, text: '', readyAt: null, expires: Date.now() + settings.uiTimeout };
    smartState = checkpoint ? { ...checkpoint.smartState } : smartTaskInitialState();
    recovery = null;
    recoveryChecks = checkpoint?.recoveryChecks || 0;
    smartHold = false;
    restoredTurn = checkpoint ? fresh : null;
    if (checkpoint) {
      pending = null;
      verified = true;
      setPhase('Пауза', 'paused');
      reason = 'Сессия восстановлена. Проверьте ответ и нажмите «Продолжить».';
    } else setPhase('Ожидание генерации', 'awaiting');
    unsubscribe = observeChatGptPage({
      selectors: S,
      draft,
      refresh,
      click,
      edit,
      manualSubmit,
      formSubmit: (form) => {
        if (attempt?.phase !== 'submitted') manualSubmit(form);
      },
      pageHide: () => stop('Страница закрыта или перезагружена.', 'page_closed'),
    });
    add(
      checkpoint
        ? reason
        : smartStartupPending
          ? 'Запуск Smart Task. Подготовка инструкций.'
          : 'Запуск. Ожидание генерации.',
    );
    refresh();
    return status();
  }
  function manualSubmit(form) {
    const ctx = context();
    if (form !== ctx.form) return;
    if (restoredTurn) {
      stop('Ручная отправка изменила восстановленный ход.', 'manual_stop');
      return;
    }
    const own = token;
    clearCheckpoint().then((ok) => {
      if (!ok && token === own && mode !== 'stopped')
        stop('Не удалось аннулировать сохранённую сессию.', 'blocked');
    });
    if (recovery) {
      stop('Обнаружена ручная отправка во время восстановления.');
      return;
    }
    clock();
    pending = null;
    manual = {
      path: ctx.route.path,
      key: ctx.key,
      expires: Date.now() + settings.uiTimeout,
      previous: new Set(
        all(document, S.thread).map((n) =>
          n.getAttribute('data-chatgpt-conversation-selection-target'),
        ),
      ),
    };
  }
  function click(e) {
    if (!e.isTrusted) return;
    const target = e.target.closest?.('button, a[href], [role="link"]');
    if (!target) return;
    if (target.matches('a[href], [role="link"]')) {
      if (creation) creation = null;
      if (manual && !route.id) manual = null;
      return;
    }
    const form = target.closest(S.form);
    if (recovery && target === retryControl(context())) {
      stop('Пользователь самостоятельно повторил генерацию.', 'manual_stop');
      return;
    }
    if (target.matches(S.stop) && form && (form === context().form || creation))
      stop('Генерация остановлена пользователем.', 'manual_stop');
    else if (form && target.matches(S.send)) manualSubmit(form);
  }
  function edit(e) {
    if (!e.isTrusted || !e.target.closest?.(S.editor)) return;
    if (attempt?.phase === 'editing') attempt.userEdited = true;
    if (attempt?.phase === 'editing' || pending || recovery || restoredTurn)
      stop('Вы начали редактировать сообщение. Черновик сохранён.');
  }
  async function moveRoute(next) {
    cancelEffectCheck();
    const own = token,
      old = route;
    const now = Date.now();
    const first =
      !old.id &&
      next.id &&
      manual?.path === old.path &&
      manual.key === null &&
      now < manual.expires;
    const sameProject = old.path.split('/c/')[0] === next.path.split('/c/')[0];
    const localId = old.id?.startsWith('local-chatgpt:') ? old.id : null;
    const area = document.querySelector('[data-app-shell-active-page="true"]') || document;
    const threads = all(area, S.thread),
      forms = all(area, S.form);
    const connected =
      localId &&
      threads.length === 1 &&
      threads[0].getAttribute('data-chatgpt-conversation-selection-target') === localId &&
      forms.length === 1 &&
      forms[0].closest(S.map)?.getAttribute('data-map-composer-conversation') === localId;
    const candidate =
      localId &&
      next.id &&
      !next.id.startsWith('local-chatgpt:') &&
      sameProject &&
      creation?.path === old.path &&
      now < creation.expires;
    if (candidate && !connected) {
      setPhase('Проверка нового чата', 'preparing');
      schedule(Math.min(now + 200, creation.expires));
      return;
    }
    const canonical = candidate && connected;
    if (!first && !canonical) {
      stop('Диалог изменился. Запустите расширение в новом чате вручную.', 'navigation');
      return;
    }
    moving = true;
    if (attempt?.reservationStarted) {
      stop('Smart Task: адрес изменился во время защищённой отправки. Проверьте чат.');
      return;
    }
    if (first) creation = { ...manual, path: next.path };
    else {
      creation = { ...creation, path: next.path };
      rememberLocal(next.path, localId);
    }
    manual = { ...creation, path: next.path };
    clock();
    pending = generation = null;
    releaseAttempt();
    route = next;
    setPhase('Проверка нового чата', 'preparing');
    let lease;
    try {
      lease = await chrome.runtime.sendMessage({
        type: 'LOCK_MOVE',
        key: keyFor(next),
        token: own,
      });
    } catch {
      lease = { ok: false };
    }
    if (token !== own || mode === 'stopped') {
      if (lease?.ok) releaseLease(own);
      return;
    }
    if (!lease?.ok) {
      stop(lease?.reason || 'Не удалось подтвердить новый чат.');
      return;
    }
    moving = false;
    boundPath = next.path;
    add('Адрес нового чата обновлён.', true);
    refresh();
  }
  function send(ctx, message = settings.message, kind = 'continuation') {
    if (timeExpired()) return;
    if (!ctx.editor || draft(ctx.editor)) {
      stop('В поле есть черновик или поле недоступно. Проверьте чат.');
      return;
    }
    if (settings.automationMode === 'smart' && !durableSmartRoute(ctx)) {
      stop('Smart Task: дождитесь постоянного адреса и идентификатора чата.');
      return;
    }
    const waiting = pending;
    pending = null;
    attempt = {
      ...ctx,
      waiting,
      message,
      kind,
      attemptId: crypto.randomUUID(),
      phase: 'editing',
      expires: Date.now() + settings.uiTimeout,
      inserted: false,
      userEdited: false,
    };
    ctx.editor.focus({ preventScroll: true });
    const current = context();
    if (
      !sameTurn(attempt, current) ||
      current.editor !== ctx.editor ||
      current.state !== 'complete' ||
      current.busy ||
      blocked(current) ||
      draft(ctx.editor)
    ) {
      stop('Форма или диалог изменились перед вводом.');
      return;
    }
    const result = composer.insert(ctx.editor, attempt.message);
    attempt.inserted = result.inserted;
    if (!result.inserted) {
      stop(
        result.reason === 'focus'
          ? 'Не удалось установить фокус в редакторе.'
          : 'Редактор не принял сообщение. Проверьте поле ввода.',
      );
      return;
    }
    queueMicrotask(refresh);
  }
  function reserveSmart(owned) {
    const own = token;
    owned.reservationStarted = true;
    setPhase('Smart Task: запись попытки', 'preparing');
    smartJournal('SMART_ATTEMPT_RESERVE', own, owned, owned.attemptId).then((result) => {
      if (token !== own || attempt !== owned || mode !== 'running') return;
      if (!result?.ok) {
        stop(result?.reason || 'Smart Task: запись отправки не подтверждена.');
        return;
      }
      owned.reserved = true;
      checkpointId = null;
      refresh();
    });
  }
  function confirmSmart(owned, ctx) {
    const own = token;
    owned.confirming = true;
    const checkpoint =
      durableSmartRoute(ctx) &&
      ctx.key !== owned.key &&
      ['complete', 'in_progress'].includes(ctx.state)
        ? {
            version: 1,
            route: ctx.route.path,
            turnKey: ctx.key,
            settings,
            startedAt,
            deadlineAt,
            iterations: iterations + 1,
            recoveryChecks,
            smartState,
          }
        : null;
    checkpointId = checkpoint ? owned.attemptId : null;
    smartJournal('SMART_ATTEMPT_CONFIRM', own, owned, owned.attemptId, { checkpoint }).then(
      (result) => {
        if (token !== own || attempt !== owned) return;
        if (!result?.ok) {
          stop(result?.reason || 'Smart Task: подтверждение не сохранено.');
          return;
        }
        owned.confirmed = true;
        refresh();
      },
    );
  }
  function advance(ctx, now, permit) {
    if (attempt.phase === 'submitted') {
      if (
        ctx.state === 'in_progress' ||
        (ctx.key && ctx.key !== attempt.key) ||
        attempt.confirming
      ) {
        if (attempt.reserved && !attempt.confirmed) {
          if (now >= attempt.expires) {
            stop('Smart Task: истёк срок сохранения подтверждения отправки.');
            return true;
          }
          if (!attempt.confirming) confirmSmart(attempt, ctx);
          schedule(attempt.expires);
          return true;
        }
        iterations++;
        verified = true;
        add(
          `Отправка подтверждена интерфейсом: ${iterations}/${settings.maxIterations}.`,
          false,
          'success',
        );
        manual = { path: ctx.route.path, key: attempt.key, expires: now + settings.uiTimeout };
        releaseAttempt();
        clock();
        return false;
      }
    } else {
      const planned = attempt.waiting?.smartPlan?.decision;
      if (
        planned?.action === 'wait' &&
        now - planned.nextState.waitingSince >= settings.smartWaitMinutes * 60000
      ) {
        releaseAttempt();
        holdSmart('Smart Task: достигнут лимит ожидания события.');
        return true;
      }
      if (
        mode !== 'running' ||
        !sameTurn(attempt, ctx) ||
        ctx.editor !== attempt.editor ||
        ctx.state !== 'complete' ||
        ctx.busy ||
        attempt.userEdited ||
        text(ctx.editor) !== attempt.message ||
        (attempt.waiting?.smartPlan &&
          (readFinalResponse(ctx.turn) !== attempt.waiting.text ||
            readSmartTaskStatus(ctx.turn, attempt.waiting.text, settings) !==
              attempt.waiting.smartPlan.status))
      ) {
        stop('Поле ввода или состояние диалога изменилось перед отправкой.');
        return true;
      }
      const buttons = all(ctx.form, S.send).filter(
        (b) => b.matches(':enabled') && !b.closest('[aria-disabled="true"]'),
      );
      if (buttons.length === 1) {
        if (timeExpired()) return true;
        if (now >= attempt.expires) {
          stop('Истёк срок подготовки отправки.');
          return true;
        }
        if (settings.automationMode === 'smart' && !attempt.reserved) {
          if (!attempt.reservationStarted) reserveSmart(attempt);
          schedule(attempt.expires);
          return true;
        }
        if (permit?.kind !== 'submit' || permit.subject !== attempt) {
          authorizeEffect('submit', attempt);
          schedule(attempt.expires);
          return true;
        }
        attempt.phase = 'submitted';
        if (attempt.kind === 'smart-start') smartStartupPending = false;
        if (attempt.waiting?.smartPlan) smartState = attempt.waiting.smartPlan.decision.nextState;
        attempt.expires = now + settings.uiTimeout;
        setPhase('Подтверждение отправки', 'sending');
        add('Сообщение передано интерфейсу; ожидаем подтверждение.', true);
        buttons[0].click();
      }
    }
    if (now >= attempt.expires)
      stop(
        attempt.phase === 'submitted'
          ? 'Отправка не подтверждена. Проверьте чат перед повторным запуском.'
          : 'Кнопка отправки недоступна.',
      );
    else schedule(attempt.expires);
    return true;
  }
  function recoverTechnical(ctx, now, barrier, permit) {
    if (settings.automationMode !== 'smart' || !settings.smartRecoveryEnabled) return false;
    const offline = window.navigator?.onLine === false;
    // Never recover by sending again while any prior submission is unresolved.
    if (attempt) {
      if (offline) {
        stop('Соединение потеряно во время отправки. Проверьте чат.');
        return true;
      }
      return false;
    }
    if (smartHold) return false;
    if (checkpointClearing) return true;
    if (recovery && (!ctx.thread || !sameTurn(recovery.anchor, ctx))) {
      stop('Диалог изменился во время восстановления. Проверьте чат.');
      return true;
    }
    if (ctx.editor && draft(ctx.editor) && recovery) {
      stop('Обнаружен черновик во время восстановления. Черновик сохранён.');
      return true;
    }
    const retry =
      generation && sameTurn(generation, ctx) && durableSmartRoute(ctx) ? retryControl(ctx) : null;
    // A visible confirmation, service limit or explicit cancellation always wins.
    if ((barrier && !retry) || (interrupted.has(ctx.state) && !retry)) {
      if (!(recovery?.retrying && !barrier && ['error', 'failed'].includes(ctx.state)))
        return false;
    }
    if (recovery?.retrying) {
      if (ctx.state === 'in_progress' || ctx.state === 'complete') {
        add('Повторная генерация подтверждена интерфейсом.', false, 'success');
        recovery = null;
        clock();
      } else {
        if (mode === 'paused') return true;
        if (now >= recovery.dueAt) stop('Повторная генерация не подтверждена. Проверьте чат.');
        else schedule(recovery.dueAt);
        return true;
      }
    }
    const signal = offline
      ? 'Нет соединения'
      : retry
        ? 'Ошибка генерации'
        : !ctx.editor && ctx.state === 'complete' && (pending || generation || smartStartupPending)
          ? 'Редактор временно недоступен'
          : null;
    if (!signal) {
      if (recovery) {
        recovery = null;
        clock();
        if (pending) {
          pending.expires = now + settings.uiTimeout;
          pending.readyAt = null;
        }
        add('Технический сбой устранён.', false, 'success');
      }
      return false;
    }
    // Only resume an identified, unchanged canonical turn with no user draft.
    if (!durableSmartRoute(ctx) || !ctx.key || (ctx.editor && draft(ctx.editor))) return false;
    if (mode === 'paused') return true;
    if (offline && ctx.state === 'in_progress' && !generation) generation = ctx;
    if (recovery && now < recovery.dueAt) {
      schedule(recovery.dueAt);
      return true;
    }
    if (checkpointId || checkpointClearing) {
      const own = token;
      if (!checkpointClearing)
        clearCheckpoint().then((ok) => {
          if (token !== own) return;
          if (!ok) stop('Не удалось аннулировать сохранённую сессию.', 'blocked');
          else refresh();
        });
      return true;
    }
    if (recovery && retry && !offline && ctx.editor) {
      if (iterations >= settings.maxIterations) {
        stop('Достигнут лимит автоматических отправок.', 'iteration_limit');
        return true;
      }
      if (timeExpired()) return true;
      if (permit?.kind !== 'retry' || permit.subject !== recovery) {
        authorizeEffect('retry', recovery);
        return true;
      }
      recovery.retrying = true;
      recovery.dueAt = now + settings.uiTimeout;
      add('Повтор генерации через кнопку Retry.', false, 'warning');
      schedule(recovery.dueAt);
      retry.click();
      return true;
    }
    if (recoveryChecks >= settings.smartRecoveryChecks) {
      stop('Исчерпаны проверки восстановления: ' + signal + '.');
      return true;
    }
    const delay =
      Math.min(
        600,
        settings.smartRecoveryDelay * (settings.smartRecoveryBackoff ? 2 ** recoveryChecks : 1),
      ) * 1000;
    recovery = {
      anchor: ctx,
      reason: signal,
      check: ++recoveryChecks,
      dueAt: now + delay,
      retrying: false,
    };
    setPhase('Восстановление', 'recovery');
    add(signal + ': проверка через ' + delay / 1000 + ' сек.', false, 'warning');
    schedule(recovery.dueAt);
    return true;
  }
  function inspect(permit) {
    if (!['running', 'paused'].includes(mode) || moving || timeExpired()) return;
    try {
      chrome.runtime.getManifest();
    } catch {
      stop('Расширение обновлено или отключено. Запустите его снова.');
      return;
    }
    const next = path();
    if (next.path !== route.path) {
      moveRoute(next);
      return;
    }
    const ctx = context(),
      now = Date.now();
    const barrier = blocked(ctx);
    if (restoredTurn) {
      if (
        !sameTurn(restoredTurn, ctx) ||
        barrier ||
        ctx.state !== 'complete' ||
        ctx.busy ||
        !ctx.editor ||
        draft(ctx.editor)
      ) {
        stop('Восстановленный ход изменился. Проверьте чат.', 'blocked');
      }
      return;
    }
    if (recoverTechnical(ctx, now, barrier, permit)) return;
    if (barrier) {
      stop(barrier, 'blocked');
      return;
    }
    if (interrupted.has(ctx.state)) {
      stop(`Генерация прервана: ${ctx.state}. Проверьте чат.`, 'blocked');
      return;
    }
    if (attempt && advance(ctx, now, permit)) return;
    if (ctx.key && ctx.state === 'in_progress') {
      if (!generation || !sameTurn(generation, ctx)) {
        generation = ctx;
        add('Началась генерация.', true);
      }
      pending = null;
      clock();
      setPhase(
        mode === 'paused' ? 'Пауза' : 'Генерация',
        mode === 'paused' ? 'paused' : 'generating',
      );
      return;
    }
    if (generation && !sameTurn(generation, ctx)) {
      if (!ctx.key) return;
      stop('Ход диалога изменился во время генерации.');
      return;
    }
    if (
      ctx.state === 'complete' &&
      !ctx.busy &&
      (generation ||
        (manual?.path === ctx.route.path && now < manual.expires && ctx.key !== manual.key))
    ) {
      generation = manual = null;
      pending = { ...ctx, text: '', readyAt: null, expires: now + settings.uiTimeout };
      add('Генерация завершена.', true);
    }
    if (
      smartStartupPending &&
      !pending &&
      !manual &&
      !generation &&
      ctx.route.id &&
      ctx.key &&
      ctx.state === 'complete' &&
      !ctx.busy
    ) {
      pending = { ...ctx, text: '', readyAt: null, expires: now + settings.uiTimeout };
    }
    if (!pending) {
      if (mode === 'running') setPhase('Ожидание генерации', 'awaiting');
      return;
    }
    if (!sameTurn(pending, ctx) || ctx.state !== 'complete' || ctx.busy) {
      if ((!ctx.key || (sameTurn(pending, ctx) && !ctx.state)) && now < pending.expires) {
        schedule(pending.expires);
        return;
      }
      stop('Не удалось подтвердить завершённый ответ.');
      return;
    }
    const response = readFinalResponse(ctx.turn);
    if (!response) {
      if (now >= pending.expires) stop('В завершённом ходе не найден видимый финальный ответ.');
      else schedule(pending.expires);
      return;
    }
    if (pending.text !== response || pending.readyAt === null) {
      pending.text = response;
      pending.readyAt = now + settings.delay;
    }
    if (mode === 'paused') {
      clock();
      setPhase('Пауза', 'paused');
      return;
    }
    if (now < pending.readyAt) {
      setPhase('Задержка перед продолжением', 'delay');
      schedule(pending.readyAt);
      return;
    }
    if (settings.automationMode === 'smart') {
      if (!smartStartupPending) {
        continueSmart(ctx, response, now);
        return;
      }
      if (!ctx.editor) {
        if (now >= pending.expires) stop('Поле ввода не появилось после ответа.');
        else schedule(pending.expires);
        return;
      }
      setPhase('Подготовка стартовых инструкций', 'preparing');
      // Preview and outgoing prompt use the same single-line renderer.
      send(ctx, smartTaskStartPrompt(settings.smartGuidance, settings), 'smart-start');
      return;
    }
    const stopReason = continuationStopReason(response, settings, iterations);
    if (stopReason) {
      stop(stopReason, matchesStop(response, settings) ? 'completed' : 'iteration_limit');
      return;
    }
    if (!ctx.editor) {
      if (now >= pending.expires) stop('Поле ввода не появилось после ответа.');
      else schedule(pending.expires);
      return;
    }
    setPhase('Подготовка отправки', 'preparing');
    send(ctx);
  }
  function holdSmart(why) {
    cancelEffectCheck();
    clearCheckpoint();
    smartHold = true;
    mode = 'paused';
    reason = why;
    pending = null;
    clock();
    setPhase('Пауза: требуется внимание', 'attention');
    add(why, false, 'warning');
  }
  function continueSmart(ctx, response, now) {
    const status = readSmartTaskStatus(ctx.turn, response, settings);
    if (
      !pending.smartPlan ||
      pending.smartPlan.status !== status ||
      (status !== 'TASK_WAITING' && pending.smartPlan.response !== response)
    ) {
      const state =
        status === 'TASK_WAITING' && pending.smartWaitingSince !== undefined
          ? { ...smartState, waitingSince: smartState.waitingSince ?? pending.smartWaitingSince }
          : smartState;
      if (status === 'TASK_WAITING') pending.smartWaitingSince ??= now;
      const decision = smartTaskDecision(status, state, {
        now,
        iterations,
        maxIterations: settings.maxIterations,
        settings,
        response,
      });
      pending.smartPlan = { status, response, decision, dueAt: now + decision.delay };
      add(
        'Smart Task: ' +
          (status === 'NO_STATUS'
            ? 'ответ без маркера'
            : status === 'DISABLED_SAFETY'
              ? 'отключённый защитный статус'
              : status
                ? smartMarker(status, settings)
                : 'статус не распознан'),
        true,
      );
    }
    const { decision, dueAt } = pending.smartPlan;
    const reasons = {
      completed: `Smart Task: задача завершена (${settings.smartCompletedMarker}).`,
      blocked: 'Smart Task: задача заблокирована. Проверьте ответ.',
      confirmation: 'Smart Task: требуется явное подтверждение пользователя.',
      input: 'Smart Task: необходимы данные пользователя.',
      iteration_limit: 'Достигнут лимит автоматических отправок.',
      wait_limit: 'Smart Task: достигнут лимит ожидания события.',
      retry_limit: 'Smart Task: исчерпаны попытки восстановления.',
      unknown_status: 'Smart Task: не удалось уточнить статус задачи.',
      response_loop: 'Smart Task: обнаружены повторяющиеся ответы. Проверьте прогресс задачи.',
      disabled_safety: 'Smart Task: ответ требует вмешательства пользователя. Проверьте чат.',
    };
    if (decision.action === 'stop') {
      stop(reasons[decision.reason], decision.reason);
      return;
    }
    if (decision.action === 'pause') {
      holdSmart(reasons[decision.reason]);
      return;
    }
    if (decision.action === 'wait') {
      if (now - decision.nextState.waitingSince >= settings.smartWaitMinutes * 60000) {
        holdSmart(reasons.wait_limit);
        return;
      }
      if (now < dueAt) {
        setPhase('Smart Task: ожидание события', 'waiting');
        schedule(dueAt);
        return;
      }
    }
    if (!ctx.editor) {
      if (now >= pending.expires) stop('Поле ввода не появилось после ответа.');
      else schedule(pending.expires);
      return;
    }
    const nextStatus =
      decision.reason === 'continue' ? 'TASK_CONTINUE' : status === 'NO_STATUS' ? null : status;
    const message = smartTaskContinuationPrompt(nextStatus, settings);
    if (!message) {
      holdSmart(reasons.unknown_status);
      return;
    }
    setPhase('Smart Task: подготовка отправки', 'preparing');
    send(ctx, message, 'smart-continue');
  }
  function refresh(permit) {
    if (privacyHalted) return;
    if (runningRefresh) {
      again = true;
      return;
    }
    runningRefresh = true;
    try {
      do {
        again = false;
        inspect(permit);
        permit = null;
      } while (again);
    } catch (e) {
      console.error('[Auto Continue]', e);
      stop('Ошибка автоматизации. Проверьте чат.');
    } finally {
      runningRefresh = false;
      report();
    }
  }
  function pause() {
    if (mode !== 'running') return status();
    cancelEffectCheck();
    mode = 'paused';
    if (attempt?.phase === 'editing') {
      if (attempt.reservationStarted) {
        stop('Smart Task: пауза во время записи попытки. Проверьте отправку перед запуском.');
        return status();
      }
      pending = attempt.waiting;
      releaseAttempt();
    }
    clock();
    setPhase('Пауза', 'paused');
    add('Пауза.');
    refresh();
    return status();
  }
  function resume() {
    if (mode !== 'paused' || timeExpired()) return status();
    if (smartHold && !pending && !generation) return status();
    if (restoredTurn) {
      const ctx = context();
      if (
        !sameTurn(restoredTurn, ctx) ||
        ctx.state !== 'complete' ||
        ctx.busy ||
        blocked(ctx) ||
        !ctx.editor ||
        draft(ctx.editor)
      ) {
        stop('Восстановленный ход изменился. Проверьте чат.', 'blocked');
        return status();
      }
      pending = { ...ctx, text: '', readyAt: null, expires: Date.now() + settings.uiTimeout };
      restoredTurn = null;
    }
    smartHold = false;
    reason = null;
    mode = 'running';
    if (pending) pending.readyAt = null;
    if (recovery && !recovery.retrying)
      recovery.dueAt = Date.now() + settings.smartRecoveryDelay * 1000;
    add('Работа возобновлена.');
    refresh();
    return status();
  }
  function handleCommand(m, _sender, respond) {
    if (m?.type === 'LEASE_PING') {
      respond({
        alive:
          (token === m.token && mode !== 'stopped') ||
          (draftLease !== null && draftLease === m.token),
      });
      return;
    }
    if (m?.type === 'PRIVACY_STOP') {
      if (
        _sender.id !== chrome.runtime.id ||
        _sender.url !== chrome.runtime.getURL('background.js') ||
        _sender.tab
      )
        return;
      privacy.halt();
      // A draft/port operation owns its lease until its finally block completes.
      respond({ ok: mode === 'stopped' && draftLease === null });
      return;
    }
    if (privacyHalted) {
      respond({
        ok: false,
        mode: 'stopped',
        rejected: true,
        reason: 'Обработка данных остановлена.',
      });
      return;
    }
    if (m?.type === 'ORCHESTRATOR_PREPARE_DRAFT') {
      if (
        _sender.id !== chrome.runtime.id ||
        _sender.url !== chrome.runtime.getURL('orchestrator.html')
      ) {
        respond({ ok: false, reason: 'Недопустимый источник команды.' });
        return;
      }
      prepareDraft(m).then(respond, () =>
        respond({ ok: false, reason: 'Не удалось проверить чат. Проверьте поле ввода вручную.' }),
      );
      return true;
    }
    if (m?.type === 'SMART_REVIEW_ATTEMPT') {
      if (_sender.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL('popup.html')) {
        respond({ ok: false, reason: 'Недопустимый источник команды.' });
        return;
      }
      reviewSmartAttempt(m).then(respond);
      return true;
    }
    if (m?.type === 'SESSION_STATUS') {
      if (mode !== 'stopped') timeExpired();
      report();
      respond({ ...snapshot(), instanceId, reportSequence });
      return;
    }
    if (m?.type === 'STATUS') {
      respond(status(m));
      return;
    }
    if (
      ['START', 'PAUSE', 'RESUME'].includes(m?.type) &&
      m.expectedRoute &&
      m.expectedRoute !== path().path
    ) {
      respond({ ...status(), rejected: true, reason: 'Чат изменился до выполнения команды.' });
      return;
    }
    if (m?.type === 'SMART_RESTORE') {
      if (
        _sender.id !== chrome.runtime.id ||
        _sender.url !== chrome.runtime.getURL('popup.html') ||
        typeof m.expectedAttemptId !== 'string' ||
        !m.expectedAttemptId ||
        m.expectedAttemptId.length > 100 ||
        m.expectedRoute !== path().path
      ) {
        respond({ ...status(), rejected: true, reason: 'Недопустимый запрос восстановления.' });
        return;
      }
      begin(null, m.expectedAttemptId).then(respond, () => {
        stop('Не удалось восстановить сессию.');
        respond(status());
      });
      return true;
    }
    if (m?.type === 'START') {
      begin(m.settings).then(respond, () => {
        stop('Не удалось запустить автоматизацию.');
        respond(status());
      });
      return true;
    }
    if (m?.type === 'STOP') {
      if (draftLease) {
        respond({ ...status(), rejected: true, reason: 'Остановите передачу в оркестраторе.' });
        return;
      }
      stop('Остановлено пользователем', 'user_stop');
      respond(status());
      return;
    }
    if (m?.type === 'PAUSE') {
      respond(pause());
      return;
    }
    if (m?.type === 'RESUME') {
      respond(resume());
      return;
    }
    if (m?.type === 'CLEAR_LOG') {
      logs.length = 0;
      logRevision++;
      respond(status());
    }
  }
  // Existing work is cancelled on either durable consent change, even if a new
  // revision is subsequently accepted. Reopening the document is required.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (
      area === 'local' &&
      (Object.hasOwn(changes, 'privacyConsent') || Object.hasOwn(changes, 'privacyStopPending'))
    )
      privacy.halt();
  });
  chrome.runtime.onConnect?.addListener(connectOrchestrator);
  chrome.runtime.onMessage.addListener((m, sender, respond) => {
    if (['LEASE_PING', 'PRIVACY_STOP'].includes(m?.type)) return handleCommand(m, sender, respond);
    if (
      ![
        'STATUS',
        'SESSION_STATUS',
        'START',
        'PAUSE',
        'RESUME',
        'STOP',
        'CLEAR_LOG',
        'SMART_RESTORE',
        'SMART_REVIEW_ATTEMPT',
        'ORCHESTRATOR_PREPARE_DRAFT',
      ].includes(m?.type)
    )
      return;
    const deny = () =>
      respond({
        ok: false,
        mode: 'stopped',
        rejected: true,
        reason: 'Обработка данных остановлена.',
      });
    privacy.check().then((allowed) => {
      if (!allowed || privacyHalted) deny();
      else handleCommand(m, sender, respond);
    }, deny);
    return true;
  });
  globalThis[INSTANCE] = true;
})();
