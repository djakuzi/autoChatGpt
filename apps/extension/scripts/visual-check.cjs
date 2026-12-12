'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');
const { measurePerformance } = require('./performance-check.cjs');

const dist = path.resolve(__dirname, '../dist');
const output = path.resolve(__dirname, '../artifacts/visual');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-visual-'));

const popupFixture = [
  "const state = new URLSearchParams(location.search).get('state');",
  'const statuses = {',
  "  ready: { mode: 'stopped', reason: 'Запуск ещё не выполнялся', phase: 'Остановлено' },",
  "  running: { mode: 'running', phase: 'Генерация', iterations: 3, verified: true },",
  "  paused: { mode: 'paused', phase: 'Пауза', iterations: 3, verified: true },",
  "  error: { mode: 'stopped', phase: 'Остановлено', reason: 'Проверка чата не пройдена' },",
  "  complete: { mode: 'stopped', phase: 'Остановлено', reason: 'Найдено стоп-слово', iterations: 3, verified: true },",
  "  details: { mode: 'running', phase: 'Задержка перед продолжением', iterations: 3, verified: true },",
  '};',
  'const checks = [',
  "  { label: 'Страница ChatGPT', state: 'ok', detail: 'Поддерживаемый адрес.' },",
  "  { label: 'Текущий диалог', state: 'ok', detail: 'Диалог определён.' },",
  "  { label: 'Поле ввода', state: state === 'error' ? 'bad' : 'ok', detail: state === 'error' ? 'В поле есть черновик. Отправьте его самостоятельно.' : 'Пустое поле найдено.' },",
  "  { label: 'Состояние генерации', state: 'ok', detail: 'Генерация завершена.' },",
  "  { label: 'Финальный ответ', state: 'ok', detail: 'Ответ найден.' },",
  "  { label: 'Ошибки и подтверждения', state: 'ok', detail: 'Блокировок нет.' },",
  '];',
  "const settings = { ...DEFAULTS, message: state === 'details' ? 'Длинное сообщение для проверки переноса строки' : DEFAULTS.message };",
  "const view = createPopupView(); const logs = state === 'ready' || state === 'error' ? [] : state === 'details' ? Array.from({length:150},(_,i)=>({time:i*1000,message:i%3===0?'Отправка подтверждена интерфейсом.':i%3===1?'Генерация завершена.':'Ожидание элемента интерфейса.',level:i%3===0?'success':i%3===1?'debug':'warning'})) : [{time:0,message:'Генерация завершена.',level:'debug'}];",
  "view.render({ mode: 'stopped', phase: 'Остановлено', reason: null, route: '/c/test', iterations: 0, maxIterations: 20, settings, checks, logs, ...statuses[state] }, false, settings);",
  "document.querySelector('#log-filter')?.addEventListener('change',e=>view.setFilter(e.target.value));",
  "if (state === 'details') document.querySelectorAll('details').forEach((item) => { item.open = true; });",
  "if (state === 'error') document.querySelector('#checks-details').open = true;",
  "document.documentElement.dataset.previewReady = 'true';",
].join('\n');

const smartPopupFixture = [
  "globalThis.smartPopup = { calls: [], stored: { settings: DEFAULTS, chatProfiles: {}, smartAttempts: {'chat:test':{state:'reserved',attemptId:'review-1'}} }, status: {mode:'stopped',phase:'Остановлено',reason:'Запуск ещё не выполнялся',route:'/c/test',iterations:0,maxIterations:20,checks:[],logs:[],settings:DEFAULTS} };",
  'const mock = globalThis.smartPopup; mock.stored.savedProfiles = {};',
  "Object.assign(chrome, {storage:{local:{get:async()=>mock.stored},session:{get:async()=>({})},onChanged:{addListener(){}}},scripting:{executeScript:async()=>{}},tabs:{query:async()=>[{id:1,url:'https://chatgpt.com/c/test'}],sendMessage:async(id,message)=>{mock.calls.push(message);if(message.type==='SMART_REVIEW_ATTEMPT'){if(message.expectedRoute!=='/c/test'||message.expectedAttemptId!=='review-1'||message.acknowledged!==true)throw Error('Incorrect review');mock.stored.smartAttempts['chat:test'].state='reviewed';mock.status.reason='Smart Task: попытка проверена вручную.';return {ok:true};}if(message.type==='START'){mock.status={...mock.status,mode:'running',reason:null,phase:'Smart Task: ожидание события',settings:message.settings,smartWaiting:{dueAt:Date.now()+120000,check:1,limit:5}};}return mock.status;}}});",
  "chrome.runtime={sendMessage:async m=>{if(m.type==='PRIVACY_ADMISSION')return {ok:true,revision:0};if(m.type==='GLOBAL_SETTINGS')return {ok:true,revision:0,settings:mock.stored.settings};if(m.type==='MANAGER_DATA')return {ok:true,data:mock.stored};mock.calls.push(m);if(m.action==='PROFILE'){if(m.route!==mock.status.route)return {error:'Чат изменился'};mock.stored.chatProfiles[sessionKey(m.route,m.id)]={route:m.route,name:m.name,settings:m.settings};}else if(m.action==='PRESET'){const p=mock.stored.savedProfiles;if(m.remove)delete p[m.name];else if(m.previousName){p[m.name]=p[m.previousName];delete p[m.previousName];}else if(m.createOnly&&Object.hasOwn(p,m.name))return {error:'Профиль уже существует'};else p[m.name]=m.settings;}return {ok:true};}};",
  "window.addEventListener('load',async()=>{while(document.querySelector('#run-mode').disabled)await new Promise(r=>setTimeout(r,10));document.documentElement.dataset.previewReady='true';});",
].join('\n');

const optionsFixture = [
  'chrome.storage = { local: { get: async () => ({ settings: DEFAULTS }), set: async (value) => { globalThis.previewSaved = value.settings; } } };',
  'let fixtureSettingsRevision = 0; chrome.runtime = { sendMessage: async (m) => { if(m.type!=="GLOBAL_SETTINGS")return {ok:true,revision:0}; if(m.action==="set"){globalThis.previewSaved=m.settings;fixtureSettingsRevision++;}return {ok:true,revision:fixtureSettingsRevision,settings:globalThis.previewSaved||DEFAULTS}; } };',
  "window.addEventListener('load', () => {",
  "  document.querySelector('.advanced').open = true;",
  "  if (new URLSearchParams(location.search).get('state') === 'invalid') {",
  "    document.querySelector('#message').value = '';",
  "    document.querySelector('#settings').requestSubmit();",
  '  }',
  "  document.documentElement.dataset.previewReady = 'true';",
  '});',
].join('\n');

const dashboardFixture = [
  "const tabs = Array.from({length: 5}, (_, i) => ({id: i + 1, route: '/c/chat-' + i, title: ['Blind — Frontend', 'Blind — Backend', 'Документация', 'Code Review', 'Новый чат'][i]}));",
  "const sessions = {1:{mode:'running',phase:'Генерация',route:tabs[0].route,iterations:12,maxIterations:50},2:{mode:'running',phase:'Задержка',route:tabs[1].route,iterations:8,maxIterations:30},3:{mode:'paused',phase:'Пауза',route:tabs[2].route,iterations:4,maxIterations:20},4:{mode:'stopped',reason:'Найдено стоп-слово',route:tabs[3].route,iterations:16,maxIterations:20}};",
  'const fixture = {tabs,sessions,queue:[{id:5}],profiles:{},presets:{},history:[],settings:DEFAULTS,config:{limit:3,stagger:2000}};',
  "const empty = new URLSearchParams(location.search).get('state') === 'empty'; if(empty) Object.assign(fixture,{tabs:[],sessions:{},queue:[]});",
  'const event = {addListener() {}};',
  "globalThis.managerCalls=[]; Object.assign(chrome,{runtime:{sendMessage:async m=>{if(m.type==='PRIVACY_ADMISSION')return {ok:true,revision:0};managerCalls.push(m);return m.action==='LIST'?fixture:{ok:true}}},permissions:{contains:async()=>true,onAdded:event,onRemoved:event},storage:{onChanged:{addListener(fn){globalThis.managerStorageChanged=fn;}}},tabs:{onCreated:event,onRemoved:event,onUpdated:event}});",
  "window.addEventListener('load', async()=>{while(empty ? document.querySelector('#parallel-limit').value !== '3' : !document.querySelector('.chat-card')) await new Promise(r=>setTimeout(r,10));document.documentElement.dataset.previewReady='true';});",
].join('\n');

function prepare(source, name) {
  const target = path.join(temp, name);
  fs.cpSync(source, target, { recursive: true });
  const popup = path.join(target, 'popup.html');
  const options = path.join(target, 'options.html');
  const popupHtml = fs.readFileSync(popup, 'utf8');
  fs.writeFileSync(popup, popupHtml.replace('popup.js', 'fixture-popup.js'));
  if (name === 'after') {
    fs.writeFileSync(
      path.join(target, 'smart-popup.html'),
      popupHtml.replace(
        '<script src="popup.js"></script>',
        '<script src="fixture-smart-popup.js"></script><script src="popup.js"></script>',
      ),
    );
    fs.writeFileSync(path.join(target, 'fixture-smart-popup.js'), smartPopupFixture);
  }
  fs.writeFileSync(
    options,
    fs
      .readFileSync(options, 'utf8')
      .replace(
        '<script src="options.js"></script>',
        '<script src="fixture-options.js"></script><script src="options.js"></script>',
      ),
  );
  fs.writeFileSync(path.join(target, 'fixture-popup.js'), popupFixture);
  fs.writeFileSync(path.join(target, 'fixture-options.js'), optionsFixture);
  const dashboard = path.join(target, 'dashboard.html');
  if (fs.existsSync(dashboard)) {
    fs.writeFileSync(
      dashboard,
      fs
        .readFileSync(dashboard, 'utf8')
        .replace(
          '<script src="dashboard.js"></script>',
          '<script src="fixture-dashboard.js"></script><script src="dashboard.js"></script>',
        ),
    );
    fs.writeFileSync(path.join(target, 'fixture-dashboard.js'), dashboardFixture);
  }
  return target;
}

async function until(predicate, description) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await predicate()) return;
    await sleep(100);
  }
  throw Error('Timed out: ' + description);
}

async function connect(port) {
  const target = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', {
    method: 'PUT',
  }).then((response) => response.json());
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(Error(message.error.message));
    else request.resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  return { send, close: () => socket.close() };
}

async function evaluate(client, expression) {
  const response = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  assert.equal(response.exceptionDetails, undefined, expression);
  return response.result.value;
}

async function capture(client, folder, prefix, page, state, theme, width, height) {
  await client.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: theme }],
  });
  const url = pathToFileURL(
    path.join(folder, state === 'smart-controls' ? 'smart-popup.html' : page + '.html'),
  );
  url.searchParams.set('state', state);
  await client.send('Page.navigate', { url: url.href });
  await until(
    () =>
      evaluate(
        client,
        "location.href.split('#')[0] === " +
          JSON.stringify(url.href) +
          " && document.documentElement?.dataset.previewReady === 'true'",
      ),
    page + '/' + state,
  );
  const geometry = await evaluate(
    client,
    '({ width: document.documentElement.scrollWidth, viewport: innerWidth, height: document.body.getBoundingClientRect().height })',
  );
  assert.ok(geometry.width <= width + 1, prefix + ' ' + page + ' horizontal overflow');
  if (page === 'popup') {
    assert.ok(await evaluate(client, "document.querySelector('#phase').textContent.length > 0"));
    if (
      prefix === 'after' &&
      (await evaluate(client, "Boolean(document.querySelector('.popup-scroll'))"))
    ) {
      if (height >= 600)
        assert.ok(
          await evaluate(client, 'document.documentElement.scrollHeight <= innerHeight + 1'),
          JSON.stringify(
            await evaluate(
              client,
              '({root:document.documentElement.scrollHeight,body:document.body.scrollHeight,shell:document.querySelector(".popup-shell").getBoundingClientRect().height,innerHeight})',
            ),
          ),
        );
      if (state === 'ready')
        assert.ok(
          await evaluate(
            client,
            "document.querySelector('.popup-scroll').scrollHeight <= document.querySelector('.popup-scroll').clientHeight + 1",
          ),
          'Collapsed ready popup must not scroll',
        );
      assert.ok(
        await evaluate(
          client,
          "document.querySelector('.run-panel').getBoundingClientRect().bottom <= innerHeight",
        ),
      );
      if (height >= 600)
        assert.ok(
          await evaluate(
            client,
            "document.querySelector('.popup-footer').getBoundingClientRect().bottom <= innerHeight",
          ),
        );
      if (state === 'details') {
        assert.equal(await evaluate(client, "document.querySelectorAll('#log li').length"), 40);
        assert.equal(
          await evaluate(client, "document.querySelector('#log-count').textContent"),
          '150',
        );
        await evaluate(
          client,
          "document.querySelector('.popup-scroll').scrollTop = document.querySelector('#checks-details').offsetTop - document.querySelector('.popup-scroll').offsetTop",
        );
      }
      if (state === 'error')
        await evaluate(
          client,
          "document.querySelector('.popup-scroll').scrollTop = document.querySelector('.popup-scroll').scrollHeight",
        );
    }
  } else if (page === 'dashboard' && state === 'empty') {
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#empty').hidden && document.querySelector('#metric-total').textContent === '0' && document.querySelectorAll('.chat-card').length === 0 && [...document.querySelectorAll('.manager-toolbar button,.manager-toolbar input')].every(control=>control.disabled)",
      ),
      true,
    );
  } else if (page === 'dashboard') {
    assert.equal(await evaluate(client, "document.querySelectorAll('.chat-card').length"), 5);
    assert.equal(
      await evaluate(client, "document.querySelector('#metric-running').textContent"),
      '2',
    );
  } else {
    assert.equal(await evaluate(client, "document.querySelector('#delay').value"), '3');
    if (prefix === 'after') {
      assert.equal(await evaluate(client, 'document.documentElement.dataset.theme'), 'system');
      assert.equal(
        await evaluate(client, 'getComputedStyle(document.documentElement).colorScheme'),
        theme,
      );
    }
    if (prefix === 'after')
      assert.ok(
        await evaluate(
          client,
          "document.querySelector('.settings-footer').getBoundingClientRect().bottom <= innerHeight + 1",
        ),
        'Save actions must remain visible',
      );
    if (state === 'invalid')
      assert.equal(
        await evaluate(client, "document.querySelector('#message').getAttribute('aria-invalid')"),
        'true',
      );
  }
  const screenshot = await client.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: 0,
      y: 0,
      width,
      height: page !== 'popup' ? height : Math.min(height, Math.ceil(geometry.height)),
      scale: 1,
    },
  });
  const suffix = page === 'popup' && height < 600 ? ['short'] : [];
  const name = [prefix, page, state, theme, ...suffix].join('-') + '.png';
  fs.writeFileSync(path.join(output, name), Buffer.from(screenshot.data, 'base64'));
  console.log(name);
  if (page === 'popup' && state === 'smart-controls') {
    await evaluate(
      client,
      "document.querySelector('#run-mode').value='smart';document.querySelector('#run-mode').dispatchEvent(new Event('change'))",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#review-attempt').hidden && document.querySelector('#start').disabled && document.querySelector('#review-confirm').disabled",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('#review-ack').click()");
    assert.equal(
      await evaluate(client, "document.querySelector('#review-confirm').disabled"),
      false,
    );
    await evaluate(client, "document.querySelector('#review-confirm').click()");
    await until(
      () =>
        evaluate(
          client,
          "document.querySelector('#review-attempt').hidden && !document.querySelector('#start').disabled",
        ),
      'manual review complete',
    );
    assert.equal(await evaluate(client, "smartPopup.calls.filter(m=>m.type==='START').length"), 0);
    await evaluate(client, "document.querySelector('#edit-settings').click()");
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#quick-settings').hidden && document.querySelector('#start').disabled && !document.querySelector('#quick-smart').hidden",
      ),
      true,
    );
    for (const section of ['main', 'markers', 'prompts', 'limits', 'protection', 'profiles']) {
      const layout = await evaluate(
        client,
        `(() => {
          document.querySelector('#quick-tab-${section}').click();
          const form = document.querySelector('#quick-settings');
          const scroll = document.querySelector('.quick-scroll');
          const footer = document.querySelector('.quick-footer');
          const before = footer.getBoundingClientRect();
          scroll.scrollTop = scroll.scrollHeight;
          const after = footer.getBoundingClientRect();
          scroll.scrollTop = 0;
          const visible = [...form.querySelectorAll('.quick-section')].filter(s => !s.hidden);
          const controls = [...visible[0].querySelectorAll('input:not([type=checkbox]), select, textarea, button')].filter(el => el.getClientRects().length);
          const result = {
            single: visible.length === 1,
            active: form.querySelectorAll('.quick-nav [aria-pressed=true]').length === 1,
            noOverflow: scroll.scrollWidth <= scroll.clientWidth + 1,
            footerFixed: before.top === after.top && after.bottom <= innerHeight + 1,
            contentHeight: scroll.clientHeight,
            markersVisible: [...form.querySelectorAll('.quick-marker > input')].filter(el => {
              const rect = el.getBoundingClientRect();
              return rect.height > 0 && rect.top >= scroll.getBoundingClientRect().top && rect.bottom <= scroll.getBoundingClientRect().bottom;
            }).length,
            controlsSized: controls.every(el => el.getBoundingClientRect().height >= 35),
            horizontal: controls.every(el => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth + 1),
          };
          scroll.scrollTop = 0;
          return result;
        })()`,
      );
      assert.ok(
        layout.single &&
          layout.active &&
          layout.noOverflow &&
          layout.footerFixed &&
          layout.contentHeight >= 310 &&
          (section !== 'markers' || layout.markersVisible >= 3) &&
          layout.controlsSized &&
          layout.horizontal,
        section + ': ' + JSON.stringify(layout),
      );
      const image = await client.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(
        path.join(output, [prefix, page, 'editor', section, theme].join('-') + '.png'),
        Buffer.from(image.data, 'base64'),
      );
      console.log('POPUP_EDITOR ' + JSON.stringify({ section, theme, ...layout }));
    }
    await evaluate(client, "document.querySelector('#quick-tab-main').click()");
    await evaluate(
      client,
      "document.querySelector('#quick-message').value='Черновик'; document.querySelector('#quick-tab-limits').click(); document.querySelector('#quick-limit').value='40'; document.querySelector('#quick-tab-main').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-message').value==='Черновик' && document.querySelector('#quick-limit').value==='40' && document.querySelector('#quick-limits').hidden && getComputedStyle(document.querySelector('.run-panel')).display==='none' && document.querySelector('.quick-footer').getBoundingClientRect().bottom<=innerHeight",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-tab-prompts').click(); document.querySelector('#quick-prompt-select').value='smartContinuePrompt'; document.querySelector('#quick-prompt-select').dispatchEvent(new Event('change')); document.querySelector('#quick-prompt-text').value='Контекстный шаг'; document.querySelector('#quick-tab-main').click(); document.querySelector('#quick-strategy').value='contextual'; document.querySelector('#quick-missing').value='pause'; document.querySelector('#quick-tab-prompts').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-preview').textContent==='Контекстный шаг'",
      ),
      true,
    );
    assert.equal(
      await evaluate(
        client,
        "(()=>{const select=document.querySelector('#quick-prompt-select'),field=document.querySelector('#quick-prompt-text');for(const key of ['smartWaitPrompt','smartErrorPrompt','smartClarifyPrompt']){select.value=key;select.dispatchEvent(new Event('change'));if(field.value!==DEFAULTS[key])return false;field.value=key;field.dispatchEvent(new Event('input',{bubbles:true}));}for(const key of ['smartWaitPrompt','smartErrorPrompt','smartClarifyPrompt']){select.value=key;select.dispatchEvent(new Event('change'));if(field.value!==key)return false;document.querySelector('#quick-prompt-reset').click();if(field.value!==DEFAULTS[key])return false;}select.value='smartErrorPrompt';select.dispatchEvent(new Event('change'));field.value='Ошибка: ';field.setSelectionRange(field.value.length,field.value.length);const variable=document.querySelector('#quick-variable');variable.value='completed';variable.dispatchEvent(new Event('change'));return field.value==='Ошибка: {{completed}}'&&document.querySelector('#quick-preview').textContent==='Ошибка: TASK_COMPLETED'&&document.querySelector('#quick-prompt-count').textContent.startsWith(String(field.value.length));})()",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-prompt-reset').click(); document.querySelector('#quick-prompt-select').value='smartStartTemplate'; document.querySelector('#quick-prompt-select').dispatchEvent(new Event('change')); document.querySelector('#quick-guidance').value='Проверяй тесты'; document.querySelector('#quick-tab-markers').click(); document.querySelector('#quick-enabled-TASK_WAITING').checked=false; document.querySelector('#quick-tab-prompts').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-preview').textContent.includes('Проверяй тесты') && !document.querySelector('#quick-preview').textContent.includes('TASK_WAITING')",
      ),
      true,
    );
    const promptImage = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(output, [prefix, page, 'smart-prompts', theme].join('-') + '.png'),
      Buffer.from(promptImage.data, 'base64'),
    );
    await evaluate(
      client,
      "document.querySelector('#quick-tab-protection').click(); document.querySelector('#quick-startup').checked=false; document.querySelector('#quick-tab-prompts').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-preview').textContent==='Стартовые инструкции отключены.'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-prompt-select').value='smartErrorPrompt'; document.querySelector('#quick-prompt-select').dispatchEvent(new Event('change')); document.querySelector('#quick-prompt-text').value='{{unknown}}'; document.querySelector('#quick-prompt-select').value='smartStartTemplate'; document.querySelector('#quick-prompt-select').dispatchEvent(new Event('change')); document.querySelector('#quick-tab-main').click(); document.querySelector('#quick-settings').requestSubmit()",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#quick-prompts').hidden && document.querySelector('#quick-prompt-select').value==='smartErrorPrompt' && document.activeElement.id==='quick-prompt-text' && document.querySelector('#quick-prompt-text').getAttribute('aria-invalid')==='true'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-prompt-reset').click(); document.querySelector('#quick-limit').value='0'; document.querySelector('#quick-tab-main').click(); document.querySelector('#quick-settings').requestSubmit()",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#quick-limits').hidden && document.activeElement.id==='quick-limit' && document.querySelector('#quick-limit').getAttribute('aria-invalid')==='true'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-limit').value='40'; document.querySelector('#quick-limit').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#quick-tab-prompts').click()",
    );
    await evaluate(
      client,
      "document.querySelector('#quick-prompt-select').value='smartContinuePrompt'; document.querySelector('#quick-prompt-select').dispatchEvent(new Event('change')); document.querySelector('#quick-tab-main').click(); document.querySelector('#quick-strategy').value='minimal'; document.querySelector('#quick-tab-markers').click(); document.querySelector('#quick-marker-TASK_COMPLETED').value='TASK_BLOCKED'; document.querySelector('#quick-settings').requestSubmit()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-error').textContent.length > 0 && document.querySelector('#quick-marker-TASK_COMPLETED').getAttribute('aria-invalid')==='true' && document.activeElement.id==='quick-marker-TASK_COMPLETED' && !document.querySelector('#quick-markers').hidden",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-marker-TASK_COMPLETED').value='DONE'; document.querySelector('#quick-enabled-TASK_WAITING').checked=false; document.querySelector('#quick-message').value='Ещё'; document.querySelector('#quick-delay').value='2.5'; document.querySelector('#quick-limit').value='40'; document.querySelector('#quick-time').value='90'; document.querySelector('#quick-recovery').checked=false; document.querySelector('#quick-startup').checked=false; document.querySelector('#quick-settings').requestSubmit()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-settings').hidden && document.querySelector('#param-message').textContent==='Ещё' && document.querySelector('#param-stop').textContent==='DONE' && document.querySelector('#settings-source').textContent==='На один запуск'",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('#start').click()");
    await until(
      () => evaluate(client, "document.querySelector('#phase').textContent==='Ожидание события'"),
      'Smart Task waiting state',
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#run-mode').disabled && document.querySelector('#run-mode').value==='smart' && document.querySelector('#reason').textContent.includes('1 из 5') && smartPopup.calls.some(m=>m.type==='START'&&m.settings.automationMode==='smart'&&m.settings.message==='Ещё'&&m.settings.smartCompletedMarker==='DONE'&&m.settings.smartDisabledMarkers.includes('TASK_WAITING')&&m.settings.smartContinuePrompt==='Контекстный шаг'&&m.settings.smartGuidance==='Проверяй тесты'&&m.settings.smartMissingStatus==='pause'&&m.settings.smartStrategy==='minimal'&&m.settings.delay===2500&&m.settings.maxIterations===40&&m.settings.maxRunMinutes===90&&!m.settings.smartRecoveryEnabled&&!m.settings.smartStartEnabled&&m.expectedRoute==='/c/test') && smartPopup.stored.settings.automationMode==='classic' && smartPopup.stored.settings.message==='Дальше' && document.querySelector('#edit-settings').disabled",
      ),
      true,
    );
    const waitImage = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(output, [prefix, page, 'smart-waiting', theme].join('-') + '.png'),
      Buffer.from(waitImage.data, 'base64'),
    );
    await evaluate(
      client,
      "smartPopup.status={...smartPopup.status,route:'/c/another',mode:'stopped',smartWaiting:null,settings:DEFAULTS};update()",
    );
    assert.equal(await evaluate(client, "document.querySelector('#run-mode').value"), 'classic');
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#param-message').textContent==='Дальше' && document.querySelector('#settings-source').textContent==='Общие'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#edit-settings').click(); document.querySelector('#quick-mode').value='smart'; document.querySelector('#quick-mode').dispatchEvent(new Event('change')); document.querySelector('#quick-message').value='Профильное продолжение'; document.querySelector('#quick-enabled-TASK_COMPLETED').checked=false; document.querySelector('#quick-tab-profiles').click(); document.querySelector('#quick-preset-name').value='Работа'; document.querySelector('#quick-preset-save').click()",
    );
    await until(
      () =>
        evaluate(
          client,
          "document.querySelector('#quick-preset').value==='Работа' && !document.querySelector('#quick-settings').inert",
        ),
      'preset creation',
    );
    await evaluate(
      client,
      "document.querySelector('#quick-rename').value='Новая работа'; document.querySelector('#quick-preset-rename').click()",
    );
    await until(
      () => evaluate(client, "document.querySelector('#quick-preset').value==='Новая работа'"),
      'preset rename',
    );
    await evaluate(
      client,
      "document.querySelector('#quick-message').value='Локальный черновик'; document.querySelector('#quick-preset-load').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#quick-discard').hidden && document.querySelector('#quick-message').value==='Локальный черновик'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-discard-no').click(); document.querySelector('#quick-preset-load').click(); document.querySelector('#quick-discard-yes').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-message').value==='Профильное продолжение' && !document.querySelector('#quick-enabled-TASK_COMPLETED').checked",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#quick-scope').value='chat'; document.querySelector('#quick-settings').requestSubmit()",
    );
    await until(
      () =>
        evaluate(
          client,
          "document.querySelector('#quick-settings').hidden && document.querySelector('#settings-source').textContent==='Профиль чата'",
        ),
      'persistent chat settings',
    );
    assert.equal(
      await evaluate(
        client,
        "smartPopup.stored.chatProfiles['chat:another'].settings.smartDisabledMarkers.includes('TASK_COMPLETED') && smartPopup.stored.settings.automationMode==='classic'",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#edit-settings').click(); document.querySelector('#quick-tab-profiles').click(); document.querySelector('#quick-preset').value='Новая работа'; document.querySelector('#quick-preset').dispatchEvent(new Event('change')); document.querySelector('#quick-preset-manage').open=true",
    );
    const profileImage = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(output, [prefix, page, 'smart-profiles', theme].join('-') + '.png'),
      Buffer.from(profileImage.data, 'base64'),
    );
    await evaluate(client, "document.querySelector('#quick-preset-delete').click()");
    assert.equal(
      await evaluate(
        client,
        "Object.hasOwn(smartPopup.stored.savedProfiles,'Новая работа') && document.querySelector('#quick-preset-delete').textContent==='Подтвердить удаление'",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('#quick-preset-delete').click()");
    await until(
      () =>
        evaluate(
          client,
          "!Object.hasOwn(smartPopup.stored.savedProfiles,'Новая работа') && !document.querySelector('#quick-settings').inert",
        ),
      'preset deletion',
    );
    await evaluate(
      client,
      "document.querySelector('#quick-message').value='Не сохранять'; document.querySelector('#quick-cancel').click()",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#quick-discard').hidden && !document.querySelector('#quick-settings').hidden",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('#quick-discard-yes').click()");
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#quick-settings').hidden && document.querySelector('#param-message').textContent==='Профильное продолжение'",
      ),
      true,
    );
  }
  if (
    page === 'popup' &&
    prefix === 'after' &&
    state === 'details' &&
    (await evaluate(client, "Boolean(document.querySelector('.popup-scroll'))"))
  ) {
    const top = await evaluate(
      client,
      "document.querySelector('.run-panel').getBoundingClientRect().top",
    );
    await evaluate(
      client,
      "document.querySelector('#log-details').scrollIntoView({block:'start'}); document.querySelector('#log-filter').value='warning'; document.querySelector('#log-filter').dispatchEvent(new Event('change'))",
    );
    assert.ok(
      await evaluate(
        client,
        "document.querySelectorAll('#log .log-level-warning').length > 0 && document.querySelectorAll('#log .log-level-warning').length === document.querySelectorAll('#log li').length",
      ),
    );
    if (height >= 600)
      assert.equal(
        await evaluate(client, "document.querySelector('.run-panel').getBoundingClientRect().top"),
        top,
      );
    const logImage = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(output, [prefix, page, 'log', theme, ...suffix].join('-') + '.png'),
      Buffer.from(logImage.data, 'base64'),
    );
  }
  if (prefix === 'after' && page === 'options' && state === 'invalid') {
    await evaluate(
      client,
      "document.querySelector('#message').value='   '; document.querySelector('#message').dispatchEvent(new Event('input',{bubbles:true}));",
    );
    assert.equal(
      await evaluate(client, "document.querySelector('#message').getAttribute('aria-invalid')"),
      'true',
    );
    await evaluate(
      client,
      "document.querySelector('#message').value='Corrected'; document.querySelector('#message').dispatchEvent(new Event('input',{bubbles:true}));",
    );
    assert.equal(
      await evaluate(
        client,
        "!document.querySelector('#message').hasAttribute('aria-invalid') && !document.querySelector('#message-error').textContent && !globalThis.previewSaved",
      ),
      true,
    );
  }
  if (prefix === 'after' && page === 'options' && state === 'ready') {
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('.workspace-nav [aria-current=page]').textContent.trim()",
      ),
      'Настройки',
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('.settings-section:not([hidden])').getAttribute('aria-labelledby')==='continuation-title' && document.querySelectorAll('.settings-section:not([hidden])').length===1",
      ),
      true,
    );
    await evaluate(
      client,
      "document.querySelector('#message').value='Unsaved message'; document.querySelector('.settings-nav a[href=\"#diagnostics-title\"]').click()",
    );
    await until(
      () =>
        evaluate(
          client,
          "document.querySelector('.advanced').open && !document.querySelector('.advanced').hidden && document.querySelectorAll('.settings-section:not([hidden])').length===0 && document.querySelector('.settings-nav [aria-current=location]').hash === '#diagnostics-title'",
        ),
      'settings subsection navigation',
    );
    await evaluate(
      client,
      'document.querySelector(\'.settings-nav a[href="#appearance-title"]\').click()',
    );
    assert.equal(
      await evaluate(
        client,
        "document.querySelector('#message').value==='Unsaved message' && document.querySelector('.settings-section:not([hidden])').getAttribute('aria-labelledby')==='appearance-title'",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('#message').value='Дальше'");
    await verifyThemeControls(client, theme);
    if (prefix === 'after') await verifySmartSettings(client);
  }
  if (prefix === 'after' && page === 'dashboard' && state === 'empty') {
    const message = 'Long error '.repeat(500);
    await evaluate(
      client,
      "showUiNotice(document.querySelector('#manager-notice')," +
        JSON.stringify(message) +
        ",'error','Все чаты')",
    );
    assert.equal(
      await evaluate(
        client,
        "(() => {const box=document.querySelector('.ui-notice'), text=box.querySelector('.ui-notice-message'), close=box.querySelector('.ui-notice-close'); const before=close.getBoundingClientRect().top; text.scrollTop=text.scrollHeight; const rect=box.getBoundingClientRect(); return text.scrollTop>0 && text.textContent.length===5500 && before===close.getBoundingClientRect().top && rect.right<=innerWidth && rect.bottom<=innerHeight;})()",
      ),
      true,
    );
    await evaluate(client, "document.querySelector('.ui-notice-close').click()");
    assert.equal(await evaluate(client, "document.querySelector('.ui-notice').hidden"), true);
  }
  if (page === 'dashboard' && state === 'ready') {
    if (prefix === 'after') {
      assert.equal(
        await evaluate(client, "document.querySelector('#history-total').textContent"),
        '0',
      );
      await evaluate(
        client,
        "globalThis.historyFixture=[{route:'/c/chat-0',stopCode:'completed',stateCode:'completed',reason:'Задача завершена',iterations:3,startedAt:1000,endedAt:4000},{route:'/c/chat-1',stopCode:'time_limit',iterations:2,endedAt:5000}]; managerStorageChanged({chatHistory:{oldValue:[],newValue:historyFixture}},'local')",
      );
      assert.equal(
        await evaluate(
          client,
          "document.querySelector('#history-total').textContent==='2' && document.querySelector('#history-completed').textContent==='1' && document.querySelector('#history-limit').textContent==='1' && document.querySelector('#history-summary').textContent.includes('Подтверждённых отправок: 5') && document.querySelector('#run-notice').textContent==='Задача завершена' && document.querySelector('.notice-count').textContent==='1'",
        ),
        true,
      );
      await evaluate(
        client,
        "managerStorageChanged({chatHistory:{oldValue:historyFixture,newValue:historyFixture}},'local')",
      );
      assert.equal(
        await evaluate(client, "document.querySelector('.notice-count').textContent"),
        '1',
      );
      await evaluate(
        client,
        "managerStorageChanged({chatHistory:{oldValue:historyFixture,newValue:[]}},'local'); document.querySelector('#run-notice').closest('.ui-notice').querySelector('button').click()",
      );
      assert.equal(
        await evaluate(client, "document.querySelector('#history-total').textContent"),
        '0',
      );
    }
    if (prefix === 'after' && width >= 1180) {
      const actionRows = await evaluate(
        client,
        "[...document.querySelectorAll('.chat-footer')].map(footer => [...footer.querySelectorAll('button')].map(button => button.getBoundingClientRect().top))",
      );
      assert.ok(
        actionRows.length > 0 &&
          actionRows.every(
            (tops) =>
              tops.length === 5 &&
              tops[0] === tops[1] &&
              tops[2] === tops[3] &&
              tops[3] === tops[4] &&
              tops[2] > tops[0],
          ),
        'Dashboard action rows must align: ' + JSON.stringify(actionRows),
      );
      assert.ok(
        await evaluate(
          client,
          "[...document.querySelectorAll('.chat-footer button')].every(button => { const range = document.createRange(); range.selectNodeContents(button); const text = range.getBoundingClientRect(); const box = button.getBoundingClientRect(); return range.getClientRects().length === 1 && text.left >= box.left && text.right <= box.right; })",
        ),
        'Dashboard action labels must fit on one line',
      );
    }
    await evaluate(client, "document.querySelector('#select-all').click()");
    await evaluate(client, "document.querySelector('#stop-selected').click()");
    await until(
      () => evaluate(client, "managerCalls.some(m=>m.action==='STOP'&&m.ids.length===5)"),
      'group stop',
    );
    await until(
      () => evaluate(client, "!document.querySelector('#stop-selected').disabled"),
      'group command complete',
    );
    await evaluate(
      client,
      "[...document.querySelector('.chat-card').querySelectorAll('button')].find(b=>b.textContent==='Параметры').click()",
    );
    assert.equal(await evaluate(client, "document.querySelector('#profile-dialog').open"), true);
    if (prefix === 'after') {
      await evaluate(
        client,
        "document.querySelector('#inherit').click(); document.querySelector('#chat-message').value=''; document.querySelector('#profile-form').requestSubmit()",
      );
      assert.equal(
        await evaluate(
          client,
          "document.querySelector('#chat-message').getAttribute('aria-invalid')",
        ),
        'true',
      );
      await evaluate(client, "document.querySelector('#inherit').click()");
      assert.equal(
        await evaluate(
          client,
          "document.querySelector('#profile-fields').disabled && !document.querySelector('#chat-message').hasAttribute('aria-invalid') && !document.querySelector('#chat-message').hasAttribute('aria-describedby')",
        ),
        true,
      );
      await evaluate(client, "document.querySelector('#inherit').click()");
      await sleep(20);
      await evaluate(client, "document.querySelector('#profile-form').requestSubmit()");
      assert.equal(
        await evaluate(
          client,
          "document.querySelector('#chat-message').getAttribute('aria-invalid')",
        ),
        'true',
      );
      await evaluate(
        client,
        "document.querySelector('#close-profile').click(); [...document.querySelector('.chat-card').querySelectorAll('button')].find(b=>b.textContent==='Параметры').click()",
      );
      assert.equal(
        await evaluate(
          client,
          "document.querySelector('#inherit').checked && !document.querySelector('#chat-message').hasAttribute('aria-invalid') && !document.querySelector('#chat-message').hasAttribute('aria-describedby') && !managerCalls.some(m=>m.action==='PROFILE')",
        ),
        true,
      );
    }
    await evaluate(
      client,
      "document.querySelector('#inherit').click(); document.querySelector('#chat-message').value='Custom'",
    );
    if (prefix === 'after') {
      await evaluate(
        client,
        "document.querySelector('#chat-mode').value='smart'; document.querySelector('#chat-mode').dispatchEvent(new Event('change')); document.querySelector('#chat-guidance').value='Individual guidance'; document.querySelector('#chat-wait-initial').value='8'; document.querySelector('#smartCompletedMarker').value='DONE'; document.querySelector('#smartContinuePrompt').value='Continue {{completed}}'; document.querySelector('#smartStrategy').value='contextual'",
      );
      assert.equal(
        await evaluate(client, "!document.querySelector('#chat-smart-fields').hidden"),
        true,
      );
    }
    await evaluate(client, "document.querySelector('#profile-form').requestSubmit()");
    await until(
      () =>
        evaluate(
          client,
          "managerCalls.some(m=>m.action==='PROFILE'&&m.settings.message==='Custom')",
        ),
      'profile save',
    );
    if (prefix === 'after') {
      assert.equal(
        await evaluate(
          client,
          "managerCalls.some(m=>m.action==='PROFILE'&&m.settings.automationMode==='smart'&&m.settings.smartGuidance==='Individual guidance'&&m.settings.smartWaitInitial===8&&m.settings.smartCompletedMarker==='DONE'&&m.settings.smartStrategy==='contextual'&&m.settings.smartContinuePrompt==='Continue {{completed}}')",
        ),
        true,
      );
    }
  }
}

async function verifySmartSettings(client) {
  await evaluate(
    client,
    "document.querySelector('#automationMode').value='smart'; document.querySelector('#smartGuidance').value='Custom guidance'; document.querySelector('#smartWaitInitial').value='8'; document.querySelector('#smartWaitMax').value='30'; document.querySelector('#smartCompletedMarker').value='DONE'; document.querySelector('#smartStrategy').value='contextual'; document.querySelector('#smartContinuePrompt').value='Continue {{completed}}'; document.querySelector('#maxRunMinutes').value='90'; document.querySelector('#smartStartTemplate').value='Моя инструкция. '+document.querySelector('#smartStartTemplate').value; document.querySelector('#smartStartTemplate').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#settings').requestSubmit()",
  );
  await until(
    () =>
      evaluate(
        client,
        "globalThis.previewSaved?.automationMode==='smart' && previewSaved.smartGuidance==='Custom guidance' && previewSaved.smartWaitInitial===8 && previewSaved.smartWaitMax===30 && previewSaved.smartCompletedMarker==='DONE' && previewSaved.smartStrategy==='contextual' && previewSaved.smartContinuePrompt==='Continue {{completed}}' && previewSaved.maxRunMinutes===90",
      ),
    'saved Smart Task settings',
  );
  assert.equal(
    await evaluate(
      client,
      "document.querySelector('#smart-start-preview').value.startsWith('Моя инструкция.') && document.querySelector('#smart-start-preview').value.includes('DONE —') && !document.querySelector('#smart-start-preview').value.includes('{{')",
    ),
    true,
  );
  await evaluate(
    client,
    "document.querySelector('#smartWaitInitial').value='60'; document.querySelector('#settings').requestSubmit()",
  );
  assert.equal(await evaluate(client, 'globalThis.previewSaved.smartWaitInitial'), 8);
  assert.equal(
    await evaluate(
      client,
      "document.querySelector('.settings-section:not([hidden])').getAttribute('aria-labelledby')==='smart-title'",
    ),
    true,
  );
  await evaluate(
    client,
    "document.querySelector('#smartWaitInitial').value='8'; document.querySelector('#smartCompletedMarker').value='TASK_BLOCKED'; document.querySelector('#settings').requestSubmit()",
  );
  assert.equal(
    await evaluate(
      client,
      "document.querySelector('.settings-section:not([hidden])').getAttribute('aria-labelledby')==='markers-title' && previewSaved.smartCompletedMarker==='DONE'",
    ),
    true,
  );
  await evaluate(
    client,
    "document.querySelector('#smartCompletedMarker').value='DONE'; document.querySelector('#message').value=''; document.querySelector('#settings').requestSubmit()",
  );
  assert.equal(
    await evaluate(
      client,
      "document.querySelector('.settings-section:not([hidden])').getAttribute('aria-labelledby')==='continuation-title' && document.activeElement.id==='message'",
    ),
    true,
  );
  await evaluate(client, "document.querySelector('#reset').click()");
  assert.equal(
    await evaluate(
      client,
      "document.querySelector('#automationMode').value==='classic' && document.querySelector('#smartWaitInitial').value==='15' && document.querySelector('#maxRunMinutes').value==='0'",
    ),
    true,
  );
}

async function verifyThemeControls(client, systemTheme) {
  for (const theme of ['light', 'dark', 'system']) {
    const selector = 'input[name="theme"][value="' + theme + '"]';
    await evaluate(client, 'document.querySelector(' + JSON.stringify(selector) + ').click()');
    assert.equal(await evaluate(client, 'document.documentElement.dataset.theme'), theme);
    assert.equal(
      await evaluate(client, 'getComputedStyle(document.documentElement).colorScheme'),
      theme === 'system' ? systemTheme : theme,
    );
    await evaluate(client, "document.querySelector('#settings').requestSubmit()");
    await until(
      () => evaluate(client, 'globalThis.previewSaved?.theme === ' + JSON.stringify(theme)),
      'saved theme',
    );
  }
  const opposite = systemTheme === 'light' ? 'dark' : 'light';
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: opposite }],
  });
  assert.equal(
    await evaluate(client, 'getComputedStyle(document.documentElement).colorScheme'),
    opposite,
  );
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: systemTheme }],
  });
  console.log('Theme controls, save and system appearance change verified.');
}

function popupWidth(folder) {
  const css = fs.readFileSync(path.join(folder, 'ui.css'), 'utf8');
  return Number(css.match(/body\.popup\s*\{[^}]*?\bwidth:\s*(\d+)px/)?.[1]) || 400;
}

async function main() {
  fs.rmSync(output, { recursive: true, force: true });
  const builds = [{ name: 'after', folder: prepare(dist, 'after'), width: popupWidth(dist) }];
  if (process.env.BASELINE_DIST) {
    builds.unshift({
      name: 'before',
      folder: prepare(process.env.BASELINE_DIST, 'before'),
      width: popupWidth(process.env.BASELINE_DIST),
    });
  }
  fs.mkdirSync(output, { recursive: true });
  const profile = path.join(temp, 'profile');
  const browser = spawn(
    process.env.CHROME_BIN || 'google-chrome',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const browserClosed = new Promise((resolve) => browser.once('close', resolve));
  let browserError;
  browser.on('error', (error) => {
    browserError = error;
  });
  let client;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    await until(() => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw Error('Chrome exited: ' + browser.exitCode);
      return fs.existsSync(portFile);
    }, 'Chrome DevTools');
    client = await connect(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    const performance = [];
    for (const build of builds) {
      for (const theme of ['light', 'dark']) {
        for (const state of ['ready', 'running', 'paused', 'error', 'complete', 'details']) {
          await capture(client, build.folder, build.name, 'popup', state, theme, build.width, 600);
        }
        if (build.name === 'after') {
          await capture(
            client,
            build.folder,
            build.name,
            'popup',
            'smart-controls',
            theme,
            build.width,
            600,
          );
        }
        if (build.name === 'after')
          await capture(
            client,
            build.folder,
            build.name,
            'popup',
            'details',
            theme,
            build.width,
            420,
          );
        await capture(client, build.folder, build.name, 'options', 'ready', theme, 1000, 1100);
        if (build.name === 'after' && theme === 'light') {
          await capture(client, build.folder, build.name, 'options', 'store', theme, 1280, 800);
        }
        await capture(client, build.folder, build.name, 'options', 'invalid', theme, 375, 950);
        if (build.name === 'after')
          await capture(client, build.folder, build.name, 'options', 'compact', theme, 320, 640);
        if (fs.existsSync(path.join(build.folder, 'dashboard.html'))) {
          await capture(client, build.folder, build.name, 'dashboard', 'ready', theme, 1200, 1000);
          if (build.name === 'after' && theme === 'light') {
            await capture(client, build.folder, build.name, 'dashboard', 'store', theme, 1280, 800);
          }
          await capture(client, build.folder, build.name, 'dashboard', 'narrow', theme, 375, 950);
          if (build.name === 'after') {
            await capture(client, build.folder, build.name, 'dashboard', 'empty', theme, 320, 640);
            await capture(
              client,
              build.folder,
              build.name,
              'dashboard',
              'compact',
              theme,
              320,
              640,
            );
            await capture(
              client,
              build.folder,
              build.name,
              'dashboard',
              'sidebar',
              theme,
              901,
              800,
            );
          }
        }
      }
      const source = build.name === 'before' ? process.env.BASELINE_DIST : dist;
      performance.push(
        await measurePerformance(client, evaluate, path.resolve(source, '../src'), build.name),
      );
    }
    fs.writeFileSync(path.join(output, 'performance.json'), JSON.stringify(performance, null, 2));
    if (performance.length === 2) {
      assert.ok(performance[1].visibilityChecks <= performance[0].visibilityChecks);
      assert.ok(
        performance[1].mutationInspections <=
          Math.max(
            performance[0].mutationInspections + 2,
            performance[0].mutationInspections * 1.1,
          ),
      );
    }
  } finally {
    if (client) {
      await Promise.race([client.send('Browser.close').catch(() => {}), sleep(1000)]);
      client.close();
    }
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
    await browserClosed;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      // Chrome subprocesses may finish writing after the browser exits.
      // Cleanup of temporary fixture files must not hide a successful or failed UI check.
      if (!['ENOTEMPTY', 'EBUSY'].includes(error.code)) throw error;
      console.warn('Temporary visual profile could not be removed:', error.message);
    }
  });
