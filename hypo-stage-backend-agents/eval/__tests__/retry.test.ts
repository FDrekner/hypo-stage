import { Attempt, failureKind, lineFailedOnInfra, runWithRetries, waitFor } from '../harness/retry';
import { CallTracker, newTracker } from '../harness/watch';

type Outcome = 'ok' | 'infra' | 'model';

function attempt(outcome: Outcome, retryAfterSeconds: number | null = null): Attempt<Outcome> {
  const tracker: CallTracker = { ...newTracker(), calls: 1 };
  if (outcome === 'infra') {
    tracker.infraErrors = 1;
    tracker.lastCall = 'infra';
    tracker.lastInfraError = { statusCode: 429, message: 'quota exceeded', retryAfterSeconds };
  } else {
    tracker.lastCall = outcome === 'ok' ? 'ok' : 'model';
  }
  return {
    status: outcome === 'ok' ? 'completed' : 'failed',
    error: { ok: null, infra: 'quota exceeded', model: 'No object generated' }[outcome],
    line: outcome,
    tracker,
  };
}

function script(...outcomes: Array<Outcome | Attempt<Outcome>>) {
  const sleeps: number[] = [];
  let i = 0;
  const run = () =>
    runWithRetries(
      async () => {
        const o = outcomes[Math.min(i++, outcomes.length - 1)];
        return typeof o === 'string' ? attempt(o) : o;
      },
      { maxAttempts: 3, waitMs: 1000, maxWaitMs: 5000, sleep: async ms => void sleeps.push(ms) },
    );
  return { run, sleeps, calls: () => i };
}

describe('runWithRetries', () => {
  it('retries infrastructure failures until the run completes', async () => {
    const s = script('infra', 'infra', 'ok');
    const r = await s.run();
    expect(r).toMatchObject({ attempts: 3, infraErrors: 2, failureKind: null });
    expect(r.last.status).toBe('completed');
    expect(s.sleeps).toEqual([1000, 2000]); // linear backoff
  });

  it('gives up after maxAttempts and reports an infrastructure failure', async () => {
    const s = script('infra');
    const r = await s.run();
    expect(r).toMatchObject({ attempts: 3, infraErrors: 3, failureKind: 'infra' });
    expect(s.calls()).toBe(3);
  });

  it('never retries a model failure', async () => {
    const s = script('model', 'ok');
    const r = await s.run();
    expect(r).toMatchObject({ attempts: 1, failureKind: 'model' });
    expect(s.calls()).toBe(1);
    expect(s.sleeps).toEqual([]);
  });

  it('does not retry a completed run', async () => {
    expect(await script('ok').run()).toMatchObject({ attempts: 1, infraErrors: 0, failureKind: null });
  });
});

describe('waitFor', () => {
  const options = { maxAttempts: 3, waitMs: 1000, maxWaitMs: 5000 };

  it("uses the provider's Retry-After when given", () => {
    expect(waitFor(1, attempt('infra', 3).tracker, options)).toBe(3000);
    expect(waitFor(1, attempt('infra', 0).tracker, options)).toBe(0);
  });

  it('caps the wait', () => {
    expect(waitFor(9, attempt('infra').tracker, options)).toBe(5000);
    expect(waitFor(1, attempt('infra', 600).tracker, options)).toBe(5000);
  });
});

describe('failureKind', () => {
  it('blames the infrastructure when the run ended on an infrastructure error', () => {
    expect(failureKind(attempt('infra'))).toBe('infra');
  });

  it('blames the infrastructure when the error that ended the run is the last infrastructure error', () => {
    // E.g. one of several concurrent assessment calls hit the limit while another succeeded last.
    const a = attempt('infra');
    a.tracker.lastCall = 'ok';
    a.error = 'Failed after 3 attempts. Last error: quota exceeded';
    expect(failureKind(a)).toBe('infra');
  });

  it('blames the model when a rate limit was retried away but the output was bad', () => {
    const a = attempt('model');
    a.tracker.infraErrors = 1;
    a.tracker.lastInfraError = { statusCode: 429, message: 'quota exceeded', retryAfterSeconds: null };
    expect(failureKind(a)).toBe('model');
  });

  it('is null for runs that did not fail', () => {
    expect(failureKind(attempt('ok'))).toBeNull();
  });
});

describe('lineFailedOnInfra', () => {
  it('trusts failureKind when present', () => {
    expect(lineFailedOnInfra({ status: 'failed', failureKind: 'infra' })).toBe(true);
    expect(lineFailedOnInfra({ status: 'failed', failureKind: 'model', error: 'quota', inputTokens: 0 })).toBe(false);
    expect(lineFailedOnInfra({ status: 'completed', failureKind: null })).toBe(false);
  });

  it('recognizes old lines by their error text and zero tokens', () => {
    const quota = 'You exceeded your current quota, please check your plan and billing details.';
    expect(lineFailedOnInfra({ status: 'failed', error: quota, inputTokens: 0 })).toBe(true);
    expect(lineFailedOnInfra({ status: 'failed', error: 'connect ECONNREFUSED 127.0.0.1:9', inputTokens: 0 })).toBe(true);
    expect(lineFailedOnInfra({ status: 'failed', error: quota, inputTokens: 120 })).toBe(false);
    expect(lineFailedOnInfra({ status: 'failed', error: 'No object generated', inputTokens: 0 })).toBe(false);
    expect(lineFailedOnInfra({ status: 'completed', error: null, inputTokens: 0 })).toBe(false);
  });
});
