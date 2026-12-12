'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const accept = $('privacy-accept');
  const decline = $('privacy-decline');
  const revoke = $('privacy-revoke');
  const refresh = $('privacy-refresh');
  const recover = $('privacy-recover');
  const recoveryNote = $('privacy-recovery-note');
  const status = $('privacy-status');
  const error = $('privacy-error');
  const draft = $('privacy-draft');
  const link = $('privacy-policy');
  let state = null;
  let busy = false;
  let pending = false;
  const labels = {
    required: 'Необходимо согласие',
    declined: 'Вы отказались от обработки данных',
    revoked: 'Согласие отозвано',
    accepted: 'Согласие сохранено',
    invalid: 'Не удалось подтвердить сохранённое согласие',
  };

  function render() {
    const accepted = state?.status === 'accepted' && state.active;
    const valid = state && Number.isSafeInteger(state.revision) && state.revision >= 0;
    const stopping = state?.stopPending === true;
    const available = valid && state.active && !stopping && Object.hasOwn(labels, state.status);
    accept.hidden = decline.hidden = Boolean(accepted);
    revoke.hidden = !accepted;
    accept.disabled = busy || !available || accepted;
    decline.disabled = busy || !available || state.status === 'declined';
    revoke.disabled = busy || !available || !accepted;
    refresh.disabled = busy;
    recover.hidden = !stopping;
    recover.disabled = busy || !stopping || !valid;
    recoveryNote.hidden = !stopping;
    draft.hidden = state?.active !== false;
    link.hidden = true;
    link.removeAttribute('href');
    if (available && typeof state.policyUrl === 'string') {
      try {
        const url = new URL(state.policyUrl);
        if (url.protocol === 'https:') {
          link.href = url.href;
          link.hidden = false;
        }
      } catch {
        // Do not enable acceptance without a usable policy link.
      }
    }
    if (link.hidden) accept.disabled = true;
    status.textContent = !state
      ? 'Состояние не подтверждено'
      : stopping
        ? 'Остановка обработки данных не подтверждена'
        : !state.active
          ? 'Политика ещё не вступила в силу'
          : labels[state.status] || 'Состояние не подтверждено';
  }

  async function request(action, decision) {
    if (busy) {
      if (action === 'get') pending = true;
      return;
    }
    busy = true;
    error.hidden = true;
    refresh.hidden = true;
    render();
    try {
      const message = { type: 'PRIVACY_CONSENT', action };
      if (action === 'decide' || action === 'recover') {
        if (action === 'decide') message.decision = decision;
        message.version = state.policyVersion;
        message.expectedRevision = state.revision;
      }
      const response = await chrome.runtime.sendMessage(message);
      if (!response?.ok || !response.state) throw Error('Privacy request failed');
      state = response.state;
    } catch {
      state = null;
      // The decision may have persisted even though stopping failed.
      try {
        const latest = await chrome.runtime.sendMessage({ type: 'PRIVACY_CONSENT', action: 'get' });
        if (latest?.ok) state = latest.state;
      } catch {}
      error.textContent = 'Не удалось подтвердить операцию. Проверьте состояние и повторите.';
      error.hidden = false;
      refresh.hidden = false;
    } finally {
      busy = false;
      render();
      if (pending) {
        pending = false;
        await request('get');
      }
    }
  }

  accept.addEventListener('click', () => request('decide', 'accepted'));
  decline.addEventListener('click', () => request('decide', 'declined'));
  revoke.addEventListener('click', () => request('decide', 'revoked'));
  refresh.addEventListener('click', () => request('get'));
  recover.addEventListener('click', () => request('recover'));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.privacyConsent || changes.privacyStopPending)) request('get');
  });
  request('get');
})();
