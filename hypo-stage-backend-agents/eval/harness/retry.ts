import type { CallTracker } from './watch';

export type FailureKind = 'infra' | 'model';

export interface Attempt<L> {
  status: 'completed' | 'skipped' | 'failed';
  error: string | null;
  line: L;
  tracker: CallTracker;
}

export interface RetryOptions {
  maxAttempts: number;
  /** Base wait; attempt n waits n × waitMs unless the provider sent Retry-After. */
  waitMs: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, waitMs: number, reason: string) => void;
}

const DEFAULT_MAX_WAIT_MS = 120_000;

/**
 * A failed attempt is an infrastructure failure when the error that ended the run is the last
 * infrastructure error the model calls hit (rate limit, overload, connection), or when the very
 * last call failed that way. Anything else (wrong or malformed output) is the model's failure.
 */
export function failureKind(attempt: Pick<Attempt<unknown>, 'status' | 'error' | 'tracker'>): FailureKind | null {
  if (attempt.status !== 'failed') return null;
  const { tracker, error } = attempt;
  if (tracker.lastCall === 'infra') return 'infra';
  if (tracker.lastInfraError && error?.includes(tracker.lastInfraError.message)) return 'infra';
  return 'model';
}

export function waitFor(attempt: number, tracker: CallTracker, options: RetryOptions): number {
  const max = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const retryAfter = tracker.lastInfraError?.retryAfterSeconds;
  const ms = retryAfter !== null && retryAfter !== undefined ? retryAfter * 1000 : options.waitMs * attempt;
  return Math.min(ms, max);
}

/**
 * Runs one fixture × model × repetition, retrying only infrastructure failures. Every attempt
 * is a fresh run (fresh database, fresh tracker), so a retry cannot see a previous attempt.
 */
export async function runWithRetries<L>(
  attempt: (n: number) => Promise<Attempt<L>>,
  options: RetryOptions,
): Promise<{ last: Attempt<L>; attempts: number; infraErrors: number; failureKind: FailureKind | null }> {
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let infraErrors = 0;
  for (let n = 1; ; n++) {
    const current = await attempt(n);
    infraErrors += current.tracker.infraErrors;
    const kind = failureKind(current);
    if (kind !== 'infra' || n >= options.maxAttempts) {
      return { last: current, attempts: n, infraErrors, failureKind: kind };
    }
    const wait = waitFor(n, current.tracker, options);
    options.onRetry?.(n, wait, current.tracker.lastInfraError?.message ?? current.error ?? 'infrastructure error');
    await sleep(wait);
  }
}

const LEGACY_INFRA_ERROR = /quota|rate.?limit|\b429\b|\b503\b|overloaded|ECONNREFUSED|fetch failed/i;

/**
 * Whether a stored result line failed on infrastructure, so `--retry-failed` may rerun it.
 * Lines written before `failureKind` existed are recognized by their error text and zero tokens.
 */
export function lineFailedOnInfra(line: {
  status?: string;
  failureKind?: FailureKind | null;
  error?: string | null;
  inputTokens?: number;
}): boolean {
  if (line.failureKind !== undefined) return line.failureKind === 'infra';
  return line.status === 'failed' && !line.inputTokens && LEGACY_INFRA_ERROR.test(line.error ?? '');
}
