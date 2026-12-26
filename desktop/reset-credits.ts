import type { spawn } from 'node:child_process';
import type { AccountProvider } from '../src/store.js';
import type { CodexExecutable } from '../src/codex-binary.js';
import { isolatedCodexSession } from '../src/codex-session.js';

export function normalizeResetCredits(result) {
  const data = result?.rateLimitResetCredits;
  const seconds = value => Number.isSafeInteger(value) && value > 0 ? value * 1000 : null;
  const credits = Array.isArray(data?.credits) ? data.credits.filter(card => typeof card?.id === 'string' && card.id.trim()).map(card => ({
    id: card.id, resetType: card.resetType, status: card.status,
    title: typeof card.title === 'string' ? card.title.slice(0, 200) : null,
    description: typeof card.description === 'string' ? card.description.slice(0, 1000) : null,
    grantedAt: seconds(card.grantedAt), expiresAt: seconds(card.expiresAt), expiryKnown: card.expiresAt === null || seconds(card.expiresAt) !== null,
  })).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity)) : null;
  return { availableCount: Number.isSafeInteger(data?.availableCount) && data.availableCount >= 0 ? data.availableCount : null, credits };
}

// These official account methods never create a conversation. Use an isolated
// credential store so selecting a card cannot change the native Codex sign-in.
interface ResetOptions {
  binary: CodexExecutable; provider: AccountProvider; creditId?: string; idempotencyKey?: string; spawnImpl?: typeof spawn; timeoutMs?: number;
}
export function codexResetCredits(options: ResetOptions & { creditId?: undefined }): Promise<ReturnType<typeof normalizeResetCredits>>;
export function codexResetCredits(options: ResetOptions & { creditId: string }): Promise<{ outcome: string }>;
export async function codexResetCredits({ binary, provider, creditId, idempotencyKey, spawnImpl, timeoutMs = 20000 }: ResetOptions) {
  if (provider?.type !== 'account') throw new Error('Choose a subscription account.');
  const consume = creditId !== undefined;
  if (consume && (typeof creditId !== 'string' || !creditId.trim() || creditId.length > 512 ||
      typeof idempotencyKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)))
    throw new Error('Choose a reset card and retry.');
  const failure = () => new Error(consume ? 'Could not confirm the reset result. Retry the same card to avoid another redemption.' : 'Unable to read reset cards. Check the subscription and connection, then retry.');
  const result = await isolatedCodexSession({ clientName: 'fluid_resets', binary, provider, spawnImpl, timeoutMs },
    call => call<{ outcome?: string }>(consume ? 'account/rateLimitResetCredit/consume' : 'account/rateLimits/read',
      consume ? { creditId, idempotencyKey } : {})).catch(() => { throw failure(); });
  if (!consume) return normalizeResetCredits(result);
  if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(result?.outcome)) throw failure();
  return { outcome: result.outcome };
}
