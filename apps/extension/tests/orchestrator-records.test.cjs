'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const context = vm.createContext({ structuredClone, fetch });
vm.runInContext(fs.readFileSync('src/platform/chrome/orchestrator-records.js', 'utf8'), context);
const create = vm.runInContext('createOrchestratorRecords', context);
for (const file of ['src/core/orchestrator/model.js', 'src/platform/chrome/orchestrator.js'])
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
const openProtected = vm.runInContext('protectedOrchestratorStoreApi', context);
const workflow = vm.runInContext('orchestratorDefaultWorkflow', context);

function fixture() {
  let revision = 1;
  let queue = Promise.resolve();
  let batches = 0;
  const rootKey = 'orchestrator-control:root';
  const disk = new Map([[rootKey, { version: 1, generation: 0, projectIds: [] }]]);
  const key = (namespace, id) => namespace + ':' + id;
  const clone = (value) => structuredClone(value);
  const admission = { authorize: async (value) => revision === value };
  const storage = create({
    admission,
    lifecycle: admission,
    lockApi: {
      request(_name, action) {
        const next = queue.then(action, action);
        queue = next.catch(() => {});
        return next;
      },
    },
    vault: () => ({
      get: async (namespace, id) => clone(disk.get(key(namespace, id))),
      async batch(changes) {
        for (const change of changes)
          assert.deepEqual(disk.get(key(change.namespace, change.id)), clone(change.expected));
        for (const change of changes) {
          const id = key(change.namespace, change.id);
          if (change.remove) disk.delete(id);
          else disk.set(id, clone(change.value));
        }
        batches++;
      },
    }),
  });
  return {
    storage,
    disk,
    rootKey,
    batches: () => batches,
    revision: (value) => (revision = value),
  };
}

test('related project, task and summary changes commit with one generation', async () => {
  const f = fixture();
  await f.storage.write(1, async (tx) => {
    await tx.put('project', 'p', { id: 'p' });
    await tx.put('task', 't', { id: 't', projectId: 'p', step: 1 });
    await tx.put('summaries', 'p', [{ id: 't', projectId: 'p', step: 1 }]);
  });
  assert.equal(f.batches(), 1);
  assert.deepEqual(f.disk.get(f.rootKey), { version: 1, generation: 1, projectIds: ['p'] });
  const result = await f.storage.read(1, async (tx) => ({
    ids: tx.projectIds(),
    task: await tx.get('task', 't'),
    summaries: await tx.get('summaries', 'p'),
  }));
  assert.deepEqual(structuredClone(result), {
    ids: ['p'],
    task: { id: 't', projectId: 'p', step: 1 },
    summaries: [{ id: 't', projectId: 'p', step: 1 }],
  });
  assert.equal(f.batches(), 1);
});

test('failed action, read-only writes and closed transaction cannot commit', async () => {
  const f = fixture();
  let expired;
  await assert.rejects(
    f.storage.write(1, async (tx) => {
      expired = tx;
      await tx.put('project', 'p', { id: 'p' });
      throw Error('abort');
    }),
    /abort/,
  );
  await assert.rejects(expired.get('project', 'p'), /closed/);
  await assert.rejects(
    f.storage.read(1, (tx) => tx.put('project', 'p', { id: 'p' })),
    /Read-only/,
  );
  assert.equal(f.batches(), 0);
  assert.equal(f.disk.size, 1);
});

test('missing root, stale consent and consent changed during action fail closed', async () => {
  const f = fixture();
  await assert.rejects(
    f.storage.read(0, () => null),
    /Invalid consent revision/,
  );
  await assert.rejects(
    f.storage.write(1, async (tx) => {
      await tx.put('project', 'p', { id: 'p' });
      f.revision(2);
    }),
    /not authorized/,
  );
  assert.equal(f.batches(), 0);
  await assert.rejects(
    f.storage.read(1, () => null),
    /not authorized/,
  );
  f.disk.delete(f.rootKey);
  await assert.rejects(
    f.storage.read(2, () => null),
    /root missing/,
  );
  assert.equal(f.disk.size, 0);
});

test('protected business adapter preserves queue, claims, summaries and project deletion', async () => {
  const f = fixture();
  const api = openProtected(f.storage, 1, async (revision) => revision === 1);
  const input = {
    id: 'p',
    name: 'Project',
    projectRoute: '/g/project',
    context: 'Follow project instructions',
    confirmedMembership: true,
    workflow: workflow().map((node) => ({
      ...node,
      chatUrl: 'https://chatgpt.com/g/project/c/' + node.id,
    })),
  };
  const project = await api.saveProject(input);
  assert.equal(project.version, 1);
  assert.equal((await api.tasks('p')).length, 0);
  await api.enqueue('p', 'first', 'First task');
  await api.enqueue('p', 'second', 'Second task');
  const first = await api.task('first');
  assert.equal(first.state, 'running');
  assert.equal((await api.task('second')).state, 'queued');
  await api.claimAutoTurn('first', first.step, 'claim');
  await assert.rejects(api.claimAutoTurn('first', first.step, 'duplicate'), /Шаг уже/);
  await api.finishAutoTurn('first', 'claim');
  await api.cancel('first', first.step, first.state);
  assert.equal((await api.task('first')).state, 'cancelled');
  assert.equal((await api.projects())[0].queuePaused, true);
  assert.equal(await api.startNext('p'), null);
  const second = await api.startNext('p', true);
  assert.equal(second.id, 'second');
  assert.equal(second.state, 'running');
  await api.cancel('second', second.step, second.state);
  assert.deepEqual(structuredClone((await api.tasks('p')).map((row) => row.state)), [
    'cancelled',
    'cancelled',
  ]);
  await api.removeProject('p', project.version);
  assert.equal(f.disk.size, 1);
  assert.equal((await api.projects()).length, 0);
  api.close();
  await assert.rejects(api.projects(), /not authorized/);
});
