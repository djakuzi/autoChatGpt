'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { webcrypto, createHash } = require('node:crypto');
const { TextEncoder } = require('node:util');
const context = vm.createContext({ crypto: webcrypto, TextEncoder });
vm.runInContext(
  fs.readFileSync('src/platform/chrome/orchestrator-migration-checkpoint.js', 'utf8'),
  context,
);
const create = vm.runInContext('createOrchestratorMigrationCheckpoint', context);
vm.runInContext(
  fs.readFileSync('src/platform/chrome/orchestrator-migration-coordinator.js', 'utf8'),
  context,
);
const coordinate = vm.runInContext('createOrchestratorMigrationCoordinator', context);
const ns = 'orchestrator-migration-v3';
const clone = (value) => structuredClone(value);

function fixture() {
  const disk = new Map();
  let revision = 1;
  let fail = false;
  let availableWrites = 1000000;
  const locks = new Map();
  const flags = {};
  let failMarker = '';
  let legacyCalls = 0;
  const pages = new Map();
  const reads = [];
  const cleared = [];
  let receipt = 0;
  let badReceipt = false;
  let finalReceipt = 0;
  const admission = { authorize: async (value) => value === revision };
  const options = {
    admission,
    lifecycle: admission,
    legacy: {
      get: async () => clone(flags),
      async set(value) {
        if (value.orchestratorVaultState === failMarker) throw Error('Fixture marker interrupted');
        Object.assign(flags, value);
      },
    },
    legacyMigration: {
      async migrate() {
        legacyCalls++;
        throw Error('Unexpected legacy migration');
      },
    },
    source: () => ({
      async page(kind, after) {
        const key = JSON.stringify([kind, after]);
        reads.push(key);
        return clone(pages.get(key));
      },
      async clearPage(proof, check, hash) {
        await check();
        if (receipt === proof.generation) return receipt;
        assert.equal(receipt + 1, proof.generation);
        const key = JSON.stringify([proof.kind, proof.after]);
        const page = pages.get(key);
        assert.ok(page);
        for (const [index, row] of page.rows.entries())
          assert.equal(await hash(row), proof.hashes[index].hash);
        pages.delete(key);
        receipt++;
        cleared.push(receipt);
        return badReceipt ? receipt + 1 : receipt;
      },
      async finishPagedCleanup(generation, check) {
        await check();
        if (receipt !== generation || pages.size || (finalReceipt && finalReceipt !== generation))
          throw Error('Fixture final cleanup receipt mismatch');
        finalReceipt = generation;
        return generation;
      },
    }),
    lockApi: {
      request(name, action) {
        const next = (locks.get(name) || Promise.resolve()).then(action);
        locks.set(
          name,
          next.catch(() => {}),
        );
        return next;
      },
    },
    vault: (authorize) => ({
      async initialize() {
        if (!(await authorize())) throw Error('Vault not authorized');
      },
      async get(namespace, id) {
        if (!(await authorize())) throw Error('Vault not authorized');
        return clone(disk.get(namespace + ':' + id));
      },
      async batch(changes, { beforeCommit, minimumWrites = 0 } = {}) {
        if (!(await authorize())) throw Error('Vault not authorized');
        for (const change of changes) {
          const key = change.namespace + ':' + change.id;
          assert.deepEqual(disk.get(key), clone(change.expected));
        }
        const writes = changes.filter((change) => !change.remove).length;
        if (availableWrites < Math.max(writes, minimumWrites))
          throw Error('Vault encryption budget exhausted');
        availableWrites -= writes;
        if (beforeCommit) await beforeCommit();
        if (fail) throw Error('Fixture transaction interrupted');
        for (const change of changes) {
          const key = change.namespace + ':' + change.id;
          if (change.remove) disk.delete(key);
          else disk.set(key, clone(change.value));
        }
      },
    }),
  };
  return {
    api: () => create(options),
    coordinator: () => coordinate({ ...options, checkpoint: create(options) }),
    flags,
    failMarker: (value) => (failMarker = value),
    legacyCalls: () => legacyCalls,
    disk,
    pages,
    reads,
    cleared,
    finalReceipt: () => finalReceipt,
    badReceipt: (value) => (badReceipt = value),
    revision: (value) => (revision = value),
    fail: (value) => (fail = value),
    limitWrites: (value) => (availableWrites = value),
  };
}
const page = (kind, after, rows, next = null) => ({ kind, after, rows, next });

test('checkpoint, copied records and page evidence advance together', async () => {
  const f = fixture();
  const api = f.api();
  let state = await api.begin(1);
  const project = { id: 'p', context: 'private' };
  state = await api.append(1, state, page('projects', null, [project], 'p'));
  assert.equal(state.after, 'p');
  assert.equal(state.generation, 1);
  assert.deepEqual(f.disk.get('orchestrator-project:p'), project);
  assert.deepEqual(f.disk.get(ns + ':page:1').hashes, [
    { id: 'p', hash: createHash('sha256').update(JSON.stringify(project)).digest('hex') },
  ]);
  assert.deepEqual(clone(await f.api().load(1)), clone(state));
  state = await api.append(1, state, page('projects', 'p', []));
  assert.equal(state.phase, 1);
  const task = { id: 't', projectId: 'p', prompt: 'private task' };
  state = await api.append(1, state, page('tasks', null, [task]));
  state = await api.append(1, state, page('summaries', null, [{ id: 't', projectId: 'p' }]));
  assert.equal(state.phase, 3);
  assert.deepEqual(clone(state.counts), [1, 1, 1]);
  assert.deepEqual(f.disk.get('orchestrator-task:t'), task);
  assert.deepEqual(f.disk.get('orchestrator-migration-summary:t'), { id: 't', projectId: 'p' });
  assert.equal(f.disk.has('orchestrator-control:root'), false);
  await assert.rejects(api.append(1, state, page('summaries', null, [])), /Invalid/);
});

test('interruption leaves cursor, page proof and record unchanged; retry resumes once', async () => {
  const f = fixture();
  const api = f.api();
  const initial = await api.begin(1);
  const first = page('projects', null, [{ id: 'p' }], 'p');
  f.fail(true);
  await assert.rejects(api.append(1, initial, first), /interrupted/);
  assert.deepEqual(clone(await api.load(1)), clone(initial));
  assert.equal(f.disk.size, 1);
  f.fail(false);
  const restarted = f.api();
  const next = await restarted.append(1, await restarted.load(1), first);
  await assert.rejects(api.append(1, initial, first), /conflict/);
  assert.equal(f.disk.size, 3);
  assert.equal(next.after, 'p');
  await assert.rejects(restarted.begin(1), /already exists/);
});

test('concurrent appends from the same checkpoint permit only one commit', async () => {
  const f = fixture();
  const api = f.api();
  const initial = await api.begin(1);
  const results = await Promise.allSettled([
    api.append(1, initial, page('projects', null, [{ id: 'a' }], 'a')),
    f.api().append(1, initial, page('projects', null, [{ id: 'b' }], 'b')),
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter((item) => item.status === 'rejected').length, 1);
  assert.equal(f.disk.size, 3);
});

test('rejects invalid page order, phase, cursor, consent and corrupt checkpoint', async () => {
  const f = fixture();
  const api = f.api();
  await assert.rejects(api.load(1), /Invalid/);
  const initial = await api.begin(1);
  for (const invalid of [
    page('tasks', null, []),
    page('projects', 'other', []),
    page('projects', null, [{ id: 'b' }, { id: 'a' }]),
    page('projects', null, [{ id: 'a' }, { id: 'a' }]),
    page('projects', null, [], 'x'),
    page('projects', null, [{ id: 'a' }], 'b'),
    page(
      'projects',
      null,
      Array.from({ length: 17 }, (_, index) => ({ id: String(index) })),
    ),
  ])
    await assert.rejects(api.append(1, initial, invalid), /Invalid/);
  f.revision(2);
  await assert.rejects(api.append(1, initial, page('projects', null, [])), /not authorized/);
  assert.deepEqual(clone(await api.load(2)), clone(initial));
  f.disk.set(ns + ':checkpoint', { ...clone(initial), phase: 8 });
  await assert.rejects(api.load(2), /Invalid/);
});

test('existing protected record cannot be overwritten by a fresh copy page', async () => {
  const f = fixture();
  const api = f.api();
  const initial = await api.begin(1);
  f.disk.set('orchestrator-project:p', { id: 'p', context: 'existing' });
  await assert.rejects(api.append(1, initial, page('projects', null, [{ id: 'p' }])));
  assert.deepEqual(clone(await api.load(1)), clone(initial));
  assert.equal(f.disk.get('orchestrator-project:p').context, 'existing');
  assert.equal(f.disk.has(ns + ':page:1'), false);
});

async function copied(f) {
  const api = f.api();
  let state = await api.begin(1);
  const task = { id: 't', projectId: 'p', prompt: 'private task', order: 1 };
  const rows = [
    page('projects', null, [{ id: 'p' }], 'p'),
    page('projects', 'p', []),
    page('tasks', null, [task]),
    page('summaries', null, [{ id: 't', projectId: 'p', title: task.prompt, order: 1 }]),
  ];
  for (const item of rows) {
    f.pages.set(JSON.stringify([item.kind, item.after]), { rows: item.rows, next: item.next });
    state = await api.append(1, state, item);
  }
  return state;
}

test('verification resumes from the committed page and checks all relationships', async () => {
  const f = fixture();
  const copy = await copied(f);
  const api = f.api();
  let progress = await api.loadVerification(1);
  progress = await api.verifyNext(1, progress);
  assert.equal(progress.position.after, 'p');
  const restarted = f.api();
  progress = await restarted.loadVerification(1);
  assert.equal(progress.position.after, 'p');
  f.reads.length = 0;
  while (progress.position.phase < 3) progress = await restarted.verifyNext(1, progress);
  assert.deepEqual(clone(progress.position), clone(copy));
  const bucket = [{ id: 't', projectId: 'p', title: 'private task', order: 1 }];
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), bucket);
  assert.deepEqual(clone(progress.projects), [
    {
      id: 'p',
      tasks: 1,
      summaries: 1,
      bucketDigest: createHash('sha256').update(JSON.stringify(bucket)).digest('hex'),
    },
  ]);
  assert.deepEqual(f.reads, [
    JSON.stringify(['projects', 'p']),
    JSON.stringify(['tasks', null]),
    JSON.stringify(['summaries', null]),
  ]);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
  await assert.rejects(restarted.verifyNext(1, progress), /already complete/);
});

test('verification cannot advance with changed source, proof or protected record', async () => {
  const f = fixture();
  await copied(f);
  const api = f.api();
  const initial = await api.loadVerification(1);
  const key = JSON.stringify(['projects', null]);
  const original = f.pages.get(key);
  f.pages.set(key, { rows: [{ id: 'p', changed: true }], next: 'p' });
  await assert.rejects(api.verifyNext(1, initial), /source proof mismatch/);
  f.pages.set(key, original);
  const proof = f.disk.get(ns + ':page:1');
  f.disk.delete(ns + ':page:1');
  await assert.rejects(api.verifyNext(1, initial), /source proof mismatch/);
  f.disk.set(ns + ':page:1', proof);
  f.disk.set('orchestrator-project:p', { id: 'p', changed: true });
  await assert.rejects(api.verifyNext(1, initial), /protected record mismatch/);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(initial));
  assert.equal(f.disk.has(ns + ':verification'), false);
});

test('verification progress commit failure, stale checkpoint and consent deny advancement', async () => {
  const f = fixture();
  await copied(f);
  const api = f.api();
  const initial = await api.loadVerification(1);
  f.fail(true);
  await assert.rejects(api.verifyNext(1, initial), /interrupted/);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(initial));
  f.fail(false);
  const next = await api.verifyNext(1, initial);
  await assert.rejects(api.verifyNext(1, initial), /conflict/);
  f.revision(2);
  await assert.rejects(api.verifyNext(1, next), /not authorized/);
  assert.deepEqual(clone(await api.loadVerification(2)), clone(next));
});

test('verification rejects a copied archive with missing summaries', async () => {
  const f = fixture();
  const api = f.api();
  let state = await api.begin(1);
  await assert.rejects(api.loadVerification(1), /copy incomplete/);
  for (const item of [
    page('projects', null, [{ id: 'p' }]),
    page('tasks', null, [{ id: 't', projectId: 'p', prompt: 'task' }]),
    page('summaries', null, []),
  ]) {
    f.pages.set(JSON.stringify([item.kind, item.after]), { rows: item.rows, next: item.next });
    state = await api.append(1, state, item);
  }
  let progress = await api.loadVerification(1);
  progress = await api.verifyNext(1, progress);
  progress = await api.verifyNext(1, progress);
  await assert.rejects(api.verifyNext(1, progress), /verification incomplete/);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(progress));
});

test('verification rejects null checkpoints and mismatched task summaries', async () => {
  const f = fixture();
  const api = f.api();
  let state = await api.begin(1);
  for (const item of [
    page('projects', null, [{ id: 'p' }]),
    page('tasks', null, [{ id: 't', projectId: 'p', prompt: 'task' }]),
    page('summaries', null, [{ id: 't', projectId: 'p', title: 'wrong' }]),
  ]) {
    f.pages.set(JSON.stringify([item.kind, item.after]), { rows: item.rows, next: item.next });
    state = await api.append(1, state, item);
  }
  f.disk.set(ns + ':verification', null);
  await assert.rejects(api.loadVerification(1), /Invalid/);
  f.disk.delete(ns + ':verification');
  let progress = await api.loadVerification(1);
  progress = await api.verifyNext(1, progress);
  progress = await api.verifyNext(1, progress);
  await assert.rejects(api.verifyNext(1, progress), /summary mismatch/);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(progress));
});

test('verified summary buckets and checkpoint commit atomically across multiple pages', async () => {
  const f = fixture();
  const api = f.api();
  let state = await api.begin(1);
  const a = { id: 'a', projectId: 'p', title: 'first' };
  const b = { id: 'b', projectId: 'p', title: 'second' };
  for (const item of [
    page('projects', null, [{ id: 'empty' }, { id: 'p' }]),
    page('tasks', null, [
      { id: 'a', projectId: 'p', prompt: 'first' },
      { id: 'b', projectId: 'p', prompt: 'second' },
    ]),
    page('summaries', null, [a], 'a'),
    page('summaries', 'a', [b]),
  ]) {
    f.pages.set(JSON.stringify([item.kind, item.after]), { rows: item.rows, next: item.next });
    state = await api.append(1, state, item);
  }
  let progress = await api.loadVerification(1);
  progress = await api.verifyNext(1, progress);
  assert.deepEqual(f.disk.get('orchestrator-summaries:empty'), []);
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), []);
  progress = await api.verifyNext(1, progress);
  progress = await api.verifyNext(1, progress);
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), [a]);

  f.fail(true);
  await assert.rejects(api.verifyNext(1, progress), /interrupted/);
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), [a]);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(progress));
  f.fail(false);
  const restarted = f.api();
  progress = await restarted.verifyNext(1, await restarted.loadVerification(1));
  assert.equal(progress.position.phase, 3);
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), [a, b]);
  assert.deepEqual(f.disk.get('orchestrator-summaries:empty'), []);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
});

test('verification detects modified buckets before appending and refuses existing buckets', async () => {
  const f = fixture();
  await copied(f);
  const api = f.api();
  let progress = await api.loadVerification(1);
  f.disk.set('orchestrator-summaries:p', []);
  await assert.rejects(api.verifyNext(1, progress), /bucket already exists/);
  f.disk.delete('orchestrator-summaries:p');
  progress = await api.verifyNext(1, progress);
  progress = await api.verifyNext(1, progress);
  progress = await api.verifyNext(1, progress);
  f.disk.set('orchestrator-summaries:p', [{ id: 'unexpected' }]);
  await assert.rejects(api.verifyNext(1, progress), /bucket mismatch/);
  assert.deepEqual(clone(await api.loadVerification(1)), clone(progress));
});

async function verifiedFixture(f) {
  const copy = await copied(f);
  const api = f.api();
  let progress = await api.loadVerification(1);
  while (progress.position.phase < 3) progress = await api.verifyNext(1, progress);
  return copy;
}

test('cleanup resumes after source commit but before vault checkpoint commit', async () => {
  const f = fixture();
  const copy = await verifiedFixture(f);
  const api = f.api();
  const initial = await api.loadCleanup(1);
  f.fail(true);
  await assert.rejects(api.cleanupNext(1, initial), /interrupted/);
  assert.deepEqual(f.cleared, [1]);
  assert.equal(f.disk.has(ns + ':page:1'), true);
  assert.deepEqual(clone(await api.loadCleanup(1)), clone(initial));

  f.fail(false);
  const restarted = f.api();
  let progress = await restarted.cleanupNext(1, await restarted.loadCleanup(1));
  assert.deepEqual(f.cleared, [1]);
  assert.equal(f.disk.has(ns + ':page:1'), false);
  while (progress.phase < 3) progress = await restarted.cleanupNext(1, progress);
  assert.deepEqual(clone(progress), clone(copy));
  assert.deepEqual(f.cleared, [1, 2, 3, 4]);
  assert.equal(f.pages.size, 0);
  assert.equal(f.disk.has('orchestrator-migration-summary:t'), false);
  assert.equal(f.disk.has('orchestrator-task:t'), true);
  assert.equal(f.disk.has('orchestrator-project:p'), true);
  assert.equal(f.disk.has('orchestrator-summaries:p'), true);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
  await assert.rejects(restarted.cleanupNext(1, progress), /already complete/);
});

test('cleanup cannot begin before verification and rejects changed protected data', async () => {
  const f = fixture();
  await copied(f);
  const api = f.api();
  await assert.rejects(api.loadCleanup(1), /verification incomplete/);
  let progress = await api.loadVerification(1);
  while (progress.position.phase < 3) progress = await api.verifyNext(1, progress);
  const initial = await api.loadCleanup(1);
  const bucket = f.disk.get('orchestrator-summaries:p');
  f.disk.set('orchestrator-summaries:p', []);
  await assert.rejects(api.cleanupNext(1, initial), /bucket mismatch/);
  f.disk.set('orchestrator-summaries:p', bucket);
  f.disk.set('orchestrator-project:p', { id: 'p', changed: true });
  await assert.rejects(api.cleanupNext(1, initial), /proof mismatch/);
  assert.deepEqual(f.cleared, []);
  assert.deepEqual(clone(await api.loadCleanup(1)), clone(initial));
});

test('cleanup rejects incorrect receipts, stale checkpoints and revoked consent', async () => {
  const f = fixture();
  await verifiedFixture(f);
  const api = f.api();
  const initial = await api.loadCleanup(1);
  f.badReceipt(true);
  await assert.rejects(api.cleanupNext(1, initial), /receipt mismatch/);
  assert.equal(f.disk.has(ns + ':page:1'), true);
  f.badReceipt(false);
  const next = await api.cleanupNext(1, initial);
  await assert.rejects(api.cleanupNext(1, initial), /conflict/);
  f.revision(2);
  await assert.rejects(api.cleanupNext(1, next), /not authorized/);
  assert.deepEqual(clone(await api.loadCleanup(2)), clone(next));
  assert.deepEqual(f.cleared, [1]);
});

async function cleanedFixture(f) {
  const copy = await verifiedFixture(f);
  const api = f.api();
  let progress = await api.loadCleanup(1);
  while (progress.phase < 3) progress = await api.cleanupNext(1, progress);
  return copy;
}

test('finalization atomically publishes root and removes checkpoints; restart is idempotent', async () => {
  const f = fixture();
  const copy = await cleanedFixture(f);
  const api = f.api();
  f.fail(true);
  await assert.rejects(api.finalize(1), /interrupted/);
  assert.equal(f.finalReceipt(), copy.generation);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
  assert.equal(f.disk.has(ns + ':checkpoint'), true);
  assert.equal(f.disk.has(ns + ':completed'), false);
  f.fail(false);
  const root = { version: 1, generation: 0, projectIds: ['p'] };
  assert.deepEqual(clone(await f.api().finalize(1)), root);
  assert.deepEqual(f.disk.get('orchestrator-control:root'), root);
  assert.equal(f.disk.get(ns + ':completed').generation, copy.generation);
  assert.equal(
    f.disk.get(ns + ':completed').rootDigest,
    createHash('sha256').update(JSON.stringify(root)).digest('hex'),
  );
  for (const key of ['checkpoint', 'verification', 'cleanup'])
    assert.equal(f.disk.has(ns + ':' + key), false);
  assert.deepEqual(clone(await f.api().finalize(1)), root);
  await assert.rejects(api.begin(1), /already exists/);
});

test('finalization refuses incomplete cleanup, remaining source, damaged bucket and existing root', async () => {
  const f = fixture();
  await verifiedFixture(f);
  const api = f.api();
  await assert.rejects(api.finalize(1), /cleanup incomplete/);
  let progress = await api.loadCleanup(1);
  while (progress.phase < 3) progress = await api.cleanupNext(1, progress);
  const bucket = f.disk.get('orchestrator-summaries:p');
  f.disk.set('orchestrator-summaries:p', []);
  await assert.rejects(api.finalize(1), /catalog mismatch/);
  f.disk.set('orchestrator-summaries:p', bucket);
  f.pages.set('unexpected', { rows: [{ id: 'extra' }], next: null });
  await assert.rejects(api.finalize(1), /receipt mismatch/);
  f.pages.delete('unexpected');
  f.disk.set('orchestrator-control:root', { version: 1, generation: 0, projectIds: [] });
  await assert.rejects(api.finalize(1), /root already exists/);
  assert.equal(f.finalReceipt(), 0);
  assert.equal(f.disk.has(ns + ':completed'), false);
});

test('completed migration rejects damaged root and stale consent', async () => {
  const f = fixture();
  await cleanedFixture(f);
  const api = f.api();
  await api.finalize(1);
  f.disk.set('orchestrator-control:root', { version: 1, generation: 0, projectIds: [] });
  await assert.rejects(api.finalize(1), /Invalid completed/);
  f.revision(2);
  await assert.rejects(api.finalize(1), /not authorized/);
});

function seedCoordinator(f) {
  const projects = [{ id: 'empty' }, { id: 'p' }];
  const tasks = [
    { id: 'a', projectId: 'p', prompt: 'first', order: 1 },
    { id: 'b', projectId: 'p', prompt: 'second', order: 2 },
  ];
  const summaries = tasks.map(({ id, projectId, prompt, order }) => ({
    id,
    projectId,
    title: prompt,
    order,
  }));
  for (const item of [
    page('projects', null, projects),
    page('tasks', null, [tasks[0]], 'a'),
    page('tasks', 'a', [tasks[1]]),
    page('summaries', null, [summaries[0]], 'a'),
    page('summaries', 'a', [summaries[1]]),
  ])
    f.pages.set(JSON.stringify([item.kind, item.after]), { rows: item.rows, next: item.next });
  return { projects, tasks, summaries };
}

test('actual coordinator and checkpoint complete all phases across repeated recreation', async () => {
  const f = fixture();
  const archive = seedCoordinator(f);
  const marker = 'orchestratorVaultState';
  assert.deepEqual(clone(await f.coordinator().advance(1)), { phase: 'copying', ready: false });
  for (const phase of ['copying', 'verifying', 'cleaning']) {
    for (let index = 0; index < 5; index++) {
      const status = await f.coordinator().advance(1);
      assert.deepEqual(clone(status), { phase, ready: false });
      assert.equal(f.flags[marker], 'v3');
      assert.equal(f.disk.has('orchestrator-control:root'), false);
      if (phase !== 'cleaning') assert.equal(f.pages.size, 5);
    }
  }
  assert.equal(f.pages.size, 0);
  assert.deepEqual(f.cleared, [1, 2, 3, 4, 5]);
  assert.deepEqual(clone(await f.coordinator().advance(1)), { phase: 'ready', ready: true });
  assert.equal(f.flags[marker], 'ready');
  assert.equal(f.finalReceipt(), 5);
  assert.equal(f.legacyCalls(), 0);
  for (const row of archive.projects)
    assert.deepEqual(f.disk.get('orchestrator-project:' + row.id), row);
  for (const row of archive.tasks) assert.deepEqual(f.disk.get('orchestrator-task:' + row.id), row);
  assert.deepEqual(f.disk.get('orchestrator-summaries:p'), archive.summaries);
  assert.deepEqual(f.disk.get('orchestrator-summaries:empty'), []);
  assert.deepEqual(f.disk.get('orchestrator-control:root'), {
    version: 1,
    generation: 0,
    projectIds: ['empty', 'p'],
  });
  assert.deepEqual(
    [...f.disk.keys()].filter((key) => key.startsWith(ns)),
    [ns + ':completed'],
  );
  assert.equal((await f.coordinator().advance(1)).ready, true);
});

test('actual coordinator recovers from interrupted markers, copy and cross-store cleanup', async () => {
  const f = fixture();
  seedCoordinator(f);
  const marker = 'orchestratorVaultState';
  f.failMarker('v3');
  await assert.rejects(f.coordinator().advance(1), /marker interrupted/);
  assert.equal(f.flags[marker], 'v3-initializing');
  f.failMarker('');
  await f.coordinator().advance(1);

  f.fail(true);
  await assert.rejects(f.coordinator().advance(1), /transaction interrupted/);
  assert.equal((await f.api().load(1)).generation, 0);
  f.fail(false);
  for (let index = 0; index < 10; index++) await f.coordinator().advance(1);
  assert.equal((await f.api().loadVerification(1)).position.phase, 3);

  f.fail(true);
  await assert.rejects(f.coordinator().advance(1), /transaction interrupted/);
  assert.deepEqual(f.cleared, [1]);
  assert.equal((await f.api().loadCleanup(1)).generation, 0);
  f.fail(false);
  f.revision(2);
  await assert.rejects(f.coordinator().advance(1), /not authorized/);
  assert.deepEqual(f.cleared, [1]);
  for (let index = 0; index < 5; index++) await f.coordinator().advance(2);
  assert.deepEqual(f.cleared, [1, 2, 3, 4, 5]);
  assert.equal(f.disk.has('orchestrator-control:root'), false);

  f.failMarker('ready');
  await assert.rejects(f.coordinator().advance(2), /marker interrupted/);
  assert.equal(f.flags[marker], 'v3');
  assert.equal(f.disk.has(ns + ':completed'), true);
  f.failMarker('');
  assert.equal((await f.coordinator().advance(2)).ready, true);
  assert.equal(f.flags[marker], 'ready');
  assert.equal(f.finalReceipt(), 5);
  assert.deepEqual(f.cleared, [1, 2, 3, 4, 5]);
  assert.equal(f.legacyCalls(), 0);
});

test('cleanup requires capacity for remaining pages and finalization before deleting source', async () => {
  const f = fixture();
  const copy = await verifiedFixture(f);
  const api = f.api();
  const initial = await api.loadCleanup(1);
  f.limitWrites(copy.generation + 1);
  await assert.rejects(api.cleanupNext(1, initial), /budget exhausted/);
  assert.deepEqual(f.cleared, []);
  assert.equal(f.pages.size, copy.generation);
  assert.deepEqual(clone(await api.loadCleanup(1)), clone(initial));
  assert.equal(f.disk.has(ns + ':page:1'), true);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
  f.limitWrites(copy.generation + 2);
  let progress = initial;
  while (progress.phase < 3) progress = await api.cleanupNext(1, progress);
  assert.deepEqual(clone(await api.finalize(1)), {
    version: 1,
    generation: 0,
    projectIds: ['p'],
  });
  assert.equal(f.finalReceipt(), copy.generation);
});

test('exhaustion after a source commit never advances or discards protected data', async () => {
  const f = fixture();
  await verifiedFixture(f);
  const api = f.api();
  const initial = await api.loadCleanup(1);
  f.fail(true);
  await assert.rejects(api.cleanupNext(1, initial), /interrupted/);
  f.fail(false);
  f.limitWrites(0);
  await assert.rejects(f.api().cleanupNext(1, initial), /budget exhausted/);
  assert.deepEqual(f.cleared, [1]);
  assert.deepEqual(clone(await api.loadCleanup(1)), clone(initial));
  assert.equal(f.disk.has(ns + ':page:1'), true);
  assert.equal(f.disk.has('orchestrator-task:t'), true);
  assert.equal(f.disk.has('orchestrator-project:p'), true);
  assert.equal(f.disk.has('orchestrator-control:root'), false);
});
