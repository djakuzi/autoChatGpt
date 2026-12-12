'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const context = vm.createContext({});
for (const name of ['privacy-consent', 'privacy-lifecycle']) {
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../src/platform/chrome', name + '.js'), 'utf8'),
    context,
  );
}
const createRepository = vm.runInContext('createPrivacyConsentRepository', context);
const createLifecycle = vm.runInContext('createPrivacyLifecycle', context);

function fixture() {
  const records = {};
  const queues = new Map();
  let stop = async () => true;
  let reset = async () => true;
  let fail = '';
  let stops = 0;
  const storage = {
    async get(key) {
      return { [key]: structuredClone(records[key]) };
    },
    async set(value) {
      if (Object.hasOwn(value, fail)) throw Error('Write failed');
      Object.assign(records, structuredClone(value));
    },
    async remove(key) {
      if (fail === key) throw Error('Remove failed');
      delete records[key];
    },
  };
  const lockApi = {
    request(name, action) {
      const result = (queues.get(name) || Promise.resolve()).then(action);
      queues.set(
        name,
        result.catch(() => {}),
      );
      return result;
    },
  };
  return {
    records,
    lifecycle(version = '1.0', active = true) {
      const repository = createRepository({
        storage,
        lockApi,
        policy: { version, active },
        now: () => 100,
      });
      return createLifecycle({
        repository,
        storage,
        lockApi,
        quiesce: async () => {
          stops++;
          return stop();
        },
        reset: () => reset(),
      });
    },
    setReset(fn) {
      reset = fn;
    },
    setStop(fn) {
      stop = fn;
    },
    fail(key) {
      fail = key;
    },
    stops: () => stops,
  };
}
const decide = (gate, decision, expectedRevision = 0, version = '1.0') =>
  gate.decide({ decision, version, expectedRevision });

test('acceptance alone opens the gate without starting or stopping work', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  assert.equal(await gate.authorize(), false);
  await decide(gate, 'accepted');
  assert.equal(await gate.authorize(1), true);
  assert.equal(f.stops(), 0);
});

test('revocation closes admission before stop and invalidates an old revision', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.setStop(async () => {
    assert.equal(await gate.authorize(1), false);
    assert.equal(await f.lifecycle().authorize(), false);
    assert.equal(f.records.privacyConsent.decision, 'revoked');
    assert.equal((await gate.get()).stopPending, true);
    return true;
  });
  const result = await decide(gate, 'revoked', 1);
  assert.equal(result.stopPending, false);
  assert.equal(f.records.privacyStopPending, undefined);
  await decide(gate, 'accepted', 2);
  assert.equal(await gate.authorize(1), false);
  assert.equal(await gate.authorize(3), true);
});

test('unconfirmed stop survives worker restart and forbids reacceptance', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.setStop(async () => false);
  await assert.rejects(decide(gate, 'revoked', 1), /not confirmed/);
  const restarted = f.lifecycle();
  assert.equal(await restarted.authorize(), false);
  assert.equal((await restarted.get()).stopPending, true);
  await assert.rejects(decide(restarted, 'accepted', 2), /stop pending/);
  f.setStop(async () => true);
  assert.equal((await restarted.recover()).stopPending, false);
  assert.equal(await restarted.authorize(), false);
  await decide(restarted, 'accepted', 2);
  assert.equal(await restarted.authorize(3), true);
});

test('interruption before denial persistence resumes the exact recorded decision', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.fail('privacyConsent');
  await assert.rejects(decide(gate, 'revoked', 1), /Write failed/);
  assert.equal(f.stops(), 1);
  assert.equal(f.records.privacyConsent.decision, 'accepted');
  const restarted = f.lifecycle();
  assert.equal(await restarted.authorize(), false);
  f.fail('');
  await restarted.recover();
  assert.equal(f.records.privacyConsent.decision, 'revoked');
  assert.equal(f.records.privacyConsent.revision, 2);
});

test('failed marker persistence closes the current worker and attempts stop', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.fail('privacyStopPending');
  await assert.rejects(decide(gate, 'revoked', 1), /Write failed/);
  assert.equal(await gate.authorize(), false);
  assert.equal(f.stops(), 1);
  await assert.rejects(decide(gate, 'accepted', 1), /stop pending/);
  f.fail('');
  await decide(gate, 'revoked', 1);
  assert.equal(await gate.authorize(), false);
});

test('stale, malformed and inactive policy requests do not create a stop marker', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  await assert.rejects(decide(gate, 'revoked', 0), /outdated/);
  await assert.rejects(decide(gate, 'unknown', 1), /outdated/);
  await assert.rejects(decide(f.lifecycle('1.0', false), 'revoked', 1), /outdated/);
  assert.equal(f.records.privacyStopPending, undefined);
  assert.equal(f.stops(), 0);
});

test('a concurrent stale acceptance cannot pass a revocation', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  const results = await Promise.allSettled([
    decide(gate, 'revoked', 1),
    decide(f.lifecycle(), 'accepted', 1),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(await gate.authorize(), false);
});

test('a malformed persistent marker denies access without silently clearing it', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.records.privacyStopPending = {};
  assert.equal(await gate.authorize(), false);
  await assert.rejects(gate.recover(), /Invalid privacy stop marker/);
  assert.deepEqual(f.records.privacyStopPending, {});
});

test('a pending stop after policy update drains work but never accepts the new policy', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.setStop(async () => false);
  await assert.rejects(decide(gate, 'revoked', 1), /not confirmed/);
  f.setStop(async () => true);
  const next = f.lifecycle('2.0');
  assert.equal(await next.authorize(), false);
  assert.equal((await next.recover()).status, 'required');
  assert.equal(await next.authorize(), false);
  await decide(next, 'accepted', 2, '2.0');
  assert.equal(await next.authorize(3), true);
});

test('failed runtime reset keeps the stop marker and recovery never grants consent', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.setReset(async () => false);
  await assert.rejects(decide(gate, 'revoked', 1), /reset not confirmed/);
  assert.equal(await gate.authorize(), false);
  assert.equal((await gate.get()).stopPending, true);
  await assert.rejects(decide(gate, 'accepted', 2), /stop pending/);
  f.setReset(async () => true);
  await assert.rejects(gate.recover({ version: '1.0', expectedRevision: 1 }), /Outdated/);
  assert.equal((await gate.recover({ version: '1.0', expectedRevision: 2 })).stopPending, false);
  assert.equal(await gate.authorize(), false);
  await decide(gate, 'accepted', 2);
  assert.equal(await gate.authorize(3), true);
});

test('same-worker recovery retries a failed marker write without accepting', async () => {
  const f = fixture();
  const gate = f.lifecycle();
  await decide(gate, 'accepted');
  f.fail('privacyStopPending');
  await assert.rejects(decide(gate, 'revoked', 1), /Write failed/);
  f.fail('');
  const state = await gate.recover({ version: '1.0', expectedRevision: 1 });
  assert.equal(state.status, 'revoked');
  assert.equal(state.stopPending, false);
  assert.equal(await gate.authorize(), false);
});

test('policy replacement drains the old runtime before any new consent', async () => {
  const f = fixture();
  await decide(f.lifecycle(), 'accepted');
  const next = f.lifecycle('2.0');
  f.setStop(async () => false);
  await assert.rejects(decide(next, 'accepted', 1, '2.0'), /stop not confirmed/);
  assert.equal(await next.authorize(), false);
  f.setStop(async () => true);
  await decide(next, 'accepted', 1, '2.0');
  assert.equal(await next.authorize(2), true);
});
