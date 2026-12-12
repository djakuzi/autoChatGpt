'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { webcrypto } = require('node:crypto');
const { TextEncoder } = require('node:util');
const context = vm.createContext({ crypto: webcrypto, TextEncoder });
vm.runInContext(fs.readFileSync('src/platform/chrome/orchestrator-migration.js', 'utf8'), context);
const create = vm.runInContext('createOrchestratorMigration', context);

function fixture() {
  const task = {
    id: 't',
    projectId: 'p',
    order: 1,
    createdAt: 1,
    prompt: 'private task',
    state: 'running',
    agentId: 'developer',
    step: 3,
    autoTurn: { active: true, token: 'claim' },
  };
  let data = {
    projects: [{ id: 'p', queuePaused: true }],
    tasks: [task],
    summaries: [
      {
        id: 't',
        projectId: 'p',
        order: 1,
        createdAt: 1,
        title: task.prompt,
        state: task.state,
        agentId: task.agentId,
        step: task.step,
      },
    ],
  };
  let fail = '';
  let revision = 1;
  let initialized = false;
  let receipt = false;
  const flags = {};
  const disk = new Map();
  const writes = new Map();
  const clone = (value) => structuredClone(value);
  const admission = { authorize: async (value) => value === revision };
  const migration = create({
    admission,
    lifecycle: admission,
    lockApi: { request: async (_name, action) => action() },
    legacy: {
      get: async () => clone(flags),
      async set(value) {
        if (value.orchestratorVaultState === fail) throw Error('Marker interrupted');
        Object.assign(flags, value);
      },
    },
    source: {
      cleanupReceipt: async () => receipt,
      async page(kind, after) {
        const rows = data[kind]
          .filter((row) => after === null || row.id > after)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, 1);
        return { rows: clone(rows), next: rows[0]?.id ?? null };
      },
      async clearHashed(expected, check, hash) {
        await check();
        for (const kind of ['projects', 'tasks', 'summaries']) {
          const actual = [];
          for (const row of data[kind]) actual.push({ id: row.id, hash: await hash(row) });
          if (JSON.stringify(actual) !== JSON.stringify(expected[kind]))
            throw Error('Legacy Orchestrator source changed');
        }
        if (fail === 'clear') throw Error('Cleanup interrupted');
        data = { projects: [], tasks: [], summaries: [] };
        receipt = true;
      },
    },
    vault: () => ({
      async initialize({ allowCreate }) {
        if (!initialized && !allowCreate) throw Error('Vault missing');
        initialized = true;
      },
      get: async (namespace, id) => clone(disk.get(namespace + ':' + id)),
      async batch(changes) {
        for (const change of changes) {
          const key = change.namespace + ':' + change.id;
          if (fail === 'copy:' + change.id) throw Error('Copy interrupted');
          assert.deepEqual(disk.get(key), clone(change.expected));
        }
        for (const change of changes) {
          const key = change.namespace + ':' + change.id;
          disk.set(key, clone(change.value));
          writes.set(key, (writes.get(key) || 0) + 1);
        }
      },
    }),
  });
  return {
    migration,
    flags,
    disk,
    writes,
    data: () => data,
    receipt: () => receipt,
    fail: (value) => (fail = value),
    revision: (value) => (revision = value),
  };
}

test('migration preserves claims and queue state and removes source only after verification', async () => {
  const f = fixture();
  await f.migration.migrate(1);
  assert.equal(f.flags.orchestratorVaultState, 'ready');
  assert.equal(f.receipt(), true);
  assert.equal(f.data().tasks.length, 0);
  assert.equal(f.disk.get('orchestrator-task:t').autoTurn.token, 'claim');
  assert.equal(f.disk.get('orchestrator-project:p').queuePaused, true);
  await f.migration.migrate(1);
});

test('migration resumes after source cleanup and rejects changed or damaged source', async () => {
  const f = fixture();
  f.fail('ready');
  await assert.rejects(f.migration.migrate(1), /Marker interrupted/);
  assert.equal(f.flags.orchestratorVaultState, 'committing');
  assert.equal(f.data().tasks.length, 0);
  f.fail('');
  const task = f.disk.get('orchestrator-task:t');
  f.disk.delete('orchestrator-task:t');
  await assert.rejects(f.migration.migrate(1), /Invalid legacy/);
  f.disk.set('orchestrator-task:t', task);
  await f.migration.migrate(1);
  assert.equal(f.flags.orchestratorVaultState, 'ready');

  const changed = fixture();
  changed.fail('committing');
  await assert.rejects(changed.migration.migrate(1), /Marker interrupted/);
  changed.data().projects[0].queuePaused = false;
  changed.fail('');
  await assert.rejects(changed.migration.migrate(1), /source changed/);
  assert.equal(changed.data().tasks.length, 1);
});

test('migration rejects broken relationships and denied consent without deleting legacy data', async () => {
  const f = fixture();
  f.data().summaries[0].step = 99;
  await assert.rejects(f.migration.migrate(1), /Inconsistent/);
  assert.equal(f.disk.size, 0);
  assert.equal(f.data().tasks.length, 1);
  f.revision(2);
  await assert.rejects(f.migration.migrate(1), /not authorized/);
  assert.equal(f.data().tasks.length, 1);
});

test('paged migration preserves multiple projects and tasks without a full snapshot API', async () => {
  const f = fixture();
  const data = f.data();
  data.projects.push({ id: 'a', queuePaused: false });
  for (let index = 0; index < 19; index++) {
    const id = 'a-' + String(index).padStart(2, '0');
    const task = { ...data.tasks[0], id, projectId: 'a', order: index + 1 };
    const summary = { ...data.summaries[0], id, projectId: 'a', order: index + 1 };
    data.tasks.push(task);
    data.summaries.push(summary);
  }
  data.projects.sort((a, b) => (a.id < b.id ? -1 : 1));
  data.tasks.sort((a, b) => (a.id < b.id ? -1 : 1));
  data.summaries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const expected = structuredClone(data);
  await f.migration.migrate(1);
  assert.equal(f.flags.orchestratorVaultState, 'ready');
  assert.equal(f.data().tasks.length, 0);
  assert.deepEqual(f.disk.get('orchestrator-control:root').projectIds, ['a', 'p']);
  assert.deepEqual(
    f.disk.get('orchestrator-summaries:a'),
    expected.summaries.filter((row) => row.projectId === 'a'),
  );
  for (const task of expected.tasks)
    assert.deepEqual(f.disk.get('orchestrator-task:' + task.id), task);
});

test('large paged archive resumes interrupted copying without deleting or rewriting saved tasks', async () => {
  const f = fixture();
  const data = f.data();
  const prototype = data.tasks[0];
  const summary = data.summaries[0];
  // Approximately 37 MiB of task artifacts, beyond the former 32 MiB snapshot cap.
  for (let index = 0; index < 40; index++) {
    const id = 'archive-' + String(index).padStart(2, '0');
    const task = {
      ...prototype,
      id,
      order: index + 2,
      state: 'completed',
      autoTurn: null,
      artifacts: Array.from({ length: 30 }, (_, step) => ({
        step: step + 1,
        agentId: 'developer',
        status: 'COMPLETE',
        output: id + ':' + step + ':' + 'x'.repeat(31900),
      })),
    };
    data.tasks.push(task);
    data.summaries.push({
      ...summary,
      id,
      order: task.order,
      state: task.state,
    });
  }
  for (const kind of ['tasks', 'summaries']) data[kind].sort((a, b) => (a.id < b.id ? -1 : 1));
  const bytes = data.tasks.reduce(
    (size, task) => size + Buffer.byteLength(JSON.stringify(task)),
    0,
  );
  assert.ok(bytes > 32 * 1024 * 1024);
  f.fail('copy:archive-20');
  await assert.rejects(f.migration.migrate(1), /Copy interrupted/);
  assert.equal(f.flags.orchestratorVaultState, 'copying');
  assert.equal(f.data().tasks.length, 41);
  assert.equal(f.disk.has('orchestrator-task:archive-19'), true);
  assert.equal(f.disk.has('orchestrator-task:archive-20'), false);

  f.fail('');
  const started = performance.now();
  await f.migration.migrate(1);
  assert.equal(f.flags.orchestratorVaultState, 'ready');
  assert.equal(f.data().tasks.length, 0);
  for (const task of data.tasks) {
    const key = 'orchestrator-task:' + task.id;
    assert.deepEqual(f.disk.get(key), task);
    assert.equal(f.writes.get(key), 1);
  }
  assert.equal(f.disk.get('orchestrator-summaries:p').length, 41);
  console.log(
    'ORCHESTRATOR_LARGE_MIGRATION_UNIT ' +
      JSON.stringify({
        bytes,
        tasks: data.tasks.length,
        resumeMs: Math.round(performance.now() - started),
      }),
  );
});

test('empty source without an atomic cleanup receipt cannot finalize a nonempty migration', async () => {
  const f = fixture();
  f.fail('clear');
  await assert.rejects(f.migration.migrate(1), /Cleanup interrupted/);
  assert.equal(f.flags.orchestratorVaultState, 'committing');
  assert.equal(f.receipt(), false);
  for (const rows of Object.values(f.data())) rows.length = 0;
  f.fail('');
  await assert.rejects(f.migration.migrate(1), /source changed/);
  assert.equal(f.flags.orchestratorVaultState, 'committing');
  assert.equal(f.disk.get('orchestrator-task:t').prompt, 'private task');
});
