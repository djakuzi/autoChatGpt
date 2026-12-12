'use strict';
let tabId,
  busy = false,
  latest = null,
  requestVersion = 0,
  updating = false,
  initialized = false,
  profileKey = null,
  globalSettings = {},
  profiles = {},
  presets = {},
  tempProfiles = {},
  smartAttempts = {},
  runMode = null,
  runOverrides = {},
  editing = false,
  editorBase = null,
  initialDraft = '',
  discardAction = null,
  promptDraft = {},
  promptKey = null,
  reviewAttemptId = null,
  currentRoute = null,
  settings = { ...DEFAULTS };
const $ = (s) => document.querySelector(s);
const view = createPopupView();
const privacyPage = createPrivacyPage(() => {
  initialized = false;
  requestVersion++;
});
function currentProfile() {
  const profile = profileKey?.startsWith('tab:') ? tempProfiles[profileKey] : profiles[profileKey];
  return profileKey?.startsWith('tab:') && profile?.route !== currentRoute ? null : profile;
}
function resolveSettings() {
  return automationSettings(globalSettings, {
    ...currentProfile()?.settings,
    ...runOverrides,
    ...(runMode ? { automationMode: runMode } : {}),
  });
}
function closeEditor() {
  editing = false;
  editorBase = null;
  initialDraft = '';
  discardAction = null;
  $('#quick-discard').hidden = true;
  promptDraft = {};
  promptKey = null;
  $('#quick-settings').hidden = true;
  $('#parameter-summary').hidden = false;
  $('#quick-error').textContent = '';
}
function activateEditorSection(section) {
  for (const key of ['main', 'markers', 'prompts', 'limits', 'protection', 'profiles']) {
    $('#quick-' + key).hidden = key !== section;
    $('#quick-tab-' + key).setAttribute('aria-pressed', String(key === section));
  }
  $('.quick-scroll').scrollTop = 0;
  if (section === 'prompts') updatePromptPreview();
  if (section === 'main' && editing && editorBase.automationMode === 'smart') updatePolicyHelp();
}
function updateMarkerWarning() {
  const count = $('#quick-marker-list').querySelectorAll('input[type="checkbox"]:checked').length;
  $('#quick-marker-warning').textContent =
    count +
    ' из 7 активны. ' +
    ($('#quick-enabled-TASK_COMPLETED').checked ? '' : 'Завершение по метке выключено. ') +
    'Подтверждение, ввод и блокировка всегда ставят задачу на паузу.';
}
function fillMarkers(source) {
  const list = $('#quick-marker-list');
  const labels = [
    'Продолжение',
    'Завершение',
    'Ожидание',
    'Подтверждение',
    'Нужны данные',
    'Ошибка',
    'Блокировка',
  ];
  list.replaceChildren(
    ...Object.entries(SMART_TASK_MARKER_FIELDS).map(([id, key], index) => {
      const row = document.createElement('div');
      row.className = 'quick-marker';
      const label = document.createElement('label');
      label.className = 'review-check';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.id = 'quick-enabled-' + id;
      check.checked = !(source.smartDisabledMarkers || []).includes(id);
      label.append(check, labels[index]);
      const input = document.createElement('input');
      input.id = 'quick-marker-' + id;
      input.maxLength = 64;
      input.value = source[key];
      input.setAttribute('aria-label', 'Название: ' + labels[index]);
      row.append(label, input);
      return row;
    }),
  );
  updateMarkerWarning();
}
function rememberPrompt() {
  if (promptKey) promptDraft[promptKey] = $('#quick-prompt-text').value;
}
function loadPrompt(key) {
  rememberPrompt();
  promptKey = key;
  const start = key === 'smartStartTemplate';
  const field = $('#quick-prompt-text');
  field.maxLength = start ? 8000 : 2000;
  field.value = promptDraft[key];
  $('#quick-prompt-select').value = key;
  $('#quick-guidance-field').hidden = !start;
  updatePromptPreview();
}
function updatePolicyHelp() {
  const policy = smartMissingPolicy({
    smartStrategy: $('#quick-strategy').value,
    smartMissingStatus: $('#quick-missing').value,
  });
  const noMarkers = !$('#quick-marker-list').querySelector('input[type="checkbox"]:checked');
  $('#quick-policy-help').textContent =
    policy === 'clarify' && noMarkers
      ? 'Нет активных маркеров: обычный ответ приостановит запуск.'
      : {
          continue: 'Обычный ответ без статуса вызывает продолжение.',
          clarify: 'Обычный ответ без статуса вызывает ограниченное уточнение.',
          pause: 'Обычный ответ без статуса приостанавливает запуск.',
        }[policy];
}
function updatePromptPreview() {
  if (!editing || !promptKey || $('#quick-prompts').hidden) return;
  const draft = readEditorSettings();
  const field = $('#quick-prompt-text');
  $('#quick-prompt-count').textContent = field.value.length + ' / ' + field.maxLength;
  const status = {
    smartContinuePrompt: 'TASK_CONTINUE',
    smartWaitPrompt: 'TASK_WAITING',
    smartErrorPrompt: 'TASK_ERROR',
  }[promptKey];
  let preview = validateSettings(draft);
  if (!preview) {
    if (promptKey === 'smartStartTemplate') {
      preview = draft.smartStartEnabled
        ? smartTaskStartPrompt(draft.smartGuidance, draft)
        : 'Стартовые инструкции отключены.';
    } else if (status !== 'TASK_CONTINUE' && draft.smartDisabledMarkers.includes(status)) {
      preview = 'Маркер отключён. Этот шаблон по нему не отправляется.';
    } else {
      preview = smartTaskContinuationPrompt(status || null, draft);
    }
  }
  $('#quick-preview').textContent = preview || 'Пустое сообщение не отправляется.';
}
function fillEditor(source) {
  resetUiFieldErrors($('#quick-settings'));
  $('#quick-error').textContent = '';
  editorBase = source;
  promptKey = null;
  promptDraft = {};
  $('#quick-mode').value = source.automationMode;
  const smart = source.automationMode === 'smart';
  $('#quick-message').value = source.message;
  $('#quick-stop').value = source.stopWord;
  $('#quick-classic-stop').hidden = smart;
  $('#quick-tab-markers').hidden = !smart;
  $('#quick-tab-prompts').hidden = !smart;
  $('#quick-strategy-fields').hidden = !smart;
  if (smart) {
    fillMarkers(source);
    $('#quick-strategy').value = source.smartStrategy;
    $('#quick-missing').value = source.smartMissingStatus;
    $('#quick-guidance').value = source.smartGuidance;
    promptDraft = Object.fromEntries(SMART_TASK_TEMPLATE_FIELDS.map((key) => [key, source[key]]));
    loadPrompt('smartStartTemplate');
    updatePolicyHelp();
  }
  $('#quick-delay').value = source.delay / 1000;
  $('#quick-limit').value = source.maxIterations;
  $('#quick-time').value = source.maxRunMinutes;
  $('#quick-recovery').checked = source.smartRecoveryEnabled;
  $('#quick-startup').checked = source.smartStartEnabled;
  $('#quick-smart').hidden = !smart;
  $('#quick-tab-protection').hidden = !smart;
  activateEditorSection('main');
}
function openEditor() {
  if (busy || latest?.mode !== 'stopped') return;
  fillEditor(settings);
  initialDraft = JSON.stringify(readEditorSettings());
  $('#quick-scope').value = 'once';
  $('#quick-source').textContent = 'Источник: ' + $('#settings-source').textContent;
  $('#quick-preset-name').value = '';
  $('#quick-profile-notice').textContent = '';
  $('#quick-preset-manage').open = false;
  refreshPresets('');
  editing = true;
  $('#parameter-summary').hidden = true;
  $('#quick-settings').hidden = false;
  render(latest);
  $('#quick-mode').focus();
}
function render(status) {
  if (!privacyPage.active()) return;
  if (!status) throw Error('Нет ответа контроллера');
  const same = latest?.instanceId === status.instanceId;
  latest = {
    ...status,
    logs: status.logs ? status.logs.slice(-40) : same ? latest?.logs || [] : [],
  };
  if (status?.route) {
    if (currentRoute !== status.route) {
      runMode = null;
      runOverrides = {};
      closeEditor();
      $('#review-ack').checked = false;
      $('#review-result').textContent = '';
    }
    currentRoute = status.route;
    profileKey = sessionKey(currentRoute, tabId);
    settings = resolveSettings();
  }
  if (editing && latest.mode !== 'stopped') closeEditor();
  const record = smartAttempts[profileKey];
  const reserved = record?.state === 'reserved';
  const nextReviewId = reserved ? record.attemptId : null;
  if (nextReviewId !== reviewAttemptId) {
    reviewAttemptId = nextReviewId;
    $('#review-ack').checked = false;
    $('#review-result').textContent = '';
  }
  const review = Boolean(
    latest.mode === 'stopped' &&
    profileKey?.startsWith('chat:') &&
    (reserved || (latest.attemptUncertain && latest.settings?.automationMode === 'smart')),
  );
  const checkpoint = record?.checkpoint;
  const canRestore = Boolean(
    latest.mode === 'stopped' &&
    !review &&
    latest.canRestoreTurn &&
    record?.state === 'confirmed' &&
    (privacyPage.revision() === 0
      ? validSmartCheckpoint(checkpoint)
      : checkpoint?.valid === true) &&
    checkpoint.route === currentRoute &&
    checkpoint.turnKey === latest.currentTurnKey &&
    (checkpoint.deadlineAt === null || checkpoint.deadlineAt > Date.now()),
  );
  view.render(
    {
      ...latest,
      canRestore,
      editing,
      settingsSource:
        latest.mode !== 'stopped'
          ? 'Активный запуск'
          : runMode || Object.keys(runOverrides).length
            ? 'На один запуск'
            : currentProfile()
              ? 'Профиль чата'
              : 'Общие',
      smartReview: review,
      attemptUncertain: latest.attemptUncertain || reserved,
    },
    busy,
    settings,
  );
}
function fail(message) {
  closeEditor();
  latest = null;
  view.fail(message);
}
async function send(type, extra = {}) {
  if (!tabId) return;
  if (!(await privacyPage.check())) throw Error('Обработка данных недоступна.');
  return chrome.tabs.sendMessage(tabId, { type, ...extra });
}
async function readSmartJournal(status) {
  if (privacyPage.revision() === 0) return smartAttempts;
  if (!status?.route || status.mode !== 'stopped') return {};
  const key = sessionKey(status.route, tabId);
  if (!key.startsWith('chat:')) return {};
  if (!(await privacyPage.check())) throw Error('Обработка данных недоступна.');
  const result = await chrome.runtime.sendMessage({
    type: 'SMART_JOURNAL_VIEW',
    tabId,
    route: status.route,
    privacyRevision: privacyPage.revision(),
  });
  if (!privacyPage.active() || result?.ok !== true)
    throw Error('Не удалось получить журнал отправки.');
  return result.record ? { [key]: result.record } : {};
}
async function update() {
  if (!initialized || !tabId || busy || updating || document.hidden) return;
  const version = requestVersion;
  updating = true;
  try {
    const status = await send('STATUS', {
      logLimit: 40,
      logRevision: latest?.logRevision,
      logInstanceId: latest?.instanceId,
    });
    const journal = await readSmartJournal(status);
    if (version === requestVersion && !busy && privacyPage.active()) {
      smartAttempts = journal;
      render(status);
    }
  } catch {
    if (version === requestVersion && !busy)
      fail('Страница обновилась или расширение отключено. Откройте значок расширения снова.');
  } finally {
    updating = false;
  }
}
async function command(type, extra = {}) {
  if (busy) return;
  requestVersion++;
  busy = true;
  if (latest) render(latest);
  try {
    const s = await send(type, extra);
    smartAttempts = await readSmartJournal(s);
    busy = false;
    if (type === 'START' && s?.mode !== 'stopped' && !s?.rejected) {
      runMode = null;
      runOverrides = {};
      settings = resolveSettings();
    }
    render(s);
  } catch {
    busy = false;
    fail('Не удалось связаться со страницей. Откройте расширение снова.');
  }
}
async function init() {
  if (!(await privacyPage.check())) return;
  const global = await requestGlobalSettings(privacyPage);
  const stored = await requestManagerData(privacyPage);
  if (!(await privacyPage.check())) return;
  const journal =
    privacyPage.revision() === 0 ? await chrome.storage.local.get('smartAttempts') : {};
  if (!(await privacyPage.check())) return;
  globalSettings = global.settings;
  profiles = stored.chatProfiles || {};
  presets = stored.savedProfiles || {};
  smartAttempts = journal.smartAttempts || {};
  tempProfiles = (await chrome.storage.session.get('manager')).manager?.tempProfiles || {};
  if (!privacyPage.active()) return;
  settings = { ...DEFAULTS, ...globalSettings };
  applyTheme(settings.theme);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/^https:\/\/chatgpt\.com(?:\/|$)/.test(tab.url)) {
    fail('Откройте обычный чат или чат проекта на chatgpt.com.');
    return;
  }
  tabId = tab.id;
  currentRoute = chatRoute(tab.url);
  profileKey = sessionKey(currentRoute, tabId);
  settings = resolveSettings();
  try {
    if (!(await privacyPage.check())) return;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['settings.js', 'content.js'],
    });
    const status = await send('STATUS', { logLimit: 40 });
    smartAttempts = await readSmartJournal(status);
    render(status);
    initialized = privacyPage.active();
  } catch {
    fail('Не удалось подключиться к странице. Обновите её и откройте расширение снова.');
  }
}
$('#run-mode').addEventListener('change', () => {
  if (busy || editing || latest?.mode !== 'stopped') return;
  runMode = $('#run-mode').value;
  settings = resolveSettings();
  render(latest);
});
$('#review-ack').addEventListener('change', () => {
  if (latest) render(latest);
});
$('#review-confirm').addEventListener('click', async () => {
  if (busy || latest?.mode !== 'stopped' || !$('#review-ack').checked) return;
  const route = currentRoute;
  requestVersion++;
  busy = true;
  $('#review-result').textContent = '';
  render(latest);
  try {
    const result = await send('SMART_REVIEW_ATTEMPT', {
      expectedRoute: route,
      acknowledged: true,
      expectedAttemptId: reviewAttemptId,
    });
    if (!result?.ok) throw Error(result?.reason || 'Не удалось проверить отправку.');
    if (!(await privacyPage.check())) return;
    if (privacyPage.revision() === 0)
      smartAttempts = (await chrome.storage.local.get('smartAttempts')).smartAttempts || {};
    const status = await send('STATUS', { logLimit: 40 });
    smartAttempts = await readSmartJournal(status);
    $('#review-ack').checked = false;
    busy = false;
    render(status);
  } catch (error) {
    busy = false;
    if (latest) render(latest);
    $('#review-result').textContent = error.message || 'Не удалось проверить отправку.';
  }
});
$('#restore').addEventListener('click', () => {
  const record = smartAttempts[profileKey];
  if (busy || editing || latest?.mode !== 'stopped' || record?.state !== 'confirmed') return;
  command('SMART_RESTORE', { expectedRoute: currentRoute, expectedAttemptId: record.attemptId });
});
$('#start').addEventListener('click', () => {
  if (editing || latest?.mode !== 'stopped' || validateSettings(settings)) return;
  return command('START', { settings, expectedRoute: currentRoute });
});
$('#pause').addEventListener('click', () =>
  command(latest?.mode === 'paused' ? 'RESUME' : 'PAUSE'),
);
$('#stop').addEventListener('click', () => command('STOP'));
$('#clear').addEventListener('click', () => command('CLEAR_LOG'));
$('#log-filter').addEventListener('change', (event) => view.setFilter(event.target.value));
$('#copy-log').addEventListener('click', async () => {
  try {
    if (!(await privacyPage.check())) return;
    await navigator.clipboard.writeText(view.copyText());
    $('#log-notice').textContent = 'Скопировано.';
  } catch {
    $('#log-notice').textContent = 'Не удалось скопировать журнал.';
  }
});
$('#dashboard').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});
$('#options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#edit-settings').addEventListener('click', () => {
  if (editing) cancelEditor();
  else openEditor();
});
for (const section of ['main', 'markers', 'prompts', 'limits', 'protection', 'profiles']) {
  $('#quick-tab-' + section).addEventListener('click', () => activateEditorSection(section));
}
function clearDiscard() {
  discardAction = null;
  $('#quick-discard').hidden = true;
}
function confirmDiscard(action) {
  if (busy || !editing) return;
  if (JSON.stringify(readEditorSettings()) === initialDraft) return action();
  discardAction = action;
  $('#quick-discard').hidden = false;
  $('#quick-discard-no').focus();
}
$('#quick-discard-no').addEventListener('click', clearDiscard);
$('#quick-discard-yes').addEventListener('click', () => {
  const action = discardAction;
  clearDiscard();
  action?.();
});
function cancelEditor() {
  confirmDiscard(() => {
    closeEditor();
    if (latest) render(latest);
    $('#edit-settings').focus();
  });
}
$('#quick-marker-list').addEventListener('change', updateMarkerWarning);
for (const [selector, checked] of [
  ['#quick-markers-all', true],
  ['#quick-markers-none', false],
]) {
  $(selector).addEventListener('click', () => {
    for (const input of $('#quick-marker-list').querySelectorAll('input[type="checkbox"]'))
      input.checked = checked;
    updateMarkerWarning();
  });
}
$('#quick-back').addEventListener('click', cancelEditor);
$('#quick-cancel').addEventListener('click', cancelEditor);
$('#quick-reset').addEventListener('click', () => {
  confirmDiscard(() => {
    const original = automationSettings(globalSettings, currentProfile()?.settings);
    fillEditor(original);
    $('#quick-source').textContent = 'Черновик исходных параметров';
  });
});
function readEditorSettings() {
  const smart = editorBase.automationMode === 'smart';
  rememberPrompt();
  return {
    ...editorBase,
    message: $('#quick-message').value,
    stopWord: $('#quick-stop').value,
    delay: Math.round($('#quick-delay').valueAsNumber * 1000),
    maxIterations: $('#quick-limit').valueAsNumber,
    maxRunMinutes: $('#quick-time').valueAsNumber,
    ...(smart
      ? {
          ...Object.fromEntries(
            Object.entries(SMART_TASK_MARKER_FIELDS).map(([id, key]) => [
              key,
              $('#quick-marker-' + id).value,
            ]),
          ),
          smartDisabledMarkers: Object.keys(SMART_TASK_MARKER_FIELDS).filter(
            (id) => !$('#quick-enabled-' + id).checked,
          ),
          ...promptDraft,
          smartStrategy: $('#quick-strategy').value,
          smartMissingStatus: $('#quick-missing').value,
          smartGuidance: $('#quick-guidance').value,
          smartRecoveryEnabled: $('#quick-recovery').checked,
          smartStartEnabled: $('#quick-startup').checked,
        }
      : {}),
  };
}
$('#quick-mode').addEventListener('change', () => {
  const draft = readEditorSettings();
  fillEditor({ ...draft, automationMode: $('#quick-mode').value });
});
function refreshPresets(selected = $('#quick-preset').value) {
  const select = $('#quick-preset');
  select.replaceChildren(
    new Option('Выберите профиль', ''),
    ...Object.keys(presets).map((name) => new Option(name, name)),
  );
  select.value = Object.hasOwn(presets, selected) ? selected : '';
  syncPresetActions();
}
function syncPresetActions() {
  const selected = $('#quick-preset').value;
  const valid = Object.hasOwn(presets, selected);
  $('#quick-preset-load').disabled = !valid;
  $('#quick-preset-rename').disabled = !valid;
  $('#quick-preset-delete').disabled = !valid;
  $('#quick-preset-delete').textContent = 'Удалить';
  $('#quick-rename').value = valid ? selected : '';
}
async function profileRequest(action, extra) {
  if (busy || !editing || latest?.mode !== 'stopped') return false;
  busy = true;
  requestVersion++;
  $('#quick-settings').inert = true;
  $('#quick-error').textContent = 'Сохранение…';
  try {
    if (!(await privacyPage.check())) return false;
    const result = await chrome.runtime.sendMessage({
      type: 'MANAGER',
      action,
      ...extra,
      privacyRevision: privacyPage.revision(),
    });
    if (!result?.ok) throw Error(result?.error || 'Не удалось сохранить параметры.');
    if (!(await privacyPage.check())) return false;
    const stored = await requestManagerData(privacyPage);
    profiles = stored.chatProfiles || {};
    presets = stored.savedProfiles || {};
    tempProfiles = (await chrome.storage.session.get('manager')).manager?.tempProfiles || {};
    $('#quick-error').textContent = '';
    return true;
  } catch (error) {
    $('#quick-error').textContent = error.message || 'Не удалось сохранить параметры.';
    return false;
  } finally {
    busy = false;
    $('#quick-settings').inert = false;
  }
}
$('#quick-preset').addEventListener('change', syncPresetActions);
$('#quick-preset-load').addEventListener('click', () => {
  const name = $('#quick-preset').value;
  if (!Object.hasOwn(presets, name)) return;
  confirmDiscard(() => {
    if (!Object.hasOwn(presets, name)) return;
    fillEditor(automationSettings(globalSettings, presets[name]));
    $('#quick-source').textContent = 'Черновик: ' + name;
  });
});
async function changePreset(operation) {
  const selected = $('#quick-preset').value;
  const create = operation === 'create';
  const remove = operation === 'delete';
  const name = (
    create ? $('#quick-preset-name').value : remove ? selected : $('#quick-rename').value
  ).trim();
  if (!name || (!create && !Object.hasOwn(presets, selected))) {
    showEditorError(
      'profiles',
      create ? '#quick-preset-name' : '#quick-rename',
      'Укажите название профиля.',
    );
    return;
  }
  if (remove && $('#quick-preset-delete').textContent === 'Удалить') {
    $('#quick-preset-delete').textContent = 'Подтвердить удаление';
    return;
  }
  const draft = readEditorSettings();
  if (create && !validateEditor(draft)) return;
  if (
    await profileRequest('PRESET', {
      name,
      remove,
      ...(create
        ? { settings: draft, createOnly: true }
        : remove
          ? {}
          : { previousName: selected }),
    })
  ) {
    refreshPresets(remove ? '' : name);
    $('#quick-preset-name').value = '';
    $('#quick-profile-notice').textContent = remove ? 'Профиль удалён.' : 'Профиль сохранён.';
    activateEditorSection('profiles');
  }
}
for (const [id, operation] of [
  ['save', 'create'],
  ['rename', 'rename'],
  ['delete', 'delete'],
]) {
  $('#quick-preset-' + id).addEventListener('click', () => changePreset(operation));
}
$('#quick-strategy').addEventListener('change', updatePolicyHelp);
$('#quick-missing').addEventListener('change', updatePolicyHelp);
$('#quick-prompt-select').addEventListener('change', () =>
  loadPrompt($('#quick-prompt-select').value),
);
$('#quick-prompt-reset').addEventListener('click', () => {
  $('#quick-prompt-text').value = DEFAULTS[promptKey];
  updatePromptPreview();
});
$('#quick-variable').addEventListener('change', () => {
  const select = $('#quick-variable');
  const field = $('#quick-prompt-text');
  const token = '{{' + select.value + '}}';
  if (
    select.value &&
    field.value.length - (field.selectionEnd - field.selectionStart) + token.length <=
      field.maxLength
  ) {
    field.setRangeText(token, field.selectionStart, field.selectionEnd, 'end');
    field.focus();
  }
  select.value = '';
  updatePromptPreview();
});
$('#quick-settings').addEventListener('input', () => {
  clearDiscard();
  resetUiFieldErrors($('#quick-settings'));
  $('#quick-error').textContent = '';
  updatePromptPreview();
});
function showEditorError(section, selector, message) {
  clearDiscard();
  activateEditorSection(section);
  const field = selector && $(selector);
  if (field && !field.closest('[hidden]')) {
    field.closest('details')?.setAttribute('open', '');
    showFieldError(field, message);
    $('#quick-error').textContent = 'Проверьте выделенное поле.';
    field.focus();
  } else $('#quick-error').textContent = message;
}
function validateEditor(next) {
  resetUiFieldErrors($('#quick-settings'));
  const error = validateSettings(next);
  $('#quick-error').textContent = '';
  if (!error) return true;
  let section = 'main';
  let selector = '#quick-message';
  if (/^Маркеры/.test(error)) {
    section = 'markers';
    selector = '#quick-marker-' + invalidSmartMarker(next);
  } else if (/шаблон|переменн/i.test(error)) {
    section = 'prompts';
    if (promptKey)
      loadPrompt(
        SMART_TASK_TEMPLATE_FIELDS.find((key) => error.endsWith(key)) || 'smartStartTemplate',
      );
    selector = '#quick-prompt-text';
  } else if (/^Дополнительные инструкции/.test(error)) {
    section = 'prompts';
    if (promptKey) loadPrompt('smartStartTemplate');
    selector = '#quick-guidance';
  } else if (/^(Задержка|Лимит отправок|Лимит времени)/.test(error)) {
    section = 'limits';
    selector = /^Задержка/.test(error)
      ? '#quick-delay'
      : /^Лимит отправок/.test(error)
        ? '#quick-limit'
        : '#quick-time';
  } else if (/^Стоп-слово/.test(error)) selector = '#quick-stop';
  else if (!/^Сообщение/.test(error)) selector = null;
  if ($('#quick-tab-' + section).hidden) {
    showEditorError('main', null, error);
    return false;
  }
  showEditorError(section, selector, error);
  return false;
}
$('#quick-settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || !editing || latest?.mode !== 'stopped') return;
  const next = readEditorSettings();
  clearDiscard();
  if (!validateEditor(next)) return;
  if ($('#quick-scope').value === 'chat') {
    if (
      !(await profileRequest('PROFILE', {
        id: tabId,
        route: currentRoute,
        name: currentProfile()?.name || '',
        settings: next,
      }))
    )
      return;
    runMode = null;
    runOverrides = {};
  } else {
    runMode = next.automationMode;
    runOverrides = next;
  }
  settings = resolveSettings();
  closeEditor();
  render(latest);
  $('#edit-settings').focus();
});
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (!privacyPage.active()) return;
  if (area === 'session' && changes.manager) {
    const next = changes.manager.newValue?.tempProfiles || {};
    const changed =
      profileKey?.startsWith('tab:') &&
      JSON.stringify(tempProfiles[profileKey]) !== JSON.stringify(next[profileKey]);
    tempProfiles = next;
    if (!changed) return;
  } else if (
    area === 'local' &&
    (changes.settingsChangeRevision ||
      changes.chatProfiles ||
      changes.smartAttempts ||
      changes.smartJournalRevision ||
      changes.savedProfiles ||
      changes.managerDataRevision)
  ) {
    if (changes.smartAttempts && privacyPage.revision() === 0)
      smartAttempts = changes.smartAttempts.newValue || {};
    if (changes.smartJournalRevision && privacyPage.revision() > 0) {
      await update();
      return;
    }
    if (changes.settingsChangeRevision) {
      try {
        globalSettings = (await requestGlobalSettings(privacyPage)).settings;
      } catch {
        initialized = false;
        fail('Не удалось обновить настройки. Откройте расширение снова.');
        return;
      }
    }
    if (changes.chatProfiles || changes.savedProfiles || changes.managerDataRevision) {
      try {
        const stored = await requestManagerData(privacyPage);
        profiles = stored.chatProfiles || {};
        presets = stored.savedProfiles || {};
        if (editing) refreshPresets();
      } catch {
        initialized = false;
        fail('Не удалось обновить профили. Откройте расширение снова.');
        return;
      }
    }
  } else return;
  if (!privacyPage.active()) return;
  settings = resolveSettings();
  applyTheme(globalSettings.theme || DEFAULTS.theme);
  if (latest) render(latest);
});
init().catch(() => fail('Не удалось прочитать настройки или открыть вкладку.'));
setInterval(update, 1500);
