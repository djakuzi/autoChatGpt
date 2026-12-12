'use strict';

// UI-only boundary. It never grants storage permissions and never resumes an old document.
function createPrivacyPage(onHalt = () => {}) {
  const root = document.documentElement;
  let admitted = false;
  let halted = false;
  document.body.inert = true;
  root.dataset.privacyAccess = 'checking';
  const client = createPrivacyClient(chrome.runtime, () => {
    halted = true;
    admitted = false;
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    root.dataset.privacyAccess = 'blocked';
    const panel = document.createElement('section');
    panel.className = 'privacy-block';
    panel.setAttribute('role', 'status');
    const heading = document.createElement('h1');
    heading.textContent = 'Обработка данных недоступна';
    const detail = document.createElement('p');
    detail.textContent =
      'Проверьте согласие в разделе конфиденциальности. После изменения согласия откройте страницу заново.';
    const link = document.createElement('a');
    link.className = 'button button-primary';
    link.href = chrome.runtime.getURL('privacy.html');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Конфиденциальность';
    panel.append(heading, detail, link);
    document.body.append(panel);
    document.body.inert = false;
    link.focus();
    onHalt();
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (
      area === 'local' &&
      (Object.hasOwn(changes, 'privacyConsent') || Object.hasOwn(changes, 'privacyStopPending'))
    )
      client.halt();
  });

  async function check() {
    if (halted || !(await client.check()) || halted) return false;
    admitted = true;
    document.body.inert = false;
    root.dataset.privacyAccess = 'allowed';
    return true;
  }

  return Object.freeze({ check, active: () => admitted && !halted, revision: client.revision });
}

async function requestGlobalSettings(page, action = 'get', extra = {}) {
  if (!(await page.check())) throw Error('Обработка данных недоступна.');
  const result = await chrome.runtime.sendMessage({
    type: 'GLOBAL_SETTINGS',
    action,
    ...extra,
    privacyRevision: page.revision(),
  });
  if (
    !page.active() ||
    result?.ok !== true ||
    !Number.isSafeInteger(result.revision) ||
    result.revision < 0 ||
    !result.settings ||
    typeof result.settings !== 'object'
  )
    throw Error('Не удалось получить или сохранить настройки. Откройте страницу заново.');
  return result;
}

async function requestManagerData(page) {
  if (!(await page.check())) throw Error('Обработка данных недоступна.');
  const result = await chrome.runtime.sendMessage({
    type: 'MANAGER_DATA',
    action: 'get',
    privacyRevision: page.revision(),
  });
  if (!page.active() || result?.ok !== true || !result.data)
    throw Error('Не удалось получить данные менеджера.');
  return result.data;
}
