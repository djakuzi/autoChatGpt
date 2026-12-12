'use strict';

// Bind an existing document to one admitted revision. Never silently adopt a later
// consent decision or resume work in a document that already lost admission.
function createPrivacyClient(runtime, onHalt) {
  let revision = null;
  let halted = false;

  function halt() {
    if (halted) return;
    halted = true;
    onHalt();
  }

  async function check() {
    if (halted) return false;
    try {
      const result = await runtime.sendMessage({
        type: 'PRIVACY_ADMISSION',
        ...(revision === null ? {} : { expectedRevision: revision }),
      });
      if (
        !halted &&
        result?.ok === true &&
        Number.isSafeInteger(result.revision) &&
        result.revision >= 0 &&
        (revision === null || revision === result.revision)
      ) {
        revision = result.revision;
        return true;
      }
    } catch {}
    halt();
    return false;
  }

  return Object.freeze({ check, halt, revision: () => (halted ? null : revision) });
}
