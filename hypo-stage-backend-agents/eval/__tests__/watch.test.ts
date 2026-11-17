import { generateText } from 'ai';
import { scriptedModel } from '../../src/__testUtils__/fixtures';
import { isInfraError, newTracker, RateLimiter, watchModel } from '../harness/watch';
import { apiError } from './helpers';

describe('isInfraError', () => {
  it.each([
    ['429 rate limit', apiError(429), true],
    ['503 unavailable', apiError(503), true],
    ['500 server error', apiError(500), true],
    ['408 timeout', apiError(408), true],
    ['400 bad request', apiError(400), false],
    ['401 bad key', apiError(401), false],
    ['404 unknown model', apiError(404), false],
    ['network error without status', apiError(undefined, { isRetryable: true }), true],
    ['fetch failed', new TypeError('fetch failed'), true],
    ['ECONNREFUSED in the cause', Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }), true],
    ['plain error from the model output', new Error('No object generated: response did not match schema'), false],
    ['non-error value', 'boom', false],
  ])('%s', (_name, error, expected) => {
    expect(isInfraError(error)).toBe(expected);
  });
});

/** Scripted model that throws the given errors on its first calls, then answers. */
function flakyModel(errors: unknown[]) {
  let call = 0;
  return scriptedModel(() => {
    const error = errors[call++];
    if (error) throw error;
    return { ok: true };
  });
}

const generate = (model: Parameters<typeof generateText>[0]['model'], maxRetries = 0) =>
  generateText({ model, prompt: 'hi', maxRetries });

describe('watchModel', () => {
  it('counts an infrastructure error, records it, and rethrows it', async () => {
    const tracker = newTracker();
    const model = watchModel(flakyModel([apiError(429, { retryAfter: '7' })]), tracker);
    await expect(generate(model)).rejects.toThrow(/429/);
    expect(tracker).toMatchObject({
      calls: 1,
      infraErrors: 1,
      lastCall: 'infra',
      lastInfraError: { statusCode: 429, retryAfterSeconds: 7 },
    });
  });

  it('sees the SDK retries: a 429 retried away still counts', async () => {
    const tracker = newTracker();
    const model = watchModel(flakyModel([apiError(429)]), tracker);
    await expect(generate(model, 2)).resolves.toBeDefined();
    expect(tracker).toMatchObject({ calls: 2, infraErrors: 1, lastCall: 'ok' });
  });

  it('marks other failures as the model', async () => {
    const tracker = newTracker();
    const model = watchModel(flakyModel([new Error('bad output')]), tracker);
    await expect(generate(model)).rejects.toThrow('bad output');
    expect(tracker).toMatchObject({ calls: 1, infraErrors: 0, lastCall: 'model', lastInfraError: null });
  });

  it('paces calls through the limiter and counts the wait', async () => {
    let now = 0;
    const waits: number[] = [];
    const limiter = new RateLimiter(600, {
      now: () => now,
      sleep: async ms => {
        waits.push(ms);
        now += ms;
      },
    });
    const tracker = newTracker();
    const model = watchModel(flakyModel([]), tracker, limiter);
    for (let i = 0; i < 3; i++) await generate(model);
    expect(waits).toEqual([100, 100]); // 600 rpm = one start every 100 ms; the first call does not wait
    expect(tracker.throttledMs).toBe(200);
  });
});

describe('RateLimiter', () => {
  it('spaces concurrent acquires and does not wait once the interval has passed', async () => {
    let now = 1_000;
    const limiter = new RateLimiter(60, { now: () => now, sleep: async () => undefined });
    const waits = await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    expect(waits).toEqual([0, 1000, 2000]);
    now += 10_000;
    expect(await limiter.acquire()).toBe(0);
  });

  it('rejects a non-positive rate', () => {
    expect(() => new RateLimiter(0)).toThrow(/positive/);
  });
});
