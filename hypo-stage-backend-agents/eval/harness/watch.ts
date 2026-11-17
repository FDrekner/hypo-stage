import { APICallError, type LanguageModelV3 } from '@ai-sdk/provider';
import { wrapLanguageModel, type LanguageModel } from 'ai';

/**
 * What happened to the model calls of one run attempt. The middleware sees every call the
 * SDK makes, including its own internal retries, so rate limits that were retried away inside
 * `src/` are counted too.
 */
export interface CallTracker {
  calls: number;
  infraErrors: number;
  throttledMs: number;
  lastCall: 'ok' | 'infra' | 'model' | null;
  lastInfraError: { statusCode: number | null; message: string; retryAfterSeconds: number | null } | null;
}

export function newTracker(): CallTracker {
  return { calls: 0, infraErrors: 0, throttledMs: 0, lastCall: null, lastInfraError: null };
}

const INFRA_STATUS = new Set([408, 409, 429]);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET']);

/**
 * True when the call failed because of the provider or the network (rate limit, overload,
 * outage, connection), not because of what the model produced. Only these are retried:
 * retrying model failures would bias the results.
 */
export function isInfraError(error: unknown): boolean {
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === undefined) return error.isRetryable;
    return INFRA_STATUS.has(status) || status >= 500;
  }
  let e: unknown = error;
  for (let depth = 0; e && depth < 5; depth++) {
    const err = e as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof err.code === 'string' && NETWORK_CODES.has(err.code)) return true;
    if (typeof err.message === 'string' && /^fetch failed$/i.test(err.message)) return true;
    e = err.cause;
  }
  return false;
}

function retryAfterSeconds(error: unknown): number | null {
  if (!APICallError.isInstance(error)) return null;
  const header = error.responseHeaders?.['retry-after'];
  const seconds = header ? Number(header) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** Spaces call starts at least `60000 / requestsPerMinute` ms apart, across all runs of a model. */
export class RateLimiter {
  private next = 0;
  private readonly intervalMs: number;

  constructor(
    readonly requestsPerMinute: number,
    private readonly clock: { now: () => number; sleep: (ms: number) => Promise<void> } = {
      now: () => Date.now(),
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    },
  ) {
    if (!(requestsPerMinute > 0)) throw new Error(`requestsPerMinute must be positive, got ${requestsPerMinute}`);
    this.intervalMs = 60_000 / requestsPerMinute;
  }

  /** Waits for the next slot; returns the time waited. */
  async acquire(): Promise<number> {
    const now = this.clock.now();
    const start = Math.max(now, this.next);
    this.next = start + this.intervalMs;
    const wait = start - now;
    if (wait > 0) await this.clock.sleep(wait);
    return wait;
  }
}

/** Wraps a model so every call is paced (when a limiter is given) and recorded in the tracker. */
export function watchModel(model: LanguageModel, tracker: CallTracker, limiter?: RateLimiter): LanguageModel {
  if (typeof model === 'string' || model.specificationVersion !== 'v3') {
    throw new Error('watchModel: expected a LanguageModelV3 instance');
  }
  return wrapLanguageModel({
    model: model as LanguageModelV3,
    middleware: {
      specificationVersion: 'v3',
      wrapGenerate: async ({ doGenerate }) => {
        if (limiter) tracker.throttledMs += await limiter.acquire();
        tracker.calls++;
        try {
          const result = await doGenerate();
          tracker.lastCall = 'ok';
          return result;
        } catch (error) {
          if (isInfraError(error)) {
            tracker.infraErrors++;
            tracker.lastCall = 'infra';
            tracker.lastInfraError = {
              statusCode: APICallError.isInstance(error) ? error.statusCode ?? null : null,
              message: error instanceof Error ? error.message : String(error),
              retryAfterSeconds: retryAfterSeconds(error),
            };
          } else {
            tracker.lastCall = 'model';
          }
          throw error;
        }
      },
    },
  });
}
