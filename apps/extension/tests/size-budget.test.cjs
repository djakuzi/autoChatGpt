const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifySize, verifyZip } = require('../scripts/size-budget.cjs');

test('dist is limited to runtime files; artifacts and symlinks are rejected', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-size-'));
  try {
    fs.cpSync('dist', folder, { recursive: true });
    assert.ok(verifySize(folder) < 1500 * 1024);
    fs.mkdirSync(path.join(folder, 'visual'));
    assert.throws(() => verifySize(folder), /Unexpected directory/);
    fs.rmdirSync(path.join(folder, 'visual'));
    fs.symlinkSync('manifest.json', path.join(folder, 'unexpected'));
    assert.throws(() => verifySize(folder), /Unexpected package file/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('ZIP size limit is enforced', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-continue-zip-'));
  try {
    const file = path.join(folder, 'test.zip');
    fs.writeFileSync(file, Buffer.alloc(360 * 1024));
    assert.doesNotThrow(() => verifyZip(file));
    fs.writeFileSync(file, Buffer.alloc(360 * 1024 + 1));
    assert.throws(() => verifyZip(file), /ZIP exceeds budget/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
