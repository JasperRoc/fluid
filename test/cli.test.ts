import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addProvider, readState, init, aliasName } from '../src/store.js';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, run: args => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, SWITCH_HOME: root, CODEX_HOME: path.join(root, 'codex-client'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-client') }, encoding: 'utf8' }) };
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
  for (const name of ['add', 'edit', 'rm', 'ls', 'order', 'cc', 'enable', 'disable', 'sync', 'completion', 'update', 'uninstall', 'help']) assert.throws(() => aliasName(name));
  const help = run(['help']); assert.equal(help.status, 0);
  for (const command of ['add account <alias>', 'add api <alias>', 'edit <alias>', 'rm <alias>', 'disable <alias>', 'enable <alias>', 'ls', 'order', 'sync session']) {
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
