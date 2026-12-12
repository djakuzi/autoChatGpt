'use strict';

// Internal transaction adapter, not an RPC surface. Migration must provision the root
// and validate relationships before this repository can be exposed to the UI.
function createOrchestratorRecords({ admission, lifecycle, vault, lockApi }) {
  const namespaces = {
    project: 'orchestrator-project',
    task: 'orchestrator-task',
    summaries: 'orchestrator-summaries',
  };
  const rootNamespace = 'orchestrator-control';
  const rootId = 'root';
  const clone = (value) => structuredClone(value);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 100;

  function validateRoot(root) {
    if (
      root?.version !== 1 ||
      !Number.isSafeInteger(root.generation) ||
      root.generation < 0 ||
      !Array.isArray(root.projectIds) ||
      root.projectIds.length > 50 ||
      !root.projectIds.every(validId) ||
      new Set(root.projectIds).size !== root.projectIds.length
    )
      throw Error('Protected Orchestrator root missing or invalid');
  }

  async function run(revision, writable, action) {
    if (!Number.isSafeInteger(revision) || revision <= 0) throw Error('Invalid consent revision');
    const check = async () => {
      if (!(await admission.authorize(revision))) throw Error('Orchestrator access not authorized');
    };
    return lockApi.request('auto-continue-orchestrator-records', async () => {
      await check();
      const storage = vault(() => lifecycle.authorize(revision));
      const root = await storage.get(rootNamespace, rootId);
      validateRoot(root);
      const projectIds = new Set(root.projectIds);
      const cache = new Map();
      let active = true;
      function requireActive() {
        if (!active) throw Error('Orchestrator transaction closed');
      }
      async function entry(kind, id) {
        requireActive();
        if (!Object.hasOwn(namespaces, kind) || !validId(id))
          throw Error('Invalid Orchestrator record key');
        const namespace = namespaces[kind];
        const key = JSON.stringify([kind, id]);
        if (!cache.has(key)) {
          cache.set(
            key,
            storage.get(namespace, id).then((expected) => ({
              namespace,
              id,
              expected,
              value: clone(expected),
            })),
          );
        }
        const item = await cache.get(key);
        requireActive();
        return item;
      }
      const tx = Object.freeze({
        projectIds() {
          requireActive();
          return [...projectIds];
        },
        async get(kind, id) {
          return clone((await entry(kind, id)).value);
        },
        async put(kind, id, value) {
          if (!writable) throw Error('Read-only Orchestrator transaction');
          if (value === undefined) throw Error('Invalid Orchestrator record');
          const item = await entry(kind, id);
          if (kind === 'project') {
            if (value?.id !== id) throw Error('Project ID mismatch');
            if (!projectIds.has(id) && projectIds.size >= 50) throw Error('Project limit reached');
            projectIds.add(id);
          }
          if (kind === 'task' && value?.id !== id) throw Error('Task ID mismatch');
          if (
            kind === 'summaries' &&
            (!Array.isArray(value) ||
              value.length > 1000 ||
              value.some((row) => row?.projectId !== id || !validId(row.id)) ||
              new Set(value.map((row) => row.id)).size !== value.length)
          )
            throw Error('Invalid Orchestrator summaries');
          item.value = clone(value);
        },
        async remove(kind, id) {
          if (!writable) throw Error('Read-only Orchestrator transaction');
          const item = await entry(kind, id);
          if (kind === 'project') projectIds.delete(id);
          item.value = undefined;
        },
      });
      let result;
      try {
        result = await action(tx);
      } finally {
        active = false;
      }
      await check();
      const changes = [];
      for (const pending of cache.values()) {
        const { namespace, id, expected, value } = await pending;
        if (!same(expected, value)) {
          changes.push(
            value === undefined
              ? { namespace, id, expected, remove: true }
              : { namespace, id, expected, value },
          );
        }
      }
      const ids = [...projectIds];
      if (changes.length || !same(ids, root.projectIds)) {
        if (root.generation >= Number.MAX_SAFE_INTEGER)
          throw Error('Orchestrator generation exhausted');
        changes.push({
          namespace: rootNamespace,
          id: rootId,
          expected: root,
          value: { version: 1, generation: root.generation + 1, projectIds: ids },
        });
        await storage.batch(changes);
      } else if (!same(await storage.get(rootNamespace, rootId), root)) {
        throw Error('Orchestrator read generation conflict');
      }
      await check();
      return result;
    });
  }

  return Object.freeze({
    read: (revision, action) => run(revision, false, action),
    write: (revision, action) => run(revision, true, action),
  });
}
