'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const github = vm.runInNewContext(
  fs.readFileSync('src/core/orchestrator/model.js', 'utf8') +
    '\n' +
    fs.readFileSync('src/integrations/github/release.js', 'utf8') +
    '\n({ orchestratorVerifyBaseline, orchestratorVerifyPreflight, orchestratorVerifyGitHub })',
  { AbortSignal },
);

const base = 'https://api.github.com/repos/fixture/public-repo';
const revision = 'a'.repeat(40);
const tag = 'v1.0.1';
const createdAt = Date.parse('2026-01-01T00:00:00Z');
const publishedAt = '2026-01-02T00:00:00Z';
const task = {
  config: { githubRepo: 'fixture/public-repo', githubWorkflows: ['verify.yml'] },
  releaseTag: tag,
  revision,
  approvedRevision: revision,
  createdAt,
  prompt: 'PRIVATE_PROMPT_SENTINEL',
  artifacts: [{ output: 'PRIVATE_ARTIFACT_SENTINEL' }],
};
const checks =
  '/actions/workflows/verify.yml/runs?head_sha=' + revision + '&event=push&per_page=100';

function fixture(responses) {
  const calls = [];
  return {
    calls,
    async request(url, options) {
      const expected = responses[calls.length];
      assert.ok(expected, 'Unexpected request');
      assert.equal(url, base + expected[0]);
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.body, undefined);
      assert.equal(options.headers, undefined);
      assert.ok(options.signal instanceof AbortSignal);
      calls.push(url);
      const status = expected[2] ?? 200;
      return { status, ok: status >= 200 && status < 300, json: async () => expected[1] };
    },
  };
}

const workflowResult = {
  total_count: 1,
  workflow_runs: [
    {
      head_sha: revision,
      event: 'push',
      run_number: 1,
      id: 2,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
    },
  ],
};

test('GitHub baseline sends only public repository and planned release identifiers', async () => {
  const f = fixture([
    [
      '/releases/latest',
      { draft: false, prerelease: false, tag_name: 'v1.0.0', published_at: publishedAt },
    ],
    ['/git/ref/tags/' + tag, null, 404],
  ]);
  await github.orchestratorVerifyBaseline(
    task.config.githubRepo,
    { baseTag: 'v1.0.0', bump: 'patch', targetTag: tag, prompt: task.prompt },
    f.request,
  );
  assert.equal(f.calls.length, 2);
});

test('GitHub CI and release verification transmit only declared public identifiers', async () => {
  const preflight = fixture([[checks, workflowResult]]);
  await github.orchestratorVerifyPreflight(task, preflight.request);
  assert.equal(preflight.calls.length, 1);
  const release = fixture([
    ['/releases/tags/' + tag, { tag_name: tag, draft: false, published_at: publishedAt }],
    [
      '/git/ref/tags/' + tag,
      { ref: 'refs/tags/' + tag, object: { type: 'commit', sha: revision } },
    ],
    [checks, workflowResult],
  ]);
  await github.orchestratorVerifyGitHub(task, release.request);
  assert.equal(release.calls.length, 3);
});

test('invalid repository and workflow cannot introduce a new destination', async () => {
  const f = fixture([]);
  await assert.rejects(
    github.orchestratorVerifyGitHub(
      { ...task, config: { ...task.config, githubRepo: 'fixture/../../secret' } },
      f.request,
    ),
    /repository/i,
  );
  await assert.rejects(
    github.orchestratorVerifyPreflight(
      { ...task, config: { ...task.config, githubWorkflows: ['../secret.yml'] } },
      f.request,
    ),
    /workflow/i,
  );
  assert.deepEqual(f.calls, []);
});
