import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { accountAuth, atomic, type AccountProvider, type CodexAuth } from './store.js';
import { resolveCodexExecutable, type CodexExecutable } from './codex-binary.js';

type Account = Pick<AccountProvider, 'accountHome'>;
type LoginResult = { success: boolean; message: string };
type Verification = { url: string; code: string };
interface LoginSession {
  message: string;
  verification?: Verification;
  onVerification?: (data: Verification) => void;
  completed?: Promise<LoginResult>;
  ready?: Promise<void>;
  cleanup?: NodeJS.Timeout;
  stop?: () => void;
}

function subject(auth: CodexAuth) {
  for (const token of [auth.tokens.id_token, auth.tokens.access_token]) {
    try { const sub = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub; if (typeof sub === 'string') return sub; } catch { /* opaque token */ }
  }
}
// A workspace can be shared by several users. Match both identities when available.
export function sameCodexAccount(original: CodexAuth, next: CodexAuth) {
  const user = subject(original);
  return original.tokens.account_id === next.tokens.account_id && (!user || user === subject(next));
}
export function expired(auth: CodexAuth) {
  try {
    const payload = JSON.parse(Buffer.from(auth.tokens.access_token.split('.')[1], 'base64url').toString());
    return typeof payload.exp === 'number' && payload.exp <= Date.now() / 1000;
  } catch { return false; } // Opaque tokens are checked by the upstream instead.
}

// A single device login per account; no credentials or device codes go to service logs.
export function createReauth({ spawnImpl = spawn, binary = process.env.SWITCH_CODEX_BIN || 'codex', timeoutMs = 300000, promptWaitMs = 8000, changed = () => {} }: {
  spawnImpl?: typeof spawn; binary?: CodexExecutable; timeoutMs?: number; promptWaitMs?: number; changed?: () => void;
} = {}) {
  const sessions = new Map<string, LoginSession>();
  function begin(provider: Account) {
    const key = provider.accountHome;
    if (sessions.has(key)) return sessions.get(key);
    const executable = resolveCodexExecutable(binary);
    let original: CodexAuth | undefined;
    try { original = accountAuth(provider); } catch { /* missing cache */ }
    fs.mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 });
    const temp = fs.mkdtempSync(path.join(path.dirname(key), '.reauth-'));
    fs.chmodSync(temp, 0o700);
    const session: LoginSession = { message: 'Starting account authentication. Retry this request shortly to display the sign-in link.' };
    sessions.set(key, session);
    let ready: () => void, complete: (result: LoginResult) => void;
    session.completed = new Promise(resolve => { complete = resolve; });
    session.ready = new Promise(resolve => { ready = resolve; });
    const env = { ...process.env, CODEX_HOME: temp };
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnImpl(executable, ['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'], {
        env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      sessions.delete(key); fs.rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    let output = '', finished = false;
    const read = chunk => {
      if (finished || session.verification) return;
      output = stripVTControlCharacters(output + chunk.toString()).slice(-8192);
      // Only expose the official verification URL and device code, never raw child output.
      const url = output.match(/https:\/\/auth\.openai\.com\/codex\/device\b/);
      const code = output.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/);
      if (url && code) {
        session.message = `Account authentication required. Open ${url[0]} and enter code ${code[0]}. Sign in to the same account, then retry your request.`;
        session.verification = { url: url[0], code: code[0] };
        session.onVerification?.(session.verification);
        ready();
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const promptTimer = setTimeout(ready, promptWaitMs);
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false, 'Authentication timed out. Retry your request to start again.');
    }, timeoutMs);
    function finish(success, message) {
      if (finished) return;
      finished = true;
      clearTimeout(promptTimer); clearTimeout(deadline);
      let accepted = false;
      if (success) {
        try {
          const auth = accountAuth({ accountHome: temp });
          if (original && !sameCodexAccount(original, auth)) throw new Error('Different account');
          atomic(path.join(key, 'auth.json'), auth);
          sessions.delete(key);
          accepted = true;
          session.message = 'Authentication complete. Retry your request.';
        } catch { session.message = 'Authentication did not restore the same account. Original credentials were preserved. Retry to sign in again.'; }
      } else session.message = message;
      ready();
      delete session.verification; delete session.onVerification;
      session.stop = undefined;
      complete({ success: accepted, message: session.message });
      fs.rmSync(temp, { recursive: true, force: true });
      if (sessions.has(key)) {
        session.cleanup = setTimeout(() => sessions.delete(key), 10000);
        session.cleanup.unref();
      }
      changed();
    }
    child.on('error', () => finish(false, 'Unable to start authentication. Check that the service can run Codex CLI.'));
    child.on('close', code => finish(code === 0, 'Authentication failed. Enable device code login in your ChatGPT settings, then retry.'));
    session.stop = () => { child.kill('SIGKILL'); finish(false, 'Authentication cancelled.'); clearTimeout(session.cleanup); };
    changed();
    return session;
  }
  return {
    pending: () => [...sessions.values()].some(session => session.stop),
    cancel(provider: Account) { const session = sessions.get(provider.accountHome); session?.stop?.(); clearTimeout(session?.cleanup); sessions.delete(provider.accountHome); },
    start(provider: Account, onVerification?: (data: Verification) => void) {
      // An explicit retry should not receive the previous failure cached for gateway requests.
      if (sessions.get(provider.accountHome)?.cleanup) this.cancel(provider);
      const session = begin(provider);
      // A slow device code can arrive after the gateway's prompt deadline.
      session.onVerification = onVerification;
      if (session.verification) onVerification?.(session.verification);
      return { ready: session.ready.then(() => session.message), completed: session.completed };
    },
    async prompt(provider: Account) {
      let session: LoginSession;
      try { session = begin(provider); } catch (error) { return error.message; }
      await session.ready;
      return session.message;
    },
    close() { for (const session of sessions.values()) { session.stop?.(); clearTimeout(session.cleanup); } sessions.clear(); },
  };
}
