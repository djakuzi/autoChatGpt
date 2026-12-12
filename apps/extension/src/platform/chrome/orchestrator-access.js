'use strict';

// Worker-only service. Never expose raw storage, transactions or arbitrary methods.
function createOrchestratorAccess({ admission, openStore, advanceMigration }) {
  const text = (value, limit) =>
    typeof value === 'string' && value.length > 0 && value.length <= limit;
  const id = (value) => text(value, 100);
  const step = (value) => Number.isSafeInteger(value) && value >= 1 && value <= 1001;
  const version = (value) => Number.isSafeInteger(value) && value >= 0;
  const token = (value) => text(value, 100);
  const boolean = (value) => typeof value === 'boolean';
  const project = (value) =>
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.confirmedMembership === true &&
    JSON.stringify(value).length <= 512000;
  const optional = (validate) => (value) => value === undefined || validate(value);
  const nullable = (validate) => (value) => value === null || validate(value);
  const operations = Object.freeze({
    migrationAdvance: [],
    projects: [],
    tasks: [id],
    task: [id],
    saveProject: [project, optional(nullable(version))],
    enqueue: [id, id, (value) => text(value, 16000)],
    startNext: [id, optional(boolean)],
    checkPreflight: [id, step],
    claimAutoTurn: [id, step, token],
    finishAutoTurn: [id, token],
    accept: [id, (value) => text(value, 200000), optional(nullable(token))],
    verify: [id, step, (value) => text(value, 2000)],
    verifyGitHub: [id, step],
    recover: [
      id,
      step,
      (value) => ['resume', 'rotate', 'reject_release'].includes(value),
      (value) => text(value, 2000),
    ],
    replaceSession: [id, step, (value) => text(value, 2000), (value) => value === true],
    cancel: [id, (value) => value === 0 || step(value), (value) => text(value, 64)],
    removeTask: [id],
    removeProject: [id, version],
  });
  const pending = new Set();
  let stopped = false;

  async function check(revision) {
    if (
      stopped ||
      !Number.isSafeInteger(revision) ||
      revision <= 0 ||
      !(await admission.authorize(revision)) ||
      stopped
    )
      throw Error('Orchestrator access not authorized');
  }

  async function execute(revision, operation, args) {
    if (!Object.hasOwn(operations, operation)) throw Error('Unknown Orchestrator operation');
    const validators = operations[operation];
    if (
      !Array.isArray(args) ||
      args.length > validators.length ||
      !validators.every((validate, index) => validate(args[index]))
    )
      throw Error('Invalid Orchestrator arguments');
    if (stopped || pending.size >= 8) throw Error('Orchestrator unavailable');
    const controller = new AbortController();
    pending.add(controller);
    let store;
    try {
      await check(revision);
      if (operation === 'migrationAdvance') {
        if (typeof advanceMigration !== 'function')
          throw Error('Orchestrator migration unavailable');
        const status = await advanceMigration(revision, controller.signal);
        await check(revision);
        if (
          !['copying', 'verifying', 'cleaning', 'ready'].includes(status?.phase) ||
          status.ready !== (status.phase === 'ready')
        )
          throw Error('Invalid Orchestrator migration status');
        return { phase: status.phase, ready: status.ready };
      }
      store = await openStore(revision, controller.signal);
      await check(revision);
      const result = await store[operation](...args);
      await check(revision);
      return result;
    } catch (error) {
      await check(revision);
      throw error;
    } finally {
      try {
        store?.close();
      } finally {
        pending.delete(controller);
      }
    }
  }

  return Object.freeze({
    execute,
    // Stop admission immediately. Pending external work must settle before reset.
    stop() {
      stopped = true;
      for (const controller of pending) controller.abort();
      return pending.size === 0;
    },
    reset() {
      if (!stopped || pending.size) return false;
      stopped = false;
      return true;
    },
  });
}

function registerOrchestratorMessages(runtime, access) {
  const page = runtime.getURL('orchestrator.html');
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'ORCHESTRATOR_DATA') return;
    if (
      sender.id !== runtime.id ||
      (sender.url || '').split('#')[0] !== page ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    )
      return;
    Promise.resolve()
      .then(() => access.execute(message.privacyRevision, message.operation, message.args))
      .then(
        (result) => respond({ ok: true, result: result ?? null }),
        (error) => {
          if (message.operation === 'migrationAdvance') {
            let code = 'migration_failed';
            if (error?.name === 'QuotaExceededError') code = 'migration_quota';
            else if (error?.message === 'Vault encryption budget exhausted')
              code = 'migration_budget';
            else if (
              [
                'Close legacy Orchestrator tabs before migration',
                'Vault data database blocked',
              ].includes(error?.message)
            )
              code = 'migration_blocked';
            respond({ ok: false, reason: 'Orchestrator migration failed', code });
            return;
          }
          respond({ ok: false, reason: String(error?.message || error).slice(0, 1000) });
        },
      );
    return true;
  });
}
