'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const context = vm.createContext({ setTimeout });
vm.runInContext(fs.readFileSync('src/app/orchestrator/migration-runner.js', 'utf8'), context);
const create = vm.runInContext('createOrchestratorMigrationRunner', context);
const failure = vm.runInContext('orchestratorMigrationFailure', context);
const phase = (value) => ({ phase: value, ready: value === 'ready' });

function fixture(responses, options = {}) {
  let revision = 1;
  let authorized = true;
  let calls = 0;
  let yields = 0;
  const reports = [];
  const runner = create({
    privacyPage: {
      check: async () => authorized,
      revision: () => revision,
    },
    revision: 1,
    async advance() {
      const result = responses[calls++];
      if (result instanceof Error) throw result;
      return typeof result === 'function' ? result() : result;
    },
    report: (value) => reports.push(value),
    async yieldTurn() {
      yields++;
    },
    ...options,
  });
  return {
    runner,
    reports,
    calls: () => calls,
    yields: () => yields,
    revoke: () => (authorized = false),
    revise: (value) => (revision = value),
  };
}

function deferred() {
  let resolve;
  let reject;
  let enter;
  const started = new Promise((done) => (enter = done));
  const pending = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {
    started,
    resolve,
    reject,
    request() {
      enter();
      return pending;
    },
  };
}

test('migration UI advances serially, reports phases and yields between pages', async () => {
  const values = ['copying', 'copying', 'verifying', 'cleaning', 'ready'];
  const f = fixture(values.map(phase));
  assert.equal(await f.runner.run(), true);
  assert.deepEqual(f.reports, values);
  assert.equal(f.calls(), 5);
  assert.equal(f.yields(), 4);
});

test('concurrent UI requests share one runner and late results after consent change are hidden', async () => {
  const d = deferred();
  const f = fixture([d.request]);
  const first = f.runner.run();
  assert.equal(f.runner.run(), first);
  await d.started;
  f.revise(2);
  d.resolve(phase('ready'));
  assert.equal(await first, false);
  assert.deepEqual(f.reports, []);
  assert.equal(f.calls(), 1);
});

test('stop suppresses a late rejected RPC and prevents further advances', async () => {
  const d = deferred();
  const f = fixture([d.request]);
  const result = f.runner.run();
  await d.started;
  f.runner.stop();
  d.reject(Error('private fixture detail'));
  assert.equal(await result, false);
  assert.equal(await f.runner.run(), false);
  assert.deepEqual(f.reports, []);
  assert.equal(f.calls(), 1);
});

test('failed transport requires explicit retry and does not expose raw error', async () => {
  const f = fixture([Error('private fixture detail'), phase('ready')]);
  await assert.rejects(f.runner.run(), /Не удалось продолжить перенос/);
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.reports, []);
  assert.equal(await f.runner.run(), true);
  assert.equal(f.calls(), 2);
  assert.deepEqual(f.reports, ['ready']);
});

test('invalid status and nonpositive revision fail closed', async () => {
  const f = fixture([{ phase: 'copying', ready: true }]);
  await assert.rejects(f.runner.run(), /некорректный статус/);
  assert.deepEqual(f.reports, []);
  assert.equal(f.calls(), 1);
  const preview = fixture([phase('ready')], { revision: 0 });
  await assert.rejects(preview.runner.run(), /Некорректная ревизия/);
  assert.equal(preview.calls(), 0);
});

test('revocation between pages stops the next RPC', async () => {
  const f = fixture([phase('copying'), phase('ready')], {
    async yieldTurn() {
      f.revoke();
    },
  });
  assert.equal(await f.runner.run(), false);
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.reports, ['copying']);
});

test('migration UI distinguishes temporary resource errors from exhausted encryption budget', async () => {
  for (const [code, retry, pattern] of [
    ['migration_quota', true, /Освободите место/],
    ['migration_budget', false, /Повтор не устранит ошибку/],
    ['migration_blocked', true, /Закройте другие вкладки/],
    ['private code', true, /Повторите попытку/],
  ]) {
    const f = fixture([Object.assign(Error('private detail'), { code })]);
    await assert.rejects(f.runner.run(), (error) => {
      const result = failure(error.code);
      assert.equal(result.retry, retry);
      assert.match(result.message, pattern);
      assert.doesNotMatch(result.message, /private/);
      return true;
    });
    assert.equal(f.calls(), 1);
    assert.deepEqual(f.reports, []);
  }
});
