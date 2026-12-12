'use strict';

function observeChatGptPage({
  selectors,
  draft,
  refresh,
  click,
  edit,
  manualSubmit,
  formSubmit,
  pageHide,
}) {
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  document.addEventListener('click', click, options);
  document.addEventListener('beforeinput', edit, options);
  document.addEventListener('compositionstart', edit, options);
  document.addEventListener(
    'keydown',
    (e) => {
      if (
        e.isTrusted &&
        e.key === 'Enter' &&
        !e.isComposing &&
        !e.shiftKey &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        e.target.closest?.(selectors.editor) &&
        draft(e.target.closest(selectors.editor))
      )
        manualSubmit(e.target.closest(selectors.form));
    },
    options,
  );
  document.addEventListener(
    'submit',
    (e) => {
      if (e.isTrusted) formSubmit(e.target);
    },
    options,
  );
  window.addEventListener('online', refresh, options);
  window.addEventListener('offline', refresh, options);
  window.addEventListener('popstate', refresh, options);
  window.navigation?.addEventListener('currententrychange', refresh, options);
  window.addEventListener('pagehide', pageHide, options);
  // Leading and trailing checks: never debounce indefinitely during streaming.
  let timer = null;
  let dirty = false;
  function flush() {
    timer = null;
    if (!dirty || abort.signal.aborted) return;
    dirty = false;
    timer = setTimeout(flush, 80);
    refresh();
  }
  const immediateAttributes = new Set([
    'data-talvt-turn-state',
    'data-turn-key',
    'data-chatgpt-conversation-selection-target',
    'data-map-composer-conversation',
  ]);
  const observer = new MutationObserver((records) => {
    if (abort.signal.aborted) return;
    dirty = true;
    // State and identity changes must not wait behind streaming text mutations.
    if (records?.some((record) => immediateAttributes.has(record.attributeName))) {
      clearTimeout(timer);
      timer = null;
    }
    if (timer === null) flush();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      'data-talvt-turn-state',
      'data-turn-key',
      'data-final-response',
      'data-response-body',
      'data-chatgpt-conversation-selection-target',
      'data-map-composer-conversation',
      'data-app-shell-active-page',
      'data-state',
      'aria-modal',
      'aria-live',
      'aria-disabled',
      'aria-hidden',
      'aria-label',
      'title',
      'role',
      'disabled',
      'type',
      'hidden',
      'inert',
      'open',
      'contenteditable',
    ],
  });
  return () => {
    observer.disconnect();
    abort.abort();
    clearTimeout(timer);
    timer = null;
    dirty = false;
  };
}
