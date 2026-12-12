'use strict';

function orchestratorRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function orchestratorTransaction(db, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['projects', 'tasks', 'summaries'], mode);
    let result;
    let failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure || tx.error || Error('Transaction aborted'));
    function abort(error) {
      failure = error;
      try {
        tx.abort();
      } catch {
        reject(error);
      }
    }
    try {
      Promise.resolve(action(tx)).then((value) => {
        result = value;
      }, abort);
    } catch (error) {
      abort(error);
    }
  });
}

function orchestratorTerminal(state) {
  return ['completed', 'cancelled'].includes(state);
}

function orchestratorSummary(task) {
  return {
    id: task.id,
    projectId: task.projectId,
    order: task.order,
    createdAt: task.createdAt,
    title: task.prompt.slice(0, 160),
    state: task.state,
    agentId: task.agentId,
    step: task.step,
  };
}

function openOrchestratorStore() {
  const request = indexedDB.open('auto-continue-orchestrator', 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore('projects', { keyPath: 'id' });
    db.createObjectStore('tasks', { keyPath: 'id' });
    db.createObjectStore('summaries', { keyPath: 'id' }).createIndex('projectId', 'projectId');
  };
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('Close other Orchestrator tabs to upgrade storage'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(orchestratorStoreApi(db));
    };
  });
}

// Keep business transitions independent of the persistence implementation.
function orchestratorStoreApi(db) {
  function run(mode, action) {
    return orchestratorTransaction(db, mode, (tx) => {
      const projects = tx.objectStore('projects');
      const tasks = tx.objectStore('tasks');
      const summaries = tx.objectStore('summaries');
      return action({
        projects: () => orchestratorRequest(projects.getAll()),
        project: (id) => orchestratorRequest(projects.get(id)),
        task: (id) => orchestratorRequest(tasks.get(id)),
        summaries: (id) => orchestratorRequest(summaries.index('projectId').getAll(id)),
        putProject: (value) => orchestratorRequest(projects.put(value)),
        putTask: (value) =>
          Promise.all([
            orchestratorRequest(tasks.put(value)),
            orchestratorRequest(summaries.put(orchestratorSummary(value))),
          ]),
        removeTask: (id) =>
          Promise.all([
            orchestratorRequest(tasks.delete(id)),
            orchestratorRequest(summaries.delete(id)),
          ]),
        removeProject: (id) => orchestratorRequest(projects.delete(id)),
      });
    });
  }
  return orchestratorBusinessApi({
    read: (action) => run('readonly', action),
    write: (action) => run('readwrite', action),
    close: () => db.close(),
  });
}

// Staged worker-owned adapter. Migration must finish before this API is exposed.
function protectedOrchestratorStoreApi(records, revision, authorize, request = fetch) {
  let closed = false;
  async function check() {
    if (closed || !(await authorize(revision))) throw Error('Orchestrator access not authorized');
  }
  async function run(mode, action) {
    await check();
    const result = await records[mode](revision, async (tx) => {
      async function summaries(id) {
        const rows = await tx.get('summaries', id);
        if (!tx.projectIds().includes(id)) {
          if (rows !== undefined) throw Error('Orchestrator summary directory mismatch');
          return [];
        }
        if (!Array.isArray(rows)) throw Error('Protected Orchestrator summaries missing');
        return rows;
      }
      return action({
        async projects() {
          const rows = [];
          for (const id of tx.projectIds()) {
            const row = await tx.get('project', id);
            if (row?.id !== id) throw Error('Protected Orchestrator project missing');
            rows.push(row);
          }
          return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        },
        project: (id) => tx.get('project', id),
        task: (id) => tx.get('task', id),
        summaries,
        async putProject(value) {
          if (!tx.projectIds().includes(value.id)) {
            if ((await tx.get('project', value.id)) !== undefined)
              throw Error('Orchestrator project directory mismatch');
            if ((await tx.get('summaries', value.id)) !== undefined)
              throw Error('Orchestrator summary directory mismatch');
            await tx.put('summaries', value.id, []);
          }
          await tx.put('project', value.id, value);
        },
        async putTask(value) {
          const rows = await summaries(value.projectId);
          const index = rows.findIndex((row) => row.id === value.id);
          const previous = await tx.get('task', value.id);
          if (
            !tx.projectIds().includes(value.projectId) ||
            (previous !== undefined && previous.projectId !== value.projectId) ||
            (index === -1) !== (previous === undefined)
          )
            throw Error('Orchestrator task directory mismatch');
          const summary = orchestratorSummary(value);
          if (index === -1) rows.push(summary);
          else rows[index] = summary;
          await tx.put('task', value.id, value);
          await tx.put('summaries', value.projectId, rows);
        },
        async removeTask(id, projectId) {
          const rows = await summaries(projectId);
          if (!rows.some((row) => row.id === id))
            throw Error('Protected Orchestrator summary missing');
          await tx.remove('task', id);
          await tx.put(
            'summaries',
            projectId,
            rows.filter((row) => row.id !== id),
          );
        },
        async removeProject(id) {
          if ((await summaries(id)).length) throw Error('Orchestrator project is not empty');
          await tx.remove('summaries', id);
          await tx.remove('project', id);
        },
      });
    });
    await check();
    return result;
  }
  return orchestratorBusinessApi({
    read: (action) => run('read', action),
    write: (action) => run('write', action),
    close: () => (closed = true),
    checkExternal: check,
    request,
  });
}

function orchestratorBusinessApi({
  read,
  write,
  close,
  checkExternal = async () => {},
  request = (...args) => fetch(...args),
}) {
  async function listTasks(tx, projectId) {
    const rows = await tx.summaries(projectId);
    return rows.sort((a, b) => a.order - b.order);
  }

  async function getProject(tx, id) {
    const project = await tx.project(id);
    if (!project) throw Error('Project not found');
    return project;
  }

  async function getTask(tx, id) {
    const task = await tx.task(id);
    if (!task) throw Error('Task not found');
    return task;
  }

  async function saveTask(tx, task) {
    const updated = { ...task, updatedAt: Date.now() };
    await tx.putTask(updated);
    return updated;
  }

  async function startNext(tx, projectId, resume = false) {
    const project = await getProject(tx, projectId);
    if (project.queuePaused && !resume) return null;
    const candidate = orchestratorNext(await listTasks(tx, projectId), projectId);
    if (!candidate) return null;
    if (project.queuePaused) {
      await tx.putProject({ ...project, queuePaused: false });
    }
    return saveTask(tx, orchestratorStart(await getTask(tx, candidate.id)));
  }

  async function ensureUniqueProject(tx, project) {
    const existing = await tx.projects();
    const chatKeys = new Set(
      project.workflow.map((node) => orchestratorChat(node.chatUrl, project.projectRoute).key),
    );
    for (const other of existing) {
      if (other.id === project.id) continue;
      if (
        orchestratorProjectKey(other.projectRoute) === orchestratorProjectKey(project.projectRoute)
      )
        throw Error('This ChatGPT Project is already registered');
      if (
        other.workflow.some((node) =>
          chatKeys.has(orchestratorChat(node.chatUrl, other.projectRoute).key),
        )
      )
        throw Error('A conversation is already assigned to another project');
    }
    if (existing.length >= 50 && !existing.some((item) => item.id === project.id))
      throw Error('Project limit reached');
  }

  function finishAttempt(task, status, message) {
    return {
      ...task,
      verificationAttempts: (task.verificationAttempts || []).map((attempt) =>
        attempt.id === task.verificationClaim?.id
          ? { ...attempt, status, message, finishedAt: Date.now() }
          : attempt,
      ),
      verificationClaim: null,
    };
  }

  return {
    close,
    projects: () => read((tx) => tx.projects()),
    tasks: (projectId) => read((tx) => listTasks(tx, projectId)),
    task: (id) => read((tx) => getTask(tx, id)),

    saveProject(input, expectedVersion = null) {
      return write(async (tx) => {
        if (input.confirmedMembership !== true) throw Error('Confirm project chat membership');
        const project = orchestratorProject(input);
        const current = await tx.project(project.id);
        const version = current ? (current.version ?? 0) : null;
        if (version !== expectedVersion) throw Error('Project changed; reopen project settings');
        if ((await listTasks(tx, project.id)).some((task) => !orchestratorTerminal(task.state)))
          throw Error('Finish or cancel outstanding tasks before editing the project');
        await ensureUniqueProject(tx, project);
        const updated = {
          ...project,
          version: (version ?? 0) + 1,
          queuePaused: current?.queuePaused === true,
        };
        await tx.putProject(updated);
        return updated;
      });
    },

    enqueue(projectId, id, prompt) {
      return write(async (tx) => {
        const project = await getProject(tx, projectId);
        const existing = await listTasks(tx, projectId);
        if (existing.length >= 1000) throw Error('Task history limit reached');
        if (await tx.task(id)) throw Error('Duplicate task id');
        const task = {
          ...orchestratorTask(project, id, prompt),
          order: (existing.at(-1)?.order || 0) + 1,
          createdAt: Date.now(),
        };
        await saveTask(tx, task);
        await startNext(tx, projectId);
        return id;
      });
    },

    startNext(projectId, resume = false) {
      return write((tx) => startNext(tx, projectId, resume === true));
    },

    async checkPreflight(id, expectedStep) {
      const initial = await read((tx) => getTask(tx, id));
      if (initial.step !== expectedStep || !orchestratorNeedsPreflight(initial))
        throw Error('CI preflight is not applicable');
      await checkExternal();
      const evidence = await orchestratorVerifyPreflight(initial, request);
      return write(async (tx) => {
        const current = await getTask(tx, id);
        if (
          current.step !== expectedStep ||
          !orchestratorNeedsPreflight(current) ||
          current.agentId !== initial.agentId ||
          current.revision !== evidence.revision ||
          current.approvedRevision !== evidence.revision ||
          current.config.githubRepo !== initial.config.githubRepo ||
          JSON.stringify(current.config.githubWorkflows) !==
            JSON.stringify(initial.config.githubWorkflows)
        )
          throw Error('CI preflight is no longer applicable');
        return saveTask(tx, { ...current, preflightVerification: evidence });
      });
    },

    claimAutoTurn(id, expectedStep, token) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (
          task.state !== 'running' ||
          task.step !== expectedStep ||
          task.autoTurn?.step === task.step ||
          orchestratorNeedsPreflight(task)
        )
          throw Error('Шаг уже запускался или недоступен. Проверьте чат вручную.');
        return saveTask(tx, {
          ...task,
          autoTurn: { step: task.step, token, active: true, startedAt: Date.now() },
        });
      });
    },

    finishAutoTurn(id, token) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (!task.autoTurn?.active || task.autoTurn.token !== token) return task;
        return saveTask(tx, { ...task, autoTurn: { ...task.autoTurn, active: false } });
      });
    },

    async accept(id, raw, autoToken = null) {
      function checkClaim(task) {
        const claim = task.autoTurn;
        if (autoToken !== null) {
          if (!claim?.active || claim.token !== autoToken || claim.step !== task.step)
            throw Error('Автоматический запуск больше не актуален.');
        } else if (claim?.active) {
          throw Error('Сначала остановите автоматическую передачу.');
        }
      }
      const initial = await read((tx) => getTask(tx, id));
      checkClaim(initial);
      if (orchestratorNeedsPreflight(initial)) throw Error('CI preflight required');
      const candidate = orchestratorAccept(initial, raw);
      const checkBaseline =
        candidate.state === 'running' &&
        !initial.releasePlan &&
        candidate.releasePlan &&
        initial.config.githubRepo;
      if (checkBaseline) await checkExternal();
      const baseline = checkBaseline
        ? await orchestratorVerifyBaseline(
            initial.config.githubRepo,
            candidate.releasePlan,
            request,
          )
        : null;
      const checkPreflight =
        candidate.state === 'running' &&
        candidate.agentId !== initial.agentId &&
        orchestratorNode(candidate).kind === 'release' &&
        candidate.config.githubWorkflows?.length;
      if (checkPreflight) await checkExternal();
      const preflight = checkPreflight
        ? await orchestratorVerifyPreflight(candidate, request)
        : null;
      return write(async (tx) => {
        const current = await getTask(tx, id);
        checkClaim(current);
        if (orchestratorNeedsPreflight(current)) throw Error('CI preflight required');
        const next = orchestratorAccept(current, raw);
        if (autoToken !== null) next.autoTurn = { ...current.autoTurn, active: false };
        if (preflight) {
          if (
            next.state !== 'running' ||
            orchestratorNode(next).kind !== 'release' ||
            next.approvedRevision !== preflight.revision ||
            next.revision !== preflight.revision ||
            next.config.githubRepo !== initial.config.githubRepo ||
            JSON.stringify(next.config.githubWorkflows) !==
              JSON.stringify(initial.config.githubWorkflows)
          )
            throw Error('Approved revision changed during CI preflight');
          next.preflightVerification = preflight;
        }
        if (baseline) {
          if (
            current.releasePlan ||
            current.config.githubRepo !== initial.config.githubRepo ||
            next.releasePlan?.baseTag !== baseline.baseTag ||
            next.releasePlan?.targetTag !== baseline.targetTag
          )
            throw Error('Release plan changed during baseline verification');
          next.baselineVerification = baseline;
        }
        if (next.state === 'completed') {
          next.state = 'awaiting_verification';
          next.reason = 'Agent-reported release is not independently verified';
        }
        return saveTask(tx, next);
      });
    },

    verify(id, expectedStep, evidence) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (task.state !== 'awaiting_verification' || task.step !== expectedStep)
          throw Error('Release verification is no longer applicable');
        if (task.config.githubRepo) throw Error('GitHub verification cannot be bypassed');
        const verification = {
          evidence: orchestratorText(evidence, 'verification evidence', 2000),
          method: 'manual',
          at: Date.now(),
        };
        const next = await saveTask(tx, {
          ...task,
          state: 'completed',
          verification,
          reason: null,
        });
        await startNext(tx, task.projectId);
        return next;
      });
    },

    async verifyGitHub(id, expectedStep) {
      const claimed = await write(async (tx) => {
        let task = await getTask(tx, id);
        if (
          task.state !== 'awaiting_verification' ||
          task.step !== expectedStep ||
          !task.config.githubRepo
        )
          throw Error('Release verification is no longer applicable');
        const now = Date.now();
        if (task.verificationClaim) {
          if (task.verificationClaim.expiresAt > now)
            throw Error('Release verification is already running');
          task = finishAttempt(task, 'interrupted', 'Previous verification expired');
        }
        const attempts = task.verificationAttempts || [];
        if (
          attempts.filter((attempt) => attempt.step === task.step).length >=
          task.config.limits.retries
        ) {
          await saveTask(tx, {
            ...task,
            reason: 'Release verification attempt limit reached; review required',
          });
          return null;
        }
        const claim = { id: crypto.randomUUID(), expiresAt: now + 30000 };
        return saveTask(tx, {
          ...task,
          verificationClaim: claim,
          verificationAttempts: [
            ...attempts,
            { id: claim.id, step: task.step, status: 'checking', startedAt: now },
          ],
        });
      });
      if (!claimed) throw Error('Release verification attempt limit reached');
      let verification;
      let error;
      try {
        await checkExternal();
        verification = await orchestratorVerifyGitHub(claimed, request);
      } catch (failure) {
        error = failure;
      }
      const result = await write(async (tx) => {
        const current = await getTask(tx, id);
        if (
          current.state !== 'awaiting_verification' ||
          current.step !== expectedStep ||
          current.verificationClaim?.id !== claimed.verificationClaim.id ||
          current.revision !== claimed.revision ||
          current.releaseTag !== claimed.releaseTag
        )
          throw Error('Release verification is no longer applicable');
        if (current.verificationClaim.expiresAt <= Date.now()) {
          const message = 'Release verification expired';
          return saveTask(tx, {
            ...finishAttempt(current, 'interrupted', message),
            reason: message,
          });
        }
        if (error) {
          const message = String(error.message || error).slice(0, 1000);
          const updated = finishAttempt(current, 'failed', message);
          const used = updated.verificationAttempts.filter(
            (attempt) => attempt.step === current.step,
          ).length;
          return saveTask(tx, {
            ...updated,
            reason:
              used >= current.config.limits.retries
                ? 'Release verification attempt limit reached: ' + message
                : message,
          });
        }
        if (verification.revision !== current.revision || verification.tag !== current.releaseTag)
          throw Error('Release verification differs from current revision');
        const next = await saveTask(tx, {
          ...finishAttempt(current, 'verified', null),
          state: 'completed',
          verification,
          reason: null,
        });
        await startNext(tx, current.projectId);
        return next;
      });
      if (result.state !== 'completed') throw Error(result.reason);
      return result;
    },

    recover(id, expectedStep, action, reason) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (task.autoTurn?.active) throw Error('Сначала остановите автоматическую передачу.');
        if (task.step !== expectedStep) throw Error('Stale recovery request');
        const current = task.verificationClaim
          ? finishAttempt(task, 'interrupted', 'Task recovery requested')
          : task;
        return saveTask(tx, orchestratorRecover(current, action, reason));
      });
    },

    replaceSession(id, expectedStep, chatUrl, confirmedMembership) {
      return write(async (tx) => {
        if (confirmedMembership !== true) throw Error('Confirm project chat membership');
        const task = await getTask(tx, id);
        if (task.step !== expectedStep) throw Error('Stale session replacement');
        const next = orchestratorReplaceSession(task, chatUrl);
        const project = await getProject(tx, task.projectId);
        const replacement = orchestratorNode(next);
        const workflow = project.workflow.map((node) =>
          node.id === replacement.id ? { ...node, chatUrl: replacement.chatUrl } : node,
        );
        const updated = {
          ...orchestratorProject({ ...project, workflow }),
          version: (project.version ?? 0) + 1,
          queuePaused: project.queuePaused === true,
        };
        await ensureUniqueProject(tx, updated);
        await tx.putProject(updated);
        for (const summary of await listTasks(tx, task.projectId)) {
          if (summary.state !== 'queued') continue;
          const queued = await getTask(tx, summary.id);
          const workflow = queued.config.workflow.map((node) =>
            node.id === replacement.id ? { ...node, chatUrl: replacement.chatUrl } : node,
          );
          await saveTask(tx, { ...queued, config: { ...queued.config, workflow } });
        }
        return saveTask(tx, next);
      });
    },

    cancel(id, expectedStep, expectedState) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (
          orchestratorTerminal(task.state) ||
          task.autoTurn?.active ||
          task.step !== expectedStep ||
          task.state !== expectedState
        )
          throw Error('Task is no longer cancellable');
        if (task.state !== 'queued') {
          const project = await getProject(tx, task.projectId);
          await tx.putProject({ ...project, queuePaused: true });
        }
        return saveTask(tx, {
          ...(task.verificationClaim ? finishAttempt(task, 'interrupted', 'Task cancelled') : task),
          state: 'cancelled',
          reason: 'Cancelled locally; external chat actions are not stopped',
        });
      });
    },

    removeTask(id) {
      return write(async (tx) => {
        const task = await getTask(tx, id);
        if (!orchestratorTerminal(task.state)) throw Error('Only terminal tasks can be removed');
        await tx.removeTask(id, task.projectId);
      });
    },

    removeProject(id, expectedVersion) {
      return write(async (tx) => {
        const project = await getProject(tx, id);
        if ((project.version ?? 0) !== expectedVersion)
          throw Error('Project changed; reopen project settings');
        const existing = await listTasks(tx, id);
        if (existing.some((task) => !orchestratorTerminal(task.state)))
          throw Error('Finish or cancel outstanding tasks before deleting the project');
        for (const task of existing) {
          await tx.removeTask(task.id, id);
        }
        await tx.removeProject(id);
      });
    },
  };
}
