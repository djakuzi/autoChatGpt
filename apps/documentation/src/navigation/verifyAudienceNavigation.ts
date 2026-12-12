import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from '@docusaurus/types';

type Audience = 'users' | 'developers';

// Keep this independent of sections.ts so accidental reassignment fails the build.
function audienceFor(route: string): Audience {
  if (
    /^(users|legal|extension\/settings)(\/|$)/.test(route) ||
    route === 'changelog' ||
    route === 'extension/multiChat' ||
    /^extension\/multiChat\/sections\/(dashboard|profiles|lifecycle)$/.test(route)
  ) return 'users';

  if (
    /^(developers|documentation|agents|workflow|plans|extension)(\/|$)/.test(route) ||
    ['about', 'contributing'].includes(route)
  ) return 'developers';

  throw Error('Assign documentation route to an audience: ' + route);
}

function collectPages(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const route = dir ? dir + '/' + entry.name : entry.name;
    return entry.isDirectory() ? collectPages(root, route)
      : entry.name === 'index.html' ? [route] : [];
  });
}

export default function verifyAudienceNavigation(baseUrl: string): Plugin {
  return {
    name: 'verify-audience-navigation',
    postBuild({ outDir }) {
      const counts = { users: 0, developers: 0 };
      const checked = new Set<string>();
      for (const page of collectPages(outDir)) {
        const route = page.replace(/(?:\/)?index\.html$/, '');
        const html = readFileSync(join(outDir, page), 'utf8');
        if (route === '404') continue;
        for (const entry of ['users/', 'developers/'])
          assert.ok(html.includes('href="' + baseUrl + entry + '"'), 'Missing audience entry link: ' + page);

        const sidebars = [...html.matchAll(/<aside\b[^>]*class="[^"]*\btheme-doc-sidebar-container\b[^"]*"[^>]*>[\s\S]*?<\/aside>/g)];
        if (!route || route === 'search') {
          assert.equal(sidebars.length, 0, 'Shared page must not have a documentation sidebar: ' + page);
          continue;
        }
        const expected = audienceFor(route);
        assert.equal(sidebars.length, 1, 'Expected one sidebar: ' + page);
        const sidebar = sidebars[0][0];
        const markers = [...sidebar.matchAll(/data-docs-audience="([^"]+)"/g)].map(match => match[1]);
        assert.deepEqual(markers, [expected], 'Wrong sidebar: ' + page);
        for (const match of sidebar.matchAll(/href="([^"]+)"/g)) {
          const href = match[1];
          if (!href.startsWith(baseUrl)) continue;
          const linked = href.slice(baseUrl.length).split(/[?#]/)[0].replace(/\/$/, '');
          assert.equal(audienceFor(linked), expected, 'Cross-audience sidebar link: ' + page + ' → ' + href);
        }
        checked.add(route);
        counts[expected]++;
      }
      for (const route of [
        'users', 'users/installation', 'developers', 'extension/architecture',
        'extension/multiChat/sections/dashboard', 'extension/multiChat/sections/architecture',
        'legal/privacy-policy', 'legal/terms-of-use', 'legal/data-disclosure',
      ]) assert.ok(checked.has(route), 'Missing public documentation route: ' + route);
      console.log('DOCS_AUDIENCE_NAVIGATION ' + JSON.stringify({ baseUrl, ...counts }));
    },
  };
}
