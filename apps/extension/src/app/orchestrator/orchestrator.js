'use strict';

(() => {
  const $ = (selector) => document.querySelector(selector);
  const statuses = {
    queued: 'В очереди',
    running: 'Ожидает результат агента',
    awaiting_session: 'Требуется новый чат',
    awaiting_verification: 'Релиз заявлен, не проверен',
    blocked: 'Заблокирована',
    failed: 'Ошибка',
    completed: 'Завершена',
    cancelled: 'Остановлена',
  };
  const limitLabels = {
    retries: 'Повторы',
    reviews: 'Циклы исправлений',
    iterations: 'Итерации этапа',
    rotations: 'Ротации',
    steps: 'Всего шагов',
  };
  const pageSize = 20;
  let store;
  let migrationRunner;
  let migrationStore;
  let projects = [];
  let summaries = [];
  let selectedProjectId = '';
  let selectedTask;
  let editingId;
  let editingVersion;
  let draftNodes = [];
  let page = 0;
  let busy = false;
  let autoRunning = false;
  let autoStop = false;
  let privacyHalted = false;
  let autoPort = null;
  let abortAutoResponse = null;
  const autoLock = 'auto-continue-orchestrator-run';
  const privacyPage = createPrivacyPage(() => {
    privacyHalted = true;
    autoStop = true;
    abortAutoResponse?.();
    migrationRunner?.stop();
    migrationStore?.close();
    store?.close();
    projects = summaries = draftNodes = [];
    selectedTask = editingId = editingVersion = undefined;
    selectedProjectId = '';
    clearUiNoticeHistory();
    $('main').replaceChildren();
  });

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(label, action, disabled = false) {
    const node = element('button', label, 'button button-secondary');
    node.type = 'button';
    node.disabled = disabled;
    node.addEventListener('click', action);
    return node;
  }

  function field(label, control) {
    const wrapper = element('label', undefined, 'field');
    wrapper.append(element('span', label), control);
    return wrapper;
  }

  function notice(text = '', tone = 'info', contextOverride) {
    if (privacyHalted) return;
    const context = !$('#project-editor').hidden
      ? $('#editor-title').textContent
      : selectedTask
        ? orchestratorNode(selectedTask).name + ' · Шаг ' + selectedTask.step
        : 'AI Orchestrator';
    showUiNotice($('#notice'), text, tone, contextOverride || context);
  }

  function project() {
    return projects.find((item) => item.id === selectedProjectId);
  }

  async function run(action) {
    if (!store || busy || privacyHalted) return;
    busy = true;
    $('main').setAttribute('aria-busy', 'true');
    notice();
    try {
      if (!(await privacyPage.check())) return;
      await action();
    } catch (error) {
      notice('Ошибка: ' + error.message, 'error');
    } finally {
      busy = false;
      $('main').setAttribute('aria-busy', 'false');
    }
  }

  function selectOption(value, label) {
    const option = element('option', label);
    option.value = value;
    return option;
  }

  function renderLimits(limits = ORCHESTRATOR_LIMITS) {
    const container = $('#limit-fields');
    container.replaceChildren();
    for (const [key, label] of Object.entries(limitLabels)) {
      const input = element('input');
      input.type = 'number';
      input.min = '1';
      input.max = '1000';
      input.required = true;
      input.value = limits[key];
      input.dataset.limit = key;
      container.append(field(label, input));
    }
  }

  function renderRoles() {
    const container = $('#agent-editor');
    const expandedId = container.querySelector('details[open]')?.dataset.agentId;
    container.replaceChildren();
    const updateSummaries = [];
    for (const [index, agent] of draftNodes.entries()) {
      const card = element('details', undefined, 'orchestrator-agent');
      card.dataset.agentId = agent.id;
      card.name = 'project-agent';
      const summary = element('summary', undefined, 'agent-summary');
      const roleName = element('span', agent.name, 'agent-name');
      const chatState = element('span', undefined, 'agent-chat-state');
      const transition = element('span', undefined, 'agent-transition');
      const chevron = element('span', undefined, 'ui-icon icon-chevron chevron');
      chevron.setAttribute('aria-hidden', 'true');
      function updateSummary() {
        roleName.textContent = agent.name || 'Без названия';
        chatState.textContent = agent.chatUrl ? 'Чат назначен' : 'Нужен чат';
        chatState.dataset.assigned = String(Boolean(agent.chatUrl));
        transition.textContent = Object.entries(agent.transitions)
          .map(([status, target]) => {
            if (status === 'RELEASED') return 'Завершение';
            const next = draftNodes.find((node) => node.id === target);
            return (
              (status === 'CHANGES_REQUIRED' ? 'Исправления: ' : 'Далее: ') +
              (next?.name || 'Не задано')
            );
          })
          .join(' · ');
      }
      updateSummaries.push(updateSummary);
      updateSummary();
      summary.append(
        element('span', String(index + 1), 'agent-order'),
        roleName,
        chatState,
        transition,
        chevron,
      );
      card.append(summary);
      const body = element('div', undefined, 'agent-body');
      const name = element('input');
      name.value = agent.name;
      name.maxLength = 100;
      name.required = true;
      name.addEventListener('input', () => {
        agent.name = name.value;
        for (const update of updateSummaries) update();
      });
      const chat = element('input');
      chat.value = agent.chatUrl || '';
      chat.type = 'url';
      chat.required = true;
      chat.dataset.chatUrl = '';
      chat.setAttribute('list', 'open-chats');
      chat.addEventListener('input', () => {
        agent.chatUrl = chat.value;
        updateSummary();
      });
      const prompt = element('textarea');
      prompt.value = agent.prompt;
      prompt.rows = 3;
      prompt.maxLength = 8000;
      prompt.required = true;
      prompt.addEventListener('input', () => (agent.prompt = prompt.value));
      body.append(field('Название роли', name), field('Существующий чат', chat));
      body.append(field('Инструкции', prompt));
      const transitions = element('div', undefined, 'orchestrator-limits');
      for (const [status, target] of Object.entries(agent.transitions)) {
        const select = element('select');
        if (status === 'RELEASED') {
          select.append(selectOption('', 'Завершение задачи'));
          select.disabled = true;
        } else {
          select.required = true;
          select.append(selectOption('', 'Выберите этап'));
          for (const other of draftNodes) {
            if (status === 'CHANGES_REQUIRED' && other.kind !== 'developer') continue;
            select.append(selectOption(other.id, other.name || other.id));
          }
          select.value = target || '';
          select.addEventListener('change', () => {
            agent.transitions[status] = select.value;
            updateSummary();
          });
        }
        transitions.append(
          field(
            {
              COMPLETE: 'После завершения',
              APPROVED: 'При одобрении',
              CHANGES_REQUIRED: 'При замечаниях',
              RELEASED: 'После релиза',
            }[status] || status,
            select,
          ),
        );
      }
      body.append(transitions);
      const actions = element('div', undefined, 'manager-actions');
      function move(delta) {
        const next = index + delta;
        [draftNodes[index], draftNodes[next]] = [draftNodes[next], draftNodes[index]];
        renderRoles();
      }
      actions.append(
        button('Выше', () => move(-1), index === 0),
        button('Ниже', () => move(1), index === draftNodes.length - 1),
        button('Удалить роль', () => {
          draftNodes = draftNodes.filter((item) => item.id !== agent.id);
          renderRoles();
        }),
      );
      body.append(actions);
      card.append(body);
      container.append(card);
      if (agent.id === expandedId) card.open = true;
    }
    $('#add-agent').disabled = draftNodes.length >= 30;
  }

  async function openEditor(existing) {
    resetUiFieldErrors($('#project-form'));
    editingId = existing?.id || crypto.randomUUID();
    editingVersion = existing ? (existing.version ?? 0) : null;
    $('#editor-title').textContent = existing ? 'Настройки проекта' : 'Новый проект';
    $('#project-name').value = existing?.name || '';
    $('#project-route').value = existing?.projectRoute || '';
    $('#project-context').value = existing?.context || '';
    $('#github-repo').value = existing?.githubRepo || '';
    $('#semver-policy').checked = existing?.semver === true;
    $('#github-workflows').value = (existing?.githubWorkflows || []).join('\n');
    $('#membership').checked = false;
    draftNodes = structuredClone(existing?.workflow || orchestratorDefaultWorkflow());
    if (existing && existing.start !== draftNodes[0].id) {
      const index = draftNodes.findIndex((node) => node.id === existing.start);
      draftNodes.unshift(draftNodes.splice(index, 1)[0]);
    }
    renderLimits(existing?.limits);
    renderRoles();
    $('#project-editor').hidden = false;
    $('#project-name').focus();
    const list = $('#open-chats');
    list.replaceChildren();
    try {
      for (const tab of await chrome.tabs.query({ url: 'https://chatgpt.com/*' })) {
        if (!tab.url || !/\/c\/[a-zA-Z0-9_-]+\/?$/.test(tab.url)) continue;
        list.append(selectOption(tab.url, tab.title || 'ChatGPT'));
      }
    } catch {
      // Manual URL assignment remains available without the optional host permission.
    }
  }

  function renderTaskList() {
    const current = project();
    $('#project-view').hidden = !current;
    $('.project-selection').hidden = !current;
    $('#project-empty').hidden = Boolean(current);
    $('#project-locked-hint').hidden = true;
    $('#edit-project').disabled = !current;
    $('#delete-project').disabled = !current;
    if (!current) return;
    const pending = summaries.filter((item) => !orchestratorTerminal(item.state));
    $('#edit-project').disabled = pending.length > 0;
    $('#delete-project').disabled = pending.length > 0;
    $('#project-locked-hint').hidden = pending.length === 0;
    $('#project-title').textContent = current.name;
    $('#queue-summary').textContent =
      'В очереди: ' +
      summaries.filter((item) => item.state === 'queued').length +
      ' · Всего задач: ' +
      summaries.length +
      (current.queuePaused ? ' · Очередь приостановлена' : '');
    $('#start-next').textContent = current.queuePaused ? 'Возобновить очередь' : 'Начать следующую';
    $('#start-next').disabled = !orchestratorNext(summaries, current.id);
    const ordered = [
      ...pending,
      ...summaries.filter((item) => orchestratorTerminal(item.state)).reverse(),
    ];
    const count = Math.max(1, Math.ceil(ordered.length / pageSize));
    page = Math.min(page, count - 1);
    $('#page-number').textContent = page + 1 + ' / ' + count;
    $('#prev-page').disabled = page === 0;
    $('#next-page').disabled = page + 1 >= count;
    const list = $('#task-list');
    list.replaceChildren();
    if (!ordered.length) list.append(element('p', 'Задач пока нет.', 'manager-empty'));
    for (const task of ordered.slice(page * pageSize, (page + 1) * pageSize)) {
      const item = button('', () => run(() => selectTask(task.id)));
      item.classList.add('orchestrator-task');
      item.setAttribute('aria-pressed', String(selectedTask?.id === task.id));
      item.append(
        element('strong', task.title),
        element('span', statuses[task.state] || task.state),
      );
      list.append(item);
    }
  }

  function renderArtifact() {
    const index = Number($('#artifact-select').value);
    const artifact = selectedTask?.artifacts[index];
    $('#artifact-output').value = artifact?.output || '';
    $('#copy-artifact').disabled = !artifact;
  }

  function renderTask(previous) {
    const task = selectedTask;
    $('#task-detail').hidden = !task;
    if (!task) {
      resetUiFieldErrors($('#task-detail'));
      return;
    }
    $('#task-detail').dataset.state = task.state;
    const node = orchestratorNode(task);
    const changed =
      previous?.id !== task.id || previous?.step !== task.step || previous?.state !== task.state;
    $('#task-heading').textContent = 'Задача ' + task.order;
    $('#task-state').textContent = statuses[task.state] + ' · ' + node.name + ' · Шаг ' + task.step;
    $('#task-reason').textContent = task.reason || '';
    $('#original-task').textContent = task.prompt;
    $('#task-metrics').textContent =
      'Артефактов: ' +
      task.artifacts.length +
      ' · Исправлений: ' +
      task.reviews +
      ' · Ротаций: ' +
      task.rotations;
    $('#task-revision').textContent = task.revision ? 'Ревизия: ' + task.revision : '';
    $('#task-release-plan').hidden = !task.config.semver;
    $('#task-release-plan').textContent = task.releasePlan
      ? 'Релиз: ' +
        (task.releasePlan.baseTag ?? 'Первый релиз') +
        ' → ' +
        task.releasePlan.targetTag +
        ' (' +
        task.releasePlan.bump +
        ')'
      : 'План релиза ожидает решения Manager.';
    const workflow = $('#task-workflow');
    workflow.replaceChildren();
    for (const agent of task.config.workflow) {
      const item = element('span', agent.name);
      if (agent.id === task.agentId) item.dataset.active = 'true';
      workflow.append(item);
    }
    const needsPreflight = orchestratorNeedsPreflight(task);
    $('#preflight-panel').hidden = !needsPreflight;
    $('#auto-panel').hidden = task.state !== 'running' && !autoRunning;
    $('#auto-run').disabled = autoRunning || needsPreflight || task.autoTurn?.step === task.step;
    $('#auto-stop').hidden = !autoRunning;
    $('#auto-recover').hidden = !task.autoTurn?.active || autoRunning;
    $('#auto-hint').textContent =
      task.autoTurn?.step === task.step
        ? 'Шаг уже запускался. Повторная отправка запрещена; проверьте чат.'
        : 'Один запуск передаёт результаты между назначенными чатами.';
    $('#handoff-form').hidden = task.state !== 'running' || needsPreflight || autoRunning;
    $('#rotation-form').hidden = task.state !== 'awaiting_session';
    $('#verification-form').hidden = task.state !== 'awaiting_verification';
    const attempts = (task.verificationAttempts || []).filter(
      (attempt) => attempt.step === task.step,
    );
    $('#verification-attempts').hidden = !task.config.githubRepo;
    $('#verification-attempts').textContent =
      'Попытки проверки: ' + attempts.length + ' / ' + task.config.limits.retries;
    $('#verification-last-error').textContent = attempts.at(-1)?.message || '';
    const recovery = $('#recovery-action');
    recovery.replaceChildren();
    if (task.state === 'blocked') recovery.append(selectOption('resume', 'Продолжить этап'));
    if (['running', 'blocked'].includes(task.state))
      recovery.append(selectOption('rotate', 'Запросить замену чата'));
    if (task.state === 'awaiting_verification')
      recovery.append(selectOption('reject_release', 'Вернуть на исправление'));
    $('#recovery-panel').hidden = !recovery.options.length;
    $('#release-evidence-field').hidden = Boolean(task.config.githubRepo);
    $('#release-evidence').required = !task.config.githubRepo;
    $('#verify-release').textContent = task.config.githubRepo
      ? 'Проверить GitHub Release'
      : 'Отметить проверенным';
    $('#prepared-prompt').value =
      task.state === 'running' && !needsPreflight ? orchestratorPrompt(task) : '';
    if (changed) {
      resetUiFieldErrors($('#task-detail'));
      $('#handoff-result').value = '';
      $('#replacement-chat').value = '';
      $('#rotation-chats').replaceChildren();
      $('#rotation-hint').textContent = '';
      $('#rotation-membership').checked = false;
      $('#release-evidence').value = '';
      $('#recovery-reason').value = '';
      $('#recovery-confirm').checked = false;
    }
    $('#cancel-task').hidden = orchestratorTerminal(task.state);
    $('#delete-task').hidden = !orchestratorTerminal(task.state);
    $('#verification-report').hidden = !task.verification;
    $('#verification-report').textContent = task.verification
      ? (task.verification.method === 'github' ? 'GitHub: ' : 'Ручная проверка: ') +
        task.verification.evidence +
        (task.verification.checks?.length
          ? ' · CI: ' + task.verification.checks.map((check) => check.file).join(', ')
          : '')
      : '';
    $('#artifacts').hidden = !task.artifacts.length;
    const select = $('#artifact-select');
    const before = select.value;
    select.replaceChildren();
    for (const [index, artifact] of task.artifacts.entries()) {
      select.append(
        selectOption(
          index,
          artifact.step +
            ' · ' +
            artifact.agentId +
            ' · ' +
            artifact.status +
            (artifact.source === 'operator' ? ' · оператор' : ''),
        ),
      );
    }
    select.value = changed ? String(task.artifacts.length - 1) : before;
    renderArtifact();
  }

  async function selectTask(id) {
    if (!(await privacyPage.check())) return;
    const previous = selectedTask;
    const task = id ? await store.task(id) : null;
    if (!privacyPage.active()) return;
    selectedTask = task;
    renderTaskList();
    renderTask(previous);
  }

  async function refresh() {
    if (!(await privacyPage.check())) return;
    const loadedProjects = await store.projects();
    if (!privacyPage.active()) return;
    projects = loadedProjects;
    if (!project()) selectedProjectId = projects[0]?.id || '';
    const select = $('#project-select');
    select.replaceChildren();
    if (!projects.length) select.append(selectOption('', 'Нет проектов'));
    for (const item of projects) select.append(selectOption(item.id, item.name));
    select.value = selectedProjectId;
    select.disabled = !projects.length;
    if (!(await privacyPage.check())) return;
    const loadedSummaries = selectedProjectId ? await store.tasks(selectedProjectId) : [];
    if (!privacyPage.active()) return;
    summaries = loadedSummaries;
    const current =
      summaries.find((item) => item.id === selectedTask?.id) ||
      summaries.find((item) => item.state !== 'queued' && !orchestratorTerminal(item.state)) ||
      summaries.find((item) => item.state === 'queued') ||
      summaries.at(-1);
    await selectTask(current?.id);
  }

  $('#dashboard').addEventListener('click', () => (location.href = 'dashboard.html'));
  const projectOverflow = document.querySelector('.project-overflow');
  projectOverflow.addEventListener('click', (event) => {
    if (event.target.closest('#delete-project')) projectOverflow.open = false;
  });
  document.addEventListener('click', (event) => {
    if (!projectOverflow.contains(event.target)) projectOverflow.open = false;
  });
  projectOverflow.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && projectOverflow.open) {
      projectOverflow.open = false;
      projectOverflow.querySelector('summary').focus();
    }
  });
  $('#refresh').addEventListener('click', () => run(refresh));
  $('#new-project').addEventListener('click', () => run(() => openEditor()));
  $('#edit-project').addEventListener('click', () => run(() => openEditor(project())));
  $('#cancel-editor').addEventListener('click', () => {
    resetUiFieldErrors($('#project-form'));
    $('#project-editor').hidden = true;
    notice();
  });
  $('#project-select').addEventListener('change', () =>
    run(async () => {
      selectedProjectId = $('#project-select').value;
      selectedTask = null;
      page = 0;
      $('#project-editor').hidden = true;
      await refresh();
    }),
  );
  $('#add-agent').addEventListener('click', () => {
    draftNodes.push({
      id: 'custom-' + crypto.randomUUID().slice(0, 8),
      kind: 'custom',
      name: 'Custom Agent',
      prompt: '',
      chatUrl: '',
      transitions: { COMPLETE: '' },
    });
    renderRoles();
  });
  // Report the first invalid control of each form, including the exclusive role accordion.
  const revealingInvalid = new WeakSet();
  $('main').addEventListener(
    'invalid',
    (event) => {
      const form = event.target.form;
      if (!form || form.noValidate) return;
      if (revealingInvalid.has(form)) {
        // Cancel only native error reporting, not the failed constraint or submit guard.
        event.preventDefault();
        return;
      }
      revealingInvalid.add(form);
      setTimeout(() => revealingInvalid.delete(form), 0);
      const details = event.target.closest('details');
      if (details) details.open = true;
      const context = form.id === 'task-form' ? 'Новая задача' : undefined;
      notice(uiFieldError(event.target).summary, 'error', context);
    },
    true,
  );
  $('#project-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      const limits = Object.fromEntries(
        [...document.querySelectorAll('[data-limit]')].map((input) => [
          input.dataset.limit,
          Number(input.value),
        ]),
      );
      await store.saveProject(
        {
          id: editingId,
          name: $('#project-name').value,
          projectRoute: $('#project-route').value,
          context: $('#project-context').value,
          githubRepo: $('#github-repo').value.trim(),
          semver: $('#semver-policy').checked,
          githubWorkflows: $('#github-workflows')
            .value.split(/\r?\n/)
            .map((file) => file.trim())
            .filter(Boolean),
          confirmedMembership: $('#membership').checked,
          workflow: draftNodes,
          limits,
        },
        editingVersion,
      );
      selectedProjectId = editingId;
      selectedTask = null;
      page = 0;
      $('#project-editor').hidden = true;
      await refresh();
    });
  });
  $('#delete-project').addEventListener('click', () =>
    run(async () => {
      if (!confirm('Удалить проект и все его локальные артефакты?')) return;
      await store.removeProject(selectedProjectId, project().version ?? 0);
      selectedProjectId = '';
      selectedTask = null;
      await refresh();
    }),
  );
  $('#task-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      const id = await store.enqueue(
        selectedProjectId,
        crypto.randomUUID(),
        $('#task-prompt').value,
      );
      $('#task-prompt').value = '';
      page = 0;
      await refresh();
      await selectTask(id);
    });
  });
  $('#start-next').addEventListener('click', () =>
    run(async () => {
      const resume = project().queuePaused === true;
      if (resume && !confirm('Предыдущие внешние действия проверены? Возобновить очередь проекта?'))
        return;
      const task = await store.startNext(selectedProjectId, resume);
      await refresh();
      if (task) await selectTask(task.id);
    }),
  );
  $('#prev-page').addEventListener('click', () => {
    page--;
    renderTaskList();
  });
  $('#next-page').addEventListener('click', () => {
    page++;
    renderTaskList();
  });
  async function currentRunningTask() {
    if (!(await privacyPage.check())) throw Error('Обработка данных недоступна.');
    const current = await store.task(selectedTask.id);
    if (!(await privacyPage.check())) throw Error('Обработка данных недоступна.');
    if (current.step !== selectedTask.step || current.state !== 'running') {
      await refresh();
      throw Error('Состояние задачи изменилось. Проверьте текущий этап.');
    }
    if (current.autoTurn?.active) throw Error('Сначала остановите автоматическую передачу.');
    if (orchestratorNeedsPreflight(current)) {
      await refresh();
      throw Error('Сначала проверьте CI одобренной ревизии.');
    }
    return current;
  }

  function ensureAutoRunning() {
    if (autoStop || privacyHalted) throw Error('Автоматическая передача остановлена.');
  }

  async function autoChatTab(task) {
    if (!(await privacyPage.check())) throw Error('Обработка данных недоступна.');
    ensureAutoRunning();
    let tab = orchestratorFindTab(task, await chrome.tabs.query({ url: 'https://chatgpt.com/*' }));
    if (!tab) tab = await chrome.tabs.create({ url: orchestratorNode(task).chatUrl });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      ensureAutoRunning();
      const current = await chrome.tabs.get(tab.id);
      if (current.status === 'complete' && orchestratorFindTab(task, [current])) {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        try {
          await chrome.tabs.sendMessage(tab.id, { type: 'SESSION_STATUS' });
        } catch (error) {
          if (!/Receiving end does not exist/i.test(error.message)) throw error;
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['settings.js', 'content.js'],
          });
        }
        return tab.id;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw Error('Назначенный чат не загрузился.');
  }

  function autoResponse(tabId, task) {
    ensureAutoRunning();
    return new Promise((resolve, reject) => {
      const port = chrome.tabs.connect(tabId, { name: 'orchestrator-turn', frameId: 0 });
      autoPort = port;
      let finished = false;
      function finish(error, response) {
        if (finished) return;
        finished = true;
        if (autoPort === port) {
          autoPort = null;
          abortAutoResponse = null;
        }
        try {
          port.disconnect();
        } catch {}
        if (error) reject(error);
        else resolve(response);
      }
      abortAutoResponse = () =>
        finish(Error('Передача остановлена. Проверьте уже отправленный запрос в чате.'));
      port.onDisconnect.addListener(() =>
        finish(Error('Связь с чатом прервана. Проверьте отправку вручную.')),
      );
      port.onMessage.addListener((message) =>
        message?.ok
          ? finish(null, message.response)
          : finish(Error(message?.reason || 'Не удалось получить ответ.')),
      );
      try {
        port.postMessage({
          expectedRoute: new URL(orchestratorNode(task).chatUrl).pathname,
          prompt: orchestratorPrompt(task),
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  async function executeAutoTask(id) {
    let raw = '';
    if (privacyHalted) throw Error('Обработка данных остановлена.');
    autoRunning = true;
    autoStop = false;
    renderTask(selectedTask);
    try {
      while (!autoStop && !privacyHalted) {
        if (!(await privacyPage.check())) break;
        const task = await store.task(id);
        if (task.state !== 'running') break;
        if (orchestratorNeedsPreflight(task)) await store.checkPreflight(id, task.step);
        const current = await store.task(id);
        const tabId = await autoChatTab(current);
        ensureAutoRunning();
        if (!(await privacyPage.check())) break;
        const token = crypto.randomUUID();
        const claimed = await store.claimAutoTurn(id, current.step, token);
        raw = '';
        try {
          ensureAutoRunning();
          notice(orchestratorNode(claimed).name + ': ожидание ответа, шаг ' + claimed.step);
          raw = await autoResponse(tabId, claimed);
          if (!(await privacyPage.check())) break;
          ensureAutoRunning();
          const next = await store.accept(id, raw, token);
          raw = '';
          if (!autoStop && next.state === 'awaiting_verification' && next.config.githubRepo)
            await store.verifyGitHub(id, next.step);
        } finally {
          if (!privacyHalted) await store.finishAutoTurn(id, token);
        }
        await refresh();
      }
      if (!autoStop) notice('Автоматическая цепочка завершила доступные шаги.');
    } finally {
      autoRunning = false;
      autoPort?.disconnect();
      autoPort = null;
      await refresh();
      if (!privacyHalted && raw && selectedTask?.id === id && selectedTask.state === 'running')
        $('#handoff-result').value = raw;
    }
  }

  $('#auto-run').addEventListener('click', () =>
    run(async () => {
      if (
        !confirm(
          'Запустить автоматическую передачу между чатами? Проверьте, что текущий промпт ещё не отправлен. Используйте только при наличии права на автоматизацию сервиса.',
        )
      )
        return;
      if (!(await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] })))
        throw Error('Разрешите доступ к ChatGPT в центре управления.');
      const id = selectedTask.id;
      await navigator.locks.request(autoLock, { ifAvailable: true }, async (lock) => {
        if (!lock) throw Error('Автоматическая цепочка уже запущена в другой вкладке.');
        await executeAutoTask(id);
      });
    }),
  );
  $('#auto-stop').addEventListener('click', () => {
    autoStop = true;
    abortAutoResponse?.();
    notice('Остановка цепочки. Уже отправленный запрос не отменяется.', 'warning');
  });
  $('#auto-recover').addEventListener('click', () =>
    run(async () => {
      if (!confirm('Проверьте, что предыдущая отправка завершена. Продолжить вручную?')) return;
      await navigator.locks.request(autoLock, { ifAvailable: true }, async (lock) => {
        if (!lock) throw Error('Сначала остановите работающую цепочку.');
        const task = await store.task(selectedTask.id);
        await store.finishAutoTurn(task.id, task.autoTurn?.token);
        await refresh();
      });
    }),
  );

  $('#check-preflight').addEventListener('click', () =>
    run(async () => {
      await store.checkPreflight(selectedTask.id, selectedTask.step);
      await refresh();
      notice('CI одобренной ревизии подтверждён.', 'success');
    }),
  );

  $('#copy-prompt').addEventListener('click', () =>
    run(async () => {
      const task = await currentRunningTask();
      $('#prepared-prompt').value = orchestratorPrompt(task);
      try {
        await navigator.clipboard.writeText($('#prepared-prompt').value);
        notice('Промпт скопирован.', 'success');
      } catch {
        $('#prepared-prompt').select();
        notice('Выделенный промпт можно скопировать вручную.');
      }
    }),
  );
  $('#open-chat').addEventListener('click', () =>
    run(async () => {
      const task = await currentRunningTask();
      const url = orchestratorNode(task).chatUrl;
      let tab;
      try {
        tab = orchestratorFindTab(task, await chrome.tabs.query({ url: 'https://chatgpt.com/*' }));
      } catch {
        // The optional ChatGPT permission may be absent.
      }
      if (tab) {
        try {
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
          return;
        } catch {
          notice('Не удалось переключиться на существующую вкладку. Откройте её вручную.', 'error');
          return;
        }
      }
      await chrome.tabs.create({ url });
    }),
  );
  $('#prepare-draft').addEventListener('click', () =>
    run(async () => {
      const task = await currentRunningTask();
      const tab = orchestratorFindTab(
        task,
        await chrome.tabs.query({ url: 'https://chatgpt.com/*' }),
      );
      if (!tab)
        throw Error('Откройте назначенный чат и разрешите доступ к нему в центре управления.');
      const expectedRoute = new URL(orchestratorNode(task).chatUrl).pathname;
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'SESSION_STATUS' });
      } catch (error) {
        if (!/Receiving end does not exist/i.test(error.message)) throw error;
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['settings.js', 'content.js'],
        });
      }
      const current = await currentRunningTask();
      if (
        orchestratorNode(current).chatUrl !== orchestratorNode(task).chatUrl ||
        !orchestratorFindTab(current, [await chrome.tabs.get(tab.id)])
      )
        throw Error('Назначенный чат изменился. Черновик не подготовлен.');
      const result = await chrome.tabs.sendMessage(
        tab.id,
        {
          type: 'ORCHESTRATOR_PREPARE_DRAFT',
          expectedRoute,
          prompt: orchestratorPrompt(current),
        },
        { frameId: 0 },
      );
      if (!result?.ok) throw Error(result?.reason || 'Проверьте поле ввода вручную.');
      notice('Черновик подготовлен. Проверьте текст и отправьте его самостоятельно.', 'success');
    }),
  );
  $('#handoff-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      const task = await store.accept(selectedTask.id, $('#handoff-result').value);
      await refresh();
      if (task.state === 'awaiting_verification' && task.config.githubRepo) {
        try {
          await store.verifyGitHub(task.id, task.step);
          selectedTask = null;
        } finally {
          await refresh();
        }
      }
    });
  });
  async function currentRotationTask() {
    const task = await store.task(selectedTask.id);
    if (task.step !== selectedTask.step || task.state !== 'awaiting_session') {
      await refresh();
      throw Error('Состояние задачи изменилось. Проверьте текущий этап.');
    }
    return task;
  }

  $('#open-rotation-project').addEventListener('click', () =>
    run(async () => {
      const task = await currentRotationTask();
      await chrome.tabs.create({
        url: 'https://chatgpt.com' + task.config.projectRoute + '/project',
      });
      notice('Создайте новый чат в проекте, затем вернитесь к форме замены.');
    }),
  );
  $('#find-rotation-chats').addEventListener('click', () =>
    run(async () => {
      const task = await currentRotationTask();
      const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
      const candidates = orchestratorRotationCandidates(task, await store.projects(), tabs);
      await currentRotationTask();
      const list = $('#rotation-chats');
      list.replaceChildren();
      for (const chat of candidates) list.append(selectOption(chat.url, chat.title));
      $('#rotation-hint').textContent = candidates.length
        ? 'Найдено подходящих вкладок: ' + candidates.length + '. Выберите URL или введите свой.'
        : 'Подходящие вкладки не найдены. Можно вставить URL нового чата вручную.';
      $('#replacement-chat').focus();
    }),
  );
  $('#replacement-chat').addEventListener('input', () => {
    $('#rotation-membership').checked = false;
  });
  $('#rotation-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      await store.replaceSession(
        selectedTask.id,
        selectedTask.step,
        $('#replacement-chat').value,
        $('#rotation-membership').checked,
      );
      await refresh();
    });
  });
  $('#verification-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      try {
        if (selectedTask.config.githubRepo)
          await store.verifyGitHub(selectedTask.id, selectedTask.step);
        else await store.verify(selectedTask.id, selectedTask.step, $('#release-evidence').value);
        selectedTask = null;
      } finally {
        await refresh();
      }
    });
  });
  $('#recovery-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      if (!$('#recovery-confirm').checked) throw Error('Подтвердите проверку внешних действий.');
      await store.recover(
        selectedTask.id,
        selectedTask.step,
        $('#recovery-action').value,
        $('#recovery-reason').value,
      );
      await refresh();
    });
  });
  $('#cancel-task').addEventListener('click', () =>
    run(async () => {
      if (!confirm('Остановить локальную задачу? Действия в ChatGPT не будут отменены.')) return;
      await store.cancel(selectedTask.id, selectedTask.step, selectedTask.state);
      await refresh();
    }),
  );
  $('#delete-task').addEventListener('click', () =>
    run(async () => {
      if (!confirm('Удалить локальную запись и все её артефакты?')) return;
      await store.removeTask(selectedTask.id);
      selectedTask = null;
      await refresh();
    }),
  );
  $('#export-report').addEventListener('click', () =>
    run(async () => {
      const task = await store.task(selectedTask.id);
      const url = URL.createObjectURL(
        new Blob([orchestratorReport(task)], { type: 'application/json' }),
      );
      const link = element('a');
      link.href = url;
      link.download = 'orchestrator-task-' + task.order + '.json';
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }),
  );
  $('#copy-artifact').addEventListener('click', () =>
    run(async () => {
      const field = $('#artifact-output');
      if (!field.value) return;
      try {
        await navigator.clipboard.writeText(field.value);
        notice('Полный артефакт скопирован.', 'success');
      } catch {
        field.focus();
        field.select();
        notice('Полный артефакт выделен для ручного копирования.');
      }
    }),
  );
  $('#artifact-select').addEventListener('change', renderArtifact);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settingsChangeRevision && privacyPage.active()) {
      requestGlobalSettings(privacyPage)
        .then((value) => {
          if (privacyPage.active()) applyTheme(value.settings.theme);
        })
        .catch(() => notice('Не удалось обновить тему. Откройте страницу заново.', 'warning'));
    }
  });

  function workerStore(revision) {
    let closed = false;
    async function call(operation, args) {
      if (closed || !(await privacyPage.check()) || privacyPage.revision() !== revision || closed)
        throw Error('Обработка данных недоступна.');
      const response = await chrome.runtime.sendMessage({
        type: 'ORCHESTRATOR_DATA',
        privacyRevision: revision,
        operation,
        args,
      });
      if (closed || !(await privacyPage.check()) || privacyPage.revision() !== revision || closed)
        throw Error('Обработка данных остановлена.');
      if (response?.ok !== true) {
        if (operation === 'migrationAdvance')
          throw Object.assign(Error('Не удалось продолжить перенос.'), { code: response?.code });
        throw Error(response?.reason || 'Не удалось выполнить операцию Orchestrator.');
      }
      return response.result;
    }
    const operations = [
      'migrationAdvance',
      'projects',
      'tasks',
      'task',
      'saveProject',
      'enqueue',
      'startNext',
      'checkPreflight',
      'claimAutoTurn',
      'finishAutoTurn',
      'accept',
      'verify',
      'verifyGitHub',
      'recover',
      'replaceSession',
      'cancel',
      'removeTask',
      'removeProject',
    ];
    return Object.freeze({
      ...Object.fromEntries(operations.map((name) => [name, (...args) => call(name, args)])),
      close: () => (closed = true),
    });
  }

  $('#migration-retry').addEventListener('click', () => location.reload());

  async function prepareProtectedStore(revision) {
    const panel = $('#migration-panel');
    const status = $('#migration-status');
    panel.hidden = false;
    $('#refresh').disabled = true;
    const candidate = workerStore(revision);
    migrationStore = candidate;
    const labels = {
      copying: 'Переносим данные в зашифрованное хранилище…',
      verifying: 'Проверяем целостность перенесённых данных…',
      cleaning: 'Удаляем проверенные исходные записи…',
      ready: 'Открываем защищённое хранилище…',
    };
    migrationRunner = createOrchestratorMigrationRunner({
      privacyPage,
      revision,
      advance: () => candidate.migrationAdvance(),
      report: (phase) => {
        status.textContent = labels[phase];
      },
    });
    try {
      if (!(await migrationRunner.run()) || !(await privacyPage.check())) return;
      store = candidate;
      busy = true;
      await refresh();
      if (!(await privacyPage.check())) return;
      panel.hidden = true;
      $('#refresh').disabled = false;
      $('#new-project').disabled = false;
    } catch (error) {
      candidate.close();
      store = undefined;
      if (!(await privacyPage.check())) return;
      const failure = orchestratorMigrationFailure(error?.code);
      status.textContent = failure.message;
      $('#migration-retry').hidden = !failure.retry;
    } finally {
      busy = false;
      migrationRunner?.stop();
      if (store !== candidate) candidate.close();
      migrationStore = undefined;
    }
  }

  async function init() {
    if (!(await privacyPage.check())) return;
    const stored = await requestGlobalSettings(privacyPage);
    if (!(await privacyPage.check())) return;
    applyTheme(stored.settings?.theme);
    const revision = privacyPage.revision();
    if (revision === 0) {
      const flags = await chrome.storage.local.get('orchestratorVaultState');
      if (flags.orchestratorVaultState !== undefined)
        throw Error('Protected Orchestrator cannot use preview');
      if (!(await privacyPage.check())) return;
      store = await openOrchestratorStore();
    } else {
      await prepareProtectedStore(revision);
      return;
    }
    if (!privacyPage.active()) {
      store.close();
      return;
    }
    await refresh();
    if (privacyPage.active()) $('#new-project').disabled = false;
  }
  init().catch((error) => notice('Не удалось открыть хранилище: ' + error.message, 'error'));
})();
