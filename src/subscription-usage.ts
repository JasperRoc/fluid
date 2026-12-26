import { createHash } from 'node:crypto';
import path from 'node:path';
import { accountAuth, atomic, type AccountProvider, type Client, type CodexAuth, type ProviderState } from './store.js';
import { createUpstreamFetch, type UpstreamFetch } from './network.js';
import { claudeAuth, claudeExpired, claudeToken, claudeProfileHeaders, type ClaudeAuth } from './claude-auth.js';
import { claudeProfilePlan, claudeSavedPlan, planLabel } from './plans.js';
import { expired } from './auth.js';
import type { CodexExecutable } from './codex-binary.js';
import { isolatedCodexSession } from './codex-session.js';

type UsageData = Partial<ReturnType<typeof normalizeUsage>> & { plan: string };
export interface UsageView {
  status: 'loading' | 'ready' | 'signin' | 'unavailable';
  savedPlan?: string | null;
  data?: UsageData | null;
  fetchedAt?: number | null;
  failure?: 'authentication' | 'forbidden' | 'connection';
  refreshing?: boolean;
}
interface UsageEntry extends UsageView {
  key: string; attemptedAt: number; abort?: AbortController; pending?: Promise<void> | null; failures?: number;
}
interface UsageOptions {
  root: string; client?: Client; fetchImpl?: UpstreamFetch; now?: () => number; intervalMs?: number;
  binary?: CodexExecutable; limitsOnly?: boolean;
  refreshAuth?: (provider: AccountProvider, signal: AbortSignal) => Promise<unknown>;
  changed?: () => void;
}

type Auth = CodexAuth | ClaudeAuth;
const fingerprint = (auth: Auth) => createHash('sha256').update(JSON.stringify('tokens' in auth ? auth.tokens : [auth.accessToken, auth.refreshToken, auth.expiresAt, auth.scopes])).digest('hex');
const signIn = (): UsageView => ({ status: 'signin', failure: 'authentication' });

function savedPlan(auth: Auth) {
  if (!('tokens' in auth)) return claudeSavedPlan(auth);
  for (const token of [auth.tokens.id_token, auth.tokens.access_token]) {
    try {
      const value = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())['https://api.openai.com/auth']?.chatgpt_plan_type;
      if (planLabel(value)) return value.toLowerCase();
    } catch { /* Opaque tokens have no local plan. */ }
  }
  return null;
}

// Any enforced window can stop requests. Never interpret a missing window as zero.
export function remainingQuota(usage?: UsageView): number | null {
  if (usage?.status !== 'ready' || !usage.data) return null;
  const { fiveHour, weekly, monthly } = usage.data;
  const limits = [fiveHour, weekly, monthly].map(window => window?.remaining).filter(Number.isFinite);
  return limits.length ? Math.round(Math.min(...limits)) : null;
}
const number = value => (typeof value === 'number' || typeof value === 'string' && value.trim()) && Number.isFinite(Number(value)) ? Number(value) : null;

export function normalizeUsage(payload, now = Date.now()) {
  if (!payload || typeof payload.plan_type !== 'string') throw new Error('Invalid usage response');
  const windows = [payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window].filter(Boolean);
  const window = period => {
    const item = windows.find(item => {
      const seconds = number(item.limit_window_seconds);
      return seconds > 0 && (period === 'monthly' ? seconds >= 28 * 86400 && seconds <= 31 * 86400
        : period === 'weekly' ? seconds >= 6 * 86400 && seconds <= 8 * 86400 : seconds < 86400);
    });
    const used = number(item?.used_percent);
    if (!item || used === null) return null;
    const reset = number(item.reset_at), after = number(item.reset_after_seconds);
    return { remaining: Math.max(0, Math.min(100, 100 - used)),
      resetsAt: reset > 0 ? reset * 1000 : after !== null && after >= 0 ? now + after * 1000 : null };
  };
  const balance = number(payload.credits?.balance);
  return { plan: payload.plan_type.toLowerCase(), fiveHour: window('fiveHour'), weekly: window('weekly'), monthly: window('monthly'),
    credits: balance !== null && balance >= 0 ? balance : payload.credits?.has_credits === false && payload.credits?.unlimited !== true ? 0 : null, unlimited: payload.credits?.unlimited === true };
}

export function normalizeClaudeUsage(payload) {
  if (!payload || !['five_hour', 'seven_day', 'limits'].some(key => Object.hasOwn(payload, key))) throw new Error('Invalid Claude usage response');
  const window = (key, kind) => {
    const item = payload[key] ?? payload.limits?.find(item => item.kind === kind);
    const used = number(item?.utilization ?? item?.percent);
    if (used === null) return null;
    const reset = typeof item?.resets_at === 'string' ? Date.parse(item.resets_at) : NaN;
    return { remaining: Math.max(0, Math.min(100, 100 - used)), resetsAt: Number.isFinite(reset) ? reset : null };
  };
  return { fiveHour: window('five_hour', 'session'), weekly: window('seven_day', 'weekly_all'), monthly: null,
    credits: null, unlimited: false };
}

// Poll independently of inference. Only normalized limits cross the renderer IPC.
export class SubscriptionUsage {
  declare root: string;
  declare client: Client;
  declare limitsOnly: boolean;
  declare fetchImpl?: UpstreamFetch;
  declare refreshAuth?: UsageOptions['refreshAuth'];
  declare binary?: CodexExecutable;
  declare now: () => number;
  declare intervalMs: number;
  declare entries: Map<string, UsageEntry>;
  declare closed: boolean;
  declare paused: boolean;
  declare changed: () => void;

  constructor({ root, client = 'codex', fetchImpl, refreshAuth, binary, limitsOnly = false, now = Date.now, intervalMs = 60000, changed = () => {} }: UsageOptions) {
    Object.assign(this, { root, client, fetchImpl, refreshAuth, binary, limitsOnly, now, intervalMs, changed });
    this.entries = new Map(); this.closed = false; this.paused = false;
  }
  invalidate(alias: string) {
    this.entries.get(alias)?.abort?.abort();
    this.entries.delete(alias);
  }
  private canRenew(auth: Auth) {
    return 'tokens' in auth ? !!(auth.tokens.refresh_token && (this.binary || this.refreshAuth)) : !!auth.refreshToken;
  }
  // Read the current credentials even when polling is disabled or the tray is hidden.
  cached(state: ProviderState) {
    return this.collect(state);
  }
  snapshot(state: ProviderState, force: boolean | string = false) {
    return this.collect(state, force);
  }
  private collect(state: ProviderState, force?: boolean | string) {
    const result: Record<string, UsageView> = {};
    for (const [alias, provider] of Object.entries(state.providers)) {
      if (provider.type !== 'account') continue;
      let auth: Auth;
      try { auth = this.client === 'claude' ? claudeAuth(provider) : accountAuth(provider); }
      catch (error) {
        this.invalidate(alias);
        result[alias] = error.code && error.code !== 'ENOENT' ? { status: 'unavailable' } : signIn();
        continue;
      }
      const invalid = 'tokens' in auth ? expired(auth) : claudeExpired(auth);
      const noProfile = !('tokens' in auth) && !auth.scopes?.includes('user:profile');
      const requiresLogin = invalid && !this.canRenew(auth);
      if (requiresLogin || provider.enabled === false || (noProfile && !invalid)) {
        this.invalidate(alias);
        result[alias] = requiresLogin ? signIn() : { status: 'unavailable', savedPlan: savedPlan(auth) };
        continue;
      }
      const key = fingerprint(auth);
      let entry = this.entries.get(alias);
      if (!entry || entry.key !== key) {
        this.invalidate(alias);
        entry = { key, status: 'loading', fetchedAt: null, attemptedAt: -Infinity, data: null };
        this.entries.set(alias, entry);
      }
      const retryMs = Math.min(15 * 60000, this.intervalMs * 2 ** (entry.failures || 0));
      const due = typeof force === 'string' ? force === alias : force === true || this.now() - entry.attemptedAt >= retryMs;
      if (force !== undefined && due && !this.closed && !this.paused && !entry.pending) {
        entry.attemptedAt = this.now(); entry.pending = this.load(provider, auth, entry).finally(() => { entry.pending = null; this.changed(); });
      }
      result[alias] = entry.status === 'signin' || ('tokens' in auth && invalid && !entry.pending) ? signIn() :
        { status: entry.status, savedPlan: savedPlan(auth), fetchedAt: entry.fetchedAt, data: entry.data, refreshing: !!entry.pending,
        ...(entry.failure ? { failure: entry.failure } : {}) };
    }
    for (const alias of this.entries.keys()) if (state.providers[alias]?.type !== 'account') this.invalidate(alias);
    return result;
  }
  async refresh(state: ProviderState, alias: string) {
    await this.entries.get(alias)?.pending;
    this.snapshot(state, alias);
    await this.entries.get(alias)?.pending;
    return this.cached(state)[alias];
  }
  private async load(provider: AccountProvider, auth: Auth, entry: UsageEntry) {
    const abort = new AbortController(); entry.abort = abort;
    const { signal } = abort;
    let client: ReturnType<typeof createUpstreamFetch> | undefined;
    let refreshed = false;
    try {
      const fetch = this.fetchImpl || (client = createUpstreamFetch(this.root)).fetch;
      const renew = async (force: boolean) => {
        refreshed = true;
        if ('tokens' in auth) {
          if (this.refreshAuth) await this.refreshAuth(provider, signal);
          else await isolatedCodexSession({ binary: this.binary, provider, clientName: 'fluid_usage', timeoutMs: 12000, signal },
            call => call('account/read', { refreshToken: true }));
          auth = accountAuth(provider);
        } else {
          await claudeToken(provider, fetch, { signal, force });
          auth = claudeAuth(provider);
        }
        signal.throwIfAborted();
        entry.key = fingerprint(auth);
      };
      const request = async (url: string) => {
        const send = () => fetch(url, {
          headers: 'tokens' in auth
            ? { authorization: `Bearer ${auth.tokens.access_token}`, 'ChatGPT-Account-ID': auth.tokens.account_id, accept: 'application/json', originator: 'codex_cli_rs' }
            : claudeProfileHeaders(auth.accessToken),
          redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        });
        let response = await send();
        if (response.status === 401 && !refreshed && this.canRenew(auth)) {
          await response.body?.cancel();
          signal.throwIfAborted();
          try { await renew(true); }
          catch { throw Object.assign(new Error('Rejected login'), { status: 401 }); }
          response = await send();
        }
        if (!response.ok || signal.aborted) {
          await response.body?.cancel();
          throw Object.assign(new Error('Subscription request failed'), { status: response.status });
        }
        return response.json();
      };
      if ('tokens' in auth) {
        if (expired(auth)) {
          await renew(false);
          if (expired(auth)) throw Object.assign(new Error('Expired login'), { status: 401 });
        }
        const payload = await request('https://chatgpt.com/backend-api/wham/usage');
        if (signal.aborted || fingerprint(accountAuth(provider)) !== entry.key) return;
        entry.data = normalizeUsage(payload, this.now());
      } else {
        if (claudeExpired(auth)) await renew(false);
        if (!auth.scopes?.includes('user:profile')) { entry.status = 'unavailable'; return; }
        let plan = claudeSavedPlan(auth);
        if (!this.limitsOnly) {
          const payload = await request('https://api.anthropic.com/api/oauth/profile');
          plan = claudeProfilePlan(payload);
          if (!plan) throw new Error('Unknown Claude plan');
          const current = claudeAuth(provider);
          if (signal.aborted || fingerprint(current) !== entry.key) return;
          const rateLimitTier = typeof payload.organization?.rate_limit_tier === 'string' ? payload.organization.rate_limit_tier : null;
          if (current.subscriptionType !== plan || current.rateLimitTier !== rateLimitTier || current.subscriptionTypeSource !== 'profile' || !Number.isFinite(current.subscriptionTypeVerifiedAt)) {
            atomic(path.join(provider.accountHome, 'oauth.json'), { ...current, subscriptionType: plan, rateLimitTier, subscriptionTypeSource: 'profile', subscriptionTypeVerifiedAt: this.now() });
          }
          entry.data = { ...entry.data, plan };
        }
        const data = normalizeClaudeUsage(await request('https://api.anthropic.com/api/oauth/usage'));
        if (signal.aborted || fingerprint(claudeAuth(provider)) !== entry.key) return;
        entry.data = { plan, ...data };
      }
      entry.fetchedAt = this.now(); entry.status = 'ready'; entry.failures = 0;
      delete entry.failure;
    } catch (error) {
      if (signal.aborted) return;
      // A network failure does not clear a previous rejection of the same credentials.
      const rejected = entry.status === 'signin' || error.status === 401 || error.code === 'CLAUDE_AUTH_REQUIRED';
      if (rejected) { entry.data = null; entry.fetchedAt = null; }
      entry.status = rejected ? 'signin' : 'unavailable';
      entry.failure = rejected ? 'authentication' : error.status === 403 ? 'forbidden' : 'connection';
      entry.failures = (entry.failures || 0) + 1;
    } finally {
      if (signal.aborted) entry.attemptedAt = -Infinity;
      delete entry.abort; await client?.close();
    }
  }
  setPaused(paused) { this.paused = paused; if (paused) for (const entry of this.entries.values()) entry.abort?.abort(); }
  close() { this.closed = true; for (const entry of this.entries.values()) entry.abort?.abort(); }
}

// Give the whole list one deadline. A slow account must not hold up the others.
export async function listUsage(state: ProviderState, options: UsageOptions, timeoutMs = 4000) {
  let client: ReturnType<typeof createUpstreamFetch> | undefined;
  const fetchImpl: UpstreamFetch = options.fetchImpl || ((url, init) =>
    (client ??= createUpstreamFetch(options.root)).fetch(url, init));
  const usage = new SubscriptionUsage({ ...options, fetchImpl, limitsOnly: true });
  let timer: ReturnType<typeof setTimeout>;
  try {
    usage.snapshot(state);
    await Promise.race([
      Promise.allSettled([...usage.entries.values()].map(entry => entry.pending)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    return usage.cached(state);
  } finally {
    clearTimeout(timer);
    usage.close();
    await client?.close();
  }
}
