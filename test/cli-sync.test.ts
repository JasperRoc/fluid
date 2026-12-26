import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { syncCommand } from '../src/cli-sync.js';
import { TaskSync } from '../src/task-sync.js';
import { claudeProjectKey } from '../src/sync-claude.js';
import { atomic } from '../src/store.js';
import { webdavFixture } from './fixtures/webdav.js';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-cli-sync-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const project = path.join(directory, 'project'); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'note.txt'), 'fixture');
  const history = { records: [{ type: 'message', payload: { text: 'fixture history' } }], hash: 'fixture-history', timestamp: new Date().toISOString() };
  const tasks = ['one', 'two'].map(id => ({ id, title: id, cwd: project, path: 'fixture' }));
  const create = client => {
    const sync = new TaskSync({ root: path.join(directory, 'fluid'), client, tasks: { list: async () => tasks, read: () => history, install: async () => 'fixture' } });
    t.after(() => sync.close()); return sync;
  };
  return { directory, create };
}
test('CLI setup validates shared WebDAV storage using hidden credentials and preserves both client selections', async t => {
  const { config } = await webdavFixture(t), { create } = fixture(t), sync = create('codex');
  const answers = ['webdav', config.url, config.username, config.secret, config.passphrase], prompts = [], output = [];
  await syncCommand(sync, 'setup', async (label, secret) => { prompts.push({ label, secret }); return answers.shift(); }, line => output.push(line));
  assert.equal(sync.snapshot().configured, true); assert.ok(prompts.at(-1).secret); assert.ok(prompts.at(-2).secret);
  await sync.list(); await sync.select({ id: 'one', enabled: true });
  const claude = create('claude'); await claude.list(); await claude.select({ id: 'two', enabled: true });
  await syncCommand(sync, 'setup', async () => '', line => output.push(line));
  assert.equal(sync.load().selected.one.enabled, true); assert.equal(claude.load().selected.two.enabled, true);
  assert.doesNotMatch(output.join('\n'), new RegExp(config.secret + '|' + config.passphrase));
});
test('CLI session selection uploads only chosen sessions and keeps Codex and Claude namespaces separate', async t => {
  const { config, objects } = await webdavFixture(t), { create } = fixture(t), sync = create('codex');
  await sync.configure(config);
  await syncCommand(sync, 'session', async () => '2', () => {}, { interactive: true });
  assert.equal(sync.load().selected.one, undefined); assert.equal(sync.load().selected.two.enabled, true);
  assert.equal(sync.snapshot().tasks.find(task => task.id === 'two').status, 'synced');
  assert.equal([...objects.keys()].filter(name => /\/refs\//.test(name)).length, 1);
  const claude = create('claude');
  await syncCommand(claude, 'session', async () => '1', () => {}, { interactive: true });
  assert.equal(claude.load().selected.one.enabled, true); assert.equal(claude.load().selected.two, undefined);
  assert.equal(sync.load().selected.two.enabled, true);
  assert.ok([...objects.keys()].some(name => /\/claude\/refs\//.test(name)));
  const original = fs.readFileSync(sync.file, 'utf8'), count = objects.size;
  await assert.rejects(syncCommand(sync, 'session', async () => '0,99', () => {}, { interactive: true }), /有效会话编号/);
  assert.equal(fs.readFileSync(sync.file, 'utf8'), original); assert.equal(objects.size, count);
  await syncCommand(sync, 'session', async () => '-', () => {}, { interactive: true });
  assert.equal(sync.load().selected.two.enabled, false); assert.equal(objects.size, count, 'pausing retains remote copies');
});
test('archive filtering never renumbers hidden selections into the visible list or pauses them', async t => {
  const { config } = await webdavFixture(t), { create } = fixture(t);
  for (const client of ['codex', 'claude']) {
    const sync = create(client);
    const [archived, current] = await sync.tasks.list();
    archived.archived = true;
    await sync.configure(config); await sync.list(); await sync.select({ id: archived.id, enabled: true });
    const log = [];
    await syncCommand(sync, 'session', async () => '1', line => log.push(line), { interactive: true });
    assert.equal(sync.load().selected[archived.id].enabled, true);
    assert.equal(sync.load().selected[current.id].enabled, true);
    assert.match(log.join('\n'), /1\. \[ \] two/);
    assert.doesNotMatch(log.join('\n'), /\bone\b/);
    await syncCommand(sync, 'session', async () => '-', () => {}, { interactive: true });
    assert.equal(sync.load().selected[archived.id].enabled, true);
    assert.equal(sync.load().selected[current.id].enabled, false);
    await syncCommand(sync, 'session', async () => '-', line => log.push(line), { interactive: true, includeArchived: true });
    assert.match(log.join('\n'), /\[已归档\] one/);
    assert.equal(sync.load().selected[archived.id].enabled, false);
  }
});
test('noninteractive session sync retains selections and reports network failures as errors', async t => {
  const { config } = await webdavFixture(t), { create } = fixture(t), sync = create('codex');
  await sync.configure(config); await sync.list(); await sync.select({ id: 'one', enabled: true });
  await syncCommand(sync, 'session', () => assert.fail('noninteractive prompt'), () => {}, { interactive: false });
  assert.equal(sync.load().selected.one.enabled, true); assert.equal(sync.load().selected.two, undefined);
  sync.fetch = async () => { throw new Error('fixture network unavailable'); };
  await assert.rejects(syncCommand(sync, 'session', () => assert.fail('noninteractive prompt'), () => {}, { interactive: false }), /Unable to reach the sync server/);
});
test('fd cc sync session hides archived transcripts but keeps syncing selected ones', async t => {
  const { config, objects } = await webdavFixture(t), { directory, create } = fixture(t);
  const sync = create('claude'), claudeHome = path.join(directory, 'claude'), project = path.join(directory, 'project');
  const folder = path.join(claudeHome, 'projects', claudeProjectKey(project)), id = randomUUID();
  atomic(path.join(folder, id, 'archived.json'), { archived: true, at: '2026-12-03T00:00:00Z' });
  const transcript = path.join(folder, id + '.jsonl');
  const records = [
    { type: 'user', message: { role: 'user', content: 'Archived fixture' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } },
  ];
  fs.writeFileSync(transcript, records.map(record => JSON.stringify({ ...record, sessionId: id, cwd: project, uuid: randomUUID(), timestamp: '2026-12-01T00:00:00Z' })).join('\n') + '\n');
  const old = new Date(Date.now() - 5000); fs.utimesSync(transcript, old, old);
  await sync.configure(config);
  sync.config.selected[id] = { enabled: true }; sync.save();
  const run = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'cc', 'sync', 'session', ...args], {
    env: { ...process.env, SWITCH_HOME: sync.root, CLAUDE_CONFIG_DIR: claudeHome }, timeout: 20000,
  });
  const hidden = await run();
  assert.match(hidden.stdout, /fd cc sync session --archived/);
  assert.doesNotMatch(hidden.stdout, /Archived fixture/);
  assert.ok([...objects.keys()].some(name => /\/claude\/refs\//.test(name)));
  const shown = await run('--archived');
  assert.match(shown.stdout, /\[x\] \[已归档\] Archived fixture/);
  assert.match(shown.stdout, /synced/);
  assert.equal(sync.load().selected[id].enabled, true);
});
test('fd and fd cc sync session upload real transcript fixtures through the CLI', { skip: process.platform === 'win32' }, async t => {
  const { config, objects } = await webdavFixture(t), { directory, create } = fixture(t), sync = create('codex');
  await sync.configure(config);
  const codexHome = path.join(directory, 'codex'), claudeHome = path.join(directory, 'claude'), project = path.join(directory, 'project');
  const codexID = randomUUID(), claudeID = randomUUID(), codexFile = path.join(codexHome, 'sessions', 'fixture.jsonl');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(codexFile, JSON.stringify({ type: 'session_meta', payload: { id: codexID, cwd: project, model_provider: 'fluid', timestamp: '2026-12-01T00:00:00Z' } }) + '\n');
  const folder = path.join(claudeHome, 'projects', claudeProjectKey(project)); fs.mkdirSync(folder, { recursive: true });
  const claudeFile = path.join(folder, claudeID + '.jsonl');
  const records = [
    { type: 'user', sessionId: claudeID, cwd: project, uuid: randomUUID(), timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: 'CLI Claude fixture' } },
    { type: 'assistant', sessionId: claudeID, cwd: project, uuid: randomUUID(), timestamp: '2026-12-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Finished' }], stop_reason: 'end_turn' } },
  ];
  fs.writeFileSync(claudeFile, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const old = new Date(Date.now() - 5000); fs.utimesSync(claudeFile, old, old);
  const binary = path.join(directory, 'codex-fixture.cjs');
  const thread = { id: codexID, cwd: project, path: codexFile, name: 'CLI Codex fixture', modelProvider: 'fluid', updatedAt: 1796083200 };
  fs.writeFileSync(binary, '#!/usr/bin/env node\n' + `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const item=JSON.parse(line);if(item.id==null)return;console.log(JSON.stringify({id:item.id,result:item.method==='thread/list'?{data:item.params.archived?[]:[${JSON.stringify(thread)}],nextCursor:null}:{}}));});\n`, { mode: 0o700 });
  const saved = JSON.parse(fs.readFileSync(sync.file, 'utf8'));
  atomic(sync.file, { ...saved, selected: { [codexID]: { enabled: true } }, claude: { selected: { [claudeID]: { enabled: true } }, projects: {} } });
  for (const scope of [[], ['cc']]) {
    const result = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), ...scope, 'sync', 'session'], {
      env: { ...process.env, SWITCH_HOME: sync.root, SWITCH_CODEX_BIN: binary, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome }, timeout: 20000,
    });
    assert.match(result.stdout, /synced/); assert.match(result.stdout, /会话同步完成/);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(config.secret + '|' + config.passphrase));
  }
  assert.equal([...objects.keys()].filter(name => /\/refs\//.test(name)).length, 2);
  assert.ok([...objects.keys()].some(name => /\/claude\/refs\//.test(name)));
});
