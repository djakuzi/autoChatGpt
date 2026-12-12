'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { verifyReleasePrivacy } = require('../scripts/release-privacy-check.cjs');

const url = 'https://djakuzi.github.io/ChatForgeAI/docs/legal/privacy-policy/';
const source = `
  policy: { version: '1.0', active: true }
  createPrivacyAdmission(lifecycle, { draftPreview: false })
  registerPrivacyConsentMessages(chrome.runtime, lifecycle, '${url}');
`;
const bundle = `version:"1.0",active:!0;draftPreview:!1;url:"${url}"`;
const policy = '# Политика конфиденциальности\n\nСтатус: действует с 2026-12-11\n';

test('release privacy guard accepts only the expected approved configuration', () => {
  assert.doesNotThrow(() => verifyReleasePrivacy(source, bundle, policy));
});

test('release privacy guard accepts formatted multiline calls and rejects wrong URLs', () => {
  const multiline = source.replace(
    `registerPrivacyConsentMessages(chrome.runtime, lifecycle, '${url}');`,
    `registerPrivacyConsentMessages(
      chrome.runtime,
      lifecycle,
      '${url}',
    );`,
  );
  assert.notEqual(multiline, source);
  assert.doesNotThrow(() => verifyReleasePrivacy(multiline, bundle, policy));
  assert.throws(() =>
    verifyReleasePrivacy(multiline.replace(url, 'https://example.invalid/'), bundle, policy),
  );
  assert.throws(() => verifyReleasePrivacy(multiline + multiline, bundle, policy));
});

test('release privacy guard rejects inactive source and bundle, preview, and wrong URLs', () => {
  for (const candidate of [
    source.replace('active: true', 'active: false'),
    source.replace('draftPreview: false', 'draftPreview: true'),
    source.replace("'1.0'", "'0.1'"),
    source.replace(url, 'https://example.invalid/'),
  ]) {
    assert.throws(() => verifyReleasePrivacy(candidate, bundle, policy));
  }
  for (const candidate of [
    bundle.replace('active:!0', 'active:!1'),
    bundle.replace('draftPreview:!1', 'draftPreview:!0'),
    bundle.replace(url, 'https://privacy-fixture.invalid/'),
    bundle + ';fixture-cutover-1',
  ]) {
    assert.throws(() => verifyReleasePrivacy(source, candidate, policy));
  }
});

test('release privacy guard rejects draft and missing effective status', () => {
  assert.throws(() => verifyReleasePrivacy(source, bundle, '# Политика\n'));
  assert.throws(() => verifyReleasePrivacy(source, bundle, policy + '> Черновик\n'));
});
