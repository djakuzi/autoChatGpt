/* global chrome, document, indexedDB, openOrchestratorStore, orchestratorDefaultWorkflow, orchestratorSummary, uiNoticeHistory */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

module.exports = async function checkProtectedOrchestrator(dist) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-protected-orchestrator-'));
  const extension = path.join(temp, 'extension');
  let browser;
  try {
    fs.cpSync(dist, extension, { recursive: true });
    const backgroundPath = path.join(extension, 'background.js');
    const original = fs.readFileSync(backgroundPath, 'utf8');
    // Enable only the isolated fixture policy; the built production policy is inactive.
    const policy = /version:["']0\.1["'],active:(?:!1|false)/g;
    assert.equal([...original.matchAll(policy)].length, 1, 'Fixture policy switch not unique');
    const fetchFixture = `
      ;(() => {
        globalThis.fetch = async (url, options) => {
          const { fixtureNetworkRequests: previous = [] } =
            await chrome.storage.session.get('fixtureNetworkRequests');
          const entry = {
            url: String(url),
            method: options?.method,
            credentials: options?.credentials,
            redirect: options?.redirect,
            cache: options?.cache,
            hasBody: options?.body !== undefined && options.body !== null,
            hasHeaders: options?.headers !== undefined,
          };
          await chrome.storage.session.set({ fixtureNetworkRequests: [...previous, entry] });
          if (entry.url !== 'https://api.github.com/repos/fixture/cancellation/releases/tags/v1.0.0')
            throw Error('Unexpected fixture network destination');
          await chrome.storage.session.set({ fixtureGitHubStarted: true });
          return new Promise((resolve, reject) => {
            const abort = () => {
              chrome.storage.session.set({
                fixtureGitHubAbort: options.signal.reason?.name || 'unknown',
              }).then(() => reject(options.signal.reason), reject);
            };
            if (options.signal.aborted) abort();
            else options.signal.addEventListener('abort', abort, { once: true });
          });
        };
      })();
    `;
    fs.writeFileSync(
      backgroundPath,
      original.replace(policy, 'version:"0.1",active:!0') + fetchFixture,
    );
    // Inject only in the isolated installed-extension fixture, not the release bundle.
    const uiPath = path.join(extension, 'orchestrator.js');
    const transportFixture = `
      ;(() => {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async (...args) => {
          const result = await original(...args);
          const message = args[0];
          if (message?.type !== 'ORCHESTRATOR_DATA' ||
              message.operation !== 'migrationAdvance' || !result?.ok || result.result.ready)
            return result;
          const { fixtureMigrationTransport: mode } =
            await chrome.storage.session.get('fixtureMigrationTransport');
          if (mode === 'lose') {
            await chrome.storage.session.set({ fixtureMigrationTransport: 'lost' });
            throw Error('Private fixture lost response');
          }
          if (mode === 'hold') {
            await chrome.storage.session.set({ fixtureMigrationTransport: 'held' });
            while ((await chrome.storage.session.get('fixtureMigrationTransport'))
              .fixtureMigrationTransport === 'held')
              await new Promise(resolve => setTimeout(resolve, 25));
          }
          return result;
        };
      })();
    `;
    fs.writeFileSync(uiPath, transportFixture + fs.readFileSync(uiPath, 'utf8'));
    const options = {
      headless: false,
      userDataDir: path.join(temp, 'profile'),
      pipe: true,
      enableExtensions: [extension],
      args: ['--no-sandbox'],
    };
    async function launch() {
      browser = await puppeteer.launch(options);
      const target = await browser.waitForTarget(
        (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
        { timeout: 30000 },
      );
      return target.url().replace(/\/background\.js$/, '');
    }
    const origin = await launch();
    const page = await browser.newPage();
    await page.goto(origin + '/orchestrator.html');
    await page.waitForSelector('.privacy-block', { visible: true });
    // Seed valid v1 data as a fixture, simulating a previously installed legacy version.
    await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        await store.saveProject({
          id: 'legacy-fixture',
          name: 'Private migrated project',
          projectRoute: '/g/protected-fixture',
          context: 'Private legacy context',
          confirmedMembership: true,
          workflow: orchestratorDefaultWorkflow().map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/protected-fixture/c/' + node.id,
          })),
        });
        await store.enqueue('legacy-fixture', 'legacy-task', 'Private migrated task');
        await store.saveProject({
          id: 'verification-fixture',
          name: 'Verification fixture',
          projectRoute: '/g/verification-fixture',
          context: 'Cancellation fixture',
          confirmedMembership: true,
          githubRepo: 'fixture/cancellation',
          workflow: orchestratorDefaultWorkflow().map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/verification-fixture/c/verify-' + node.id,
          })),
        });
        await store.enqueue('verification-fixture', 'verify-task', 'Verify release');
        // Seed an already approved release without contacting GitHub.
        const task = {
          ...(await store.task('verify-task')),
          state: 'awaiting_verification',
          agentId: 'release',
          revision: 'a'.repeat(40),
          approvedRevision: 'a'.repeat(40),
          releaseTag: 'v1.0.0',
        };
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('auto-continue-orchestrator', 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(['tasks', 'summaries'], 'readwrite');
            tx.objectStore('tasks').put(task);
            tx.objectStore('summaries').put(orchestratorSummary(task));
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      } finally {
        store.close();
      }
    });
    const privacy = await browser.newPage();
    await privacy.goto(origin + '/privacy.html');
    const state = () =>
      privacy.evaluate(() =>
        chrome.runtime.sendMessage({ type: 'PRIVACY_CONSENT', action: 'get' }),
      );
    async function decide(decision, expectedRevision) {
      // The fixture uses the real trusted consent RPC, not a fake published policy URL.
      return privacy.evaluate(
        ({ decision, expectedRevision }) =>
          chrome.runtime.sendMessage({
            type: 'PRIVACY_CONSENT',
            action: 'decide',
            decision,
            version: '0.1',
            expectedRevision,
          }),
        { decision, expectedRevision },
      );
    }
    assert.equal((await state()).state.status, 'required');
    const accepted = await decide('accepted', 0);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.state.revision, 1);
    const premature = await page.evaluate(() =>
      chrome.runtime.sendMessage({
        type: 'ORCHESTRATOR_DATA',
        operation: 'projects',
        args: [],
        privacyRevision: 1,
      }),
    );
    assert.equal(premature.ok, false);
    assert.match(premature.reason, /migration incomplete/);
    await page.evaluate(() => chrome.storage.session.set({ fixtureMigrationTransport: 'lose' }));
    await page.bringToFront();
    await page.reload();
    await page.waitForSelector('#migration-retry', { visible: true });
    assert.equal(await page.$eval('#new-project', (node) => node.disabled), true);
    assert.equal(await page.$eval('#refresh', (node) => node.disabled), true);
    assert.match(await page.$eval('#migration-status', (node) => node.textContent), /Повторите/);
    assert.equal(
      await page.evaluate(
        async () =>
          (await chrome.storage.session.get('fixtureMigrationTransport')).fixtureMigrationTransport,
      ),
      'lost',
    );
    assert.deepEqual(
      await page.evaluate(() => chrome.storage.local.get('orchestratorVaultState')),
      { orchestratorVaultState: 'v3' },
    );
    await page.evaluate(() => chrome.storage.session.set({ fixtureMigrationTransport: 'hold' }));
    await page.click('#migration-retry');
    await page.waitForFunction(
      async () =>
        (await chrome.storage.session.get('fixtureMigrationTransport'))
          .fixtureMigrationTransport === 'held',
      { polling: 100 },
    );
    await privacy.bringToFront();
    const migrationRevoked = await decide('revoked', 1);
    assert.equal(migrationRevoked.ok, true);
    await page.bringToFront();
    await page.waitForSelector('.privacy-block', { visible: true });
    assert.equal(await page.$eval('main', (node) => node.childElementCount), 0);
    await page.evaluate(() =>
      chrome.storage.session.set({ fixtureMigrationTransport: 'released' }),
    );
    assert.equal(
      (
        await page.evaluate(() =>
          chrome.runtime.sendMessage({
            type: 'ORCHESTRATOR_DATA',
            operation: 'migrationAdvance',
            args: [],
            privacyRevision: 1,
          }),
        )
      ).ok,
      false,
    );
    assert.deepEqual(
      await page.evaluate(() => chrome.storage.local.get('orchestratorVaultState')),
      { orchestratorVaultState: 'v3' },
    );
    const migrationReaccepted = await decide('accepted', 2);
    assert.equal(migrationReaccepted.ok, true);
    assert.equal(migrationReaccepted.state.revision, 3);
    await page.bringToFront();
    await page.reload();
    try {
      await page.waitForFunction(() => !document.querySelector('#new-project').disabled, {
        polling: 100,
      });
    } catch (error) {
      console.error(
        'PROTECTED_ORCHESTRATOR_INIT',
        await page.evaluate(async () => ({
          access: document.documentElement.dataset.privacyAccess,
          notice: document.querySelector('#notice').textContent,
          visibility: document.visibilityState,
          newProjectDisabled: document.querySelector('#new-project').disabled,
          selectedProject: document.querySelector('#project-select').value,
          projectTitle: document.querySelector('#project-title').textContent,
          taskState: document.querySelector('#task-state').textContent,
          flags: await chrome.storage.local.get(['settingsVaultState', 'orchestratorVaultState']),
          settings: (
            await chrome.runtime.sendMessage({
              type: 'GLOBAL_SETTINGS',
              action: 'get',
              privacyRevision: 3,
            })
          )?.ok,
          projects: await chrome.runtime.sendMessage({
            type: 'ORCHESTRATOR_DATA',
            operation: 'projects',
            args: [],
            privacyRevision: 3,
          }),
        })),
      );
      throw error;
    }
    await page.waitForFunction(
      () => document.querySelector('#project-title').textContent === 'Private migrated project',
    );
    const call = (operation, args, privacyRevision = 3) =>
      page.evaluate((message) => chrome.runtime.sendMessage(message), {
        type: 'ORCHESTRATOR_DATA',
        operation,
        args,
        privacyRevision,
      });
    const migrated = await call('task', ['legacy-task']);
    assert.equal(migrated.ok, true);
    assert.equal(migrated.result.prompt, 'Private migrated task');
    assert.equal(migrated.result.state, 'running');
    assert.deepEqual(
      await page.evaluate(() => chrome.storage.local.get('orchestratorVaultState')),
      { orchestratorVaultState: 'ready' },
    );
    assert.equal((await call('task', ['legacy-task'], 0)).ok, false);
    assert.equal(await page.$eval('#migration-panel', (node) => node.hidden), true);
    assert.deepEqual((await call('migrationAdvance', [])).result, { phase: 'ready', ready: true });
    const cleanup = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('auto-continue-orchestrator', 3);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(['projects', 'tasks', 'summaries', 'migration'], 'readonly');
          const counts = ['projects', 'tasks', 'summaries'].map((key) =>
            tx.objectStore(key).count(),
          );
          const meta = tx.objectStore('migration');
          const receipt = meta.get('pageCleanupDone');
          const legacy = meta.get('cleanup');
          tx.oncomplete = () =>
            resolve({
              counts: counts.map((item) => item.result),
              receipt: receipt.result,
              legacy: legacy.result ?? null,
            });
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    });
    assert.deepEqual(cleanup.counts, [0, 0, 0]);
    assert.ok(Number.isSafeInteger(cleanup.receipt) && cleanup.receipt >= 3);
    assert.equal(cleanup.legacy, null);
    console.log(
      'ORCHESTRATOR_V3_PROTECTED_UI readyGate=true receipt=true lostResponse=true retry=true migrationRevoke=true',
    );
    await assert.rejects(
      page.evaluate(() => openOrchestratorStore()),
      /version/i,
    );
    await page.type('#task-prompt', 'Private queued task');
    await page.click('#task-form button[type="submit"]');
    await page.waitForFunction(() =>
      document.querySelector('#task-list').textContent.includes('Private queued task'),
    );
    const queued = await call('tasks', ['legacy-fixture']);
    assert.equal(queued.ok, true);
    assert.equal(queued.result.length, 2);
    assert.equal(queued.result.find((row) => row.title === 'Private queued task').state, 'queued');

    const readNetwork = () =>
      privacy.evaluate(async () => {
        const { fixtureNetworkRequests = [] } =
          await chrome.storage.session.get('fixtureNetworkRequests');
        return fixtureNetworkRequests;
      });
    assert.deepEqual(await readNetwork(), []);
    assert.equal((await call('verifyGitHub', ['verify-task', 1], 0)).ok, false);
    assert.deepEqual(await readNetwork(), []);
    const verification = call('verifyGitHub', ['verify-task', 1]);
    await privacy.bringToFront();
    await privacy.waitForFunction(async () => {
      const flags = await chrome.storage.session.get('fixtureGitHubStarted');
      return flags.fixtureGitHubStarted === true;
    });
    const requests = await readNetwork();
    assert.deepEqual(requests, [
      {
        url: 'https://api.github.com/repos/fixture/cancellation/releases/tags/v1.0.0',
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        hasBody: false,
        hasHeaders: false,
      },
    ]);
    let revoked = await decide('revoked', 3);
    assert.equal((await verification).ok, false);
    await privacy.waitForFunction(async () => {
      const flags = await chrome.storage.session.get('fixtureGitHubAbort');
      return flags.fixtureGitHubAbort === 'AbortError';
    });
    // The first stop may intentionally report pending until the RPC finishes.
    if (!revoked.ok) {
      const current = (await state()).state;
      assert.equal(current.status, 'revoked');
      assert.equal(current.stopPending, true);
      revoked = await privacy.evaluate(() =>
        chrome.runtime.sendMessage({
          type: 'PRIVACY_CONSENT',
          action: 'recover',
          version: '0.1',
          expectedRevision: 4,
        }),
      );
    }
    assert.equal(revoked.ok, true);
    assert.equal(revoked.state.status, 'revoked');
    assert.equal(revoked.state.stopPending, false);
    console.log('ORCHESTRATOR_FETCH_ABORT signal=AbortError response=blocked');
    await page.bringToFront();
    await page.waitForSelector('.privacy-block', { visible: true });
    assert.equal(await page.$eval('main', (node) => node.getClientRects().length), 0);
    assert.equal(await page.$eval('main', (node) => node.childElementCount), 0);
    assert.equal(await page.evaluate(() => uiNoticeHistory.length), 0);
    assert.equal((await call('task', ['legacy-task'])).ok, false);
    assert.equal((await call('verifyGitHub', ['verify-task', 1])).ok, false);
    assert.deepEqual(await readNetwork(), requests);
    console.log('ORCHESTRATOR_NETWORK_BOUNDARY getOnly=true noBody=true deniedBeforeAfter=true');

    await browser.close();
    browser = null;
    assert.equal(await launch(), origin);
    console.log('ORCHESTRATOR_PROTECTED_RESTART worker=true');
    const restartedPrivacy = await browser.newPage();
    await restartedPrivacy.goto(origin + '/privacy.html');
    // Wait for the restarted worker to confirm persisted consent before issuing a decision.
    await restartedPrivacy.waitForFunction(
      () => document.querySelector('#privacy-status').textContent === 'Согласие отозвано',
    );
    console.log('ORCHESTRATOR_PROTECTED_RESTART revoked=true');
    const reaccepted = await restartedPrivacy.evaluate(async () => {
      let timer;
      try {
        return await Promise.race([
          chrome.runtime.sendMessage({
            type: 'PRIVACY_CONSENT',
            action: 'decide',
            decision: 'accepted',
            version: '0.1',
            expectedRevision: 4,
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Restart consent RPC timed out')), 15000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
    assert.equal(reaccepted.ok, true);
    assert.equal(reaccepted.state.revision, 5);
    const restarted = await browser.newPage();
    await restarted.goto(origin + '/orchestrator.html');
    await restarted.waitForFunction(() => !document.querySelector('#new-project').disabled);
    await restarted.waitForFunction(() =>
      document.querySelector('#task-list').textContent.includes('Private queued task'),
    );
    const persisted = await restarted.evaluate(() =>
      chrome.runtime.sendMessage({
        type: 'ORCHESTRATOR_DATA',
        operation: 'tasks',
        args: ['legacy-fixture'],
        privacyRevision: 5,
      }),
    );
    assert.equal(persisted.ok, true);
    assert.equal(persisted.result.length, 2);
    const interrupted = await restarted.evaluate(() =>
      chrome.runtime.sendMessage({
        type: 'ORCHESTRATOR_DATA',
        operation: 'task',
        args: ['verify-task'],
        privacyRevision: 5,
      }),
    );
    assert.equal(interrupted.ok, true);
    assert.equal(interrupted.result.state, 'awaiting_verification');
    assert.ok(interrupted.result.verificationClaim);
    assert.equal(interrupted.result.verificationAttempts.at(-1).status, 'checking');
    console.log('ORCHESTRATOR_PROTECTED_UI migration=true worker=true revoked=true restart=true');

    const deleteCall = (operation, args) =>
      restarted.evaluate((message) => chrome.runtime.sendMessage(message), {
        type: 'ORCHESTRATOR_DATA',
        operation,
        args,
        privacyRevision: 5,
      });
    const target = await deleteCall('task', ['legacy-task']);
    assert.equal(target.ok, true);
    assert.equal((await deleteCall('removeTask', ['legacy-task'])).ok, false);
    assert.equal(
      (await deleteCall('cancel', ['legacy-task', target.result.step, target.result.state])).ok,
      true,
    );
    assert.equal((await deleteCall('removeTask', ['legacy-task'])).ok, true);
    assert.equal((await deleteCall('task', ['legacy-task'])).ok, false);
    const remaining = await deleteCall('tasks', ['legacy-fixture']);
    assert.equal(remaining.ok, true);
    assert.equal(remaining.result.length, 1);
    const projects = await deleteCall('projects', []);
    assert.equal(projects.ok, true);
    const project = projects.result.find((row) => row.id === 'legacy-fixture');
    assert.ok(project);
    assert.equal((await deleteCall('removeProject', [project.id, project.version ?? 0])).ok, false);
    const queuedTask = await deleteCall('task', [remaining.result[0].id]);
    assert.equal(queuedTask.ok, true);
    assert.equal(
      (
        await deleteCall('cancel', [
          queuedTask.result.id,
          queuedTask.result.step,
          queuedTask.result.state,
        ])
      ).ok,
      true,
    );
    const refreshed = await deleteCall('projects', []);
    const version = refreshed.result.find((row) => row.id === project.id).version ?? 0;
    assert.equal((await deleteCall('removeProject', [project.id, version])).ok, true);
    assert.equal((await deleteCall('task', [queuedTask.result.id])).ok, false);
    const after = await deleteCall('projects', []);
    assert.deepEqual(
      after.result.map((row) => row.id),
      ['verification-fixture'],
    );
    assert.equal((await deleteCall('task', ['verify-task'])).ok, true);
    console.log('ORCHESTRATOR_PROTECTED_DELETE task=true project=true unrelated=true');

    // Exercise Chrome's uninstall path in the disposable profile, never a user profile.
    // Reinstall the same unpacked path/ID without removing profile files ourselves.
    const beforeUninstall = await restarted.evaluate(async () => ({
      local: Object.keys(await chrome.storage.local.get(null)).sort(),
      databases: (await indexedDB.databases()).map((item) => item.name).sort(),
    }));
    assert.ok(beforeUninstall.local.includes('privacyConsent'));
    assert.ok(beforeUninstall.local.includes('orchestratorVaultState'));
    const databases = [
      'auto-continue-orchestrator',
      'auto-continue-vault-data',
      'auto-continue-vault-keys',
    ];
    for (const name of databases) assert.ok(beforeUninstall.databases.includes(name));
    await restarted.evaluate(() => chrome.storage.local.set({ fixtureUninstall: 'private' }));
    const extensionId = new URL(origin).hostname;
    await restarted.close();
    await restartedPrivacy.close();
    await browser.uninstallExtension(extensionId);
    await browser.close();
    browser = null;
    assert.equal(await launch(), origin);
    const reinstalled = await browser.newPage();
    await reinstalled.goto(origin + '/privacy.html');
    const afterUninstall = await reinstalled.evaluate(async () => ({
      local: Object.keys(await chrome.storage.local.get(null)),
      databases: (await indexedDB.databases()).map((item) => item.name),
      consent: await chrome.runtime.sendMessage({ type: 'PRIVACY_CONSENT', action: 'get' }),
    }));
    for (const key of [...beforeUninstall.local, 'fixtureUninstall'])
      assert.ok(!afterUninstall.local.includes(key), 'Local data retained after uninstall: ' + key);
    for (const name of databases)
      assert.ok(
        !afterUninstall.databases.includes(name),
        'Database retained after uninstall: ' + name,
      );
    assert.equal(afterUninstall.consent.ok, true);
    assert.equal(afterUninstall.consent.state.status, 'required');
    assert.equal(afterUninstall.consent.state.revision, 0);
    console.log('ORCHESTRATOR_UNINSTALL sameId=true local=true databases=true consentReset=true');
  } finally {
    if (browser) await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
