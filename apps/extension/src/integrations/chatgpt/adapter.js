'use strict';
function createChatGptAdapter({ localThreads, getCreation }) {
  const S = {
    form: 'form[data-chatgpt-composer]',
    editor: '[data-composer-markdown][contenteditable="true"]',
    thread: '[data-chatgpt-conversation-selection-target]',
    map: '[data-map-composer-conversation]',
    turn: '[data-turn-key]',
    state: '[data-talvt-turn-state]',
    body: '[data-final-response] [data-response-body], [data-final-response][data-response-body]',
    send: 'button[type="submit"]',
    stop: '[data-testid="stop-button"], button[aria-label="Остановить"], button[aria-label="Stop"], button[aria-label="Stop generating"], button[aria-label="Остановить генерацию"]',
    modal:
      '[aria-modal="true"], [role="alertdialog"], dialog[open], [role="dialog"][data-state="open"]:not([aria-modal="false"])',
    notice: '[role="alert"], [role="status"], [aria-live="assertive"]',
    challenge:
      'iframe[title*="captcha" i], iframe[aria-label*="captcha" i], iframe[title*="human verification" i], iframe[title*="security challenge" i], input[type="password"]',
  };
  const interrupted = new Set([
    'cancelled',
    'canceled',
    'error',
    'failed',
    'interrupted',
    'blocked',
    'incomplete',
  ]);
  const serviceNotice =
    /rate limit|usage limit|message limit|too many requests|quota exceeded|captcha|verify (?:that )?you(?: are|'re) human|human verification|security check|sign in (?:again|to continue)|log in (?:again|to continue)|session expired|authentication required|проверка безопасности|подтвердите,? что вы человек|войдите (?:снова|в аккаунт|чтобы продолжить)|сессия истекла|try again|something went wrong|network error|error generating|confirm (?:this|the) action|лимит|попробуйте (?:снова|позже|ещё раз)|произошла ошибка|ошибка (?:сети|генерации)|подтвердите действие/i;
  const action =
    /^(?:allow(?: once| always)?|always allow|deny|approve|reject|confirm|retry|try again|разрешить(?: один раз| всегда)?|отклонить|подтвердить|повторить попытку)(?:[.!…])?$/i;
  const visible = (el) =>
    Boolean(
      el?.isConnected &&
      !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
      el.getClientRects().length &&
      getComputedStyle(el).visibility === 'visible',
    );
  const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  function lastVisible(root, selector) {
    const nodes = root.querySelectorAll(selector);
    for (let index = nodes.length - 1; index >= 0; index--) {
      if (visible(nodes[index])) return nodes[index];
    }
    return null;
  }
  function rememberLocal(route, id) {
    localThreads.delete(route);
    localThreads.set(route, id);
    while (localThreads.size > 16) localThreads.delete(localThreads.keys().next().value);
  }
  function path() {
    const pathname = location.pathname.replace(/\/+$/, '') || '/';
    const raw = pathname.match(/\/c\/([^/]+)$/)?.[1];
    let id = raw || null;
    try {
      if (raw) id = decodeURIComponent(raw);
    } catch {}
    return { path: pathname, id };
  }
  function allowed(p) {
    return p === '/' || /^\/c\/[^/]+$/.test(p) || /^\/g\/[^/]+(?:\/c\/[^/]+)?$/.test(p);
  }
  function context() {
    const r = path(),
      area = document.querySelector('[data-app-shell-active-page="true"]') || document;
    const forms = all(area, S.form),
      threads = all(area, S.thread);
    let id = r.id;
    if (
      r.id &&
      !threads.some((n) => n.getAttribute('data-chatgpt-conversation-selection-target') === id)
    ) {
      id = localThreads.get(r.path);
      if (!id && getCreation()?.path === r.path && Date.now() < getCreation().expires) {
        const local = threads
          .map((n) => n.getAttribute('data-chatgpt-conversation-selection-target'))
          .filter((v) => v?.startsWith('local-chatgpt:') && !getCreation().previous.has(v));
        if (
          local.length === 1 &&
          forms.some(
            (f) => f.closest(S.map)?.getAttribute('data-map-composer-conversation') === local[0],
          )
        ) {
          id = local[0];
          rememberLocal(r.path, id);
        }
      }
    } else if (r.id) {
      localThreads.delete(r.path);
    }
    const matchingThreads = id
      ? threads.filter((n) => n.getAttribute('data-chatgpt-conversation-selection-target') === id)
      : [];
    const matchingForms = id
      ? forms.filter((f) => f.closest(S.map)?.getAttribute('data-map-composer-conversation') === id)
      : forms.filter((f) => !f.closest(S.map));
    const thread = matchingThreads.length === 1 ? matchingThreads[0] : null,
      form = matchingForms.length === 1 ? matchingForms[0] : null;
    const editors = form ? all(form, S.editor) : [],
      turn = thread && lastVisible(thread, S.turn);
    const states = turn
      ? [turn, ...turn.querySelectorAll(S.state)]
          .map((n) => n.getAttribute('data-talvt-turn-state'))
          .filter(Boolean)
      : [];
    return {
      route: r,
      id,
      thread,
      form,
      editor: editors.length === 1 ? editors[0] : null,
      turn,
      key: turn?.getAttribute('data-turn-key') || null,
      state: states.length === 1 ? states[0] : null,
      busy: Boolean(form && all(form, S.stop).length),
    };
  }
  function readFinalResponse(turn) {
    return all(turn, S.body)
      .map((body) => body.innerText.trim())
      .filter(Boolean)
      .join('\n');
  }
  function readSmartTaskStatus(turn, response, settings) {
    const marker = parseSmartTaskStatus(response, settings);
    if (!marker) return smartTaskHasMarker(response, settings) ? null : 'NO_STATUS';
    const body = all(turn, S.body)
      .filter((node) => node.innerText.trim())
      .at(-1);
    if (!body) return null;
    const paragraph = body.matches('p') ? body : lastVisible(body, 'p');
    // innerText flattens Markdown. Accept only an unformatted standalone paragraph,
    // never a status from a code block, quote, list or table.
    if (
      !paragraph ||
      paragraph.innerText.trim() !== smartMarker(marker, settings) ||
      paragraph.children.length ||
      paragraph.closest('pre, code, blockquote, li, ul, ol, table, [role="listitem"]')
    )
      return null;
    if (settings?.smartDisabledMarkers?.includes(marker)) {
      return ['TASK_CONFIRMATION', 'TASK_NEEDS_INPUT', 'TASK_BLOCKED'].includes(marker)
        ? 'DISABLED_SAFETY'
        : 'NO_STATUS';
    }
    return marker;
  }
  function text(editor) {
    return (editor?.textContent || '').replace(/[\u200B\uFEFF]/g, '');
  }
  function draft(editor) {
    return Boolean(
      text(editor) ||
      editor?.querySelector('[contenteditable="false"], img, video, audio, [data-type="mention"]'),
    );
  }
  // Do not inspect challenge frames or interact with sign-in fields. Stop on visible signals.
  function challengeVisible() {
    return all(document, S.challenge).length > 0;
  }
  function blocked(ctx) {
    if (challengeVisible())
      return 'Обнаружена проверка безопасности или форма входа. Проверьте чат вручную.';
    if (all(document, S.modal).length)
      return 'Открыто окно, требующее внимания. Закройте его и запустите снова.';
    if (
      all(document, S.notice).some(
        (n) =>
          serviceNotice.test(n.innerText) ||
          (n.innerText.trim() && n.matches('[role="alert"], [aria-live="assertive"]')),
      )
    )
      return 'Обнаружена ошибка, ограничение сервиса или запрос подтверждения. Проверьте чат.';
    if (
      ctx.turn &&
      all(ctx.turn, 'button, input, select, textarea, [role="button"]').some(
        (n) =>
          n.matches('input, select, textarea, button[type="submit"]') ||
          action.test((n.getAttribute('aria-label') || n.innerText || '').trim()),
      )
    )
      return 'Ответ требует действия пользователя или повторной попытки. Проверьте чат.';
    return null;
  }
  // A retry is only eligible in the failed current turn, not in an arbitrary toast
  // or in the assistant's rendered response. Unknown service notices fail closed.
  function retryControl(ctx) {
    if (
      !ctx.turn ||
      ctx.busy ||
      !['error', 'failed'].includes(ctx.state) ||
      readFinalResponse(ctx.turn) ||
      challengeVisible() ||
      all(document, S.modal).length
    )
      return null;
    const notices = all(document, S.notice).filter((node) => node.innerText.trim());
    const transient =
      /^(?:network error|ошибка сети)[.!]?(?:\s+(?:please try again|попробуйте снова)[.!]?)?$/i;
    // A generic failure or an unclassified notice is not evidence of a transient network error.
    if (!notices.length || notices.some((node) => !transient.test(node.innerText.trim())))
      return null;
    const controls = all(ctx.turn, 'button, input, select, textarea, [role="button"]').filter(
      (node) =>
        node.matches('input, select, textarea, button[type="submit"]') ||
        action.test((node.getAttribute('aria-label') || node.innerText || '').trim()),
    );
    if (controls.length !== 1) return null;
    const button = controls[0];
    const label = (button.getAttribute('aria-label') || button.innerText || '').trim();
    return button.matches('button:enabled') &&
      !button.closest('[aria-disabled="true"], [data-response-body]') &&
      /^(?:retry|try again|повторить попытку)[.!…]?$/i.test(label)
      ? button
      : null;
  }
  function checks(ctx = context()) {
    const problem = blocked(ctx),
      hasDraft = Boolean(ctx.editor && draft(ctx.editor)),
      hasFinal = Boolean(ctx.turn && lastVisible(ctx.turn, S.body)),
      supported = location.hostname === 'chatgpt.com' && allowed(ctx.route.path);
    return [
      {
        label: 'Страница ChatGPT',
        state: supported ? 'ok' : 'bad',
        detail: supported
          ? 'Поддерживаемый адрес'
          : 'Откройте обычный чат или чат проекта на chatgpt.com.',
      },
      {
        label: 'Текущий диалог',
        state: !supported ? 'bad' : ctx.route.id ? (ctx.thread ? 'ok' : 'bad') : 'wait',
        detail: ctx.route.id
          ? ctx.thread
            ? 'Диалог определён'
            : 'Не удалось однозначно определить диалог. Дождитесь загрузки.'
          : 'Новый чат: ожидается первое сообщение.',
      },
      {
        label: 'Поле ввода',
        state: !ctx.editor || hasDraft ? 'bad' : 'ok',
        detail: !ctx.editor
          ? 'Поле не найдено или недоступно. Дождитесь загрузки.'
          : hasDraft
            ? 'В поле есть черновик или вложение. Сохраните или отправьте его самостоятельно.'
            : 'Пустое поле найдено.',
      },
      {
        label: 'Состояние генерации',
        state: ctx.state || ctx.busy ? 'ok' : 'wait',
        detail: ctx.state
          ? `Обнаружено состояние: ${ctx.state}.`
          : ctx.busy
            ? 'Обнаружена кнопка остановки.'
            : 'Пока не подтверждено; проверится во время ответа.',
      },
      {
        label: 'Финальный ответ',
        state: hasFinal ? 'ok' : 'wait',
        detail: hasFinal ? 'Область ответа найдена.' : 'Пока не обнаружен завершённый ответ.',
      },
      {
        label: 'Ошибки и подтверждения',
        state: problem ? 'bad' : 'ok',
        detail: problem || 'Видимых блокировок не обнаружено.',
      },
    ];
  }
  return {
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
  };
}
