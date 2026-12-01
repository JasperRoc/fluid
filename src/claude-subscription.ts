import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { claudeBinary, claudeToken } from './claude-auth.js';
import { createUpstreamFetch, networkEnvironment } from './network.js';
import { init } from './store.js';
import type { AccountProvider } from './store.js';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

const failure = (status: number, message: string) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status });
const event = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const active = new Set<() => void>();
export const claudeSubscriptionsPending = () => active.size > 0;
export function closeClaudeSubscriptions() { for (const close of active) close(); }

// The official client owns subscription inference. No client identity is fabricated.
export async function claudeSubscriptionResponse({ root, provider, payload, signal, binary = claudeBinary(), spawnImpl = spawn, env = process.env }: {
  root: string; provider: AccountProvider; payload; signal?: AbortSignal; binary?: string; spawnImpl?: typeof spawn; env?: NodeJS.ProcessEnv;
}): Promise<Response> {
  if (payload.tools?.length || payload.tool_choice || payload.temperature != null || payload.top_p != null || payload.top_k != null || payload.stop_sequences?.length || payload.output_config?.format)
    return failure(400, 'This Claude subscription bridge supports chat and attachments. Configure a compatible API provider for tools or sampling parameters.');
  const messages = payload.messages;
  if (!Array.isArray(messages) || !messages.length || messages.at(-1)?.role !== 'user') return failure(400, 'Claude subscription chat requires a final user message.');
  if (messages.some(message => !['user', 'assistant'].includes(message.role) || Array.isArray(message.content) && message.content.some(block => !['text', 'image', 'document', 'thinking', 'redacted_thinking'].includes(block.type))))
    return failure(400, 'This conversation contains blocks unsupported by the Claude subscription bridge. Use a compatible API provider.');
  if (payload.system && typeof payload.system !== 'string' && (!Array.isArray(payload.system) || payload.system.some(block => block.type !== 'text')))
    return failure(400, 'This system prompt requires a compatible API provider.');
  const client = createUpstreamFetch(root);
  let token: string;
  try { token = await claudeToken(provider, client.fetch, { signal }); }
  finally { await client.close(); }
  signal?.throwIfAborted();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-claude-chat-'));
  fs.chmodSync(directory, 0o700);
  const session = randomUUID();
  let parent = null;
  const history = messages.slice(0, -1).map(message => {
    const uuid = randomUUID(), entry = { type: message.role, uuid, parentUuid: parent, sessionId: session,
      timestamp: new Date().toISOString(), cwd: directory, isSidechain: false,
      message: message.role === 'assistant' ? { ...message, id: `msg_${uuid}`, type: 'message', model: payload.model,
        content: typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content,
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } : message };
    parent = uuid; return JSON.stringify(entry);
  });
  const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
    '--model', payload.model, '--tools', '', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands'];
  if (history.length) {
    const file = path.join(directory, 'history.jsonl'); fs.writeFileSync(file, history.join('\n') + '\n', { mode: 0o600 });
    args.push('--resume', file);
  }
  if (payload.system) {
    const file = path.join(directory, 'system.txt');
    fs.writeFileSync(file, typeof payload.system === 'string' ? payload.system : payload.system.map(block => block.text).join('\n\n'), { mode: 0o600 });
    args.push('--system-prompt-file', file);
  }
  if (payload.output_config?.effort) args.push('--effort', payload.output_config.effort);
  const isolated = networkEnvironment(root, env);
  for (const key of Object.keys(isolated)) if (/^(?:ANTHROPIC_|CLAUDE_CODE_|MAX_THINKING_TOKENS$|NODE_OPTIONS$|NODE_PATH$)/.test(key)) delete isolated[key];
  Object.assign(isolated, { CLAUDE_CONFIG_DIR: path.join(directory, 'config'), CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(payload.max_tokens || 4096),
    ...(payload.thinking?.type === 'disabled' ? { MAX_THINKING_TOKENS: '0' } : payload.thinking?.budget_tokens ? { MAX_THINKING_TOKENS: String(payload.thinking.budget_tokens) } : {}) });
  let child: ReturnType<typeof spawn>, lines: ReturnType<typeof createInterface>, ended = false, started = false, finished = false;
  let timeout: ReturnType<typeof setTimeout>;
  let finalMessage;
  let cancel = () => {};
  const abort = () => cancel();
  const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener('abort', abort); lines?.close(); child?.kill(); };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      cancel = () => { if (!ended) { ended = true; controller.error(signal?.reason || new Error('Claude request cancelled.')); } cleanup(); };
      const write = value => { if (!ended) controller.enqueue(Buffer.from(event(value))); };
      const end = () => { if (!ended) { ended = true; controller.close(); } cleanup(); };
      const fail = (message, status = 502) => { write({ type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', status, message } }); end(); };
      try {
        child = spawnImpl(binary, args, { cwd: directory, env: isolated, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        child.stderr.resume();
        child.stdin.on('error', () => fail('The official Claude Code client closed its input.'));
        child.once('error', () => fail('Unable to start the official Claude Code client. Check its installation.'));
        child.once('close', () => {
          if (!ended) fail('The official Claude Code client ended before completing this reply.');
          fs.rmSync(directory, { recursive: true, force: true });
        });
        lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
          let item; try { item = JSON.parse(line); } catch { return; }
          if (item.type === 'stream_event' && !item.parent_tool_use_id) {
            const value = item.event;
            if (value?.type === 'message_start') started = true;
            if (started && value?.type) write(value);
            if (value?.type === 'message_stop') { finished = true; end(); }
          } else if (item.type === 'assistant' && !item.parent_tool_use_id) finalMessage = item.message;
          else if (item.type === 'result') {
            if (item.is_error) {
              const text = String(item.result || 'Claude subscription inference failed.').replaceAll(token, '[redacted]').slice(0, 500);
              fail(text, item.api_error_status || 400);
            } else if (!started && finalMessage) {
              write({ type: 'message_start', message: { ...finalMessage, content: [] } });
              for (const [index, block] of finalMessage.content.entries()) {
                write({ type: 'content_block_start', index, content_block: block }); write({ type: 'content_block_stop', index });
              }
              write({ type: 'message_delta', delta: { stop_reason: finalMessage.stop_reason || 'end_turn', stop_sequence: null }, usage: finalMessage.usage });
              write({ type: 'message_stop' }); finished = true; end();
            } else if (!finished) fail('The official Claude Code client returned no completed message.');
          }
        });
        child.stdin.end(JSON.stringify({ type: 'user', message: messages.at(-1) }) + '\n');
        timeout = setTimeout(() => fail('Claude subscription inference timed out.'), 10 * 60000);
      } catch { fail('Unable to start the official Claude Code client.'); fs.rmSync(directory, { recursive: true, force: true }); }
    },
    cancel() { ended = true; cleanup(); },
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  if (payload.stream === true) return response;
  let message, content = [], usage = {}, stopReason = 'end_turn';
  for (const frame of (await response.text()).split('\n\n')) {
    const line = frame.split('\n').find(line => line.startsWith('data: ')); if (!line) continue;
    const item = JSON.parse(line.slice(6));
    if (item.type === 'error') return failure(item.error.status || 502, item.error.message);
    if (item.type === 'message_start') { message = item.message; usage = message.usage || {}; }
    if (item.type === 'content_block_start') content[item.index] = { ...item.content_block };
    if (item.type === 'content_block_delta') {
      const block = content[item.index], delta = item.delta;
      if (delta.type === 'text_delta') block.text = (block.text || '') + delta.text;
      if (delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + delta.thinking;
      if (delta.type === 'signature_delta') block.signature = (block.signature || '') + delta.signature;
    }
    if (item.type === 'message_delta') { usage = { ...usage, ...item.usage }; stopReason = item.delta.stop_reason || stopReason; }
  }
  return message ? Response.json({ ...message, content, usage, stop_reason: stopReason }) : failure(502, 'Claude returned no message.');
}

export async function startClaudeSubscription(root: string, { alias, request }, changed = () => {}) {
  const provider = init(path.join(root, 'claude')).providers[alias];
  if (provider?.type !== 'account' || provider.enabled === false) throw new Error('Choose an enabled Claude subscription.');
  const secret = randomBytes(24).toString('hex');
  let used = false;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const done = () => { clearTimeout(timer); active.delete(close); changed(); };
  const close = () => { abort.abort(); server.closeAllConnections(); server.close(); done(); };
  const server = http.createServer(async (req, res) => {
    if (used || req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401).end(); return; }
    used = true; clearTimeout(timer); server.close();
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      const response = await claudeSubscriptionResponse({ root, provider, payload: request, signal: abort.signal });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), res);
    } catch { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":{"message":"Claude subscription bridge failed. Check Claude Code and sign-in."}}'); }
    finally { done(); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  active.add(close);
  timer = setTimeout(close, 15000); timer.unref();
  const address = server.address() as import('node:net').AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, token: secret };
}
