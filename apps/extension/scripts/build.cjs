'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { minify } = require('uglify-js');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'dist');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
function write(file, content) {
  const dest = path.join(out, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (file.endsWith('.js')) {
    // Classic scripts share top-level bindings; never rename or drop them.
    const result = minify(content, {
      module: false,
      toplevel: false,
      compress: { passes: 2 },
      mangle: { toplevel: false, properties: false },
      output: { comments: /^!/ },
    });
    if (result.error) throw Error(file + ': ' + result.error.message);
    content = result.code + '\n';
  }
  if (file.endsWith('.css')) {
    // Drop standalone source comments; preserve tokens, strings and declaration whitespace.
    content = content.replace(/^[ \t]*\/\*[^\r\n]*?\*\/[ \t]*$/gm, '');
  }
  fs.writeFileSync(dest, content);
}
fs.rmSync(out, { recursive: true, force: true });
write('manifest.json', read('manifest.json'));
write(
  'content.js',
  [
    'src/integrations/chatgpt/adapter.js',
    'src/integrations/chatgpt/composer.js',
    'src/integrations/chatgpt/observer.js',
    'src/core/automation/turn.js',
    'src/core/automation/policy.js',
    'src/core/automation/smart/protocol.js',
    'src/core/automation/smart/state-machine.js',
    'src/platform/chrome/privacy-client.js',
    'src/core/automation/controller.js',
  ]
    .map(read)
    .join('\n'),
);
write(
  'background.js',
  [
    "'use strict';",
    "importScripts('settings.js', 'session-model.js', 'orchestrator-model.js', 'orchestrator-store.js');",
    read('src/platform/chrome/privacy-consent.js'),
    read('src/platform/chrome/privacy-lifecycle.js'),
    read('src/platform/chrome/privacy-admission.js'),
    read('src/platform/chrome/privacy-bridge.js'),
    read('src/platform/chrome/vault-crypto.js'),
    read('src/platform/chrome/vault-keys.js'),
    read('src/platform/chrome/secure-storage.js'),
    read('src/platform/chrome/settings-migration.js'),
    read('src/platform/chrome/settings-access.js'),
    read('src/platform/chrome/manager-storage.js'),
    read('src/platform/chrome/smart-journal-storage.js'),
    read('src/platform/chrome/orchestrator-records.js'),
    read('src/platform/chrome/orchestrator-legacy-source.js'),
    read('src/platform/chrome/orchestrator-migration.js'),
    read('src/platform/chrome/orchestrator-migration-checkpoint.js'),
    read('src/platform/chrome/orchestrator-migration-coordinator.js'),
    read('src/platform/chrome/orchestrator-access.js'),
    read('src/platform/chrome/privacy-bootstrap.js'),
    read('src/platform/chrome/background.js'),
    read('src/platform/chrome/sessions.js'),
  ].join('\n'),
);
write(
  'privacy-page.js',
  ['src/platform/chrome/privacy-client.js', 'src/app/privacy/page-gate.js'].map(read).join('\n'),
);
for (const view of ['popup', 'options', 'dashboard', 'orchestrator', 'privacy']) {
  let html = read(`src/app/${view}/${view}.html`).replace('shared.js', 'settings.js');
  if (view !== 'privacy') {
    const script = `<script src="${view}.js"></script>`;
    if (!html.includes(script)) throw Error('Missing page entrypoint: ' + view);
    html = html.replace(script, '<script src="privacy-page.js"></script>\n    ' + script);
  }
  write(`${view}.html`, html);
  write(
    `${view}.js`,
    (view === 'orchestrator' ? read('src/app/orchestrator/migration-runner.js') + '\n' : '') +
      read(`src/app/${view}/${view}.js`),
  );
}
write('privacy.css', read('src/app/privacy/privacy.css'));
write('session-model.js', read('src/core/sessions/model.js'));
write('orchestrator-model.js', read('src/core/orchestrator/model.js'));
write(
  'orchestrator-store.js',
  ['src/integrations/github/release.js', 'src/platform/chrome/orchestrator.js']
    .map(read)
    .join('\n'),
);
write('theme.js', read('src/app/theme.js'));
write('view.js', read('src/app/popup/view.js'));
write(
  'settings.js',
  ['src/core/settings/settings.js', 'src/core/automation/smart/prompts.js'].map(read).join('\n'),
);
write(
  'ui.css',
  ['tokens', 'base', 'controls', 'popup', 'options', 'dashboard', 'orchestrator']
    .map((name) => read(`src/app/styles/${name}.css`))
    .join('\n'),
);
for (const name of fs.readdirSync(path.join(root, 'assets')))
  if (name.endsWith('.png'))
    write(`icons/${name}`, fs.readFileSync(path.join(root, 'assets', name)));
console.log('Расширение собрано: apps/extension/dist');
