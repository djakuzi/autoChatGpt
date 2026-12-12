'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const MAX_DIST = 1500 * 1024;
const MAX_ZIP = 360 * 1024;
const allowed = new Set([
  'manifest.json',
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
  'options.html',
  'options.js',
  'dashboard.html',
  'dashboard.js',
  'privacy.html',
  'privacy.js',
  'privacy-page.js',
  'privacy.css',
  'orchestrator.html',
  'orchestrator.js',
  'orchestrator-model.js',
  'orchestrator-store.js',
  'session-model.js',
  'theme.js',
  'view.js',
  'settings.js',
  'ui.css',
  ...[16, 32, 48, 128].map((size) => 'icons/icon-' + size + '.png'),
]);
function verifySize(folder) {
  let bytes = 0;
  let count = 0;
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(folder, file).split(path.sep).join('/');
      if (entry.isDirectory()) {
        assert.equal(relative, 'icons', 'Unexpected directory: ' + relative);
        walk(file);
      } else {
        assert.ok(entry.isFile() && allowed.has(relative), 'Unexpected package file: ' + relative);
        bytes += fs.statSync(file).size;
        count++;
      }
    }
  }
  walk(folder);
  assert.equal(count, allowed.size, 'Missing package files');
  assert.ok(bytes <= MAX_DIST, 'Unpacked size exceeds budget: ' + bytes);
  console.log('SIZE_BUDGET ' + JSON.stringify({ files: count, bytes, maxBytes: MAX_DIST }));
  return bytes;
}
function verifyZip(file) {
  const bytes = fs.statSync(file).size;
  assert.ok(bytes <= MAX_ZIP, 'ZIP exceeds budget: ' + bytes);
  console.log('ZIP_BUDGET ' + JSON.stringify({ bytes, maxBytes: MAX_ZIP }));
}
if (require.main === module) {
  verifySize(path.resolve(__dirname, '../dist'));
  if (process.argv[2]) verifyZip(process.argv[2]);
}
module.exports = { verifySize, verifyZip };
