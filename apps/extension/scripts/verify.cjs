'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.version, pkg.version);
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
assert.equal(lock.version, pkg.version, 'Extension lock version differs');
assert.equal(lock.packages[''].version, pkg.version, 'Extension root lock version differs');
const docs = JSON.parse(fs.readFileSync(path.join(root, '../documentation/package.json'), 'utf8'));
const docsLock = JSON.parse(
  fs.readFileSync(path.join(root, '../documentation/package-lock.json'), 'utf8'),
);
assert.equal(docs.version, pkg.version, 'Documentation version differs');
assert.equal(docsLock.version, docs.version, 'Documentation lock version differs');
assert.equal(docsLock.packages[''].version, docs.version);
const changelog = fs.readFileSync(path.join(root, '../../CHANGELOG.md'), 'utf8');
assert.ok(changelog.includes(`## [${pkg.version}]`), 'Missing release section in CHANGELOG');
assert.ok(
  !fs.existsSync(path.join(root, '../../manifest.json')),
  'Never install the entire repository',
);
require('./size-budget.cjs').verifySize(dist);
for (const size of [16, 32, 48, 128]) {
  const icon = fs.readFileSync(path.join(dist, manifest.icons[String(size)]));
  assert.equal(icon.readUInt32BE(16), size, `Wrong icon width: ${size}`);
  assert.equal(icon.readUInt32BE(20), size, `Wrong icon height: ${size}`);
}
assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'scripting', 'storage']);
for (const file of [
  manifest.background.service_worker,
  manifest.action.default_popup,
  manifest.options_page,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action.default_icon || {}),
])
  assert.ok(file && fs.existsSync(path.join(dist, file)), `Missing extension file: ${file}`);
assert.deepEqual(manifest.optional_host_permissions, ['https://chatgpt.com/*']);
assert.equal(manifest.host_permissions, undefined);
for (const file of [
  'popup.html',
  'options.html',
  'dashboard.html',
  'orchestrator.html',
  'privacy.html',
]) {
  const html = fs.readFileSync(path.join(dist, file), 'utf8');
  for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g))
    assert.ok(fs.existsSync(path.join(dist, match[1])), `Missing resource: ${file} → ${match[1]}`);
}
for (const file of fs.readdirSync(dist).filter((name) => name.endsWith('.js'))) {
  const result = spawnSync(process.execPath, ['--check', path.join(dist, file)], {
    stdio: 'inherit',
  });
  assert.equal(result.status, 0, `Invalid JavaScript: ${file}`);
}
console.log(`Manifest ${manifest.version} and extension files verified.`);
