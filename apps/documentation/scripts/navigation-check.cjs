'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const puppeteer = require('puppeteer');

const branch = process.argv[2];
assert.ok(['main', 'development'].includes(branch));
const base = '/ChatForgeAI/docs/' + (branch === 'development' ? 'development/' : '');
const root = path.resolve(__dirname, '../build');
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const server = http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (!pathname.startsWith(base)) throw Error('Outside fixture base URL');
    const file = path.resolve(root, pathname.slice(base.length));
    if (file !== root && !file.startsWith(root + path.sep)) throw Error('Outside build');
    const target = (await fs.stat(file)).isDirectory() ? path.join(file, 'index.html') : file;
    const content = await fs.readFile(target);
    res.writeHead(200, { 'Content-Type': mime[path.extname(target)] || 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

async function run() {
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const go = route => page.goto(origin + base + route, { waitUntil: 'networkidle0' });
    const selector = (scope, route) => scope + ' a[href="' + base + route + '"]';
    const waitRoute = route => page.waitForFunction(
      pathname => location.pathname === pathname, {}, base + route,
    );
    async function audience(expected, scope = '.theme-doc-sidebar-container') {
      await page.waitForFunction((container, value) => {
        const node = document.querySelector(container);
        if (!node) return false;
        const markers = [...node.querySelectorAll('[data-docs-audience]')];
        return markers.length === 1 && markers[0].dataset.docsAudience === value;
      }, {}, scope, expected);
    }
    const nav = '.navbar';
    const sidebar = '.theme-doc-sidebar-container';
    await go('');
    await page.waitForSelector(selector(nav, 'users/'), { visible: true });
    assert.equal(await page.$(sidebar), null);
    await page.click(selector(nav, 'users/'));
    await waitRoute('users/');
    await audience('users');
    await page.click(selector(nav, 'developers/'));
    await waitRoute('developers/');
    await audience('developers');
    await page.click(selector(nav, 'users/'));
    await waitRoute('users/');
    await audience('users');
    await go('legal/privacy-policy/');
    await audience('users');
    await go('extension/architecture/');
    await audience('developers');
    await go('extension/multiChat/sections/dashboard/');
    await audience('users');
    await go('extension/multiChat/sections/architecture/');
    await audience('developers');

    // Search is shared intentionally. Selecting a result must adopt its audience.
    await page.click('.auto-continue-search-trigger');
    await page.waitForSelector('dialog[open] .navbar__search-input', { visible: true });
    await page.type('dialog[open] .navbar__search-input', 'Политика конфиденциальности');
    // The local search plugin uses autocomplete suggestions, not document anchors.
    const suggestions = 'dialog[open] [class*="suggestion_"]';
    const title = 'политика конфиденциальности';
    try {
      await page.waitForFunction((selector, expected) =>
        [...document.querySelectorAll(selector)].some(node =>
          node.getBoundingClientRect().height > 0 &&
          node.textContent.toLowerCase().replace(/\s+/g, ' ').includes(expected),
        ), { timeout: 20000 }, suggestions, title);
      const result = await page.evaluateHandle((selector, expected) =>
        [...document.querySelectorAll(selector)].find(node =>
          node.getBoundingClientRect().height > 0 &&
          node.textContent.toLowerCase().replace(/\s+/g, ' ').includes(expected),
        ), suggestions, title);
      await result.asElement().click();
      await result.dispose();
    } catch (error) {
      console.error('DOCS_SEARCH_DIAGNOSTIC', await page.evaluate(() => ({
        text: document.querySelector('dialog[open]')?.innerText.slice(0, 2000),
        classes: [...new Set([...document.querySelectorAll('dialog[open] [class]')]
          .map(node => node.className).filter(value => typeof value === 'string'))].slice(0, 60),
        input: document.querySelector('dialog[open] input')?.value,
      })), errors);
      throw error;
    }
    await waitRoute('legal/privacy-policy/');
    await audience('users');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

    console.log('DOCS_BROWSER_DESKTOP_SEARCH ' + branch + ' passed');

    // Wait for the actual hit target, not merely a visible element in a sliding panel.
    // The Docusaurus primary menu can be mounted but translated outside the viewport.
    async function clickMobile(selector) {
      try {
        await page.waitForFunction(value => {
          return [...document.querySelectorAll(value)].some(node => {
            const rect = node.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            if (!rect.width || !rect.height || x < 0 || y < 0 ||
                x >= innerWidth || y >= innerHeight) return false;
            const hit = document.elementFromPoint(x, y);
            return hit && node.contains(hit);
          });
        }, { timeout: 10000 }, selector);
        const point = await page.evaluate(value => {
          for (const node of document.querySelectorAll(value)) {
            const rect = node.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            if (!rect.width || !rect.height || x < 0 || y < 0 ||
                x >= innerWidth || y >= innerHeight) continue;
            const hit = document.elementFromPoint(x, y);
            if (hit && node.contains(hit)) return { x, y };
          }
          return null;
        }, selector);
        assert.ok(point, 'Mobile target disappeared: ' + selector);
        await page.mouse.click(point.x, point.y);
      } catch (error) {
        console.error('DOCS_MOBILE_DIAGNOSTIC', selector, await page.evaluate(value => ({
          pathname: location.pathname,
          navbarClass: document.querySelector('.navbar')?.className,
          panelClass: document.querySelector('.navbar-sidebar__items')?.className,
          targets: [...document.querySelectorAll(value)].map(node => {
            const rect = node.getBoundingClientRect();
            return { text: node.textContent, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          }),
        }), selector));
        throw error;
      }
    }

    // Docusaurus mobile secondary menu is the current documentation sidebar.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await go('users/');
    await clickMobile('.navbar__toggle');
    const mobile = '.navbar-sidebar';
    await audience('users', mobile);
    const back = mobile + ' .navbar-sidebar__back';
    await clickMobile(back);
    await clickMobile(selector(mobile, 'developers/'));
    await waitRoute('developers/');
    await clickMobile('.navbar__toggle');
    await audience('developers', mobile);
    await clickMobile(back);
    await clickMobile(selector(mobile, 'users/'));
    await waitRoute('users/');
    await clickMobile('.navbar__toggle');
    await audience('users', mobile);
    assert.deepEqual(errors, [], 'Browser runtime errors');
    console.log('DOCS_BROWSER_NAVIGATION ' + JSON.stringify({
      branch, desktop: true, directLinks: true, search: true, mobile: true,
    }));
  } finally {
    if (browser) await browser.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
