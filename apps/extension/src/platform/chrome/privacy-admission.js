'use strict';

// Read the persistent state for each admission. Never cache an accepted policy in the worker.
// Revision zero is reserved for the existing unpublished draft's regression mode.
function createPrivacyAdmission(lifecycle, { draftPreview = false } = {}) {
  async function capture() {
    try {
      const state = await lifecycle.get();
      if (state.stopPending !== false) return null;
      if (
        draftPreview === true &&
        state.active === false &&
        state.status === 'required' &&
        state.revision === 0
      )
        return 0;
      if (
        state.active !== true ||
        state.status !== 'accepted' ||
        !Number.isSafeInteger(state.revision) ||
        state.revision <= 0
      )
        return null;
      return (await lifecycle.authorize(state.revision)) === true ? state.revision : null;
    } catch {
      return null;
    }
  }

  return Object.freeze({
    capture,
    async authorize(expectedRevision) {
      const revision = await capture();
      return revision !== null && (expectedRevision === undefined || revision === expectedRevision);
    },
  });
}

// Read-only admission protocol. Only own top-level extension pages and ChatGPT
// content scripts may request a revision; callers cannot select the policy or bypass it.
function registerPrivacyAdmissionMessages(runtime, admission) {
  const pages = ['popup.html', 'options.html', 'dashboard.html', 'orchestrator.html'].map((name) =>
    runtime.getURL(name),
  );
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'PRIVACY_ADMISSION') return;
    if (
      sender.id !== runtime.id ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    )
      return;
    const url = sender.url || '';
    const page = pages.includes(url.split('#')[0]);
    let chat = false;
    try {
      chat =
        sender.frameId === 0 &&
        Number.isInteger(sender.tab?.id) &&
        new URL(url).origin === 'https://chatgpt.com';
    } catch {}
    if (!page && !chat) return;
    const expected = message.expectedRevision;
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
      respond({ ok: false });
      return;
    }
    Promise.resolve()
      .then(() => admission.capture())
      .then(
        (revision) =>
          respond(
            Number.isSafeInteger(revision) &&
              revision >= 0 &&
              (expected === undefined || expected === revision)
              ? { ok: true, revision }
              : { ok: false },
          ),
        () => respond({ ok: false }),
      );
    return true;
  });
}
