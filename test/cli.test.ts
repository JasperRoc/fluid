import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addProvider, readState, init, aliasName, atomic } from '../src/store.js';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, run: (args, { preload = [], env = {} } = {}) => spawnSync(process.execPath, [...preload, cli, ...args], { env: { ...process.env, SWITCH_HOME: root, CODEX_HOME: path.join(root, 'codex-client'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-client'), ...env }, encoding: 'utf8', timeout: 15000 }) };
}
test('fd and fd cc isolate provider switching and list priority without credentials', t => {
  const { root, run } = fixture(t), claude = path.join(root, 'claude');
  for (const dir of [root, claude]) for (const alias of ['one', 'two']) addProvider(alias, { type: 'api', baseUrl: 'https://example.test/v1', apiKey: 'PRIVATE_KEY' }, dir);
  assert.equal(run(['two']).status, 0); assert.equal(readState(root).active, 'two'); assert.equal(readState(claude).active, 'one');
  assert.equal(run(['cc', 'two']).status, 0); assert.equal(readState(claude).active, 'two');
  for (const scope of [[], ['cc']]) { const list = run([...scope, 'ls']); assert.equal(list.status, 0); assert.match(list.stdout, /2\. \* two/); assert.doesNotMatch(list.stdout + list.stderr, /PRIVATE_KEY/); }
  assert.equal(run(['rm', 'two']).status, 0); assert.equal(readState(root).active, 'one'); assert.equal(readState(claude).active, 'two');
  assert.equal(run(['cc', 'rm', 'two']).status, 0); assert.equal(readState(claude).active, 'one');
});
test('fd help lists provider controls and sync while invalid commands preserve providers', t => {
  const { root, run } = fixture(t); init(root); init(path.join(root, 'claude'));
  const original = readState(root), claude = readState(path.join(root, 'claude'));
  for (const name of ['add', 'edit', 'rm', 'ls', 'order', 'cc', 'enable', 'disable', 'reload', 'sync', 'completion', 'update', 'uninstall', 'help']) assert.throws(() => aliasName(name));
  const help = run(['help']); assert.equal(help.status, 0);
  for (const command of ['add account <alias>', 'add api <alias>', 'edit <alias>', 'rm <alias>', 'disable <alias>', 'enable <alias>', 'reload <alias>', 'ls', 'order', 'sync session']) {
    assert.ok(help.stdout.includes('fd ' + command)); assert.ok(help.stdout.includes('fd cc ' + command));
  }
  for (const args of [['-h'], ['--help'], ['cc', '-h'], ['cc', '--help'], ['cc', 'help']]) {
    const result = run(args); assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, help.stdout);
  }
  assert.match(help.stdout, /fd sync set up/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).bin), ['fd']);
  for (const args of [['list'], ['current'], ['remove', 'missing'], ['codex', 'ls'], ['claude', 'ls'], ['service', 'status'], ['sync', 'now'], ['model'], ['enable', 'missing'], ['disable', 'missing'], ['order', 'a'], ['add', 'api'], ['add', 'api', 'alias', 'extra'], ['cc', 'update'], ['cc', 'uninstall']]) assert.equal(run(args).status, 1, args.join(' '));
  assert.deepEqual(readState(root), original); assert.deepEqual(readState(path.join(root, 'claude')), claude);
  assert.equal(run(['add', 'api', 'noninteractive']).status, 1);
});
test('both lists distinguish remaining limits, expired logins and missing permissions without leaking account details', t => {
  const { root, run } = fixture(t);
  const file = path.join(root, 'limits.json');
  atomic(file, {
    'https://chatgpt.com/backend-api/wham/usage': { plan_type: 'plus', rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 10 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 75 },
    } },
    'https://api.anthropic.com/api/oauth/usage': { five_hour: { utilization: 100 }, seven_day: { utilization: 65 } },
  });
  for (const [dir, scope] of [[root, []], [path.join(root, 'claude'), ['cc']]]) {
    const claude = !!scope.length;
    addProvider('relay', { type: 'api', baseUrl: 'https://example.test/v1', apiKey: 'PRIVATE_KEY' }, dir);
    const expired = 'x.' + Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url') + '.x';
    for (const alias of ['valid', 'stale', 'missing', 'disabled']) {
      const accountHome = path.join(dir, 'accounts', alias);
      addProvider(alias, { type: 'account', accountHome, enabled: alias !== 'disabled' }, dir);
      if (alias === 'missing') continue;
      if (claude) atomic(path.join(accountHome, 'oauth.json'), { accessToken: 'PRIVATE_TOKEN', expiresAt: alias === 'stale' ? 1 : null, scopes: ['user:profile'] });
      else atomic(path.join(accountHome, 'auth.json'), { tokens: { account_id: 'PRIVATE_ID', access_token: alias === 'stale' ? expired : 'PRIVATE_TOKEN' } });
    }
    if (claude) {
      const accountHome = path.join(dir, 'accounts', 'limited');
      atomic(path.join(accountHome, 'oauth.json'), { accessToken: 'PRIVATE_TOKEN', scopes: ['user:inference'] });
      addProvider('limited', { type: 'account', accountHome }, dir);
    }
    const before = readState(dir);
    const list = run([...scope, 'ls'], {
      preload: ['--import', new URL('./fixtures/worker-network.js', import.meta.url).href],
      env: { SWITCH_TEST_NETWORK_FIXTURE: file },
    });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /1\. \* relay\s+api\s+https:\/\/example.test\/v1/);
    assert.match(list.stdout, claude ? /valid\s+account\s+0\/100/ : /valid\s+account\s+25\/100/);
    assert.match(list.stdout, /stale\s+account\s+expired/);
    assert.match(list.stdout, /missing\s+account\s+expired/);
    assert.match(list.stdout, /disabled\s+account \[disabled\]\s+--\/100/);
    if (claude) assert.match(list.stdout, /limited\s+account\s+--\/100/);
    assert.doesNotMatch(list.stdout + list.stderr, /PRIVATE|access_token|account_id/);
    for (const args of [[], ['relay'], ['unknown'], ['valid', 'extra']]) assert.equal(run([...scope, 'reload', ...args]).status, 1);
    assert.deepEqual(readState(dir), before);
  }
});
const loginFixture = (mode: string) => ({
  preload: ['--import', new URL('./fixtures/cli-login.js', import.meta.url).href],
  env: { SWITCH_CODEX_BIN: process.execPath, SWITCH_CLAUDE_BIN: process.execPath, FLUID_TEST_LOGIN: mode,
    OPENAI_API_KEY: 'PRIVATE_API', ANTHROPIC_API_KEY: 'PRIVATE_API' },
});
test('fd reload and fd cc reload preserve selection, settings and credentials on failure, and retry in place', t => {
  const { root, run } = fixture(t), claude = path.join(root, 'claude');
  for (const dir of [root, claude]) {
    const accountHome = path.join(dir, 'accounts', 'work');
    addProvider('active', { type: 'api', baseUrl: 'https://example.test', apiKey: 'PRIVATE_API' }, dir);
    addProvider('work', { type: 'account', accountHome, revision: 5, enabled: dir === root, modelCatalog: [{ id: 'test' }] }, dir);
    if (dir === root) atomic(path.join(accountHome, 'auth.json'), { tokens: { account_id: 'same', access_token: 'PRIVATE_OLD' } });
    else atomic(path.join(accountHome, 'oauth.json'), { accessToken: 'PRIVATE_OLD' });
  }
  const credentials = dir => path.join(dir, 'accounts', 'work', dir === root ? 'auth.json' : 'oauth.json');
  for (const [dir, other, scope] of [[root, claude, []], [claude, root, ['cc']]]) {
    const before = readState(dir), otherState = readState(other), otherLogin = fs.readFileSync(credentials(other), 'utf8');
    const args = [...scope, 'reload', 'work'];
    const failed = run(args, loginFixture(dir === root ? 'different' : 'failure'));
    assert.equal(failed.status, 1, failed.stderr);
    assert.deepEqual(readState(dir), before);
    assert.match(fs.readFileSync(credentials(dir), 'utf8'), /PRIVATE_OLD/);
    const result = run(args, loginFixture('success'));
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /已重新登录 work/);
    if (dir === root) assert.match(result.stdout, /TEST-1234/);
    assert.doesNotMatch(failed.stdout + failed.stderr + result.stdout + result.stderr, /PRIVATE/);
    assert.match(fs.readFileSync(credentials(dir), 'utf8'), /PRIVATE_NEW/);
    assert.deepEqual(readState(dir), { ...before, generation: 1, manualGeneration: 1 });
    assert.deepEqual(readState(other), otherState); assert.equal(fs.readFileSync(credentials(other), 'utf8'), otherLogin);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'accounts')), ['work']);
  }
});
test('fd ls asks the isolated Codex app-server to renew an expired token without starting a login', t => {
  const { root, run } = fixture(t), accountHome = path.join(root, 'accounts', 'work');
  const token = 'x.' + Buffer.from('{"exp":1}').toString('base64url') + '.x';
  atomic(path.join(accountHome, 'auth.json'), { tokens: { account_id: 'same', access_token: token, refresh_token: 'PRIVATE' } });
  addProvider('work', { type: 'account', accountHome }, root);
  const file = path.join(root, 'quota.json');
  atomic(file, { 'https://chatgpt.com/backend-api/wham/usage': { plan_type: 'plus', rate_limit: {
    primary_window: { used_percent: 42, limit_window_seconds: 18000 },
  } } });
  const { preload, env } = loginFixture('success');
  const result = run(['ls'], {
    preload: [...preload, '--import', new URL('./fixtures/worker-network.js', import.meta.url).href],
    env: { ...env, SWITCH_TEST_NETWORK_FIXTURE: file },
  });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /work\s+account\s+58\/100/);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE|TEST-1234/);
  assert.match(fs.readFileSync(path.join(accountHome, 'auth.json'), 'utf8'), /PRIVATE_NEW/);
  assert.equal(fs.existsSync(path.join(root, 'codex-client')), false);
});
test('fd enable and disable match desktop routing selection and keep client scopes separate', t => {
  const { root, run } = fixture(t), claude = path.join(root, 'claude');
  for (const directory of [root, claude]) for (const alias of ['one', 'two']) addProvider(alias, { type: 'api', baseUrl: 'https://example.test', apiKey: 'PRIVATE_KEY' }, directory);
  for (const [directory, scope, other] of [[root, [], claude], [claude, ['cc'], root]]) {
    const unchanged = readState(other);
    assert.equal(run([...scope, 'disable', 'one']).status, 0);
    assert.equal(readState(directory).providers.one.enabled, false); assert.equal(readState(directory).active, 'two');
    assert.match(run([...scope, 'ls']).stdout, /one\s+api \[disabled\]/);
    assert.equal(run([...scope, 'one']).status, 1);
    assert.equal(run([...scope, 'disable', 'two']).status, 0); assert.equal(readState(directory).active, null);
    assert.equal(run([...scope, 'enable', 'one']).status, 0); assert.equal(readState(directory).active, 'one');
    assert.equal(run([...scope, 'enable', 'two']).status, 0); assert.equal(readState(directory).active, 'one');
    assert.deepEqual(readState(other), unchanged);
    for (const args of [['enable'], ['disable', 'one', 'extra'], ['enable', 'unknown']]) assert.equal(run([...scope, ...args]).status, 1);
  }
});
test('sync requires setup and interactive credentials without changing saved state or exposing secrets', t => {
  const { root, run } = fixture(t);
  for (const scope of [[], ['cc']]) {
    const result = run([...scope, 'sync', 'session']); assert.equal(result.status, 1); assert.match(result.stderr, /fd sync set up/);
    for (const args of [['sync', 'set', 'up'], ['sync', 'setup']]) {
      const setup = run([...scope, ...args]); assert.equal(setup.status, 1); assert.match(setup.stderr, /交互终端/);
    }
  }
  assert.equal(fs.existsSync(path.join(root, 'sync.json')), false);
  const script = run(['completion', 'zsh']); assert.equal(script.status, 0); assert.match(script.stdout, /compdef _fluid_complete fd/);
  assert.equal(run(['completion', 'fish']).status, 1);
});
test('fd rm removes only owned credentials and preserves shared or external account directories', t => {
  const { root, run } = fixture(t);
  const owned = path.join(root, 'accounts', 'owned'); fs.mkdirSync(owned, { recursive: true });
  addProvider('owned', { type: 'account', accountHome: owned }, root); assert.equal(run(['rm', 'owned']).status, 0); assert.ok(!fs.existsSync(owned));
  const external = path.join(root, 'external'); fs.mkdirSync(external);
  addProvider('external', { type: 'account', accountHome: external }, root); assert.equal(run(['rm', 'external']).status, 0); assert.ok(fs.existsSync(external));
  const shared = path.join(root, 'accounts', 'shared'); fs.mkdirSync(shared);
  for (const name of ['first', 'second']) addProvider(name, { type: 'account', accountHome: shared }, root);
  assert.equal(run(['rm', 'first']).status, 0); assert.ok(fs.existsSync(shared));
  assert.equal(run(['rm', 'second']).status, 0); assert.ok(!fs.existsSync(shared));
});
test('fd order requires an interactive terminal and preserves selection on failure', t => {
  const { root, run } = fixture(t); addProvider('one', { type: 'api', baseUrl: 'https://example.test', apiKey: 'PRIVATE' }, root);
  const original = readState(root); assert.equal(run(['order']).status, 1); assert.deepEqual(readState(root), original);
});
