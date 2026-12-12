'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function replaceUnique(source, pattern, replacement) {
  assert.equal([...source.matchAll(pattern)].length, 1, 'Regression fixture anchor changed');
  return source.replace(pattern, replacement);
}

// Only browser tests call this helper with a fresh temporary directory.
// Never write these files to dist, include them in a release, or use real chat data.
function prepareDraftRegression(source, temp) {
  const target = path.join(temp, 'draft-regression-extension');
  assert.equal(fs.existsSync(target), false);
  fs.cpSync(source, target, { recursive: true });
  const background = path.join(target, 'background.js');
  const original = fs.readFileSync(background, 'utf8');
  let fixture = replaceUnique(
    original,
    /version:["'](?:0\.1|1\.0)["'],active:(?:!0|!1|true|false)/g,
    'version:"0.1",active:!1',
  );
  fixture = replaceUnique(fixture, /draftPreview:(?:!0|!1|true|false)/g, 'draftPreview:!0');
  fixture = replaceUnique(
    fixture,
    /registerPrivacyConsentMessages\(chrome\.runtime,([$\w]+),(?:null|"https:\/\/[^"]+"|'https:\/\/[^']+')\)/g,
    (_, lifecycle) => 'registerPrivacyConsentMessages(chrome.runtime,' + lifecycle + ',null)',
  );
  fs.writeFileSync(background, fixture);
  assert.equal(fs.readFileSync(path.join(source, 'background.js'), 'utf8'), original);
  return target;
}

module.exports = { prepareDraftRegression };
