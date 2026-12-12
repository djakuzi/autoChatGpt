'use strict';

// Only fixed messages may reach the migration panel, never raw storage/transport details.
function orchestratorMigrationFailure(code) {
  switch (code) {
    case 'migration_quota':
      return {
        message:
          'Недостаточно места для переноса. Освободите место на диске и повторите попытку. Не удаляйте данные расширения.',
        retry: true,
      };
    case 'migration_budget':
      return {
        message:
          'Исчерпан ресурс шифрования хранилища. Повтор не устранит ошибку. Не удаляйте расширение или его данные; обратитесь к разработчику.',
        retry: false,
      };
    case 'migration_blocked':
      return {
        message: 'Хранилище занято. Закройте другие вкладки Orchestrator и повторите попытку.',
        retry: true,
      };
    default:
      return {
        message: 'Не удалось подготовить хранилище. Повторите попытку.',
        retry: true,
      };
  }
}

// UI-only driver. Each RPC advances one durable unit; never replay a failed request automatically.
function createOrchestratorMigrationRunner({
  privacyPage,
  revision,
  advance,
  report,
  yieldTurn = () => new Promise((resolve) => setTimeout(resolve, 25)),
}) {
  let stopped = false;
  let pending;
  async function active() {
    return (
      !stopped && (await privacyPage.check()) && !stopped && privacyPage.revision() === revision
    );
  }
  async function drive() {
    if (!Number.isSafeInteger(revision) || revision <= 0)
      throw Error('Некорректная ревизия согласия.');
    while (await active()) {
      let status;
      try {
        status = await advance();
      } catch (error) {
        if (!(await active())) return false;
        const code = ['migration_quota', 'migration_budget', 'migration_blocked'].includes(
          error?.code,
        )
          ? error.code
          : 'migration_failed';
        throw Object.assign(Error('Не удалось продолжить перенос. Повторите попытку.'), { code });
      }
      if (!(await active())) return false;
      if (
        !['copying', 'verifying', 'cleaning', 'ready'].includes(status?.phase) ||
        status.ready !== (status.phase === 'ready')
      )
        throw Error('Получен некорректный статус переноса.');
      report(status.phase);
      if (stopped) return false;
      if (status.ready) return true;
      await yieldTurn();
    }
    return false;
  }
  return Object.freeze({
    run() {
      if (!pending)
        pending = drive().finally(() => {
          pending = undefined;
        });
      return pending;
    },
    stop() {
      stopped = true;
    },
  });
}
