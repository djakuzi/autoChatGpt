/* global document, createChatGptComposer */
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function checkDraft(browser, origin, dist) {
  const page = await browser.newPage();
  const url = 'https://chatgpt.com/c/draft-fixture';
  const markup = `<!doctype html>
    <section data-chatgpt-conversation-selection-target="draft-fixture">
      <article data-turn-key="one" data-talvt-turn-state="complete">Completed turn</article>
    </section>
    <div data-map-composer-conversation="draft-fixture">
      <form data-chatgpt-composer>
        <div data-composer-markdown contenteditable="true" style="min-height:80px"></div>
        <button type="submit">Send</button>
      </form>
    </div>`;
  try {
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.url() === url && request.isNavigationRequest())
        return request.respond({ status: 200, contentType: 'text/html', body: markup });
      return request.abort();
    });
    await page.goto(url);
    await page.evaluate((extensionOrigin) => {
      const fixture = { listener: null, submits: 0, grant: true, releases: 0 };
      globalThis.draftFixture = fixture;
      document.querySelector('form').addEventListener('submit', (event) => {
        event.preventDefault();
        fixture.submits++;
      });
      const runtime = {
        id: extensionOrigin.split('/').at(-1),
        getURL: (file) => extensionOrigin + '/' + file,
        getManifest: () => ({}),
        onMessage: { addListener: (listener) => (fixture.listener = listener) },
        sendMessage: async (message) => {
          if (message.type === 'PRIVACY_ADMISSION') return { ok: true, revision: 0 };
          if (message.type === 'LOCK_ACQUIRE') return { ok: fixture.grant };
          if (message.type === 'LOCK_RELEASE') fixture.releases++;
          return { ok: true };
        },
      };
      Object.defineProperty(globalThis.chrome, 'runtime', {
        configurable: true,
        value: runtime,
      });
    }, origin);
    await page.addScriptTag({ path: path.join(dist, 'settings.js') });
    await page.addScriptTag({ path: path.join(dist, 'content.js') });
    const result = await page.evaluate(async (extensionOrigin) => {
      const fixture = globalThis.draftFixture;
      const editor = document.querySelector('[data-composer-markdown]');
      const prompt = 'Role: Manager\nContext (JSON):\n{"task":"Fixture"}';
      const prepare = (expectedRoute = '/c/draft-fixture') =>
        new Promise((resolve) =>
          fixture.listener(
            { type: 'ORCHESTRATOR_PREPARE_DRAFT', prompt, expectedRoute },
            { id: extensionOrigin.split('/').at(-1), url: extensionOrigin + '/orchestrator.html' },
            resolve,
          ),
        );
      const inserted = await prepare();
      const text = editor.innerText;
      const duplicate = await prepare();
      editor.textContent = 'Existing draft';
      const occupied = await prepare();
      const preserved = editor.textContent;
      editor.textContent = '';
      const wrongRoute = await prepare('/c/other');
      fixture.grant = false;
      const denied = await prepare();
      return {
        inserted,
        text,
        prompt,
        duplicate,
        occupied,
        preserved,
        wrongRoute,
        denied,
        empty: editor.textContent === '',
        submits: fixture.submits,
        releases: fixture.releases,
      };
    }, origin);
    assert.equal(result.inserted.ok, true, JSON.stringify(result));
    assert.equal(result.text, result.prompt);
    assert.equal(result.duplicate.ok, false);
    assert.equal(result.occupied.ok, false);
    assert.equal(result.preserved, 'Existing draft');
    assert.equal(result.wrongRoute.ok, false);
    assert.equal(result.denied.ok, false);
    assert.equal(result.empty, true);
    assert.equal(result.submits, 0);
    assert.equal(result.releases, 2);
    const multiline = await page.evaluate(() => {
      const editor = document.querySelector('[data-composer-markdown]');
      const composer = createChatGptComposer({
        visible: (node) => Boolean(node.getClientRects().length),
        text: (node) => node.textContent,
      });
      const expected = 'Role: Manager\n\nContext (JSON):\n{"task":"Fixture"}';
      editor.replaceChildren(
        ...expected.split('\n').map((line) => {
          const paragraph = document.createElement('p');
          if (line) paragraph.textContent = line;
          else paragraph.append(document.createElement('br'));
          return paragraph;
        }),
      );
      const exact = composer.matchesMultiline(editor, expected);
      const altered = composer.matchesMultiline(editor, expected + 'x');
      const visualDiffers = editor.innerText !== expected;
      const hidden = document.createElement('p');
      hidden.hidden = true;
      hidden.textContent = 'hidden';
      editor.append(hidden);
      const withHidden = composer.matchesMultiline(editor, expected);
      hidden.remove();
      const attachment = document.createElement('span');
      attachment.contentEditable = 'false';
      editor.append(attachment);
      const withAttachment = composer.matchesMultiline(editor, expected);
      editor.replaceChildren();
      return { exact, altered, visualDiffers, withHidden, withAttachment };
    });
    assert.deepEqual(multiline, {
      exact: true,
      altered: false,
      visualDiffers: true,
      withHidden: false,
      withAttachment: false,
    });
    console.log('ORCHESTRATOR_DRAFT_DOM ' + JSON.stringify(result));
  } finally {
    await page.close();
  }
};
