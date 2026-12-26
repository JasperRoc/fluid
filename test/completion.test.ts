import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { candidates, installCompletion, completionScript } from '../src/completion.js';
import { addProvider } from '../src/store.js';
import { installLauncher } from '../src/linux-package.js';

test('completion exposes only fd commands, client aliases and argument positions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-complete-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const alias of ['personal', 'relay']) addProvider(alias, { type: 'api', baseUrl: 'https://example.test', apiKey: 'SECRET' }, root);
  addProvider('claude-only', { type: 'api', baseUrl: 'https://example.test', apiKey: 'SECRET' }, path.join(root, 'claude'));
  assert.deepEqual(candidates([''], root), ['add','edit','rm','ls','order','enable','disable','reload','sync','cc','completion','update','uninstall','help','-h','--help','personal','relay']);
  assert.deepEqual(candidates(['cc', 'rm', ''], root), ['claude-only']);
  assert.deepEqual(candidates(['rm', 're'], root), ['relay']);
  assert.deepEqual(candidates(['add', 'a'], root), ['account', 'api']);
  assert.deepEqual(candidates(['order', ''], root), []);
  assert.deepEqual(candidates(['sy'], root), ['sync']); assert.deepEqual(candidates(['service', ''], root), []);
  assert.deepEqual(candidates(['claude', ''], root), []);
  for (const command of ['enable', 'disable']) {
    assert.deepEqual(candidates([command, 're'], root), ['relay']);
    assert.deepEqual(candidates(['cc', command, ''], root), ['claude-only']);
  }
  for (const scope of [[], ['cc']]) {
    assert.deepEqual(candidates([...scope, 'sync', ''], root), ['session', 'set', 'setup']);
    assert.deepEqual(candidates([...scope, 'sync', 'set', ''], root), ['up']);
    assert.deepEqual(candidates([...scope, 'sync', 'session', ''], root), ['--archived']);
    assert.deepEqual(candidates([...scope, 'sync', 'session', '--archived', ''], root), []);
    assert.deepEqual(candidates([...scope, '-'], root), ['-h', '--help']);
  }
  assert.deepEqual(candidates(['completion', ''], root), ['install', 'bash', 'zsh']);
  addProvider('home', { type: 'account', accountHome: root }, root);
  addProvider('work', { type: 'account', accountHome: root }, path.join(root, 'claude'));
  assert.deepEqual(candidates(['reload', ''], root), ['home']);
  assert.deepEqual(candidates(['cc', 'reload', 'w'], root), ['work']);
  assert.deepEqual(candidates(['cc', 'reload', 'h'], root), []);
  assert.deepEqual(candidates(['cc', 'rel'], root), ['reload']);
});
test('completion installation preserves shell configuration and is idempotent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-shell-'"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.bashrc'), '# original\n');
  installCompletion(root, root);
  const first = fs.readFileSync(path.join(root, '.bashrc'), 'utf8');
  installCompletion(root, root);
  assert.equal(fs.readFileSync(path.join(root, '.bashrc'), 'utf8'), first);
  assert.ok(first.startsWith('# original\n'));
  for (const shell of ['bash', 'zsh']) {
    const check = spawnSync(shell, ['-n'], { input: completionScript(shell), encoding: 'utf8' });
    if (check.error?.code === 'ENOENT') continue;
    assert.equal(check.status, 0, check.stderr);
  }
});

test('SSH Bash login profiles load completion without relying on bashrc and remain safe for sh', { skip: process.platform === 'win32' }, t => {
  for (const profile of ['.bash_profile', '.bash_login', '.profile']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-login-complete-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, profile); fs.writeFileSync(file, '# user login configuration\n');
    installLauncher(root); installCompletion(root, root);
    const installed = fs.readFileSync(file, 'utf8'); installCompletion(root, root);
    assert.equal(fs.readFileSync(file, 'utf8'), installed);
    assert.match(installed, /^# user login configuration/);
    const env = { ...process.env, HOME: root };
    const bash = spawnSync('bash', ['--norc', '-ic', '. "$HOME/' + profile + '"; complete -p fd'], { env, encoding: 'utf8' });
    assert.equal(bash.status, 0, bash.stderr); assert.match(bash.stdout, /_fluid_complete fd/);
    const sh = spawnSync('sh', ['-c', '. "$HOME/' + profile + '"'], { env, encoding: 'utf8' });
    assert.equal(sh.status, 0, sh.stderr);
  }
});

test('Bash and Zsh completion scripts pass the current word and exclude used aliases', { skip: process.platform === 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-shell-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  installLauncher(root);
  for (const alias of ['personal', 'relay']) addProvider(alias, { type: 'api', baseUrl: 'https://example.com', apiKey: 'SECRET' }, root);
  const env = { ...process.env, PATH: `${path.join(root, '.local', 'bin')}:${process.env.PATH}`, SWITCH_HOME: root };
  const scripts = {
    bash: completionScript('bash') + '\nCOMP_WORDS=(fd rm re); COMP_CWORD=2; _fluid_complete; printf "%s\\n" "${COMPREPLY[@]}"',
    zsh: 'compdef() { :; }\n' + completionScript('zsh') + '\ncompadd() { shift; printf "%s\\n" "$@"; }; words=(fd rm re); CURRENT=3; _fluid_complete',
  };
  for (const [shell, script] of Object.entries(scripts)) {
    const result = spawnSync(shell, ['-c', script], { env, encoding: 'utf8' });
    if (result.error?.code === 'ENOENT') continue;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'relay');
  }
});

test('uninstall removes only the managed shell completion blocks and generated files',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'switch-completion-remove-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const {removeCompletion}=await import('../src/completion.js');
 for(const rc of ['.bashrc','.zshrc','.profile'])fs.writeFileSync(path.join(root,rc),'# user preferences\nexport MY_SETTING=1\n');
 installCompletion(root,root);removeCompletion(root,root);
 for(const rc of ['.bashrc','.zshrc','.profile']){const content=fs.readFileSync(path.join(root,rc),'utf8');assert.match(content,/export MY_SETTING=1/);assert.doesNotMatch(content,/fluid/);}
 assert.equal(fs.existsSync(path.join(root,'.local','share','fluid')),false);
});
