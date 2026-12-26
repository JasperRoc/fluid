import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { sameCodexAccount } from './auth.js';
import { resolveCodexExecutable, type CodexExecutable } from './codex-binary.js';
import { accountAuth, atomic, type AccountProvider, type CodexAuth } from './store.js';

type CodexRpc = <Result = unknown>(method: string, params: object) => Promise<Result>;
interface SessionOptions {
  binary: CodexExecutable; signal?: AbortSignal; spawnImpl?: typeof spawn; timeoutMs?: number;
}
type Operation<T> = (call: CodexRpc) => T | Promise<T>;
interface NativeOptions extends SessionOptions { codexHome: string }
interface IsolatedOptions extends SessionOptions {
  clientName: 'fluid_catalog' | 'fluid_resets' | 'fluid_usage';
  provider?: AccountProvider;
}
export interface CodexConfigResult {
  config: { sqlite_home?: string };
  layers?: { name: { type: string; profile?: string }; version: string }[];
}

export function codexSession<T>(options: NativeOptions, operation: Operation<T>) {
  return runServer(options, operation);
}

// Only the native session reads local task metadata and needs RPC error details.
async function runServer<T>({ binary, codexHome, signal, spawnImpl = spawn, timeoutMs = 30000 }: NativeOptions,
  operation: Operation<T>, isolatedClient?: IsolatedOptions['clientName']): Promise<T> {
  signal?.throwIfAborted();
  const env = { ...process.env, CODEX_HOME: codexHome };
  if (isolatedClient) for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
  const child = spawnImpl(resolveCodexExecutable(binary), isolatedClient ? ['app-server'] : ['app-server', '--stdio'],
    { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const ended = new Promise<void>(resolve => child.once('close', () => resolve()));
  const pending = new Map<number, { method: string; resolve(value: unknown): void; reject(error: Error): void }>();
  let id = 0, stopped: Error | undefined;
  const failure = () => {
    stopped ??= signal?.reason || new Error(isolatedClient ? 'Codex app-server unavailable.' : 'Codex task metadata is unavailable. Check the installed Codex version.');
    for (const item of pending.values()) item.reject(stopped);
    pending.clear();
  };
  child.stderr.resume(); child.on('error', failure); child.on('close', failure); child.stdin.on('error', failure);
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = pending.get(message?.id);
    if (!entry) return;
    pending.delete(message.id);
    if (!message.error) entry.resolve(message.result);
    else entry.reject(isolatedClient ? new Error('Codex request failed.')
      : new Error(`Codex could not load this task (${entry.method}). Check its provider and history compatibility.`, { cause: message.error }));
  });
  const abort = () => { failure(); child.kill(); };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  const call: CodexRpc = (method, params) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    pending.set(++id, { method, resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  try {
    await call('initialize', { clientInfo: { name: isolatedClient || 'fluid_sync', version: '1.0.0' }, ...(!isolatedClient && { capabilities: { experimentalApi: true } }) });
    child.stdin.write('{"method":"initialized"}\n');
    return await operation(call);
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    lines.close(); child.stdin.end(); child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 1000);
    await ended; clearTimeout(force);
  }
}

const catalogConfig = 'model_provider="catalog"\n[features]\napi_key_model_discovery=false\n[model_providers.catalog]\nname="Model catalog"\nbase_url="http://127.0.0.1:9/v1"\nwire_api="responses"\nrequires_openai_auth=false\n';

// Keep subscription activity separate from the user's native Codex home.
export async function isolatedCodexSession<T>({ provider, clientName, ...options }: IsolatedOptions, operation: Operation<T>) {
  options.signal?.throwIfAborted();
  const original = provider ? accountAuth(provider) : null;
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fluid-codex-'));
  try {
    if (original) {
      const login = clientName === 'fluid_catalog' ? original : { ...original, auth_mode: 'chatgpt', OPENAI_API_KEY: null };
      atomic(path.join(codexHome, 'auth.json'), login);
    }
    const config = original ? 'forced_login_method="chatgpt"\n' : catalogConfig;
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'cli_auth_credentials_store="file"\n' + config, { mode: 0o600 });
    return await runServer({ ...options, codexHome }, operation, clientName);
  } finally {
    if (original) preserveRefresh(provider, original, codexHome);
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
}

function preserveRefresh(provider: AccountProvider, original: CodexAuth, codexHome: string) {
  try {
    const next = accountAuth({ accountHome: codexHome });
    if (!sameCodexAccount(original, next) || JSON.stringify(next.tokens) === JSON.stringify(original.tokens)) return;
    if (JSON.stringify(accountAuth(provider)) === JSON.stringify(original)) atomic(path.join(provider.accountHome, 'auth.json'), next);
  } catch { /* Never recreate a removed or concurrently replaced sign-in. */ }
}
