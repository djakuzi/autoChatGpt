'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

// Standalone MV3 fixture: no production changes, real IndexedDB and a persistent Chrome profile.
async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-vault-'));
  const extension = path.join(temp, 'extension');
  fs.mkdirSync(extension);
  for (const name of [
    'vault-crypto',
    'vault-keys',
    'secure-storage',
    'settings-migration',
    'settings-access',
    'manager-storage',
    'smart-journal-storage',
    'orchestrator-legacy-source',
    'orchestrator-migration',
    'orchestrator-migration-checkpoint',
    'orchestrator-migration-coordinator',
    'privacy-admission',
    'background',
    'privacy-consent',
    'privacy-lifecycle',
    'privacy-bridge',
  ]) {
    fs.copyFileSync(
      path.join(__dirname, '../src/platform/chrome', name + '.js'),
      path.join(extension, name + '.js'),
    );
  }
  for (const name of ['privacy.html', 'privacy.js', 'privacy.css']) {
    fs.copyFileSync(path.join(__dirname, '../src/app/privacy', name), path.join(extension, name));
  }
  fs.writeFileSync(
    path.join(extension, 'ui.css'),
    ['tokens', 'base', 'controls']
      .map((name) =>
        fs.readFileSync(path.join(__dirname, '../src/app/styles', name + '.css'), 'utf8'),
      )
      .join('\n'),
  );
  fs.copyFileSync(
    path.join(__dirname, '../src/core/settings/settings.js'),
    path.join(extension, 'settings.js'),
  );
  fs.copyFileSync(
    path.join(__dirname, '../src/core/sessions/model.js'),
    path.join(extension, 'sessions-model.js'),
  );
  fs.writeFileSync(
    path.join(extension, 'popup.html'),
    '<!doctype html><title>Journal view</title>',
  );
  fs.writeFileSync(
    path.join(extension, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Auto Continue Vault Test',
      version: '1.0.0',
      background: { service_worker: 'worker.js' },
      permissions: ['storage', 'scripting'],
      host_permissions: ['https://chatgpt.com/*'],
    }),
  );
  fs.writeFileSync(
    path.join(extension, 'test.html'),
    '<!doctype html><meta charset="utf-8"><title>Vault test</title>' +
      '<script src="vault-crypto.js"></script><script src="vault-keys.js"></script>' +
      '<script src="secure-storage.js"></script><script src="privacy-consent.js"></script>' +
      '<script src="privacy-lifecycle.js"></script>',
  );
  fs.writeFileSync(
    path.join(extension, 'options.html'),
    '<!doctype html><title>Settings test</title>',
  );
  fs.writeFileSync(
    path.join(extension, 'worker.js'),
    `importScripts('vault-crypto.js', 'vault-keys.js', 'secure-storage.js', 'settings.js', 'settings-migration.js', 'settings-access.js', 'manager-storage.js', 'smart-journal-storage.js', 'orchestrator-legacy-source.js', 'orchestrator-migration.js', 'orchestrator-migration-checkpoint.js', 'orchestrator-migration-coordinator.js', 'privacy-consent.js', 'privacy-lifecycle.js', 'privacy-admission.js', 'privacy-bridge.js', 'sessions-model.js', 'background.js');
    chrome.runtime.onInstalled.addListener(() => {});
    const consent = createPrivacyConsentRepository({
      storage: chrome.storage.local, policy: { version: 'fixture-1', active: true },
    });
    const workerIdentity = crypto.randomUUID();
    let stopAllowed = true;
    const lifecycle = createPrivacyLifecycle({
      repository: consent, storage: chrome.storage.local, quiesce: async () => stopAllowed,
    });
    registerPrivacyConsentMessages(chrome.runtime, lifecycle, 'https://example.invalid/privacy');
    const storage = createSecureStorage(createVaultKeyRepository(createVaultCrypto()), lifecycle.authorize);
    let interruptSettings = false;
    const settingsRepository = createGlobalSettingsRepository({
      storage, defaults: DEFAULTS, validate: validateSettings, authorize: lifecycle.authorize,
      legacy: {
        get: keys => chrome.storage.local.get(keys),
        set: value => {
          if (interruptSettings && value.settingsVaultState === 'v1:ready') {
            interruptSettings = false;
            throw Error('Fixture interruption');
          }
          return chrome.storage.local.set(value);
        },
        remove: key => chrome.storage.local.remove(key),
      },
    });
    const settingsAccess = createSettingsAccess({
      admission: { capture: async () => (await lifecycle.get()).revision, authorize: lifecycle.authorize },
      lifecycle, legacy: chrome.storage.local, lockApi: navigator.locks,
      protectedRepository(authorize) {
        const protectedStorage = createSecureStorage(createVaultKeyRepository(createVaultCrypto()), authorize);
        return {
          storage: protectedStorage,
          repository: createGlobalSettingsRepository({
            storage: protectedStorage, legacy: chrome.storage.local,
            defaults: DEFAULTS, validate: validateSettings, authorize,
          }),
        };
      },
    });
    registerSettingsMessages(chrome.runtime, settingsAccess);
    const managerStorage = createManagerStorage({
      admission: { capture: async () => (await lifecycle.get()).revision, authorize: lifecycle.authorize },
      lifecycle, legacy: chrome.storage.local, lockApi: navigator.locks,
      vault: authorize => createSecureStorage(createVaultKeyRepository(createVaultCrypto()), authorize),
    });
    globalThis.privacyAdmission = createPrivacyAdmission(lifecycle);
    globalThis.managerStorage = managerStorage;
    globalThis.smartJournalStorage = createSmartJournalStorage({
      admission: globalThis.privacyAdmission,
      lifecycle, legacy: chrome.storage.local, lockApi: navigator.locks,
      vault: authorize => createSecureStorage(createVaultKeyRepository(createVaultCrypto()), authorize),
    });
    let confirmationInput;
    // Test-only observer. Do not intercept or reply to the real background handler.
    chrome.runtime.onMessage.addListener((message, sender) => {
      if (message.type !== 'SMART_ATTEMPT_CONFIRM') return;
      const cp = message.checkpoint;
      confirmationInput = {
        present: !!cp,
        valid: validSmartCheckpoint(cp),
        routeMatches: cp?.route === chatRoute(sender.url || sender.tab?.url),
        distinctTurn: cp?.turnKey !== message.turnKey,
        waitingSincePresent: cp?.smartState?.waitingSince === null,
      };
    });
    async function inspect(name, storeName) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const values = store.getAll();
          const keys = store.getAllKeys();
          tx.oncomplete = () => resolve({ keys: keys.result, values: values.result });
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
    }
    const source = revision => createOrchestratorLegacySource({
      authorize: () => lifecycle.authorize(revision),
    });
    const migration = (revision, interrupt = false) => createOrchestratorMigration({
      admission: globalThis.privacyAdmission, lifecycle,
      legacy: {
        get: keys => chrome.storage.local.get(keys),
        set: value => {
          if (interrupt === 'ready' && value.orchestratorVaultState === 'ready')
            throw Error('Fixture ready marker interrupted');
          return chrome.storage.local.set(value);
        },
      },
      source: source(revision), lockApi: navigator.locks,
      vault: authorize => {
        const protectedStorage = createSecureStorage(createVaultKeyRepository(createVaultCrypto()), authorize);
        return {
          ...protectedStorage,
          async batch(changes) {
            if ((interrupt === true || interrupt === 'terminate') && changes.some(change => change.namespace === 'orchestrator-task' && change.id === 'archive-20')) {
              if (interrupt === 'terminate') {
                await chrome.storage.local.set({ fixtureMigrationPaused: true });
                // Deliberately never resolve: the browser harness terminates this worker.
                await new Promise(() => {});
              }
              throw Error('Fixture copy interrupted');
            }
            return protectedStorage.batch(changes);
          },
        };
      },
    });
    const v3Namespace = 'orchestrator-migration-v3';
    function coordinator(revision, interrupt) {
      const options = {
        admission: globalThis.privacyAdmission, lifecycle, source,
        legacy: chrome.storage.local, lockApi: navigator.locks,
        vault: authorize => {
          const protectedStorage = createSecureStorage(createVaultKeyRepository(createVaultCrypto()), authorize);
          return {
            ...protectedStorage,
            async batch(changes, options) {
              const pauseCopy = interrupt === 'copy' && changes.some(change =>
                change.namespace === 'orchestrator-task' && change.id === 'archive-20');
              const pauseCleanup = interrupt === 'cleanup' && changes.some(change =>
                change.namespace === v3Namespace && change.id === 'cleanup');
              const pause = async () => {
                await chrome.storage.local.set({ fixtureV3Paused: interrupt });
                await new Promise(() => {});
              };
              if (pauseCopy) await pause();
              if (pauseCleanup) return protectedStorage.batch(changes, {
                ...options,
                async beforeCommit() {
                  await options.beforeCommit();
                  await pause();
                },
              });
              return protectedStorage.batch(changes, options);
            },
          };
        },
      };
      return createOrchestratorMigrationCoordinator({
        ...options,
        checkpoint: createOrchestratorMigrationCheckpoint(options),
        legacyMigration: migration(revision),
      });
    }
    function largeArchiveTask(index) {
      const id = 'archive-' + String(index).padStart(2, '0');
      return {
        id, projectId: 'large-archive', prompt: 'Private large archive task ' + index,
        order: index + 1, createdAt: 1, state: 'completed', agentId: 'developer', step: 30,
        artifacts: Array.from({ length: 30 }, (_, step) => ({
          step: step + 1, agentId: 'developer', status: 'COMPLETE',
          output: id + ':' + step + ':' + 'x'.repeat(31900),
        })),
      };
    }
    async function readFixtureDatabase(name, stores, action) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(stores, 'readonly');
          const result = action(tx);
          tx.oncomplete = () => resolve(result());
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
    }
    const sourceCounts = () => readFixtureDatabase(
      'auto-continue-orchestrator', ['projects', 'tasks', 'summaries'], tx => {
        const requests = ['projects', 'tasks', 'summaries'].map(name => tx.objectStore(name).count());
        return () => requests.map(request => request.result);
      },
    );
    const vaultWrites = () => readFixtureDatabase('auto-continue-vault-data', ['vault'], tx => {
      const request = tx.objectStore('vault').get('meta');
      return () => request.result.writes;
    });
    async function seedLegacyOrchestrator(data) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('auto-continue-orchestrator', 1);
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('projects', { keyPath: 'id' });
          db.createObjectStore('tasks', { keyPath: 'id' });
          db.createObjectStore('summaries', { keyPath: 'id' }).createIndex('projectId', 'projectId');
        };
        request.onsuccess = () => resolve(request.result);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(['projects', 'tasks', 'summaries'], 'readwrite');
          for (const [key, rows] of Object.entries(data)) {
            for (const row of rows) tx.objectStore(key).put(row);
          }
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
    }
    // Test-only bounded collector; production reads exclusively through paged source access.
    async function snapshot(revision, byteLimit = 32 * 1024 * 1024) {
      const result = {};
      let bytes = 0;
      const encoder = new TextEncoder();
      const reader = source(revision);
      for (const kind of ['projects', 'tasks', 'summaries']) {
        result[kind] = [];
        let after = null;
        do {
          const page = await reader.page(kind, after);
          for (const row of page.rows) {
            bytes += encoder.encode(JSON.stringify(row)).byteLength;
            if (bytes > byteLimit) throw Error('Orchestrator snapshot exceeds safe migration limit');
            result[kind].push(row);
          }
          after = page.next;
        } while (after !== null);
      }
      return result;
    }
    async function execute(message) {
      switch (message.action) {
        case 'orchestrator-seed': return seedLegacyOrchestrator(message.data);
        case 'orchestrator-source': return snapshot(message.revision);
        case 'orchestrator-page': return source(message.revision).page(
          message.kind, message.after, message.limit, message.byteTarget
        );
        case 'orchestrator-limited-source': return snapshot(message.revision, 16);
        case 'orchestrator-finish-paged-cleanup': return source(message.revision).finishPagedCleanup(
          message.generation, async () => {
            if (!(await lifecycle.authorize(message.revision))) throw Error('not authorized');
          }
        );
        case 'orchestrator-clear-page': {
          const hashRow = async row => {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(row)));
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
          };
          const hashes = [];
          for (const row of message.rows) hashes.push({ id: row.id, hash: await hashRow(row) });
          if (message.corrupt) hashes.at(-1).hash = '0'.repeat(64);
          return source(message.revision).clearPage({
            generation: message.generation, kind: message.kind, hashes, next: message.next,
          }, async () => {
            if (!(await lifecycle.authorize(message.revision))) throw Error('not authorized');
          }, hashRow);
        }
        case 'orchestrator-clear-hashed': {
          const hashRow = async row => {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(row)));
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
          };
          const expected = {};
          for (const [kind, rows] of Object.entries(message.data)) {
            expected[kind] = [];
            for (const row of rows) expected[kind].push({ id: row.id, hash: await hashRow(row) });
          }
          return source(message.revision).clearHashed(expected, async () => {
            if (!(await lifecycle.authorize(message.revision))) throw Error('not authorized');
          }, hashRow);
        }
        case 'orchestrator-migrate': return migration(message.revision, message.interrupt).migrate(message.revision);
        case 'orchestrator-receipt': return source(message.revision).cleanupReceipt();
        case 'orchestrator-v3-advance': {
          const started = performance.now();
          const status = await coordinator(message.revision, message.interrupt).advance(message.revision);
          return { ...status, elapsedMs: Math.round(performance.now() - started) };
        }
        case 'orchestrator-v2-compatibility': {
          const started = performance.now();
          const status = await coordinator(message.revision).advance(message.revision);
          if (!status.ready || status.phase !== 'ready') throw Error('V2 compatibility did not finish');
          for (const key of ['checkpoint', 'verification', 'cleanup', 'completed'])
            if ((await storage.get(v3Namespace, key)) !== undefined) throw Error('V2 created V3 staging');
          const manifest = await storage.get('orchestrator-control', 'migration');
          if (manifest?.version !== 2) throw Error('V2 manifest missing');
          if (!(await source(message.revision).cleanupReceipt())) throw Error('V2 cleanup receipt missing');
          return { elapsedMs: Math.round(performance.now() - started), writes: await vaultWrites() };
        }
        case 'orchestrator-v3-progress': return {
          counts: await sourceCounts(),
          writes: await vaultWrites(),
          copy: await storage.get(v3Namespace, 'checkpoint') || null,
          verification: (await storage.get(v3Namespace, 'verification'))?.position || null,
          cleanup: await storage.get(v3Namespace, 'cleanup') || null,
          root: await storage.get('orchestrator-control', 'root') || null,
        };
        case 'orchestrator-v3-verify': {
          const expected = Array.from({length: 40}, (_, index) => largeArchiveTask(index));
          for (const task of expected) {
            const actual = await storage.get('orchestrator-task', task.id);
            if (JSON.stringify(actual) !== JSON.stringify(task)) throw Error('V3 task mismatch');
          }
          const summaries = expected.map(({id, projectId, order, createdAt, prompt, state, agentId, step}) =>
            ({id, projectId, order, createdAt, title: prompt, state, agentId, step}));
          if (JSON.stringify(await storage.get('orchestrator-summaries', 'large-archive')) !== JSON.stringify(summaries))
            throw Error('V3 summaries mismatch');
          const root = await storage.get('orchestrator-control', 'root');
          const completed = await storage.get(v3Namespace, 'completed');
          if (root?.generation !== 0 || root.projectIds.length !== 1 || root.projectIds[0] !== 'large-archive' || completed?.version !== 3)
            throw Error('V3 catalog mismatch');
          for (const key of ['checkpoint', 'verification', 'cleanup'])
            if ((await storage.get(v3Namespace, key)) !== undefined) throw Error('V3 staging remains');
          for (let generation = 1; generation <= completed.generation; generation++)
            if ((await storage.get(v3Namespace, 'page:' + generation)) !== undefined) throw Error('V3 proof remains');
          for (const task of expected)
            if ((await storage.get('orchestrator-migration-summary', task.id)) !== undefined) throw Error('V3 temporary summary remains');
          const { values, keys } = await inspect('auto-continue-vault-data', 'vault');
          if (keys.length !== 45) throw Error('Unexpected V3 record count');
          const serialized = JSON.stringify({values, keys});
          if (serialized.includes('Private large archive task') || serialized.includes('large-archive'))
            throw Error('V3 plaintext retained');
          return { counts: await sourceCounts(), tasks: expected.length, pages: completed.generation, writes: await vaultWrites() };
        }
        case 'orchestrator-large-seed': {
          const tasks = Array.from({length: 40}, (_, index) => largeArchiveTask(index));
          const summaries = tasks.map(({id, projectId, order, createdAt, prompt, state, agentId, step}) =>
            ({id, projectId, order, createdAt, title: prompt, state, agentId, step}));
          await seedLegacyOrchestrator({
            projects: [{id: 'large-archive', queuePaused: true}], tasks, summaries,
          });
          return { tasks: tasks.length, bytes: tasks.reduce((size, row) =>
            size + new TextEncoder().encode(JSON.stringify(row)).byteLength, 0) };
        }
        case 'orchestrator-large-migrate': {
          const started = performance.now();
          await migration(message.revision, message.interrupt).migrate(message.revision);
          return { elapsedMs: Math.round(performance.now() - started), writes: await vaultWrites() };
        }
        case 'orchestrator-worker-identity': return workerIdentity;
        case 'orchestrator-large-progress': return {
          counts: await sourceCounts(),
          writes: await vaultWrites(),
          copied: (await storage.get('orchestrator-task', 'archive-15')) !== undefined,
          pending: (await storage.get('orchestrator-task', 'archive-20')) === undefined,
        };
        case 'orchestrator-large-verify': {
          for (let index = 0; index < 40; index++) {
            const expected = largeArchiveTask(index);
            const actual = await storage.get('orchestrator-task', expected.id);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error('Large archive task mismatch');
          }
          const summaries = await storage.get('orchestrator-summaries', 'large-archive');
          return { counts: await sourceCounts(), summaries: summaries.length, writes: await vaultWrites() };
        }
        case 'orchestrator-marker': return chrome.storage.local.get('orchestratorVaultState');
        case 'init': return storage.initialize({ allowCreate: message.create });
        case 'get': return storage.get('tasks', message.id);
        case 'set': return storage.set('tasks', message.id, message.value);
        case 'batch': return storage.batch(message.changes.map(change => ({
          ...change, expected: change.absent === true ? undefined : change.expected,
        })));
        case 'batch-get': return storage.get(message.namespace, message.id);
        case 'consent-state': return lifecycle.get();
        case 'consent-decision': return lifecycle.decide(message.value);
        case 'stop-fail': stopAllowed = false; return;
        case 'stop-recover': return lifecycle.recover();
        case 'consent-next-policy': return createPrivacyConsentRepository({
          storage: chrome.storage.local, policy: { version: 'fixture-2', active: true },
        }).authorize();
        case 'journal-seed': return chrome.storage.local.set({ smartAttempts: message.value });
        case 'journal-get': return globalThis.smartJournalStorage.get(message.revision);
        case 'journal-legacy': return chrome.storage.local.get(['smartAttempts', 'smartJournalVaultState', 'smartJournalRevision']);
        case 'journal-tab': {
          const [tab] = await chrome.tabs.query({ url: 'https://chatgpt.com/c/journal-browser', active: true });
          return tab.id;
        }
        case 'journal-effect': {
          const checkpoint = message.request.checkpoint;
          if (checkpoint && !validSmartCheckpoint(checkpoint))
            throw Error('Fixture checkpoint invalid before transport: ' + (validateSettings(checkpoint.settings) || 'shape'));
          const [result] = await chrome.scripting.executeScript({
            target: { tabId: message.tabId },
            // Preserve explicit null fields through the scripting argument conversion.
            func: request => chrome.runtime.sendMessage(JSON.parse(request)),
            args: [JSON.stringify(message.request)],
          });
          return result.result;
        }
        case 'journal-benchmark': {
          const revision = message.revision;
          const original = await globalThis.smartJournalStorage.get(revision);
          const data = Object.fromEntries(Array.from({ length: 200 }, (_, index) => {
            const route = '/c/benchmark-' + index;
            return ['chat:benchmark-' + index, {
              state: 'confirmed', attemptId: 'benchmark-' + index, turnKey: 'previous', at: 1,
              checkpointPrivacyRevision: revision,
              checkpoint: { ...message.checkpoint, route },
            }];
          }));
          let current = await globalThis.smartJournalStorage.set(revision, original.revision, data);
          const reads = [];
          const writes = [];
          try {
            for (let index = 0; index < 15; index++) {
              let start = performance.now();
              current = await globalThis.smartJournalStorage.get(revision);
              reads.push(performance.now() - start);
              if (Object.keys(current.data).length !== 200) throw Error('Benchmark record lost');
              const changed = current.data['chat:benchmark-0'];
              changed.at = index + 2;
              start = performance.now();
              current = await globalThis.smartJournalStorage.set(revision, current.revision, current.data);
              writes.push(performance.now() - start);
            }
          } finally {
            const latest = await globalThis.smartJournalStorage.get(revision);
            await globalThis.smartJournalStorage.set(revision, latest.revision, original.data);
          }
          const summarize = samples => {
            const sorted = [...samples].sort((a, b) => a - b);
            const round = value => Math.round(value * 100) / 100;
            return { medianMs: round(sorted[7]), p95Ms: round(sorted[14]) };
          };
          return {
            records: 200, samples: 15,
            bytes: new TextEncoder().encode(JSON.stringify(data)).length,
            read: summarize(reads), write: summarize(writes),
          };
        }
        case 'journal-confirmation-input': return confirmationInput;
        case 'journal-diagnose': {
          const { data } = await globalThis.smartJournalStorage.get(message.revision);
          const record = data['chat:journal-browser'];
          const checkpoint = record?.checkpoint;
          return {
            state: record?.state, hasCheckpoint: !!checkpoint,
            checkpointRevision: record?.checkpointPrivacyRevision,
            valid: validSmartCheckpoint(checkpoint),
            settingsError: checkpoint ? validateSettings(checkpoint.settings) : null,
            routeMatches: checkpoint?.route === '/c/journal-browser',
          };
        }
        case 'journal-checkpoint': {
          const startedAt = Date.now() - 1000;
          return {
            version: 1, route: '/c/journal-browser', turnKey: message.turnKey,
            settings: { ...DEFAULTS, automationMode: 'smart', maxRunMinutes: 5, message: 'private-journal-checkpoint' },
            startedAt, deadlineAt: startedAt + 300000, iterations: 1, recoveryChecks: 0,
            smartState: { waitingSince: null, waitChecks: 0, errorRetries: 0, clarifications: 0 },
          };
        }
        case 'manager-seed': return chrome.storage.local.set(message.value);
        case 'manager-get': return managerStorage.get(message.revision);
        case 'manager-set': return managerStorage.set(message.value, message.revision);
        case 'manager-legacy': return chrome.storage.local.get(['managerConfig', 'chatProfiles', 'savedProfiles', 'chatHistory', 'managerVaultState']);
        case 'settings-seed': return chrome.storage.local.set({settings: message.value});
        case 'settings-legacy': return chrome.storage.local.get(['settings', 'settingsVaultState']);
        case 'settings-interrupt': interruptSettings = true; return;
        case 'settings-migrate': return settingsRepository.migrate();
        case 'settings-get': return settingsRepository.get();
        case 'settings-set': return settingsRepository.set(message.value, message.revision);
        case 'inspect-data': return inspect('auto-continue-vault-data', 'vault');
        case 'inspect-keys': {
          const { values } = await inspect('auto-continue-vault-keys', 'keys');
          const pair = values.find(value => value.dataKey);
          const rejected = [];
          for (const key of [pair.dataKey, pair.indexKey]) {
            for (const format of ['raw', 'jwk']) {
              try { await crypto.subtle.exportKey(format, key); rejected.push(false); }
              catch { rejected.push(true); }
            }
          }
          return { count: values.length, rejected };
        }
        case 'lose-keys': return new Promise((resolve, reject) => {
          const request = indexedDB.deleteDatabase('auto-continue-vault-keys');
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(Error('Key deletion blocked'));
        });
        default: throw Error('Unknown fixture command');
      }
    }
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('test.html')) return;
      execute(message).then(value => reply({ok: true, value}), error => reply({ok: false, error: error.message}));
      return true;
    });`,
  );
  let browser;
  let extensionId;
  async function launch(profile = 'profile') {
    browser = await puppeteer.launch({
      headless: false,
      userDataDir: path.join(temp, profile),
      pipe: true,
      enableExtensions: [extension],
      args: ['--no-sandbox'],
    });
    if (!extensionId) {
      const target = await browser.waitForTarget(
        (item) => item.type() === 'service_worker' && item.url().endsWith('/worker.js'),
        { timeout: 30000 },
      );
      extensionId = new URL(target.url()).hostname;
    }
    const page = await browser.newPage();
    await page.goto('chrome-extension://' + extensionId + '/test.html');
    return page;
  }
  const send = async (page, message) => {
    const reply = await page.evaluate(
      (request) => globalThis.chrome.runtime.sendMessage(request),
      message,
    );
    if (!reply?.ok) throw Error(reply?.error || 'No vault fixture reply');
    return reply.value;
  };
  const decide = (page, decision, expectedRevision) =>
    send(page, {
      action: 'consent-decision',
      value: { decision, version: 'fixture-1', expectedRevision },
    });
  const journalUrl = 'https://chatgpt.com/c/journal-browser';
  async function openJournalChat(page) {
    const chat = await browser.newPage();
    await chat.setRequestInterception(true);
    chat.on('request', (request) => {
      if (request.url() === journalUrl && request.isNavigationRequest())
        return request.respond({ status: 200, contentType: 'text/html', body: '<!doctype html>' });
      return request.abort();
    });
    await chat.goto(journalUrl);
    const popup = await browser.newPage();
    await popup.goto('chrome-extension://' + extensionId + '/popup.html');
    await chat.bringToFront();
    const tabId = await send(page, { action: 'journal-tab' });
    const effect = (type, extra = {}) =>
      send(page, {
        action: 'journal-effect',
        tabId,
        request: { type, key: 'chat:journal-browser', token: 'journal-lease', ...extra },
      });
    const view = (revision, extra = {}) =>
      popup.evaluate((request) => globalThis.chrome.runtime.sendMessage(request), {
        type: 'SMART_JOURNAL_VIEW',
        tabId,
        route: '/c/journal-browser',
        privacyRevision: revision,
        ...extra,
      });
    return { chat, popup, effect, view };
  }
  try {
    let page = await launch();
    assert.equal((await send(page, { action: 'consent-state' })).status, 'required');
    await assert.rejects(send(page, { action: 'init', create: true }), /not authorized/);
    const privacyPage = await browser.newPage();
    await privacyPage.setViewport({ width: 400, height: 600 });
    await privacyPage.goto('chrome-extension://' + extensionId + '/privacy.html');
    await privacyPage.waitForSelector('#privacy-accept:not(:disabled)');
    assert.equal(
      await privacyPage.$eval('#privacy-status', (node) => node.textContent),
      'Необходимо согласие',
    );
    for (const theme of ['light', 'dark']) {
      await privacyPage.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      assert.equal(
        await privacyPage.evaluate(
          () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
        ),
        true,
      );
      const folder = path.join(__dirname, '../artifacts/visual');
      fs.mkdirSync(folder, { recursive: true });
      await privacyPage.screenshot({
        path: path.join(folder, 'privacy-required-' + theme + '.png'),
      });
    }
    // A non-privacy extension page cannot mutate consent through the narrow bridge.
    const rejected = await page.evaluate(async () => {
      try {
        return await globalThis.chrome.runtime.sendMessage({
          type: 'PRIVACY_CONSENT',
          action: 'decide',
          decision: 'accepted',
          version: 'fixture-1',
          expectedRevision: 0,
        });
      } catch {
        return null;
      }
    });
    assert.ok(!rejected?.ok);
    assert.equal((await send(page, { action: 'consent-state' })).status, 'required');
    await privacyPage.focus('#privacy-accept');
    await privacyPage.keyboard.press('Enter');
    await privacyPage.waitForSelector('#privacy-revoke:not([hidden]):not(:disabled)');
    assert.equal((await send(page, { action: 'consent-state' })).revision, 1);
    await privacyPage.close();
    assert.equal(await send(page, { action: 'consent-next-policy' }), false);
    await assert.rejects(send(page, { action: 'init', create: false }), /not initialized/);
    // Run across an extension page and its service worker, not merely one JS instance.
    await Promise.all([
      page.evaluate(async () => {
        const consent = globalThis.createPrivacyConsentRepository({
          storage: globalThis.chrome.storage.local,
          policy: { version: 'fixture-1', active: true },
        });
        const lifecycle = globalThis.createPrivacyLifecycle({
          repository: consent,
          storage: globalThis.chrome.storage.local,
          quiesce: async () => false,
        });
        const storage = globalThis.createSecureStorage(
          globalThis.createVaultKeyRepository(globalThis.createVaultCrypto()),
          lifecycle.authorize,
        );
        await storage.initialize({ allowCreate: true });
        await storage.set('tasks', 'page-record', 'page value');
      }),
      ...Array.from({ length: 8 }, () => send(page, { action: 'init', create: true })),
    ]);
    assert.equal(await send(page, { action: 'get', id: 'page-record' }), 'page value');
    const id = 'private-chat-identifier';
    const value = 'Приватный тестовый результат';
    await send(page, { action: 'set', id, value });
    assert.deepEqual(await send(page, { action: 'inspect-keys' }), {
      count: 2,
      rejected: [true, true, true, true],
    });
    const legacy = { message: 'private-settings-fixture', delay: 1234, theme: 'dark' };
    await send(page, { action: 'settings-seed', value: legacy });
    await assert.rejects(send(page, { action: 'settings-get' }), /not ready/);
    await decide(page, 'revoked', 1);
    await assert.rejects(send(page, { action: 'settings-migrate' }), /not authorized/);
    assert.deepEqual(await send(page, { action: 'settings-legacy' }), { settings: legacy });
    await decide(page, 'accepted', 2);
    await send(page, { action: 'settings-interrupt' });
    await assert.rejects(send(page, { action: 'settings-migrate' }), /Fixture interruption/);
    assert.deepEqual(await send(page, { action: 'settings-legacy' }), {
      settingsVaultState: 'v1:committing',
    });
    const managerLegacy = {
      managerConfig: { limit: 3, stagger: 1000 },
      chatProfiles: { 'chat:private-profile-id': { name: 'private-profile-name' } },
      savedProfiles: { Fixture: { message: 'private-preset-message' } },
      chatHistory: [{ route: '/c/private-history-id' }],
    };
    await send(page, { action: 'manager-seed', value: managerLegacy });
    assert.deepEqual(await send(page, { action: 'manager-get', revision: 3 }), managerLegacy);
    assert.deepEqual(await send(page, { action: 'manager-legacy' }), {
      managerVaultState: 'ready',
    });
    const journalSeed = {
      'chat:journal-browser': {
        state: 'reserved',
        attemptId: 'private-reserved-attempt',
        turnKey: 'legacy-turn',
        at: 1,
      },
      'chat:private-other-chat': {
        state: 'reserved',
        attemptId: 'private-other-attempt',
        turnKey: 'other-turn',
        at: 2,
      },
    };
    await send(page, { action: 'journal-seed', value: journalSeed });
    let journalChat = await openJournalChat(page);
    assert.equal((await journalChat.view(3)).record.state, 'reserved');
    assert.equal((await journalChat.view(3)).record.attemptId, 'private-reserved-attempt');
    assert.equal((await journalChat.view(3, { route: '/c/private-other-chat' })).ok, false);
    assert.equal((await journalChat.view(2)).ok, false);
    assert.deepEqual(await send(page, { action: 'journal-legacy' }), {
      smartJournalVaultState: 'ready',
    });
    assert.equal((await journalChat.effect('LOCK_ACQUIRE')).ok, true);
    assert.equal((await journalChat.effect('SMART_ATTEMPT_CHECK')).uncertain, true);
    assert.equal(
      (
        await journalChat.effect('SMART_ATTEMPT_REVIEW', {
          acknowledged: true,
          expectedAttemptId: 'private-reserved-attempt',
        })
      ).ok,
      true,
    );
    const first = { attemptId: 'journal-first', turnKey: 'first-turn' };
    assert.equal((await journalChat.effect('SMART_ATTEMPT_RESERVE', first)).ok, true);
    assert.equal((await journalChat.effect('SMART_ATTEMPT_RESERVE', first)).ok, false);
    const checkpoint = await send(page, { action: 'journal-checkpoint', turnKey: 'next-turn' });
    assert.equal(
      (await journalChat.effect('SMART_ATTEMPT_CONFIRM', { ...first, checkpoint })).ok,
      true,
    );
    assert.deepEqual(await send(page, { action: 'journal-confirmation-input' }), {
      present: true,
      valid: true,
      routeMatches: true,
      distinctTurn: true,
      waitingSincePresent: true,
    });
    const diagnosis = await send(page, { action: 'journal-diagnose', revision: 3 });
    assert.deepEqual(diagnosis, {
      state: 'confirmed',
      hasCheckpoint: true,
      checkpointRevision: 3,
      valid: true,
      settingsError: null,
      routeMatches: true,
    });
    const summary = await journalChat.view(3);
    assert.equal(summary.ok, true);
    assert.equal(summary.record.checkpoint?.valid, true, 'Worker view omitted valid checkpoint');
    assert.equal(summary.record.checkpoint.settings, undefined);
    const batchTask = { prompt: 'private-batch-task', step: 1 };
    const batchSummary = { title: 'private-batch-summary', step: 1 };
    const batch = (changes) => send(page, { action: 'batch', changes });
    const batchGet = (namespace) =>
      send(page, { action: 'batch-get', namespace, id: 'batch-private-id' });
    const entry = (namespace, fields) => ({ namespace, id: 'batch-private-id', ...fields });
    await batch([
      entry('tasks', { absent: true, value: batchTask }),
      entry('summaries', { absent: true, value: batchSummary }),
    ]);
    await assert.rejects(
      batch([
        entry('tasks', { expected: batchTask, value: { ...batchTask, step: 2 } }),
        entry('summaries', { absent: true, remove: true }),
      ]),
      /revision conflict/,
    );
    assert.deepEqual(await batchGet('tasks'), batchTask);
    assert.deepEqual(await batchGet('summaries'), batchSummary);
    const task = {
      id: 'private-orchestrator-task',
      projectId: 'private-orchestrator-project',
      prompt: 'private-orchestrator-prompt',
      order: 1,
      createdAt: 1,
      state: 'running',
      agentId: 'developer',
      step: 3,
      autoTurn: { token: 'private-orchestrator-claim', active: true },
    };
    const legacyOrchestrator = {
      projects: [{ id: task.projectId, queuePaused: true }],
      tasks: [task],
      summaries: [
        {
          id: task.id,
          projectId: task.projectId,
          title: task.prompt,
          order: task.order,
          createdAt: task.createdAt,
          state: task.state,
          agentId: task.agentId,
          step: task.step,
        },
      ],
    };
    await send(page, { action: 'orchestrator-seed', data: legacyOrchestrator });
    const readSource = (revision) => send(page, { action: 'orchestrator-source', revision });
    assert.deepEqual(await readSource(3), legacyOrchestrator);
    await assert.rejects(
      send(page, { action: 'orchestrator-limited-source', revision: 3 }),
      /safe migration limit/,
    );
    assert.deepEqual(await readSource(3), legacyOrchestrator);
    const readPage = (kind, after = null, limit = 1, byteTarget = 1) =>
      send(page, { action: 'orchestrator-page', revision: 3, kind, after, limit, byteTarget });
    for (const kind of ['projects', 'tasks', 'summaries']) {
      const firstPage = await readPage(kind);
      assert.deepEqual(firstPage, {
        rows: legacyOrchestrator[kind],
        next: legacyOrchestrator[kind][0].id,
      });
      assert.deepEqual(await readPage(kind, firstPage.next), { rows: [], next: null });
    }
    await assert.rejects(readPage('tasks', null, 0), /Invalid Orchestrator source page/);
    // Version 1 cannot reopen after the source fence is installed.
    await assert.rejects(send(page, { action: 'orchestrator-seed', data: {} }), /version/i);
    await assert.rejects(
      send(page, {
        action: 'orchestrator-clear-hashed',
        revision: 3,
        data: { ...legacyOrchestrator, tasks: [{ ...task, step: 4 }] },
      }),
      /source changed/,
    );
    assert.deepEqual(await readSource(3), legacyOrchestrator);
    const receipt = () => send(page, { action: 'orchestrator-receipt', revision: 3 });
    assert.equal(await receipt(), false);
    await assert.rejects(
      send(page, { action: 'orchestrator-migrate', revision: 3, interrupt: 'ready' }),
      /Fixture ready marker interrupted/,
    );
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'committing',
    });
    assert.deepEqual(await readSource(3), { projects: [], tasks: [], summaries: [] });
    assert.equal(await receipt(), true);
    await send(page, { action: 'orchestrator-v2-compatibility', revision: 3 });
    assert.deepEqual(await readSource(3), { projects: [], tasks: [], summaries: [] });
    await assert.rejects(
      send(page, {
        action: 'orchestrator-clear-page',
        revision: 3,
        kind: 'projects',
        generation: 1,
        rows: [],
        next: null,
      }),
      /cleanup protocol conflict/,
    );
    console.log('ORCHESTRATOR_V2_COMPATIBILITY committing=true');
    console.log('ORCHESTRATOR_CLEANUP_RECEIPT mismatch=absent committed=true resume=true');
    await send(page, {
      action: 'orchestrator-clear-hashed',
      revision: 3,
      data: { projects: [], tasks: [], summaries: [] },
    });
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'ready',
    });
    assert.deepEqual(
      await send(page, { action: 'batch-get', namespace: 'orchestrator-task', id: task.id }),
      task,
    );
    const before = await send(page, { action: 'inspect-data' });
    for (const secret of [
      'private-profile-id',
      'private-profile-name',
      'private-preset-message',
      'private-history-id',
      'private-other-chat',
      'private-other-attempt',
      'private-journal-checkpoint',
      'private-batch-task',
      'private-batch-summary',
      'batch-private-id',
      task.id,
      task.projectId,
      task.prompt,
      task.autoTurn.token,
    ])
      assert.ok(!JSON.stringify(before).includes(secret));
    assert.ok(!JSON.stringify(before).includes(id));
    assert.ok(!JSON.stringify(before).includes(value));
    assert.ok(!JSON.stringify(before).includes(legacy.message));
    await send(page, { action: 'stop-fail' });
    await assert.rejects(decide(page, 'revoked', 3), /stop not confirmed/);
    await assert.rejects(send(page, { action: 'get', id }), /not authorized/);
    assert.equal((await journalChat.view(3)).ok, false);
    await assert.rejects(
      batch([entry('tasks', { expected: batchTask, remove: true })]),
      /not authorized/,
    );
    assert.equal(
      (await journalChat.effect('SMART_CHECKPOINT_CLEAR', { expectedAttemptId: first.attemptId }))
        .ok,
      false,
    );
    await assert.rejects(send(page, { action: 'journal-get', revision: 3 }), /not authorized/);
    await browser.close();
    browser = undefined;

    page = await launch();
    assert.equal((await send(page, { action: 'consent-state' })).status, 'revoked');
    await assert.rejects(send(page, { action: 'get', id }), /not authorized/);
    assert.equal((await send(page, { action: 'consent-state' })).stopPending, true);
    await assert.rejects(decide(page, 'accepted', 3), /outdated/);
    await assert.rejects(decide(page, 'accepted', 4), /stop pending/);
    const recoveryPage = await browser.newPage();
    await recoveryPage.goto('chrome-extension://' + extensionId + '/privacy.html');
    await recoveryPage.waitForSelector('#privacy-recover:not([hidden]):not(:disabled)');
    assert.equal(await recoveryPage.$eval('#privacy-accept', (node) => node.disabled), true);
    await recoveryPage.click('#privacy-recover');
    await recoveryPage.waitForSelector('#privacy-accept:not(:disabled)');
    assert.equal((await send(page, { action: 'consent-state' })).stopPending, false);
    assert.equal((await send(page, { action: 'consent-state' })).status, 'revoked');
    await assert.rejects(send(page, { action: 'get', id }), /not authorized/);
    await recoveryPage.click('#privacy-accept');
    await recoveryPage.waitForSelector('#privacy-revoke:not([hidden]):not(:disabled)');
    assert.equal((await send(page, { action: 'consent-state' })).revision, 5);
    await recoveryPage.close();
    await send(page, { action: 'init', create: false });
    assert.equal(await send(page, { action: 'get', id }), value);
    assert.deepEqual(await send(page, { action: 'manager-get', revision: 5 }), managerLegacy);
    await assert.rejects(send(page, { action: 'manager-get', revision: 3 }), /not authorized/);
    assert.deepEqual(await send(page, { action: 'inspect-data' }), before);
    journalChat = await openJournalChat(page);
    const restartedJournal = await send(page, { action: 'journal-get', revision: 5 });
    assert.equal(restartedJournal.data['chat:private-other-chat'].state, 'reserved');
    assert.equal(restartedJournal.data['chat:journal-browser'].checkpointPrivacyRevision, 3);
    assert.equal((await journalChat.view(5)).record.checkpoint, null);
    assert.equal((await journalChat.effect('LOCK_ACQUIRE')).ok, true);
    assert.equal(
      (
        await journalChat.effect('SMART_CHECKPOINT_TAKE', {
          expectedAttemptId: first.attemptId,
          turnKey: 'next-turn',
        })
      ).ok,
      false,
    );
    assert.equal((await journalChat.effect('LOCK_RELEASE')).ok, true);
    await assert.rejects(send(page, { action: 'settings-get' }), /not ready/);
    const migrated = await send(page, { action: 'settings-migrate' });
    assert.equal(migrated.revision, 0);
    for (const [key, expected] of Object.entries(legacy)) {
      assert.equal(migrated.settings[key], expected);
    }
    assert.equal(typeof migrated.settings.smartStartTemplate, 'string');
    assert.deepEqual(await send(page, { action: 'settings-legacy' }), {
      settingsVaultState: 'v1:ready',
    });
    assert.deepEqual(await send(page, { action: 'inspect-data' }), before);
    const updated = await send(page, {
      action: 'settings-set',
      value: { ...migrated.settings, message: 'updated-settings-fixture' },
      revision: 0,
    });
    assert.equal(updated.revision, 1);
    await assert.rejects(
      send(page, { action: 'settings-set', value: migrated.settings, revision: 0 }),
      /revision conflict/,
    );
    assert.deepEqual(await send(page, { action: 'settings-get' }), updated);
    const editor = await browser.newPage();
    await editor.goto('chrome-extension://' + extensionId + '/options.html');
    const askSettings = (request) =>
      editor.evaluate((message) => globalThis.chrome.runtime.sendMessage(message), {
        type: 'GLOBAL_SETTINGS',
        privacyRevision: 5,
        ...request,
      });
    const read = await askSettings({ action: 'get' });
    assert.equal(read.ok, true);
    assert.deepEqual(read.settings, updated.settings);
    assert.equal(read.revision, 1);
    const saved = await askSettings({
      action: 'set',
      settings: { ...read.settings, message: 'worker-only-settings-fixture' },
      expectedRevision: 1,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.revision, 2);
    assert.equal((await askSettings({ action: 'get', privacyRevision: 4 })).ok, false);
    assert.equal(
      (await askSettings({ action: 'set', settings: read.settings, expectedRevision: 1 })).ok,
      false,
    );
    assert.deepEqual(await send(page, { action: 'settings-legacy' }), {
      settingsVaultState: 'v1:ready',
    });
    const patchedManager = await send(page, {
      action: 'manager-set',
      revision: 5,
      value: { chatHistory: [] },
    });
    assert.deepEqual(patchedManager, { ...managerLegacy, chatHistory: [] });
    await journalChat.chat.bringToFront();
    assert.equal((await journalChat.effect('LOCK_ACQUIRE')).ok, true);
    const second = { attemptId: 'journal-second', turnKey: 'next-turn' };
    assert.equal((await journalChat.effect('SMART_ATTEMPT_RESERVE', second)).ok, true);
    const next = await send(page, { action: 'journal-checkpoint', turnKey: 'last-turn' });
    assert.equal(
      (await journalChat.effect('SMART_ATTEMPT_CONFIRM', { ...second, checkpoint: next })).ok,
      true,
    );
    assert.equal((await journalChat.view(5)).record.checkpoint?.valid, true);
    const claim = { expectedAttemptId: second.attemptId, turnKey: 'last-turn' };
    assert.equal((await journalChat.effect('SMART_CHECKPOINT_TAKE', claim)).ok, true);
    assert.equal((await journalChat.effect('SMART_CHECKPOINT_TAKE', claim)).ok, false);
    assert.equal((await journalChat.effect('LOCK_RELEASE')).ok, true);
    const originalJournal = await send(page, { action: 'journal-get', revision: 5 });
    const benchmark = await send(page, {
      action: 'journal-benchmark',
      revision: 5,
      checkpoint: next,
    });
    assert.equal(benchmark.records, 200);
    assert.equal(benchmark.samples, 15);
    assert.ok(benchmark.bytes > 0);
    assert.deepEqual(
      (await send(page, { action: 'journal-get', revision: 5 })).data,
      originalJournal.data,
    );
    console.log('SMART_JOURNAL_BENCHMARK ' + JSON.stringify(benchmark));
    assert.deepEqual(await batchGet('tasks'), batchTask);
    assert.deepEqual(await batchGet('summaries'), batchSummary);
    await batch([
      entry('tasks', { expected: batchTask, remove: true }),
      entry('summaries', { expected: batchSummary, value: { ...batchSummary, step: 2 } }),
    ]);
    assert.equal(await batchGet('tasks'), undefined);
    assert.deepEqual(await batchGet('summaries'), { ...batchSummary, step: 2 });
    const after = await send(page, { action: 'inspect-data' });
    assert.ok(!JSON.stringify(after).includes(saved.settings.message));
    assert.ok(!JSON.stringify(after).includes(updated.settings.message));
    await send(page, { action: 'orchestrator-migrate', revision: 5 });
    assert.deepEqual(
      await send(page, { action: 'batch-get', namespace: 'orchestrator-task', id: task.id }),
      task,
    );
    assert.deepEqual(await readSource(5), { projects: [], tasks: [], summaries: [] });
    await send(page, { action: 'lose-keys' });
    await assert.rejects(send(page, { action: 'init', create: true }), /Vault keys missing/);
    await assert.rejects(send(page, { action: 'settings-get' }), /Vault keys missing/);
    await assert.rejects(send(page, { action: 'manager-get', revision: 5 }), /Vault keys missing/);
    assert.equal((await askSettings({ action: 'get' })).ok, false);
    await assert.rejects(send(page, { action: 'journal-get', revision: 5 }), /Vault keys missing/);
    assert.equal((await journalChat.view(5)).ok, false);
    assert.equal((await send(page, { action: 'journal-legacy' })).smartAttempts, undefined);
    await editor.close();
    assert.deepEqual(await send(page, { action: 'inspect-data' }), after);
    console.log('PRIVACY_UI keyboard=true senderRejected=true narrowViewport=true');
    console.log(
      'CONSENT_BROWSER revokedAfterRestart=true oldRevision=blocked policyChange=blocked',
    );
    console.log('PRIVACY_LIFECYCLE pendingAfterRestart=true reacceptBlocked=true recovery=true');
    console.log('PRIVACY_RECOVERY_UI explicitRecovery=true separateAcceptance=true');
    console.log('SETTINGS_BROWSER recovery=true legacyRemoved=true staleWrite=blocked');
    console.log('SETTINGS_ACCESS_BROWSER cas=true revision=true noFallback=true');
    console.log('MANAGER_STORAGE_BROWSER migration=true restart=true noFallback=true');
    console.log(
      'SMART_JOURNAL_BROWSER migration=true scoped=true restart=true staleCheckpoint=blocked takeOnce=true keyLoss=blocked',
    );
    console.log('ORCHESTRATOR_SOURCE_PAGES bounded=true exclusiveCursor=true largeRow=true');
    console.log('ORCHESTRATOR_HASHED_CLEANUP changedSource=blocked emptyCommit=true');
    console.log('ORCHESTRATOR_MIGRATION_BROWSER fence=true changedSource=blocked restart=true');
    console.log('VAULT_BATCH_BROWSER cas=true restart=true consent=blocked mixedCommit=true');
    console.log('VAULT_BROWSER restart=true concurrency=true keyLoss=blocked plaintext=false');

    // Isolate the large archive from the small migration and key-loss scenarios.
    await browser.close();
    browser = undefined;
    page = await launch('large-profile');
    await decide(page, 'accepted', 0);
    const archive = await send(page, { action: 'orchestrator-large-seed' });
    assert.equal(archive.tasks, 40);
    assert.ok(archive.bytes > 32 * 1024 * 1024);
    await assert.rejects(
      send(page, { action: 'orchestrator-large-migrate', revision: 1, interrupt: true }),
      /Fixture copy interrupted/,
    );
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'copying',
    });
    const progress = await send(page, { action: 'orchestrator-large-progress' });
    assert.deepEqual(progress.counts, [1, 40, 40]);
    assert.equal(progress.copied, true);
    assert.equal(progress.pending, true);
    assert.ok(progress.writes > 2 && progress.writes < 42);
    await browser.close();
    browser = undefined;
    page = await launch('large-profile');
    assert.deepEqual(await send(page, { action: 'orchestrator-large-progress' }), progress);
    const resumed = await send(page, { action: 'orchestrator-v2-compatibility', revision: 1 });
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'ready',
    });
    assert.deepEqual(await send(page, { action: 'orchestrator-large-verify' }), {
      counts: [0, 0, 0],
      summaries: 40,
      writes: 44,
    });
    assert.equal(resumed.writes, 44);
    console.log('ORCHESTRATOR_V2_COMPATIBILITY copying=true restart=true');
    console.log(
      'ORCHESTRATOR_LARGE_MIGRATION_BROWSER ' +
        JSON.stringify({ ...archive, resumeMs: resumed.elapsedMs, writes: resumed.writes }),
    );

    // A second isolated profile exercises forced worker termination, without closing Chrome.
    await browser.close();
    browser = undefined;
    page = await launch('terminated-worker-profile');
    await decide(page, 'accepted', 0);
    await send(page, { action: 'orchestrator-large-seed' });
    const oldWorker = await send(page, { action: 'orchestrator-worker-identity' });
    const pending = send(page, {
      action: 'orchestrator-large-migrate',
      revision: 1,
      interrupt: 'terminate',
    }).then(
      () => false,
      () => true,
    );
    await page.waitForFunction(
      async () =>
        (await globalThis.chrome.storage.local.get('fixtureMigrationPaused'))
          .fixtureMigrationPaused === true,
      { polling: 100, timeout: 60000 },
    );
    const cdp = await page.createCDPSession();
    try {
      await cdp.send('ServiceWorker.enable');
      // Stop only this isolated fixture's workers; no browser/profile restart.
      await cdp.send('ServiceWorker.stopAllWorkers');
      const disconnected = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
      ]);
      assert.equal(disconnected, true, 'Interrupted RPC must not acknowledge success');
    } finally {
      await cdp.detach();
    }
    const newWorker = await send(page, { action: 'orchestrator-worker-identity' });
    assert.notEqual(newWorker, oldWorker, 'Worker must have been replaced');
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'copying',
    });
    const interrupted = await send(page, { action: 'orchestrator-large-progress' });
    assert.deepEqual(interrupted.counts, [1, 40, 40]);
    assert.equal(interrupted.copied, true);
    assert.equal(interrupted.pending, true);
    assert.ok(interrupted.writes > 2 && interrupted.writes < 42);
    const recovered = await send(page, { action: 'orchestrator-v2-compatibility', revision: 1 });
    assert.deepEqual(await send(page, { action: 'orchestrator-large-verify' }), {
      counts: [0, 0, 0],
      summaries: 40,
      writes: 44,
    });
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'ready',
    });
    console.log('ORCHESTRATOR_V2_COMPATIBILITY copying=true workerReplacement=true');
    console.log(
      'ORCHESTRATOR_WORKER_TERMINATION ' +
        JSON.stringify({ replaced: true, resumeMs: recovered.elapsedMs, writes: recovered.writes }),
    );

    await browser.close();
    browser = undefined;
    page = await launch('paged-cleanup-profile');
    await decide(page, 'accepted', 0);
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    await send(page, {
      action: 'orchestrator-seed',
      data: { projects: rows, tasks: [], summaries: [{ id: 's' }] },
    });
    const clearPage = (generation, records, next, extra = {}) =>
      send(page, {
        action: 'orchestrator-clear-page',
        revision: 1,
        kind: 'projects',
        generation,
        rows: records,
        next,
        ...extra,
      });
    const remaining = () => send(page, { action: 'orchestrator-source', revision: 1 });
    await assert.rejects(clearPage(2, rows, null), /receipt conflict/);
    await assert.rejects(clearPage(1, rows.slice(0, 2), 'b', { corrupt: true }), /source mismatch/);
    assert.deepEqual((await remaining()).projects, rows);
    await assert.rejects(clearPage(1, rows.slice(0, 2), null), /source mismatch/);
    assert.deepEqual((await remaining()).projects, rows);
    assert.equal(await clearPage(1, rows.slice(0, 2), 'b'), 1);
    assert.deepEqual((await remaining()).projects, [rows[2]]);
    await browser.close();
    browser = undefined;
    page = await launch('paged-cleanup-profile');
    assert.equal(await clearPage(1, rows.slice(0, 2), 'b'), 1);
    assert.deepEqual((await remaining()).projects, [rows[2]]);
    await assert.rejects(clearPage(3, [rows[2]], null), /receipt conflict/);
    assert.equal(await clearPage(2, [rows[2]], null), 2);
    assert.deepEqual((await remaining()).projects, []);
    await assert.rejects(clearPage(1, rows.slice(0, 2), 'b'), /receipt conflict/);
    assert.equal(await clearPage(3, [], null, { kind: 'tasks' }), 3);
    const finishCleanup = (generation) =>
      send(page, { action: 'orchestrator-finish-paged-cleanup', revision: 1, generation });
    await assert.rejects(finishCleanup(3), /final cleanup receipt mismatch/);
    assert.equal(await clearPage(4, [{ id: 's' }], null, { kind: 'summaries' }), 4);
    await assert.rejects(finishCleanup(3), /final cleanup receipt mismatch/);
    assert.equal(await finishCleanup(4), 4);
    await assert.rejects(
      clearPage(5, [], null, { kind: 'summaries' }),
      /cleanup protocol conflict/,
    );
    await assert.rejects(
      send(page, {
        action: 'orchestrator-clear-hashed',
        revision: 1,
        data: { projects: [], tasks: [], summaries: [] },
      }),
      /cleanup protocol conflict/,
    );
    console.log('ORCHESTRATOR_CLEANUP_PROTOCOL_ISOLATION v2=true v3=true');
    await browser.close();
    browser = undefined;
    page = await launch('paged-cleanup-profile');
    assert.equal(await finishCleanup(4), 4);
    assert.deepEqual(await remaining(), { projects: [], tasks: [], summaries: [] });
    await decide(page, 'revoked', 1);
    await assert.rejects(clearPage(5, [], null, { kind: 'summaries' }), /not authorized/);
    await assert.rejects(finishCleanup(4), /not authorized/);
    console.log(
      'ORCHESTRATOR_FINAL_PAGED_RECEIPT empty=true generation=true restart=true consent=true',
    );
    console.log('ORCHESTRATOR_PAGED_CLEANUP rollback=true replay=true sequence=true consent=true');

    await browser.close();
    browser = undefined;
    page = await launch('v3-migration-profile');
    await decide(page, 'accepted', 0);
    const v3Archive = await send(page, { action: 'orchestrator-large-seed' });
    const advance = (interrupt) =>
      send(page, { action: 'orchestrator-v3-advance', revision: 1, interrupt });
    const v3Progress = () => send(page, { action: 'orchestrator-v3-progress' });
    const timings = [];
    async function terminateV3(phase, request) {
      const old = await send(page, { action: 'orchestrator-worker-identity' });
      const pending = request().then(
        () => false,
        () => true,
      );
      await page.waitForFunction(
        async (expected) =>
          (await globalThis.chrome.storage.local.get('fixtureV3Paused')).fixtureV3Paused ===
          expected,
        { polling: 100, timeout: 60000 },
        phase,
      );
      const cdp = await page.createCDPSession();
      try {
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        assert.equal(
          await Promise.race([
            pending,
            new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
          ]),
          true,
        );
      } finally {
        await cdp.detach();
      }
      assert.notEqual(await send(page, { action: 'orchestrator-worker-identity' }), old);
    }
    timings.push((await advance()).elapsedMs); // initialize
    while ((await v3Progress()).copy.counts[1] < 20) {
      timings.push((await advance()).elapsedMs);
    }
    const beforeCopy = await v3Progress();
    assert.equal(beforeCopy.copy.counts[1], 20);
    await terminateV3('copy', () => advance('copy'));
    assert.deepEqual(await v3Progress(), beforeCopy);
    const copyResume = await advance();
    timings.push(copyResume.elapsedMs);
    assert.ok((await v3Progress()).copy.counts[1] > 20);
    // Complete copy and verification, but do not delete any source data yet.
    for (let index = 0; index < 100; index++) {
      const state = await v3Progress();
      if (state.verification?.phase === 3) break;
      const result = await advance();
      assert.ok(['copying', 'verifying'].includes(result.phase));
      timings.push(result.elapsedMs);
    }
    const beforeCleanup = await v3Progress();
    assert.equal(beforeCleanup.verification.phase, 3);
    assert.deepEqual(beforeCleanup.counts, [1, 40, 40]);
    assert.equal(beforeCleanup.root, null);
    await terminateV3('cleanup', () => advance('cleanup'));
    const afterDeletion = await v3Progress();
    assert.deepEqual(afterDeletion.counts, [0, 40, 40]);
    assert.equal(afterDeletion.cleanup, null);
    assert.equal(afterDeletion.writes, beforeCleanup.writes + 1);
    const cleanupResume = await advance();
    timings.push(cleanupResume.elapsedMs);
    const afterReplay = await v3Progress();
    assert.equal(afterReplay.cleanup.generation, 1);
    assert.deepEqual(afterReplay.counts, afterDeletion.counts);
    let status;
    for (let index = 0; index < 100; index++) {
      status = await advance();
      timings.push(status.elapsedMs);
      if (status.ready) break;
      assert.equal(status.phase, 'cleaning');
    }
    assert.equal(status.ready, true);
    assert.deepEqual(await send(page, { action: 'orchestrator-marker' }), {
      orchestratorVaultState: 'ready',
    });
    const v3Result = await send(page, { action: 'orchestrator-v3-verify' });
    assert.deepEqual(v3Result.counts, [0, 0, 0]);
    assert.equal(v3Result.tasks, 40);
    assert.equal(v3Result.pages, beforeCleanup.copy.generation);
    await browser.close();
    browser = undefined;
    page = await launch('v3-migration-profile');
    assert.equal((await advance()).ready, true);
    assert.deepEqual(await send(page, { action: 'orchestrator-v3-verify' }), v3Result);
    console.log(
      'ORCHESTRATOR_V3_BROWSER ' +
        JSON.stringify({
          ...v3Archive,
          ...v3Result,
          maxAdvanceMs: Math.max(...timings),
          copyResumeMs: copyResume.elapsedMs,
          cleanupResumeMs: cleanupResume.elapsedMs,
          workerTerminations: 2,
        }),
    );
  } finally {
    if (browser) await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
