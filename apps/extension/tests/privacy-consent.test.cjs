'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const context = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../src/platform/chrome/privacy-consent.js'), 'utf8'),
  context,
);
const create = vm.runInContext('createPrivacyConsentRepository', context);

function fixture() {
  const records = {};
  const queues = new Map();
  const calls = [];
  let fail = false;
  let time = 100;
  const storage = {
    async get() {
      return structuredClone(records);
    },
    async set(value) {
      if (fail) throw Error('Write failed');
      Object.assign(records, structuredClone(value));
    },
  };
  const lockApi = {
    request(name, action) {
      const result = (queues.get(name) || Promise.resolve()).then(() => {
        calls.push(name);
        return action();
      });
      queues.set(
        name,
        result.catch(() => {}),
      );
      return result;
    },
  };
  return {
    records,
    calls,
    lockApi,
    repository: (version = '1.0', active = true) =>
      create({ storage, lockApi, policy: { version, active }, now: () => time++ }),
    failWrite(value) {
      fail = value;
    },
  };
}
const decide = (repo, decision, expectedRevision = 0, version = '1.0') =>
  repo.decide({ decision, expectedRevision, version });

test('no stored consent means no authorization and no automatic write', async () => {
  const f = fixture();
  const repo = f.repository();
  assert.equal((await repo.get()).status, 'required');
  assert.equal(await repo.authorize(), false);
  assert.deepEqual(f.records, {});
});

test('explicit acceptance persists only version, decision, revision and time', async () => {
  const f = fixture();
  const repo = f.repository();
  const result = await decide(repo, 'accepted');
  assert.equal(result.status, 'accepted');
  assert.deepEqual(f.records.privacyConsent, {
    policyVersion: '1.0',
    decision: 'accepted',
    revision: 1,
    decidedAt: 100,
  });
  assert.equal(await f.repository().authorize(1), true);
  assert.equal(await repo.authorize(0), false);
});

test('decline and revocation block authorization until a new explicit decision', async () => {
  const f = fixture();
  const repo = f.repository();
  await decide(repo, 'declined');
  assert.equal(await repo.authorize(), false);
  await decide(repo, 'accepted', 1);
  await decide(repo, 'revoked', 2);
  assert.equal(await f.repository().authorize(), false);
  await decide(repo, 'accepted', 3);
  assert.equal(await repo.authorize(4), true);
  assert.equal(await repo.authorize(2), false);
});

test('policy change requires fresh consent and rejects an old document decision', async () => {
  const f = fixture();
  await decide(f.repository(), 'accepted');
  const next = f.repository('2.0');
  assert.equal((await next.get()).status, 'required');
  assert.equal(await next.authorize(), false);
  await assert.rejects(decide(next, 'accepted', 1), /outdated/);
  await decide(next, 'accepted', 1, '2.0');
  assert.equal(await next.authorize(), true);
});

test('draft policy cannot authorize access even with a stored accepted record', async () => {
  const f = fixture();
  const draft = f.repository('1.0', false);
  await assert.rejects(decide(draft, 'accepted'), /not active/);
  await decide(f.repository(), 'accepted');
  assert.equal(await draft.authorize(), false);
  await assert.rejects(decide(draft, 'accepted', 1), /not active/);
});

test('concurrent decisions cannot silently overwrite a newer revision', async () => {
  const f = fixture();
  const repo = f.repository();
  const results = await Promise.allSettled([decide(repo, 'accepted'), decide(repo, 'declined')]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.match(results[1].reason.message, /revision conflict/);
  assert.equal(await repo.authorize(), true);
  await decide(repo, 'revoked', 1);
  await assert.rejects(decide(repo, 'accepted', 1), /revision conflict/);
  assert.equal(await repo.authorize(), false);
});

test('decision mutations respect settings then vault lock order', async () => {
  const f = fixture();
  await decide(f.repository(), 'accepted');
  assert.deepEqual(f.calls, ['auto-continue-settings-migration', 'auto-continue-vault-storage']);
});

test('malformed records and failed writes do not grant authorization', async () => {
  const f = fixture();
  const repo = f.repository();
  f.failWrite(true);
  await assert.rejects(decide(repo, 'accepted'), /Write failed/);
  assert.equal(await repo.authorize(), false);
  f.failWrite(false);
  for (const record of [null, {}, { decision: 'accepted' }, { revision: -1 }]) {
    f.records.privacyConsent = record;
    assert.equal((await repo.get()).status, 'invalid');
    assert.equal(await repo.authorize(), false);
    await assert.rejects(decide(repo, 'accepted'), /Invalid stored consent/);
  }
});

test('repeating the same decision does not change the stored revision or time', async () => {
  const f = fixture();
  const repo = f.repository();
  await decide(repo, 'accepted');
  await decide(repo, 'accepted', 1);
  assert.equal(f.records.privacyConsent.revision, 1);
  assert.equal(f.records.privacyConsent.decidedAt, 100);
});
