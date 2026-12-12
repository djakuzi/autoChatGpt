'use strict';

// CSS handles system changes without a listener or a background task.
function applyTheme(value) {
  document.documentElement.dataset.theme = ['light', 'dark', 'system'].includes(value)
    ? value
    : 'system';
}

const uiNotices = new WeakMap();
const uiNoticeHistory = [];
let unseenNotices = 0;
const noticeCenter = document.querySelector?.('[data-notice-center]');

function renderNoticeCenter() {
  if (!noticeCenter) return;
  const count = noticeCenter.querySelector('.notice-count');
  count.hidden = !unseenNotices;
  count.textContent = String(unseenNotices);
  noticeCenter.setAttribute(
    'aria-label',
    unseenNotices ? 'Уведомления: новых ' + unseenNotices : 'Уведомления',
  );
}

function clearUiNoticeHistory() {
  uiNoticeHistory.length = 0;
  unseenNotices = 0;
  renderNoticeCenter();
}

function recordUiNotice(text, tone, context) {
  if (!noticeCenter || !text || tone === 'info') return;
  const time = Date.now();
  const previous = uiNoticeHistory[0];
  if (
    previous?.text === text &&
    previous.tone === tone &&
    previous.context === context &&
    time - previous.time < 2000
  )
    return;
  uiNoticeHistory.unshift({ text, tone, context, time });
  if (uiNoticeHistory.length > 30) uiNoticeHistory.pop();
  unseenNotices = Math.min(30, unseenNotices + 1);
  renderNoticeCenter();
}

if (noticeCenter) {
  noticeCenter.addEventListener('click', () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'manager-dialog notice-history';
    dialog.setAttribute('aria-labelledby', 'notice-history-title');
    const heading = document.createElement('h2');
    heading.id = 'notice-history-title';
    heading.textContent = 'Уведомления';
    const intro = document.createElement('p');
    intro.textContent = 'Последние сообщения этой страницы.';
    const list = document.createElement('ol');
    list.className = 'notice-history-list';
    for (const entry of uiNoticeHistory) {
      const row = document.createElement('li');
      row.dataset.tone = entry.tone;
      const title = document.createElement('strong');
      const labels = { error: 'Ошибка', warning: 'Внимание', success: 'Готово' };
      title.textContent = [labels[entry.tone], entry.context].filter(Boolean).join(' · ');
      const detail = document.createElement('p');
      detail.textContent = entry.text;
      const time = document.createElement('time');
      time.dateTime = new Date(entry.time).toISOString();
      time.textContent = new Date(entry.time).toLocaleTimeString('ru-RU');
      row.append(title, time, detail);
      list.append(row);
    }
    const empty = document.createElement('p');
    empty.textContent = 'Пока нет уведомлений.';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'button button-secondary';
    close.textContent = 'Закрыть';
    close.addEventListener('click', () => dialog.close());
    dialog.append(heading, intro, uiNoticeHistory.length ? list : empty, close);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    unseenNotices = 0;
    renderNoticeCenter();
    dialog.showModal();
  });
}

const nativeFieldErrors = new WeakMap();
const validatingForms = new WeakSet();
let fieldErrorSequence = 0;

function uiFieldError(control) {
  const { validity } = control;
  const label = control.labels?.[0];
  const fieldLabel =
    label?.querySelector(':scope > span:not(.field-error)')?.textContent ||
    label?.textContent ||
    control.getAttribute('aria-label') ||
    'Поле';
  const role = control.closest('[data-agent-id]')?.querySelector('.agent-name')?.textContent;
  let message = 'Проверьте значение.';
  if (validity.valueMissing) {
    message = control.type === 'checkbox' ? 'Подтвердите условие.' : 'Заполните поле.';
  } else if (validity.typeMismatch && control.type === 'url') {
    message = 'Укажите корректный URL.';
  } else if (validity.badInput) {
    message = 'Введите число.';
  } else if (validity.rangeUnderflow || validity.rangeOverflow) {
    message = 'Допустимый диапазон: ' + control.min + '–' + control.max + '.';
  } else if (validity.stepMismatch) {
    message = 'Укажите значение с допустимым шагом.';
  } else if (validity.tooLong) {
    message = 'Не более ' + control.maxLength + ' символов.';
  } else if (validity.tooShort) {
    message = 'Не менее ' + control.minLength + ' символов.';
  }
  return {
    message,
    summary: [role, fieldLabel.trim().replace(/\s+/g, ' '), message].filter(Boolean).join(' · '),
  };
}

function showFieldError(control, message) {
  const container = control.closest('.field, .check, .quick-marker');
  if (!container) return;
  let error = nativeFieldErrors.get(control);
  if (!error) {
    error = document.createElement('span');
    error.className = 'field-error';
    error.id = 'native-field-error-' + ++fieldErrorSequence;
    if (container.classList.contains('check')) container.after(error);
    else container.append(error);
    nativeFieldErrors.set(control, error);
  }
  error.textContent = message;
  control.setAttribute('aria-invalid', 'true');
  const description = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/));
  description.add(error.id);
  control.setAttribute('aria-describedby', [...description].filter(Boolean).join(' '));
}

// Present the first native validation error without altering validity or submission.
document.addEventListener?.(
  'invalid',
  (event) => {
    const control = event.target;
    const form = control.form;
    if (!form || form.noValidate || validatingForms.has(form)) return;
    validatingForms.add(form);
    setTimeout(() => validatingForms.delete(form), 0);
    const details = control.closest('details');
    if (details) details.open = true;
    showFieldError(control, uiFieldError(control).message);
  },
  true,
);

function removeNativeFieldError(control) {
  const error = nativeFieldErrors.get(control);
  if (!error) return;
  const description = (control.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== error.id);
  if (description.length) control.setAttribute('aria-describedby', description.join(' '));
  else control.removeAttribute('aria-describedby');
  control.removeAttribute('aria-invalid');
  error.remove();
  nativeFieldErrors.delete(control);
}

function resetUiFieldErrors(scope) {
  for (const control of scope.querySelectorAll('[aria-invalid]')) removeNativeFieldError(control);
}

function clearNativeFieldError(event) {
  const control = event.target;
  if (control.validity?.valid) removeNativeFieldError(control);
}
document.addEventListener?.('input', clearNativeFieldError);
document.addEventListener?.('change', clearNativeFieldError);

// Present existing UI messages without changing task state or retaining conversation content.
function showUiNotice(message, text, tone = 'info', context = '', placement = 'floating') {
  let state = uiNotices.get(message);
  if (!state) {
    const box = document.createElement('div');
    box.className = 'ui-notice';
    box.dataset.placement = placement;
    const title = document.createElement('span');
    title.className = 'ui-notice-title';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ui-notice-close';
    close.setAttribute('aria-label', 'Закрыть уведомление');
    message.before(box);
    message.classList.add('ui-notice-message');
    box.append(title, close, message);
    state = { box, title, timer: null };
    close.addEventListener('click', () => {
      clearTimeout(state.timer);
      box.hidden = true;
    });
    uiNotices.set(message, state);
  }
  clearTimeout(state.timer);
  state.box.dataset.tone = tone;
  const labels = { error: 'Ошибка', warning: 'Внимание', success: 'Готово', info: 'Информация' };
  state.title.textContent = [labels[tone], context].filter(Boolean).join(' · ');
  message.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  message.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  state.box.hidden = !text;
  message.textContent = text;
  recordUiNotice(text, tone, context);
  if (tone === 'success') state.timer = setTimeout(() => (state.box.hidden = true), 6000);
}
