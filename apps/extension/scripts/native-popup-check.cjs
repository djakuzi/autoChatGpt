/* global chrome, document, innerWidth, innerHeight, openOrchestratorStore */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { prepareDraftRegression } = require('./privacy-regression-fixture.cjs');
const checkOrchestrator = require('./orchestrator-check.cjs');
const checkDraft = require('./orchestrator-draft-check.cjs');
const checkDraftTransport = require('./orchestrator-transport-check.cjs');
const checkSmartTask = require('./smart-task-browser-check.cjs');
const checkProtectedOrchestrator = require('./orchestrator-protected-check.cjs');

async function main() {
  const source = path.resolve(__dirname, '../dist');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-native-'));
  const profile = path.join(temp, 'profile');
  const output = path.resolve(__dirname, '../artifacts/visual');
  fs.mkdirSync(output, { recursive: true });
  let browser;
  try {
    const dist = prepareDraftRegression(source, temp);
    const options = {
      headless: false,
      userDataDir: profile,
      defaultViewport: null,
      pipe: true,
      enableExtensions: [dist],
      args: ['--no-sandbox', '--window-size=1280,900'],
    };
    browser = await puppeteer.launch(options);
    const workerTarget = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
      { timeout: 30000 },
    );
    const worker = await workerTarget.worker();
    assert.ok(worker, 'Installed extension worker missing');
    const url = new URL(workerTarget.url());
    const origin = url.protocol + '//' + url.host;
    const popupUrl = origin + '/popup.html';
    const privacy = await browser.newPage();
    await privacy.goto(origin + '/privacy.html');
    await privacy.waitForFunction(
      () =>
        document.querySelector('#privacy-status')?.textContent ===
        'Политика ещё не вступила в силу',
    );
    assert.equal(await privacy.$eval('#privacy-accept', (node) => node.disabled), true);
    assert.equal(await privacy.$eval('#privacy-decline', (node) => node.disabled), true);
    const rejected = await privacy.evaluate(() =>
      chrome.runtime.sendMessage({
        type: 'PRIVACY_CONSENT',
        action: 'decide',
        decision: 'accepted',
        version: '0.1',
        expectedRevision: 0,
      }),
    );
    assert.equal(rejected.ok, false);
    assert.equal(
      await worker.evaluate(
        async () => (await chrome.storage.local.get('privacyConsent')).privacyConsent,
      ),
      undefined,
    );
    await privacy.screenshot({ path: path.join(output, 'privacy-draft-fixture.png') });
    await privacy.close();
    console.log('PRIVACY_DRAFT_FIXTURE draft=blocked storedConsent=false');
    const [tab] = await browser.pages();
    await tab.goto('about:blank');
    for (const theme of ['light', 'dark']) {
      await worker.evaluate(async (theme) => {
        await chrome.storage.local.set({ settings: { theme } });
        await chrome.action.openPopup();
      }, theme);
      const target = await browser.waitForTarget((target) => target.url() === popupUrl);
      const popup = await target.asPage();
      await popup.waitForFunction(
        () => document.querySelector('#phase')?.textContent === 'Не удалось подключиться',
      );
      const geometry = await popup.evaluate(() => {
        const rect = (selector) => {
          const { width, height, top, bottom } = document
            .querySelector(selector)
            .getBoundingClientRect();
          return { width, height, top, bottom };
        };
        return {
          width: innerWidth,
          height: innerHeight,
          theme: document.documentElement.dataset.theme,
          header: rect('.popup-header'),
          panel: rect('.run-panel'),
          footer: rect('.popup-footer'),
        };
      });
      console.log('NATIVE_POPUP ' + JSON.stringify(geometry));
      assert.ok(geometry.width >= 390 && geometry.width <= 410, 'Native popup width collapsed');
      assert.ok(geometry.height >= 500 && geometry.height <= 600, 'Native popup height collapsed');
      assert.equal(geometry.theme, theme);
      assert.ok(geometry.header.height > 30 && geometry.panel.height > 80);
      assert.ok(geometry.footer.bottom <= geometry.height + 1, 'Footer outside native popup');
      await popup.screenshot({ path: path.join(output, 'native-popup-' + theme + '.png') });
      await popup.close();
    }
    await checkOrchestrator(browser, origin, output);
    await checkDraft(browser, origin, dist);
    await browser.close();
    browser = null;
    browser = await puppeteer.launch(options);
    const restartedWorker = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
      { timeout: 30000 },
    );
    const restartedUrl = new URL(restartedWorker.url());
    const restartedOrigin = restartedUrl.protocol + '//' + restartedUrl.host;
    assert.equal(restartedOrigin, origin, 'Extension identity changed after restart');
    const page = await browser.newPage();
    await page.goto(restartedOrigin + '/orchestrator.html');
    await page.waitForFunction(() => !document.querySelector('#new-project').disabled);
    const persisted = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const projects = await store.projects();
        const released = await store.task('github-first');
        const queued = await store.task('github-second');
        const recovered = await store.task('concurrency-task');
        const paused = projects.find((project) => project.id === 'pause-fixture');
        const held = await store.task('pause-fourth');
        return {
          projects: projects.length,
          released: released.state,
          verification: released.verification.method,
          next: queued.state,
          recovered: recovered.state,
          history: recovered.sessionHistory.length,
          paused: paused.queuePaused,
          held: held.state,
        };
      } finally {
        store.close();
      }
    });
    assert.equal(persisted.projects, 4);
    assert.equal(persisted.paused, true);
    assert.equal(persisted.held, 'queued');
    assert.equal(persisted.released, 'completed');
    assert.equal(persisted.verification, 'github');
    assert.equal(persisted.next, 'running');
    assert.equal(persisted.recovered, 'running');
    assert.equal(persisted.history, 1);
    console.log('ORCHESTRATOR_RESTART ' + JSON.stringify(persisted));
    const existing = await browser.newPage();
    await existing.goto(origin + '/options.html');
    await existing.waitForFunction(
      () => document.documentElement.dataset.privacyAccess === 'allowed',
    );
    // The restarted worker may suspend; the fixture writes its marker from the open page.
    await existing.evaluate(() =>
      chrome.storage.local.set({
        privacyStopPending: { version: '0.1', decision: 'revoked', expectedRevision: 0 },
      }),
    );
    for (const current of [page, existing]) {
      await current.waitForFunction(
        () => document.documentElement.dataset.privacyAccess === 'blocked',
      );
      assert.equal(await current.$eval('main', (node) => node.getClientRects().length), 0);
    }
    await existing.close();
    for (const view of ['popup', 'options', 'dashboard', 'orchestrator']) {
      const blocked = await browser.newPage();
      await blocked.goto(origin + '/' + view + '.html');
      await blocked.waitForSelector('.privacy-block', { visible: true });
      assert.equal(await blocked.$eval('main', (node) => node.getClientRects().length), 0);
      assert.equal(
        await blocked.$eval('.privacy-block a', (node) => node.textContent),
        'Конфиденциальность',
      );
      await blocked.screenshot({ path: path.join(output, 'privacy-blocked-' + view + '.png') });
      await blocked.close();
    }
    console.log('PRIVACY_PAGES initialDenied=4 existingHalted=2');
    await page.close();
    await browser.close();
    browser = null;
    await checkDraftTransport(dist);
    await checkSmartTask(dist);
    await checkProtectedOrchestrator(dist);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
