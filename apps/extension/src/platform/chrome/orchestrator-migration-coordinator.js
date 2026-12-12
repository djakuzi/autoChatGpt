'use strict';

// Staged worker-only coordinator. One advance performs one durable unit of v3 work.
// All migration entrypoints must use this coordinator before exposing business records.
function createOrchestratorMigrationCoordinator({
  admission,
  lifecycle,
  legacy,
  source,
  vault,
  lockApi,
  checkpoint,
  legacyMigration,
}) {
  const marker = 'orchestratorVaultState';
  const ns = 'orchestrator-migration-v3';
  const control = 'orchestrator-control';
  const kinds = ['projects', 'tasks', 'summaries'];
  const status = (phase, ready = false) => ({ phase, ready });
  const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 100;

  return Object.freeze({
    async advance(revision) {
      const check = async () => {
        if (
          !Number.isSafeInteger(revision) ||
          revision <= 0 ||
          !(await admission.authorize(revision))
        )
          throw Error('Orchestrator migration not authorized');
      };
      return lockApi.request('auto-continue-orchestrator-migration-coordinator', async () => {
        await check();
        const flags = await legacy.get([
          marker,
          'settingsVaultState',
          'managerVaultState',
          'smartJournalVaultState',
        ]);
        const state = flags[marker];
        if (![undefined, 'copying', 'committing', 'ready', 'v3-initializing', 'v3'].includes(state))
          throw Error('Invalid Orchestrator migration marker');
        const storage = vault(() => lifecycle.authorize(revision));
        await storage.initialize({
          allowCreate:
            state === undefined &&
            flags.settingsVaultState === undefined &&
            flags.managerVaultState === undefined &&
            flags.smartJournalVaultState === undefined,
        });
        if (state === 'ready') {
          const root = await storage.get(control, 'root');
          if (
            root?.version !== 1 ||
            !Number.isSafeInteger(root.generation) ||
            root.generation < 0 ||
            !Array.isArray(root.projectIds) ||
            root.projectIds.length > 50 ||
            !root.projectIds.every(validId) ||
            new Set(root.projectIds).size !== root.projectIds.length
          )
            throw Error('Protected Orchestrator root missing or invalid');
          await check();
          return status('ready', true);
        }
        const manifest = await storage.get(control, 'migration');
        const copied = await storage.get(ns, 'checkpoint');
        const completed = await storage.get(ns, 'completed');
        if (state === 'copying' || state === 'committing' || manifest !== undefined) {
          if (
            ![undefined, 'copying', 'committing'].includes(state) ||
            copied !== undefined ||
            completed !== undefined ||
            manifest?.version !== 2
          )
            throw Error('Conflicting Orchestrator migration protocols');
          // Existing v2 migrations retain their original compatibility path.
          await legacyMigration.migrate(revision);
          await check();
          if ((await legacy.get([marker]))[marker] !== 'ready')
            throw Error('Legacy Orchestrator migration incomplete');
          return status('ready', true);
        }
        if (state === undefined || state === 'v3-initializing') {
          if (
            completed !== undefined ||
            (state === undefined && copied !== undefined) ||
            (await storage.get(control, 'root')) !== undefined
          )
            throw Error('Conflicting Orchestrator migration initialization');
          if (state === undefined) {
            // Opening the source installs the legacy-writer fence before selecting v3.
            await source(revision).page('projects', null, 1);
            await check();
            await legacy.set({ [marker]: 'v3-initializing' });
          }
          if (copied === undefined) await checkpoint.begin(revision);
          else {
            const position = await checkpoint.load(revision);
            if (position.generation !== 0)
              throw Error('Unexpected Orchestrator initialization progress');
          }
          await check();
          await legacy.set({ [marker]: 'v3' });
          await check();
          return status('copying');
        }
        if (completed !== undefined) {
          await checkpoint.finalize(revision);
        } else {
          const position = await checkpoint.load(revision);
          if (position.phase < 3) {
            const kind = kinds[position.phase];
            const page = await source(revision).page(kind, position.after);
            await checkpoint.append(revision, position, { ...page, kind, after: position.after });
            await check();
            return status('copying');
          }
          const verified = await checkpoint.loadVerification(revision);
          if (verified.position.phase < 3) {
            await checkpoint.verifyNext(revision, verified);
            await check();
            return status('verifying');
          }
          const cleanup = await checkpoint.loadCleanup(revision);
          if (cleanup.phase < 3) {
            await checkpoint.cleanupNext(revision, cleanup);
            await check();
            return status('cleaning');
          }
          await checkpoint.finalize(revision);
        }
        await check();
        await legacy.set({ [marker]: 'ready' });
        await check();
        return status('ready', true);
      });
    },
  });
}
