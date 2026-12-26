import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const enabled = process.env.SWITCH_TEST_RENDERER === '1';
const project = fileURLToPath(new URL('..', import.meta.url));

async function rendererPage(t) {
  const server = http.createServer((request, response) => {
    const file = path.resolve(project, '.' + new URL(request.url, 'http://localhost').pathname);
    if (!file.startsWith(project)) { response.writeHead(404).end(); return; }
    fs.readFile(file, (error, bytes) => {
      if (error) { response.writeHead(404).end(); return; }
      if (file.endsWith('index.html')) bytes = Buffer.from(bytes.toString().replace('<script type="module" src="native-bridge.js"></script>', ''));
      response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
      response.end(bytes);
    });
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.SWITCH_TEST_CHROMIUM || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome') });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 780 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/desktop/index.html`);
  fs.mkdirSync(path.join(project, '.desktop-test'), { recursive: true });
  return page;
}

test('expired accounts open the original alias, recover in place and keep normal Codex controls', { skip: !enabled, timeout: 30000 }, async t => {
  const page = await rendererPage(t);
  await page.evaluate(async () => {
    const state = {
      client: 'codex', running: true, version: '0.1.2.2.3', language: 'zh-CN', theme: 'light', platform: 'win32', active: 'aos',
      providers: [
        { alias: 'aos', type: 'api', baseUrl: 'https://api.example.com/v1', active: true },
        { alias: 'elias', type: 'account', needsLogin: true, usage: { status: 'signin' } },
        { alias: 'work', type: 'account', usage: { status: 'ready', data: { plan: 'plus', fiveHour: { remaining: 70 }, weekly: { remaining: 42 } } } },
      ],
    };
    window.calls = [];
    window.fluid = {
      last: state, onTab() {}, onShow() {}, retainWindow() {}, onChange(handler) { this.update = handler; },
      async call(action, alias) {
        window.calls.push([action, alias]);
        if (action === 'login') state.login = { alias, phase: 'pending', message: 'Waiting', codeRequired: state.client === 'claude',
          url: state.client === 'claude' ? 'https://claude.ai/oauth/authorize?test' : 'https://auth.openai.com/codex/device' };
        return state;
      },
    };
    await import('/desktop/renderer.js');
  });
  const row = page.locator('[data-alias="elias"]'), retry = row.locator('.reauthenticate');
  for (const client of ['codex', 'claude']) {
    const codex = client === 'codex';
    await page.setViewportSize({ width: codex ? 960 : 740, height: 650 });
    if (!codex) await page.evaluate(() => {
      const state = window.fluid.last;
      Object.assign(state, { client: 'claude', language: 'en', platform: 'darwin', theme: 'dark', dark: true, login: null });
      state.providers[1].needsLogin = true; state.providers[1].usage = { status: 'signin' };
      state.providers[2].usage.data.plan = 'pro';
      window.fluid.update(state);
    });
    assert.equal(await row.locator('.login-expired').textContent(), codex ? '登录已过期' : 'Login expired');
    assert.equal(await row.locator('.quota, .reset-quota').count(), 0);
    assert.equal(await page.locator('.reauthenticate').count(), 1);
    assert.equal(await page.locator('.reset-quota').count(), codex ? 1 : 0);
    assert.equal(await row.evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await page.screenshot({ path: path.join(project, '.desktop-test', 'login-' + client + '.png'), animations: 'disabled' });
    await retry.click();
    assert.equal(await page.locator('#provider-dialog-title').textContent(), codex ? '重新登录' : 'Sign in again');
    assert.equal(await page.locator('#provider-alias').inputValue(), 'elias');
    assert.equal(await page.locator('#provider-alias').isDisabled(), true);
    await page.waitForFunction(() => window.calls.at(-1)?.[0] === 'open-login');
    assert.equal(await page.locator('#claude-code-field').isVisible(), !codex);
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([action]) => action === 'login').at(-1)), ['login', 'elias']);
    await page.evaluate(() => {
      const state = window.fluid.last;
      state.login = { alias: 'elias', phase: 'complete', message: 'Signed in successfully.' };
      state.providers[1].needsLogin = false; state.providers[1].usage = state.providers[2].usage;
      window.fluid.update(state);
    });
    await page.click('#save-provider');
    assert.equal(await retry.count(), 0);
    assert.equal(await row.locator('.quota-ring').count(), 1);
  }
});

test('session client menu aligns controls and supports keyboard, loading and theme changes', { skip: !enabled, timeout: 20000 }, async t => {
  const page = await rendererPage(t);
  await page.evaluate(async () => {
    const { taskSyncUI } = await import('/desktop/task-sync.js');
    const state = { client: 'codex', kind: 'ssh', url: 'fixture', configured: true, enabled: true, hasPassphrase: true, phase: 'idle', tasks: [
      { id: 'active', title: 'Current session', cwd: '/project', enabled: true, status: 'synced' },
      { id: 'past', title: 'Previous session', cwd: '/archive', archived: true, enabled: true, status: 'synced' },
    ] };
    window.syncCalls = [];
    window.syncUI = taskSyncUI({ language: () => document.documentElement.lang, call: async (action, payload) => {
      window.syncCalls.push([action, payload]);
      if (action === 'sync-client') { await new Promise(resolve => { window.finishClientChange = resolve; }); state.client = payload; }
      return { ...state };
    } });
    document.getElementById('settings-page').hidden = false;
    document.getElementById('providers-page').hidden = true;
    document.getElementById('open-task-sync').click();
  });
  const button = page.locator('#sync-client'), menu = page.locator('#sync-client-menu');
  await page.locator('#sync-library').waitFor();
  await page.waitForFunction(() => !document.getElementById('sync-client').disabled);
  const boxes = await page.locator('#sync-client, #sync-refresh, #sync-now').evaluateAll(controls => controls.map(control => {
    const { y, height } = control.getBoundingClientRect(); return { y, height };
  }));
  assert.ok(boxes.every(box => box.height === 36 && Math.abs(box.y - boxes[0].y) < 1), JSON.stringify(boxes));
  const archived = page.locator('#sync-show-archived'), titles = page.locator('.sync-task strong');
  assert.equal(await archived.getAttribute('aria-checked'), 'false');
  assert.deepEqual(await titles.allTextContents(), ['Current session']);
  await page.fill('#sync-search', 'Previous');
  assert.deepEqual(await titles.allTextContents(), []);
  assert.match(await page.locator('#sync-empty-text').textContent(), /archived/);
  await archived.press('Space');
  assert.deepEqual(await titles.allTextContents(), ['Previous session']);
  assert.equal(await page.locator('.sync-task-toggle').getAttribute('aria-checked'), 'true');
  await page.fill('#sync-search', '');
  await page.click('#sync-refresh');
  assert.deepEqual(await titles.allTextContents(), ['Current session', 'Previous session']);
  assert.equal(await page.locator('.sync-task-archived').count(), 1);
  await page.click('#sync-archive-label');
  assert.deepEqual(await titles.allTextContents(), ['Current session']);
  assert.equal(await page.evaluate(() => window.syncCalls.some(([action]) => action === 'sync-select')), false);
  await button.press('ArrowDown');
  assert.equal(await page.locator('[data-sync-client="codex"]').evaluate(option => option === document.activeElement), true);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  assert.equal(await button.isDisabled(), true);
  assert.equal(await menu.isVisible(), false);
  await page.evaluate(() => window.finishClientChange());
  await page.locator('#sync-client-label').filter({ hasText: 'Claude Code' }).waitFor();
  await page.waitForFunction(() => !document.getElementById('sync-client').disabled);
  assert.ok((await page.evaluate(() => window.syncCalls)).some(([action, client]) => action === 'sync-client' && client === 'claude'));
  await button.click(); await page.keyboard.press('Home'); await page.keyboard.press('End');
  assert.equal(await page.locator('[data-sync-client="claude"]').evaluate(option => option === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  assert.equal(await button.evaluate(control => control === document.activeElement), true);
  await button.click(); await page.locator('#sync-search').click();
  assert.equal(await menu.isVisible(), false);
  for (const [theme, language, width] of [['light', 'en', 960], ['dark', 'zh-CN', 740]]) {
    await page.setViewportSize({ width, height: 780 });
    await page.evaluate(async ([theme, language]) => {
      const { translate } = await import('/desktop/i18n.js');
      document.documentElement.dataset.theme = theme; document.documentElement.lang = language;
      for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = translate(language, element.dataset.i18n);
      window.syncUI.render();
    }, [theme, language]);
    await button.click();
    const layout = await menu.evaluate(menu => {
      const box = menu.getBoundingClientRect(); return { left: box.left, right: box.right, radius: getComputedStyle(menu).borderRadius, width: innerWidth, scrollWidth: document.body.scrollWidth };
    });
    assert.ok(layout.left >= 0 && layout.right <= layout.width && layout.scrollWidth === layout.width);
    assert.equal(layout.radius, '18px');
    assert.equal(await page.locator('[data-sync-client="claude"]').getAttribute('aria-checked'), 'true');
    await page.locator('#sync-page').screenshot({ path: path.join(project, '.desktop-test', `sync-client-menu-${theme}.png`), animations: 'disabled' });
    await page.keyboard.press('Tab');
    assert.equal(await menu.isVisible(), false);
    assert.equal(await page.locator('#sync-refresh').evaluate(control => control === document.activeElement), true);
  }
  await archived.click();
  assert.equal(await page.locator('.sync-task-archived').textContent(), '已归档');
  await page.locator('#sync-page').screenshot({ path: path.join(project, '.desktop-test', 'sync-archived.png'), animations: 'disabled' });
  await page.click('#close-sync'); await page.click('#open-task-sync');
  await page.locator('#sync-library').waitFor();
  assert.equal(await archived.getAttribute('aria-checked'), 'false');
  assert.deepEqual(await titles.allTextContents(), ['Current session']);
  await button.click(); await page.click('#sync-storage-tab');
  assert.equal(await menu.isVisible(), false);
});
