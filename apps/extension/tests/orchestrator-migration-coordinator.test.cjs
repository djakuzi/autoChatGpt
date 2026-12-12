'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const context = vm.createContext({});
vm.runInContext(
  fs.readFileSync('src/platform/chrome/orchestrator-migration-coordinator.js', 'utf8'),
  context,
);
const create = vm.runInContext('createOrchestratorMigrationCoordinator', context);
const marker = 'orchestratorVaultState';
const ns = 'orchestrator-migration-v3:';
const root = { version: 1, generation: 0, projectIds: [] };

function fixture() {
  const disk = new Map();
  const flags = {};
  const actions = [];
  let revision = 1;
  let failMarker = '';
  let tail = Promise.resolve();
  const admission = { authorize: async (value) => value === revision };
  const position = { phase: 0, generation: 0, after: null };
  let verification = 0;
  let cleanup = 0;
  const options = {
    admission,
    lifecycle: admission,
    legacy: {
      get: async () => ({ ...flags }),
      async set(value) {
        if (value[marker] === failMarker) throw Error('Fixture marker interrupted');
        Object.assign(flags, value);
      },
    },
    source: () => ({
      async page(kind, after) {
        actions.push(['page', kind, after]);
        return { rows: [], next: null };
      },
    }),
    vault: () => ({
      async initialize({ allowCreate }) {
        actions.push(['initialize', allowCreate]);
      },
      get: async (namespace, id) => disk.get(namespace + ':' + id),
    }),
    lockApi: {
      request(_name, action) {
        const next = tail.then(action);
        tail = next.catch(() => {});
        return next;
      },
    },
    checkpoint: {
      async begin() {
        actions.push(['begin']);
        disk.set(ns + 'checkpoint', position);
      },
      async load() {
        const value = disk.get(ns + 'checkpoint');
        if (!value) throw Error('Invalid checkpoint');
        return { ...value };
      },
      async append(_revision, expected, page) {
        actions.push(['append', page.kind]);
        assert.equal(expected.phase, position.phase);
        position.phase++;
        position.generation++;
      },
      async loadVerification() {
        return { position: { phase: verification } };
      },
      async verifyNext() {
        actions.push(['verify']);
        verification++;
      },
      async loadCleanup() {
        return { phase: cleanup };
      },
      async cleanupNext() {
        actions.push(['cleanup']);
        cleanup++;
      },
      async finalize() {
        actions.push(['finalize']);
        assert.equal(cleanup, 3);
        disk.delete(ns + 'checkpoint');
        disk.set(ns + 'completed', { version: 3 });
        disk.set('orchestrator-control:root', root);
      },
    },
    legacyMigration: {
      async migrate() {
        actions.push(['legacy']);
        flags[marker] = 'ready';
      },
    },
  };
  return {
    api: () => create(options),
    disk,
    flags,
    actions,
    revision: (value) => (revision = value),
    failMarker: (value) => (failMarker = value),
  };
}
const result = (value) => structuredClone(value);

test('one advance performs one phase unit and exposes only status', async () => {
  const f = fixture();
  const api = f.api();
  assert.deepEqual(result(await api.advance(1)), { phase: 'copying', ready: false });
  assert.equal(f.flags[marker], 'v3');
  assert.deepEqual(f.actions, [['initialize', true], ['page', 'projects', null], ['begin']]);
  const expected = [
    'copying',
    'copying',
    'copying',
    'verifying',
    'verifying',
    'verifying',
    'cleaning',
    'cleaning',
    'cleaning',
  ];
  for (const phase of expected) {
    f.actions.length = 0;
    assert.deepEqual(result(await f.api().advance(1)), { phase, ready: false });
    assert.equal(
      f.actions.filter(([action]) => ['append', 'verify', 'cleanup'].includes(action)).length,
      1,
    );
    assert.equal(f.flags[marker], 'v3');
  }
  assert.deepEqual(result(await api.advance(1)), { phase: 'ready', ready: true });
  assert.equal(f.flags[marker], 'ready');
  f.actions.length = 0;
  assert.deepEqual(result(await api.advance(1)), { phase: 'ready', ready: true });
  assert.deepEqual(f.actions, [['initialize', false]]);
});

test('initialization and final ready marker resume without repeating copy', async () => {
  const f = fixture();
  f.failMarker('v3');
  await assert.rejects(f.api().advance(1), /interrupted/);
  assert.equal(f.flags[marker], 'v3-initializing');
  f.failMarker('');
  f.actions.length = 0;
  await f.api().advance(1);
  assert.deepEqual(f.actions, [['initialize', false]]);
  for (let index = 0; index < 9; index++) await f.api().advance(1);
  f.failMarker('ready');
  await assert.rejects(f.api().advance(1), /interrupted/);
  assert.equal(f.flags[marker], 'v3');
  assert.equal(f.disk.has(ns + 'completed'), true);
  f.failMarker('');
  f.actions.length = 0;
  assert.equal((await f.api().advance(1)).ready, true);
  assert.deepEqual(f.actions, [['initialize', false], ['finalize']]);
});

test('legacy v2 selection preserves an existing manifest even before its marker', async () => {
  for (const state of [undefined, 'copying', 'committing']) {
    const f = fixture();
    f.flags[marker] = state;
    f.disk.set('orchestrator-control:migration', { version: 2 });
    assert.equal((await f.api().advance(1)).ready, true);
    assert.deepEqual(f.actions, [['initialize', state === undefined], ['legacy']]);
  }
});

test('mixed protocol state, missing checkpoint and stale consent fail closed', async () => {
  const f = fixture();
  f.flags[marker] = 'v3';
  await assert.rejects(f.api().advance(1), /Invalid checkpoint/);
  f.disk.set('orchestrator-control:migration', { version: 2 });
  await assert.rejects(f.api().advance(1), /Conflicting/);
  f.disk.delete('orchestrator-control:migration');
  f.flags[marker] = 'ready';
  await assert.rejects(f.api().advance(1), /root missing/);
  f.revision(2);
  await assert.rejects(f.api().advance(1), /not authorized/);
  assert.equal(
    f.actions.some(([action]) => action === 'begin'),
    false,
  );
});
