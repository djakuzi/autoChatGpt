/* global indexedDB, document, chrome, openOrchestratorStore, innerWidth, innerHeight, getComputedStyle, HTMLAnchorElement */
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function checkOrchestrator(browser, origin, output) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const validationErrors = [];
  const recordValidationError = (text) => {
    if (/invalid form control.*not focusable/i.test(text)) validationErrors.push(text);
  };
  page.on('console', (message) => recordValidationError(message.text()));
  const client = await page.target().createCDPSession();
  client.on('Log.entryAdded', ({ entry }) => recordValidationError(entry.text));
  try {
    await client.send('Log.enable');
    await page.goto(origin + '/orchestrator.html');
    await page.waitForFunction(() => !document.querySelector('#new-project').disabled);
    assert.equal(await page.$eval('#project-empty', (hint) => hint.hidden), false);
    assert.equal(await page.$eval('.project-selection', (selection) => selection.hidden), true);
    assert.equal(await page.$eval('#project-view', (view) => view.hidden), true);
    await page.click('#new-project');
    await page.waitForFunction(() => !document.querySelector('#project-editor').hidden);
    await page.type('#project-name', 'Orchestrator fixture');
    await page.type('#project-route', 'https://chatgpt.com/g/fixture/project?source=sidebar');
    await page.type('#project-context', 'Fixture instructions and AGENTS.md');
    assert.equal(await page.$$eval('.orchestrator-agent', (roles) => roles.length), 5);
    assert.equal(await page.$$eval('.orchestrator-agent[open]', (roles) => roles.length), 0);
    await page.click('[data-agent-id="manager"] > summary');
    await page.click('[data-agent-id="planner"] > summary');
    assert.equal(await page.$$eval('.orchestrator-agent[open]', (roles) => roles.length), 1);
    await page.$eval('#membership', (input) => input.scrollIntoView({ block: 'center' }));
    await page.click('#membership');
    assert.equal(await page.$eval('#membership', (input) => input.checked), true);
    await page.click('#project-form button[type="submit"]');
    await page.waitForFunction(
      () =>
        document.querySelector('[data-agent-id="manager"]').open &&
        document.querySelector('#notice').getAttribute('role') === 'alert',
    );
    await page.waitForFunction(
      () =>
        document.activeElement ===
        document.querySelector('[data-agent-id="manager"] [data-chat-url]'),
    );
    const invalidRoles = await page.$$eval(
      '[data-chat-url]',
      (inputs) => inputs.filter((input) => !input.validity.valid).length,
    );
    assert.equal(invalidRoles, 5, 'Collapsed roles must retain native validation');
    const feedback = await page.evaluate(() => {
      const box = document.querySelector('.ui-notice');
      document.querySelector('#membership').scrollIntoView({ block: 'center' });
      const rect = box.getBoundingClientRect();
      return {
        visible: !box.hidden && rect.top >= 0 && rect.bottom <= innerHeight,
        fixed: getComputedStyle(box).position === 'fixed',
        count: document.querySelectorAll('.orchestrator-agent[open]').length,
      };
    });
    assert.deepEqual(feedback, { visible: true, fixed: true, count: 1 });
    assert.equal(
      await page.$eval('#notice', (notice) => notice.textContent),
      'Manager · Существующий чат · Заполните поле.',
    );
    assert.equal(
      await page.$eval('[data-agent-id="manager"] .field-error', (error) => error.textContent),
      'Заполните поле.',
    );
    await page.screenshot({ path: path.join(output, 'orchestrator-agent-error.png') });
    await page.click('.ui-notice-close');
    assert.equal(await page.$eval('.ui-notice', (box) => box.hidden), true);
    assert.equal(await page.$eval('.notice-count', (count) => count.textContent), '1');
    await page.click('[data-notice-center]');
    assert.equal(await page.$eval('.notice-history', (dialog) => dialog.open), true);
    assert.equal(
      await page.$$eval('.notice-history-list li[data-tone="error"]', (rows) => rows.length),
      1,
    );
    await page.click('.notice-history .button');
    await page.waitForFunction(() => !document.querySelector('.notice-history'));
    assert.equal(await page.$eval('.notice-count', (count) => count.hidden), true);
    await page.$eval('[data-agent-id="manager"] [data-chat-url]', (input) => {
      input.value = 'https://chatgpt.com/g/fixture/c/0';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('#project-form button[type="submit"]');
    await page.waitForFunction(
      () =>
        document.activeElement ===
        document.querySelector('[data-agent-id="planner"] [data-chat-url]'),
    );
    assert.equal(await page.$$eval('.orchestrator-agent[open]', (roles) => roles.length), 1);
    assert.equal(await page.$eval('#project-editor', (editor) => editor.hidden), false);
    await page.click('.ui-notice-close');
    await page.evaluate(() => {
      for (const [index, input] of document.querySelectorAll('[data-chat-url]').entries()) {
        input.value = 'https://chatgpt.com/g/fixture/c/' + index;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    assert.equal(
      await page.$$eval('.agent-chat-state[data-assigned="true"]', (roles) => roles.length),
      5,
    );
    await page.evaluate(() => {
      for (const role of document.querySelectorAll('.orchestrator-agent')) role.open = false;
      document.querySelector('#agent-editor').scrollIntoView({ block: 'center' });
    });
    await page.screenshot({ path: path.join(output, 'orchestrator-agent-editor.png') });
    for (const width of [320, 375, 768, 901, 1200]) {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const geometry = await page.evaluate(() => {
        const name = document.querySelector('.agent-name');
        const original = name.textContent;
        name.textContent = 'LongRoleName'.repeat(8);
        const result = {
          width: document.documentElement.scrollWidth,
          viewport: innerWidth,
          transitionVisible:
            getComputedStyle(document.querySelector('.agent-transition')).display !== 'none',
        };
        name.textContent = original;
        return result;
      });
      assert.ok(geometry.width <= width + 1, JSON.stringify(geometry));
      assert.equal(geometry.transitionVisible, true);
      assert.equal(geometry.viewport, width);
      if (width === 375) {
        await page.$eval('#agent-editor', (editor) => editor.scrollIntoView({ block: 'center' }));
        await page.screenshot({ path: path.join(output, 'orchestrator-agent-narrow.png') });
      }
    }
    await client.send('Emulation.clearDeviceMetricsOverride');
    const saveReady = await page.evaluate(() => {
      const form = document.querySelector('#project-form');
      const button = form.querySelector('button[type="submit"]');
      button.scrollIntoView({ block: 'center' });
      const rect = button.getBoundingClientRect();
      return {
        invalid: [...form.elements]
          .filter((control) => control.willValidate && !control.validity.valid)
          .map((control) => control.id || control.closest('[data-agent-id]')?.dataset.agentId),
        hit: button.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
        ),
        busy: document.querySelector('main').getAttribute('aria-busy'),
      };
    });
    assert.deepEqual(saveReady, { invalid: [], hit: true, busy: 'false' });
    await page.click('#project-form button[type="submit"]');
    try {
      await page.waitForFunction(
        () => document.querySelector('#project-title').textContent === 'Orchestrator fixture',
        { timeout: 5000 },
      );
    } catch (error) {
      console.error(
        'PROJECT_SAVE_UI',
        await page.evaluate(() => ({
          notice: document.querySelector('#notice').textContent,
          membership: document.querySelector('#membership').checked,
          editor: document.querySelector('#project-editor').hidden,
          busy: document.querySelector('main').getAttribute('aria-busy'),
          title: document.querySelector('#project-title').textContent,
        })),
      );
      throw error;
    }
    await page.waitForFunction(() => !document.querySelector('#edit-project').disabled);
    assert.equal(await page.$eval('#project-empty', (hint) => hint.hidden), true);
    assert.equal(await page.$eval('#project-locked-hint', (hint) => hint.hidden), true);
    assert.equal(await page.$eval('#start-next', (button) => button.disabled), true);
    await page.click('#edit-project');
    await page.waitForFunction(() => !document.querySelector('#project-editor').hidden);
    await page.$eval('#project-name', (input) => (input.value = ''));
    await page.click('#project-form button[type="submit"]');
    assert.equal(
      await page.$eval('#project-name', (input) => input.getAttribute('aria-invalid')),
      'true',
    );
    await page.click('#cancel-editor');
    assert.equal(await page.$eval('.ui-notice', (box) => box.hidden), true);
    await page.click('#edit-project');
    await page.waitForFunction(() => !document.querySelector('#project-editor').hidden);
    const reopened = await page.$eval('#project-name', (input) => ({
      value: input.value,
      invalid: input.hasAttribute('aria-invalid'),
      described: input.hasAttribute('aria-describedby'),
    }));
    assert.deepEqual(reopened, { value: 'Orchestrator fixture', invalid: false, described: false });
    await page.click('#cancel-editor');
    await page.evaluate(() => document.documentElement.scrollTo(0, 0));
    const projectSpacing = await page.evaluate(() => {
      const header = document.querySelector('.project-panel .manager-section-heading');
      const selection = document.querySelector('.project-selection');
      return selection.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
    });
    assert.ok(projectSpacing >= 12, 'Project header and selection are too close');
    const emptyQueueLayout = await page.evaluate(() => {
      const view = document.querySelector('#project-view');
      const queue = view.querySelector('section');
      return {
        fullWidth:
          Math.abs(view.getBoundingClientRect().width - queue.getBoundingClientRect().width) <= 1,
        paginationHidden:
          getComputedStyle(document.querySelector('#prev-page').parentElement).display === 'none',
      };
    });
    assert.deepEqual(emptyQueueLayout, { fullWidth: true, paginationHidden: true });
    await page.screenshot({ path: path.join(output, 'orchestrator-projects.png') });
    await page.click('.project-overflow > summary');
    assert.equal(await page.$eval('.project-overflow', (menu) => menu.open), true);
    assert.equal(await page.$eval('#delete-project', (button) => button.disabled), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('.project-overflow', (menu) => menu.open), false);
    await page.click('#task-form button[type="submit"]');
    assert.equal(
      await page.$eval('#notice', (notice) => notice.textContent),
      'Новая задача · Заполните поле.',
    );
    assert.equal(
      await page.$eval('#task-prompt', (input) => input.getAttribute('aria-invalid')),
      'true',
    );
    assert.equal(await page.$$eval('#task-list button', (tasks) => tasks.length), 0);
    await page.click('.ui-notice-close');
    await page.type('#task-prompt', 'First task');
    await page.click('#task-form button[type="submit"]');
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Manager'),
    );
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    await page.type('#task-prompt', 'Second task');
    await page.click('#task-form button[type="submit"]');
    await page.waitForFunction(() => document.querySelectorAll('#task-list button').length === 2);
    assert.equal(await page.$eval('#project-locked-hint', (hint) => hint.hidden), false);
    assert.equal(await page.$eval('#edit-project', (button) => button.disabled), true);
    assert.equal(await page.$eval('#delete-project', (button) => button.disabled), true);
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    await page.click('#task-list button');
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Manager'),
    );

    const envelope = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const [project] = await store.projects();
        const [first] = await store.tasks(project.id);
        const task = await store.task(first.id);
        return JSON.stringify({
          version: 1,
          taskId: task.id,
          step: task.step,
          agentId: task.agentId,
          status: 'COMPLETE',
          output: 'Manager acceptance criteria',
        });
      } finally {
        store.close();
      }
    });
    await page.click('#handoff-form button[type="submit"]');
    assert.equal(
      await page.$eval('#notice', (notice) => notice.textContent),
      'Результат агента (JSON) · Заполните поле.',
    );
    assert.equal(
      await page.$eval('#handoff-result', (input) => input.getAttribute('aria-invalid')),
      'true',
    );
    await page.click('.ui-notice-close');
    await page.click('#refresh');
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    assert.equal(
      await page.$eval('#handoff-result', (input) => input.getAttribute('aria-invalid')),
      'true',
      'Refreshing the same task must retain current feedback',
    );
    await page.click('#task-list button:nth-of-type(2)');
    await page.waitForFunction(
      () => document.querySelector('#original-task').textContent === 'Second task',
    );
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    await page.click('#task-list button');
    await page.waitForFunction(
      () => document.querySelector('#original-task').textContent === 'First task',
    );
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    const handoffFeedback = await page.$eval('#handoff-result', (input) => ({
      invalid: input.hasAttribute('aria-invalid'),
      described: input.getAttribute('aria-describedby'),
      errors: input.closest('.field').querySelectorAll('.field-error').length,
    }));
    assert.deepEqual(handoffFeedback, {
      invalid: false,
      described: 'handoff-result-help',
      errors: 0,
    });
    await page.type('#handoff-result', envelope);
    await page.click('#handoff-form button[type="submit"]');
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Planner'),
    );
    for (const width of [320, 375, 768, 901, 1024, 1200]) {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const geometry = await page.evaluate(() => {
        const role = document.querySelector('#task-workflow span');
        const original = role.textContent;
        role.textContent = 'LongRoleName'.repeat(8);
        const result = {
          width: document.documentElement.scrollWidth,
          viewport: innerWidth,
          detail: document.querySelector('#task-detail').getBoundingClientRect().right,
        };
        role.textContent = original;
        return result;
      });
      assert.ok(
        geometry.width <= width + 1 && geometry.detail <= width + 1,
        JSON.stringify(geometry),
      );
      assert.equal(geometry.viewport, width);
      if (width === 375) {
        await page.$eval('#task-detail', (detail) => detail.scrollIntoView({ block: 'start' }));
        await page.screenshot({ path: path.join(output, 'orchestrator-task-narrow.png') });
      }
    }
    await client.send('Emulation.clearDeviceMetricsOverride');
    const concurrency = await page.evaluate(async () => {
      const firstStore = await openOrchestratorStore();
      const secondStore = await openOrchestratorStore();
      try {
        const [project] = await firstStore.projects();
        const [first] = await firstStore.tasks(project.id);
        const task = await firstStore.task(first.id);
        const raw = JSON.stringify({
          version: 1,
          taskId: task.id,
          step: task.step,
          agentId: task.agentId,
          status: 'COMPLETE',
          output: 'Planner architecture',
        });
        const results = await Promise.allSettled([
          firstStore.accept(task.id, raw),
          secondStore.accept(task.id, raw),
        ]);
        const next = await firstStore.task(task.id);
        return {
          accepted: results.filter((result) => result.status === 'fulfilled').length,
          agent: next.agentId,
          artifacts: next.artifacts.length,
        };
      } finally {
        firstStore.close();
        secondStore.close();
      }
    });
    assert.equal(concurrency.accepted, 1, 'Duplicate acceptance');
    assert.equal(concurrency.agent, 'developer');
    assert.equal(concurrency.artifacts, 2);

    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Developer'),
    );
    const recovered = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const [project] = await store.projects();
        const [first, second] = await store.tasks(project.id);
        let task = await store.task(first.id);
        function advance(status, extra = {}) {
          return store.accept(
            task.id,
            JSON.stringify({
              version: 1,
              taskId: task.id,
              step: task.step,
              agentId: task.agentId,
              status,
              output: 'Fixture evidence',
              ...extra,
            }),
          );
        }
        task = await advance('CONTEXT_LIMIT');
        task = await store.replaceSession(
          task.id,
          task.step,
          'https://chatgpt.com/g/fixture/c/new-developer',
          true,
        );
        const [updatedProject] = await store.projects();
        const queued = await store.task(second.id);
        const projectChat = updatedProject.workflow.find((node) => node.id === 'developer').chatUrl;
        const queuedChat = queued.config.workflow.find((node) => node.id === 'developer').chatUrl;
        task = await advance('COMPLETE', { revision: 'fixture-revision' });
        task = await advance('APPROVED', { revision: 'fixture-revision' });
        task = await advance('RELEASED', { revision: 'fixture-revision' });
        const awaiting = task.state;
        const nextBefore = (await store.task(second.id)).state;
        task = await store.verify(task.id, task.step, 'Fixture manual verification');
        return {
          awaiting,
          nextBefore,
          final: task.state,
          nextAfter: (await store.task(second.id)).state,
          projectChat,
          queuedChat,
          history: task.sessionHistory.length,
          artifacts: task.artifacts.length,
        };
      } finally {
        store.close();
      }
    });
    assert.equal(recovered.awaiting, 'awaiting_verification');
    assert.equal(recovered.nextBefore, 'queued');
    assert.equal(recovered.final, 'completed');
    assert.equal(recovered.nextAfter, 'running');
    assert.equal(recovered.history, 1);
    assert.equal(recovered.artifacts, 6);
    assert.equal(recovered.projectChat, 'https://chatgpt.com/g/fixture/c/new-developer');
    assert.equal(recovered.queuedChat, recovered.projectChat);
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Manager'),
    );

    const settingsPage = await browser.newPage();
    await settingsPage.goto(new URL('/options.html', page.url()).href);
    for (const theme of ['light', 'dark']) {
      const changed = await settingsPage.evaluate(async (theme) => {
        const options = await chrome.runtime.sendMessage({
          type: 'GLOBAL_SETTINGS',
          action: 'get',
          privacyRevision: 0,
        });
        if (!options.ok) throw Error('Fixture settings unavailable');
        return chrome.runtime.sendMessage({
          type: 'GLOBAL_SETTINGS',
          action: 'set',
          privacyRevision: 0,
          expectedRevision: options.revision,
          settings: { ...options.settings, theme },
        });
      }, theme);
      assert.equal(changed.ok, true);
      await page.bringToFront();
      await page.waitForFunction(
        (theme) => document.documentElement.dataset.theme === theme,
        { polling: 100 },
        theme,
      );
      const geometry = await page.evaluate(() => ({
        width: innerWidth,
        scroll: document.documentElement.scrollWidth,
      }));
      assert.ok(geometry.scroll <= geometry.width + 1, 'Orchestrator horizontally overflows');
      await page.screenshot({ path: path.join(output, 'orchestrator-' + theme + '.png') });
    }
    await settingsPage.close();
    await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const [project] = await store.projects();
        const [, second] = await store.tasks(project.id);
        const task = await store.task(second.id);
        await store.accept(
          task.id,
          JSON.stringify({
            version: 1,
            taskId: task.id,
            step: task.step,
            agentId: task.agentId,
            status: 'BLOCKED',
            output: 'Access missing',
          }),
        );
      } finally {
        store.close();
      }
    });
    await page.click('#refresh');
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Заблокирована'),
    );
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    await page.click('#recovery-panel summary');
    await page.select('#recovery-action', 'resume');
    await page.type('#recovery-reason', 'Access restored; previous action checked');
    await page.click('#recovery-confirm');
    await page.click('#recovery-form button[type="submit"]');
    await page.waitForFunction(() =>
      document.querySelector('#task-state').textContent.includes('Ожидает результат агента'),
    );
    await page.waitForFunction(
      () => document.querySelector('main').getAttribute('aria-busy') === 'false',
    );
    const localRecovery = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const [project] = await store.projects();
        const [, second] = await store.tasks(project.id);
        const task = await store.task(second.id);
        return {
          state: task.state,
          retries: task.retries,
          source: task.artifacts.at(-1).source,
          original: document.querySelector('#original-task').textContent,
          output: document.querySelector('#artifact-output').value,
        };
      } finally {
        store.close();
      }
    });
    assert.equal(localRecovery.state, 'running');
    assert.equal(localRecovery.retries, 1);
    assert.equal(localRecovery.source, 'operator');
    assert.equal(localRecovery.original, 'Second task');
    assert.equal(localRecovery.output, 'Access restored; previous action checked');
    const copied = await page.evaluate(async () => {
      const nav = globalThis.navigator;
      const descriptor = Object.getOwnPropertyDescriptor(nav, 'clipboard');
      let captured;
      Object.defineProperty(nav, 'clipboard', {
        configurable: true,
        value: { writeText: async (value) => (captured = value) },
      });
      try {
        document.querySelector('#copy-artifact').click();
        for (let i = 0; i < 50 && captured === undefined; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return {
          captured,
          readOnly: document.querySelector('#artifact-output').readOnly,
        };
      } finally {
        if (descriptor) Object.defineProperty(nav, 'clipboard', descriptor);
        else delete nav.clipboard;
      }
    });
    assert.equal(copied.captured, localRecovery.output);
    assert.equal(copied.readOnly, true);
    console.log('ORCHESTRATOR_ARTIFACT_COPY ' + JSON.stringify(copied));

    const exported = await page.evaluate(async () => {
      const originalCreate = URL.createObjectURL;
      const originalClick = HTMLAnchorElement.prototype.click;
      let report;
      let filename;
      const captured = new Promise((resolve) => {
        URL.createObjectURL = (blob) => {
          report = blob.text();
          return originalCreate.call(URL, blob);
        };
        HTMLAnchorElement.prototype.click = function () {
          filename = this.download;
          resolve();
        };
      });
      try {
        document.querySelector('#export-report').click();
        await Promise.race([
          captured,
          new Promise((_, reject) => {
            setTimeout(() => reject(Error('Report export timeout')), 3000);
          }),
        ]);
        const parsed = JSON.parse(await report);
        return {
          filename,
          schema: parsed.schema,
          prompt: parsed.task.prompt,
          source: parsed.task.artifacts.at(-1).source,
        };
      } finally {
        URL.createObjectURL = originalCreate;
        HTMLAnchorElement.prototype.click = originalClick;
      }
    });
    assert.equal(exported.filename, 'orchestrator-task-2.json');
    assert.equal(exported.schema, 'auto-continue.task-report');
    assert.equal(exported.prompt, 'Second task');
    assert.equal(exported.source, 'operator');
    console.log('ORCHESTRATOR_RECOVERY ' + JSON.stringify({ localRecovery, exported }));

    const github = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      const originalFetch = globalThis.fetch;
      try {
        const [template] = await store.projects();
        const project = await store.saveProject({
          ...template,
          id: 'github-fixture',
          name: 'GitHub fixture',
          projectRoute: '/g/github-fixture',
          githubRepo: 'owner/repo',
          githubWorkflows: ['verify.yml'],
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/github-fixture/c/gh-' + node.id,
          })),
        });
        await store.enqueue(project.id, 'github-first', 'First GitHub task');
        await store.enqueue(project.id, 'github-second', 'Second GitHub task');
        let task = await store.task('github-first');
        const sha = 'a'.repeat(40);
        async function advance(status, extra = {}) {
          task = await store.accept(
            task.id,
            JSON.stringify({
              version: 1,
              taskId: task.id,
              step: task.step,
              agentId: task.agentId,
              status,
              output: 'Fixture evidence',
              ...extra,
            }),
          );
        }
        await advance('COMPLETE');
        await advance('COMPLETE');
        await advance('COMPLETE', { revision: sha });
        let preflightPassed = false;
        globalThis.fetch = async (url) => {
          if (!url.includes('/actions/workflows/verify.yml/runs?head_sha=' + sha))
            throw Error('Unexpected preflight request');
          return {
            ok: true,
            json: async () => ({
              total_count: 1,
              workflow_runs: [
                {
                  head_sha: sha,
                  event: 'push',
                  run_number: 1,
                  id: 123,
                  run_attempt: 1,
                  status: preflightPassed ? 'completed' : 'in_progress',
                  conclusion: preflightPassed ? 'success' : null,
                },
              ],
            }),
          };
        };
        let preflightRejected = false;
        try {
          await advance('APPROVED', { revision: sha });
        } catch (error) {
          preflightRejected = /CI/.test(error.message);
        }
        const heldReview = await store.task(task.id);
        const heldQueue = await store.task('github-second');
        preflightPassed = true;
        await advance('APPROVED', { revision: sha });
        const preflightEvidence = task.preflightVerification;
        // Simulate a persisted release stage from before the preflight field existed.
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('auto-continue-orchestrator', 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction('tasks', 'readwrite');
            const legacy = { ...task };
            delete legacy.preflightVerification;
            tx.objectStore('tasks').put(legacy);
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
        let legacyRejected = false;
        try {
          await advance('RELEASED', { revision: sha, releaseTag: 'v1.0.0' });
        } catch (error) {
          legacyRejected = /preflight/.test(error.message);
        }
        preflightPassed = false;
        let repairRejected = false;
        try {
          await store.checkPreflight(task.id, task.step);
        } catch (error) {
          repairRejected = /CI/.test(error.message);
        }
        const heldLegacy = await store.task(task.id);
        preflightPassed = true;
        task = await store.checkPreflight(task.id, task.step);
        const repairedPreflight = task.preflightVerification;
        await advance('RELEASED', { revision: sha, releaseTag: 'v1.0.0' });
        let manualRejected = false;
        try {
          await store.verify(task.id, task.step, 'Unverified evidence');
        } catch {
          manualRejected = true;
        }
        let matches = false;
        let ciPassed = false;
        let releaseRequest;
        let releaseStarted;
        const started = new Promise((resolve) => {
          releaseStarted = resolve;
        });
        const gate = new Promise((resolve) => {
          releaseRequest = resolve;
        });
        let firstRequest = true;
        globalThis.fetch = async (url) => {
          if (firstRequest) {
            firstRequest = false;
            releaseStarted();
            await gate;
          }
          if (url.endsWith('/releases/tags/v1.0.0'))
            return {
              ok: true,
              json: async () => ({
                tag_name: 'v1.0.0',
                draft: false,
                published_at: new Date().toISOString(),
              }),
            };
          if (url.endsWith('/git/ref/tags/v1.0.0'))
            return {
              ok: true,
              json: async () => ({
                ref: 'refs/tags/v1.0.0',
                object: { type: 'commit', sha: matches ? sha : 'b'.repeat(40) },
              }),
            };
          if (url.includes('/actions/workflows/verify.yml/runs?head_sha=' + sha))
            return {
              ok: true,
              json: async () => ({
                total_count: 1,
                workflow_runs: [
                  {
                    head_sha: sha,
                    event: 'push',
                    run_number: 1,
                    id: 123,
                    run_attempt: 1,
                    status: 'completed',
                    conclusion: ciPassed ? 'success' : 'failure',
                  },
                ],
              }),
            };
          throw Error('Unexpected request');
        };
        const pending = store.verifyGitHub(task.id, task.step).then(
          () => false,
          () => true,
        );
        await started;
        let concurrentRejected = false;
        try {
          await store.verifyGitHub(task.id, task.step);
        } catch {
          concurrentRejected = true;
        } finally {
          releaseRequest();
        }
        const wrongRejected = await pending;
        const failedAttempt = await store.task(task.id);
        const firstError = failedAttempt.verificationAttempts[0].message;
        const blocked = failedAttempt.state;
        const queued = (await store.task('github-second')).state;
        matches = true;
        let ciRejected = false;
        try {
          await store.verifyGitHub(task.id, task.step);
        } catch {
          ciRejected = true;
        }
        const ciBlocked = (await store.task(task.id)).state;
        const ciQueued = (await store.task('github-second')).state;
        ciPassed = true;
        const verified = await store.verifyGitHub(task.id, task.step);
        return {
          preflightRejected,
          legacyRejected,
          repairRejected,
          legacyStep: heldLegacy.step,
          legacyAgent: heldLegacy.agentId,
          repairedRevision: repairedPreflight.revision,
          heldAgent: heldReview.agentId,
          heldApproval: heldReview.approvedRevision,
          heldQueue: heldQueue.state,
          preflightRun: preflightEvidence.checks[0].runId,
          preflightRevision: preflightEvidence.revision,
          manualRejected,
          wrongRejected,
          concurrentRejected,
          firstError,
          attempts: verified.verificationAttempts.map((attempt) => attempt.status),
          ciRejected,
          ciBlocked,
          ciQueued,
          ciRun: verified.verification.checks[0].runId,
          blocked,
          queued,
          final: verified.state,
          method: verified.verification.method,
          next: (await store.task('github-second')).state,
        };
      } finally {
        globalThis.fetch = originalFetch;
        store.close();
      }
    });
    assert.equal(github.preflightRejected, true);
    assert.equal(github.legacyRejected, true);
    assert.equal(github.repairRejected, true);
    assert.equal(github.legacyStep, 5);
    assert.equal(github.legacyAgent, 'release');
    assert.equal(github.repairedRevision, 'a'.repeat(40));
    assert.equal(github.heldAgent, 'reviewer');
    assert.equal(github.heldApproval, null);
    assert.equal(github.heldQueue, 'queued');
    assert.equal(github.preflightRun, 123);
    assert.equal(github.preflightRevision, 'a'.repeat(40));
    assert.equal(github.manualRejected, true);
    assert.equal(github.wrongRejected, true);
    assert.equal(github.concurrentRejected, true);
    assert.match(github.firstError, /approved commit/);
    assert.deepEqual(github.attempts, ['failed', 'failed', 'verified']);
    assert.equal(github.ciRejected, true);
    assert.equal(github.ciBlocked, 'awaiting_verification');
    assert.equal(github.ciQueued, 'queued');
    assert.equal(github.ciRun, 123);
    assert.equal(github.blocked, 'awaiting_verification');
    assert.equal(github.queued, 'queued');
    assert.equal(github.final, 'completed');
    assert.equal(github.method, 'github');
    assert.equal(github.next, 'running');
    console.log('ORCHESTRATOR_GITHUB ' + JSON.stringify(github));
    const expired = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      const originalFetch = globalThis.fetch;
      const originalNow = Date.now;
      let releaseRequest;
      try {
        const [template] = await store.projects();
        const project = await store.saveProject({
          ...template,
          id: 'expired-fixture',
          name: 'Expired verification fixture',
          projectRoute: '/g/expired-fixture',
          githubRepo: 'owner/expired',
          githubWorkflows: [],
          limits: { ...template.limits, retries: 1 },
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/expired-fixture/c/expiry-' + node.id,
          })),
        });
        await store.enqueue(project.id, 'expired-first', 'Interrupted release check');
        await store.enqueue(project.id, 'expired-second', 'Queued task');
        let task = await store.task('expired-first');
        const sha = 'a'.repeat(40);
        async function advance(status, extra = {}) {
          task = await store.accept(
            task.id,
            JSON.stringify({
              version: 1,
              taskId: task.id,
              step: task.step,
              agentId: task.agentId,
              status,
              output: 'Fixture evidence',
              ...extra,
            }),
          );
        }
        await advance('COMPLETE');
        await advance('COMPLETE');
        await advance('COMPLETE', { revision: sha });
        await advance('APPROVED', { revision: sha });
        await advance('RELEASED', { revision: sha, releaseTag: 'v1.0.0' });
        let startedRequest;
        const started = new Promise((resolve) => {
          startedRequest = resolve;
        });
        const gate = new Promise((resolve) => {
          releaseRequest = resolve;
        });
        let requests = 0;
        globalThis.fetch = async (url) => {
          requests++;
          if (url.endsWith('/releases/tags/v1.0.0')) {
            startedRequest();
            await gate;
            return {
              ok: true,
              json: async () => ({
                tag_name: 'v1.0.0',
                draft: false,
                published_at: new Date().toISOString(),
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              ref: 'refs/tags/v1.0.0',
              object: { type: 'commit', sha },
            }),
          };
        };
        const pending = store.verifyGitHub(task.id, task.step).then(
          () => false,
          () => true,
        );
        await started;
        Date.now = () => originalNow() + 31000;
        let limitRejected = false;
        try {
          await store.verifyGitHub(task.id, task.step);
        } catch (error) {
          limitRejected = /attempt limit/.test(error.message);
        } finally {
          Date.now = originalNow;
          releaseRequest();
        }
        const staleRejected = await pending;
        const blocked = await store.task(task.id);
        const queued = await store.task('expired-second');
        const repaired = await store.recover(
          blocked.id,
          blocked.step,
          'reject_release',
          'Recheck release before proceeding',
        );
        task = repaired;
        await advance('COMPLETE', { revision: sha });
        await advance('APPROVED', { revision: sha });
        await advance('RELEASED', { revision: sha, releaseTag: 'v1.0.1' });
        globalThis.fetch = async (url) => {
          if (url.endsWith('/releases/tags/v1.0.1'))
            return {
              ok: true,
              json: async () => ({
                tag_name: 'v1.0.1',
                draft: false,
                published_at: new Date().toISOString(),
              }),
            };
          Date.now = () => originalNow() + 31000;
          return {
            ok: true,
            json: async () => ({
              ref: 'refs/tags/v1.0.1',
              object: { type: 'commit', sha },
            }),
          };
        };
        let lateRejected = false;
        try {
          await store.verifyGitHub(task.id, task.step);
        } catch (error) {
          lateRejected = /expired/.test(error.message);
        } finally {
          Date.now = originalNow;
        }
        const late = await store.task(task.id);
        const stillQueued = await store.task(queued.id);
        await store.cancel(late.id, late.step, late.state);
        await store.cancel(stillQueued.id, stillQueued.step, stillQueued.state);
        await store.removeProject(project.id, project.version);
        return {
          limitRejected,
          staleRejected,
          requests,
          state: blocked.state,
          claim: blocked.verificationClaim,
          attempts: blocked.verificationAttempts.map((attempt) => attempt.status),
          queued: queued.state,
          repair: repaired.agentId,
          revision: repaired.approvedRevision,
          lateRejected,
          lateState: late.state,
          lateClaim: late.verificationClaim,
          lateAttempt: late.verificationAttempts.at(-1).status,
          lateQueued: stillQueued.state,
        };
      } finally {
        Date.now = originalNow;
        globalThis.fetch = originalFetch;
        if (releaseRequest) releaseRequest();
        store.close();
      }
    });
    assert.equal(expired.limitRejected, true);
    assert.equal(expired.staleRejected, true);
    assert.equal(expired.requests, 2);
    assert.equal(expired.state, 'awaiting_verification');
    assert.equal(expired.claim, null);
    assert.deepEqual(expired.attempts, ['interrupted']);
    assert.equal(expired.queued, 'queued');
    assert.equal(expired.repair, 'developer');
    assert.equal(expired.revision, null);
    assert.equal(expired.lateRejected, true);
    assert.equal(expired.lateState, 'awaiting_verification');
    assert.equal(expired.lateClaim, null);
    assert.equal(expired.lateAttempt, 'interrupted');
    assert.equal(expired.lateQueued, 'queued');
    console.log('ORCHESTRATOR_EXPIRED_VERIFICATION ' + JSON.stringify(expired));

    const stale = await page.evaluate(async () => {
      const firstStore = await openOrchestratorStore();
      const secondStore = await openOrchestratorStore();
      try {
        const [template] = await firstStore.projects();
        const original = await firstStore.saveProject({
          ...template,
          id: 'concurrency-fixture',
          name: 'Concurrency fixture',
          projectRoute: '/g/concurrency-fixture',
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/concurrency-fixture/c/cas-' + node.id,
          })),
        });
        const updated = await firstStore.saveProject(
          { ...original, name: 'Updated fixture', confirmedMembership: true },
          original.version,
        );
        let editRejected = false;
        let deleteRejected = false;
        try {
          await secondStore.saveProject(
            { ...original, name: 'Stale fixture', confirmedMembership: true },
            original.version,
          );
        } catch {
          editRejected = true;
        }
        try {
          await secondStore.removeProject(original.id, original.version);
        } catch {
          deleteRejected = true;
        }
        await firstStore.enqueue(updated.id, 'concurrency-task', 'Recover a chat');
        let task = await firstStore.task('concurrency-task');
        task = await firstStore.recover(task.id, task.step, 'rotate', 'Chat unavailable');
        const before = task;
        task = await firstStore.replaceSession(
          task.id,
          task.step,
          'https://chatgpt.com/g/concurrency-fixture/c/new-manager',
          true,
        );
        let cancelRejected = false;
        try {
          await secondStore.cancel(before.id, before.step, before.state);
        } catch {
          cancelRejected = true;
        }
        const current = (await firstStore.projects()).find((item) => item.id === original.id);
        return {
          editRejected,
          deleteRejected,
          cancelRejected,
          version: current.version,
          name: current.name,
          state: (await firstStore.task(task.id)).state,
        };
      } finally {
        firstStore.close();
        secondStore.close();
      }
    });
    assert.equal(stale.editRejected, true);
    assert.equal(stale.deleteRejected, true);
    assert.equal(stale.cancelRejected, true);
    assert.equal(stale.version, 3);
    assert.equal(stale.name, 'Updated fixture');
    assert.equal(stale.state, 'running');
    console.log('ORCHESTRATOR_STALE ' + JSON.stringify(stale));
    const pause = await page.evaluate(async () => {
      const first = await openOrchestratorStore();
      const second = await openOrchestratorStore();
      try {
        const [template] = await first.projects();
        const project = await first.saveProject({
          ...template,
          id: 'pause-fixture',
          name: 'Pause fixture',
          projectRoute: '/g/pause-fixture',
          githubRepo: null,
          githubWorkflows: [],
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/pause-fixture/c/pause-' + node.id,
          })),
        });
        await first.enqueue(project.id, 'pause-first', 'Active task');
        await first.enqueue(project.id, 'pause-second', 'Queued task');
        const active = await first.task('pause-first');
        await first.cancel(active.id, active.step, active.state);
        await first.removeTask(active.id);
        await second.enqueue(project.id, 'pause-third', 'Another task');
        const held = await second.tasks(project.id);
        const paused = (await second.projects()).find((item) => item.id === project.id).queuePaused;
        const staleStart = await second.startNext(project.id);
        const starts = await Promise.all([
          first.startNext(project.id, true),
          second.startNext(project.id, true),
        ]);
        const running = await second.task('pause-second');
        const waiting = await second.task('pause-third');
        await second.cancel(waiting.id, waiting.step, waiting.state);
        const stillRunning = await first.task(running.id);
        const resumed = (await first.projects()).find((item) => item.id === project.id).queuePaused;
        await first.enqueue(project.id, 'pause-fourth', 'Task held across restart');
        await first.cancel(running.id, running.step, running.state);
        return {
          held: held.map((item) => item.state),
          paused,
          staleStart,
          started: starts.filter(Boolean).length,
          running: stillRunning.state,
          resumed,
        };
      } finally {
        first.close();
        second.close();
      }
    });
    assert.deepEqual(pause.held, ['queued', 'queued']);
    assert.equal(pause.paused, true);
    assert.equal(pause.staleStart, null);
    assert.equal(pause.started, 1);
    assert.equal(pause.running, 'running');
    assert.equal(pause.resumed, false);
    console.log('ORCHESTRATOR_QUEUE_PAUSE ' + JSON.stringify(pause));
    const semver = await page.evaluate(async () => {
      const store = await openOrchestratorStore();
      try {
        const [template] = await store.projects();
        const project = await store.saveProject({
          ...template,
          id: 'semver-fixture',
          name: 'SemVer fixture',
          projectRoute: '/g/semver-fixture',
          githubRepo: null,
          githubWorkflows: [],
          semver: true,
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/semver-fixture/c/semver-' + node.id,
          })),
        });
        await store.enqueue(project.id, 'semver-first', 'Compatible feature');
        let task = await store.task('semver-first');
        async function advance(status, extra = {}) {
          task = await store.accept(
            task.id,
            JSON.stringify({
              version: 1,
              taskId: task.id,
              step: task.step,
              agentId: task.agentId,
              status,
              output: 'Fixture evidence',
              ...extra,
            }),
          );
        }
        let missingRejected = false;
        try {
          await advance('COMPLETE');
        } catch {
          missingRejected = true;
        }
        await advance('COMPLETE', { releasePlan: { baseTag: 'v3.1.1', bump: 'minor' } });
        await advance('COMPLETE');
        await advance('COMPLETE', { revision: 'abc' });
        await advance('APPROVED', { revision: 'abc' });
        let mismatchRejected = false;
        try {
          await advance('RELEASED', { revision: 'abc', releaseTag: 'v4.0.0' });
        } catch {
          mismatchRejected = true;
        }
        await advance('RELEASED', { revision: 'abc', releaseTag: 'v3.2.0' });
        const complete = await store.verify(task.id, task.step, 'Checked fixture release');
        await store.removeProject(project.id, project.version);
        return {
          missingRejected,
          mismatchRejected,
          target: complete.releasePlan.targetTag,
          tag: complete.releaseTag,
          state: complete.state,
        };
      } finally {
        store.close();
      }
    });
    assert.equal(semver.missingRejected, true);
    assert.equal(semver.mismatchRejected, true);
    assert.equal(semver.target, 'v3.2.0');
    assert.equal(semver.tag, 'v3.2.0');
    assert.equal(semver.state, 'completed');
    console.log('ORCHESTRATOR_SEMVER ' + JSON.stringify(semver));
    const baseline = await page.evaluate(async () => {
      const first = await openOrchestratorStore();
      const second = await openOrchestratorStore();
      const originalFetch = globalThis.fetch;
      try {
        const [template] = await first.projects();
        const project = await first.saveProject({
          ...template,
          id: 'baseline-fixture',
          name: 'GitHub baseline fixture',
          projectRoute: '/g/baseline-fixture',
          githubRepo: 'owner/baseline',
          githubWorkflows: [],
          semver: true,
          confirmedMembership: true,
          workflow: template.workflow.map((node) => ({
            ...node,
            chatUrl: 'https://chatgpt.com/g/baseline-fixture/c/baseline-' + node.id,
          })),
        });
        await first.enqueue(project.id, 'baseline-first', 'Compatible feature');
        await first.enqueue(project.id, 'baseline-second', 'Queued feature');
        const task = await first.task('baseline-first');
        const raw = JSON.stringify({
          version: 1,
          taskId: task.id,
          step: task.step,
          agentId: task.agentId,
          status: 'COMPLETE',
          output: 'Manager release plan',
          releasePlan: { baseTag: 'v3.1.1', bump: 'minor' },
        });
        let latest = 'v3.1.2';
        let exists = false;
        globalThis.fetch = async (url) => {
          if (url.endsWith('/releases/latest'))
            return {
              ok: true,
              json: async () => ({
                tag_name: latest,
                draft: false,
                prerelease: false,
                published_at: '2026-01-02T00:00:00Z',
              }),
            };
          if (url.endsWith('/git/ref/tags/v3.2.0'))
            return { ok: exists, status: exists ? 200 : 404 };
          throw Error('Unexpected baseline request');
        };
        let staleRejected = false;
        let collisionRejected = false;
        try {
          await first.accept(task.id, raw);
        } catch (error) {
          staleRejected = /baseline/.test(error.message);
        }
        latest = 'v3.1.1';
        exists = true;
        try {
          await second.accept(task.id, raw);
        } catch (error) {
          collisionRejected = /already exists/.test(error.message);
        }
        const held = await first.task(task.id);
        exists = false;
        const outcomes = await Promise.allSettled([
          first.accept(task.id, raw),
          second.accept(task.id, raw),
        ]);
        const advanced = await second.task(task.id);
        const waiting = await second.task('baseline-second');
        await first.cancel(advanced.id, advanced.step, advanced.state);
        await second.cancel(waiting.id, waiting.step, waiting.state);
        await first.removeProject(project.id, project.version);
        return {
          staleRejected,
          collisionRejected,
          heldStep: held.step,
          heldPlan: held.releasePlan,
          heldArtifacts: held.artifacts.length,
          accepted: outcomes.filter((outcome) => outcome.status === 'fulfilled').length,
          agent: advanced.agentId,
          artifacts: advanced.artifacts.length,
          evidence: advanced.baselineVerification,
          waiting: waiting.state,
        };
      } finally {
        globalThis.fetch = originalFetch;
        first.close();
        second.close();
      }
    });
    assert.equal(baseline.staleRejected, true);
    assert.equal(baseline.collisionRejected, true);
    assert.equal(baseline.heldStep, 1);
    assert.equal(baseline.heldPlan, null);
    assert.equal(baseline.heldArtifacts, 0);
    assert.equal(baseline.accepted, 1);
    assert.equal(baseline.agent, 'planner');
    assert.equal(baseline.artifacts, 1);
    assert.equal(baseline.evidence.method, 'github');
    assert.equal(baseline.evidence.baseTag, 'v3.1.1');
    assert.equal(baseline.evidence.targetTag, 'v3.2.0');
    assert.equal(baseline.waiting, 'queued');
    console.log('ORCHESTRATOR_BASELINE ' + JSON.stringify(baseline));
    assert.deepEqual(errors, [], 'Orchestrator page errors');
    assert.deepEqual(validationErrors, [], 'Native form validation focus errors');
    console.log('ORCHESTRATOR_BROWSER ' + JSON.stringify({ concurrency, recovered }));
  } finally {
    await page.close();
  }
};
