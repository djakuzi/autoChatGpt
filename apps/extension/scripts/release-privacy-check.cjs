'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const policyUrl = 'https://djakuzi.github.io/ChatForgeAI/docs/legal/privacy-policy/';

function verifyReleasePrivacy(source, bundle, policy) {
  // Static guard for the current trusted bootstrap, not a substitute for browser tests.
  const sourcePolicies = [
    ...source.matchAll(
      /policy:\s*\{\s*version:\s*['"]([^'"]+)['"],\s*active:\s*(true|false)\s*\}/g,
    ),
  ];
  assert.equal(sourcePolicies.length, 1, 'Expected one source policy configuration');
  assert.equal(sourcePolicies[0][1], '1.0', 'Release requires approved policy 1.0');
  assert.equal(sourcePolicies[0][2], 'true', 'Release policy must be active');
  assert.match(source, /createPrivacyAdmission\(lifecycle,\s*\{\s*draftPreview:\s*false\s*\}\)/);
  assert.doesNotMatch(source, /draftPreview:\s*true\b/);
  const links = [
    ...source.matchAll(
      /registerPrivacyConsentMessages\(\s*chrome\.runtime,\s*lifecycle,\s*(['"])([^'"]+)\1\s*,?\s*\)/g,
    ),
  ];
  assert.equal(links.length, 1, 'Release policy URL must be configured');
  assert.equal(links[0][2], policyUrl, 'Unexpected release policy URL');
  const compiledPolicies = [...bundle.matchAll(/version:["']1\.0["'],active:(?:!0|true)/g)];
  assert.equal(compiledPolicies.length, 1, 'Built release policy must be active');
  assert.match(bundle, /draftPreview:(?:!1|false)/);
  assert.doesNotMatch(bundle, /draftPreview:(?:!0|true)(?=[,}])/);
  assert.ok(bundle.includes(policyUrl), 'Built release policy URL missing');
  assert.doesNotMatch(bundle, /privacy-fixture\.invalid|fixture-cutover-1/);
  const header = policy.split('\n').slice(0, 12).join('\n');
  assert.doesNotMatch(header, /черновик|не вступил[а]? в силу/iu);
  assert.match(header, /^Статус: действует с \d{4}-\d{2}-\d{2}$/m);
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  verifyReleasePrivacy(
    fs.readFileSync(path.join(root, 'src/platform/chrome/privacy-bootstrap.js'), 'utf8'),
    fs.readFileSync(path.join(root, 'dist/background.js'), 'utf8'),
    fs.readFileSync(path.join(root, '../../docs/project/legal/privacy-policy.md'), 'utf8'),
  );
  console.log('RELEASE_PRIVACY_GATE active=true draftPreview=false policyVersion=1.0');
}

module.exports = { verifyReleasePrivacy };
