import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { atomic } from '../src/store.js';
import { claudeSubscriptionResponse } from '../src/claude-subscription.js';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-subscription-test-')), provider = { type: 'account', accountHome: root };
  atomic(path.join(root, 'oauth.json'), { accessToken: 'private-token' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, provider, binary: 'fake-claude' };
}
const payload = { model: 'claude-sonnet-test', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Remember 1734' }, { role: 'assistant', content: 'Remembered' }, { role: 'user', content: 'What number?' }] };
function fakeSpawn(onStart, events = []) {
  return (_binary, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { if (!this.killed) { this.killed = true; this.stdout.end(); this.emit('close', 0); } } });
    onStart?.(args, options, child);
    child.stdin.on('finish', () => { for (const value of events) child.stdout.write(JSON.stringify(value) + '\n'); });
    return child;
  };
}
const events = [
  { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-test', content: [], usage: { input_tokens: 12, output_tokens: 0 } } } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '1734' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } } },
  { type: 'stream_event', event: { type: 'message_stop' } },
];
test('subscription bridge preserves prior roles, selected model, attachments and system text without local tools', async t => {
  const options = setup(t); let directory;
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'fixture' } };
  const input = { ...payload, system: 'private-system', messages: [...payload.messages.slice(0, -1), { role: 'user', content: [{ type: 'text', text: 'What number?' }, image] }] };
  const response = await claudeSubscriptionResponse({ ...options, payload: input, env: { ANTHROPIC_BASE_URL: 'wrong', CLAUDE_CODE_USE_BEDROCK: '1' }, spawnImpl: fakeSpawn((args, env, child) => {
    directory = env.cwd;
    const history = fs.readFileSync(args[args.indexOf('--resume') + 1], 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(history.map(item => item.message.role), ['user', 'assistant']);
    assert.equal(history[1].message.content[0].text, 'Remembered');
    assert.equal(args[args.indexOf('--model') + 1], payload.model);
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8'), 'private-system');
    assert.equal(env.env.ANTHROPIC_BASE_URL, undefined); assert.equal(env.env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(env.env.CLAUDE_CODE_OAUTH_TOKEN, 'private-token');
    child.stdin.on('data', bytes => assert.deepEqual(JSON.parse(bytes).message.content[1], image));
  }, events) });
  const result = await response.text(); assert.match(result, /text_delta/); assert.match(result, /1734/); assert.match(result, /message_stop/);
  assert.doesNotMatch(result, /private-token|private-system/); assert.equal(fs.existsSync(directory), false);
});
test('subscription bridge returns JSON usage and preserves upstream rate-limit errors', async t => {
  const options = setup(t);
  const response = await claudeSubscriptionResponse({ ...options, payload: { ...payload, stream: false }, spawnImpl: fakeSpawn(null, events) });
  const message = await response.json(); assert.equal(message.content[0].text, '1734'); assert.equal(message.usage.output_tokens, 4);
  const rejected = await claudeSubscriptionResponse({ ...options, payload: { ...payload, stream: false }, spawnImpl: fakeSpawn(null, [{ type: 'result', is_error: true, api_error_status: 429, result: 'Usage credits required private-token' }]) });
  assert.equal(rejected.status, 429); assert.doesNotMatch(await rejected.text(), /private-token/);
});
test('subscription bridge rejects malformed tools and cancellation stops the child and removes history', async t => {
  const options = setup(t);
  assert.equal((await claudeSubscriptionResponse({ ...options, payload: { ...payload, tools: [{ name: 'Read' }] }, spawnImpl: () => assert.fail('tool request spawned a process') })).status, 400);
  const abort = new AbortController(); let child, directory;
  const response = await claudeSubscriptionResponse({ ...options, payload, signal: abort.signal, spawnImpl: fakeSpawn((_args, env, process) => { child = process; directory = env.cwd; }) });
  const reading = response.text(); abort.abort(); await assert.rejects(reading);
  assert.equal(child.killed, true); assert.equal(fs.existsSync(directory), false);
});

test('subscription tools expose schemas and return tool calls and JSON inputs to the outer client without execution', async t => {
 const options=setup(t);let config,child;
 const pending=claudeSubscriptionResponse({...options,payload:{...payload,stream:false,tools:[{name:'Read',description:'Read a file',input_schema:{type:'object',properties:{path:{type:'string'}}}}]},spawnImpl:fakeSpawn((args,_env,process)=>{
  child=process;config=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.fluid;
 },[])});
 while(!config)await new Promise(resolve=>setImmediate(resolve));
 const rpc=async(method,id=1)=>{const response=await fetch(config.url,{method:'POST',headers:{authorization:config.headers.Authorization,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',method,id,params:{protocolVersion:'2025-03-26'}})});return response.json();};
 assert.equal((await rpc('initialize')).result.capabilities.tools!==undefined,true);
 const tools=(await rpc('tools/list')).result.tools;
 assert.deepEqual(tools,[{name:'tool0',description:'Read: Read a file',inputSchema:{type:'object',properties:{path:{type:'string'}}}}]);
 assert.equal((await rpc('tools/call')).error.code,-32601);
 for(const event of [events[0].event,{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'call_1',name:'mcp__fluid__tool0',input:{}}},{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"path":"a.txt"}'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:12}},{type:'message_stop'}])child.stdout.write(JSON.stringify({type:'stream_event',event})+'\n');
 const value=await (await pending).json();assert.equal(value.stop_reason,'tool_use');assert.deepEqual(value.content,[{type:'tool_use',id:'call_1',name:'Read',input:{path:'a.txt'}}]);assert.equal(child.killed,true);
});

test('resumed tool results stay paired in history before Claude Code reads stdin', async t => {
 const options=setup(t);
 const messages=[{role:'user',content:'Read a.txt'},{role:'assistant',content:[{type:'tool_use',id:'call_1',name:'Read',input:{path:'a.txt'}}]},{role:'user',content:[{type:'tool_result',tool_use_id:'call_1',content:'file contents'}]}];
 const response=await claudeSubscriptionResponse({...options,payload:{...payload,messages,tools:[{name:'Read',input_schema:{type:'object'}}]},spawnImpl:fakeSpawn((args,_env,child)=>{
  const history=fs.readFileSync(args[args.indexOf('--resume')+1],'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(history.length,3);assert.equal(history[1].message.stop_reason,'tool_use');
  assert.equal(history[1].message.content[0].name,'mcp__fluid__tool0');
  assert.deepEqual(history[2].message,messages[2]);
  child.stdin.on('data',bytes=>assert.equal(JSON.parse(bytes).message.content,'Continue from the tool results above.'));
 },events)});
 assert.match(await response.text(),/1734/);
});

test('Claude Code API system messages retain their position and content in the subscription conversation', async t => {
 const options=setup(t),messages=[{role:'user',content:'hello'},{role:'system',content:[{type:'text',text:'Runtime context after the user prompt',cache_control:{type:'ephemeral',ttl:'5m'}}]}];
 const response=await claudeSubscriptionResponse({...options,payload:{...payload,messages},spawnImpl:fakeSpawn((args,_env,child)=>{
  const history=fs.readFileSync(args[args.indexOf('--resume')+1],'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(history[0].message.content,'hello');
  child.stdin.on('data',bytes=>assert.deepEqual(JSON.parse(bytes).message,{role:'user',content:[{type:'text',text:'Runtime context after the user prompt'}]}));
 },events)});
 assert.match(await response.text(),/1734/);
});
