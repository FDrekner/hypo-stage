import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PROVIDER_ENV } from '../harness/credentials';
import type { ResultLine } from '../harness/types';
import { EVAL_DIR, exampleFixtures } from './helpers';

/** End to end through the real CLI (`yarn eval`), with the mock or a model that cannot connect. */

jest.setTimeout(120_000);

const MODULE_DIR = path.resolve(EVAL_DIR, '..');

// No provider keys, so nothing can reach a paid API.
const env = { ...process.env };
for (const v of Object.values(PROVIDER_ENV)) {
  delete env[v.apiKey];
  if (v.baseUrl) delete env[v.baseUrl];
}

/** Runs the CLI on the example fixtures only, so the tests do not depend on the real dataset. */
function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['-r', 'sucrase/register', 'eval/run.ts', '--examples-only', ...args], {
    cwd: MODULE_DIR,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
  });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout };
}

const lines = (file: string): ResultLine[] =>
  fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-cli-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('yarn eval', () => {
  const fixtures = exampleFixtures();

  it('writes one complete line per fixture and repetition, then resumes without rerunning', () => {
    const out = path.join(dir, 'mock.jsonl');
    const first = cli(['--models', 'mock', '--reps', '2', '--out', out]);
    expect(first.code).toBe(0);

    const written = lines(out);
    expect(written).toHaveLength(fixtures.length * 2);
    for (const l of written) {
      expect(l).toMatchObject({ model: 'mock', status: 'completed', error: null, example: true, costUsd: 0 });
      expect(l.harnessRun).toEqual(expect.any(String));
      expect(l.check).toEqual(expect.objectContaining({ pass: expect.any(Boolean) }));
      expect(l.inputTokens).toBeGreaterThan(0);
    }
    const combos = new Set(written.map(l => `${l.fixtureId}#${l.rep}`));
    expect(combos.size).toBe(fixtures.length * 2);

    const resumed = cli(['--models', 'mock', '--reps', '2', '--out', out, '--resume']);
    expect(resumed.code).toBe(0);
    expect(lines(out)).toHaveLength(fixtures.length * 2);
    expect(resumed.stderr).toContain(`${fixtures.length * 2} runs already in the output file were skipped`);
  });

  it('refuses to overwrite an existing output file without --resume', () => {
    const out = path.join(dir, 'existing.jsonl');
    fs.writeFileSync(out, 'keep me\n');
    const r = cli(['--models', 'mock', '--out', out]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('pass --resume');
    expect(fs.readFileSync(out, 'utf8')).toBe('keep me\n');
  });

  it('retries a model that cannot be reached, records it as an infrastructure failure, and keeps going', () => {
    const out = path.join(dir, 'failing.jsonl');
    const coach = fixtures.filter(f => f.feature === 'coach');
    // Port 9 (discard) is closed on a normal machine: the connection is refused at once.
    const r = cli(
      ['--models', 'local-qwen', '--features', 'coach', '--out', out, '--max-attempts', '2', '--retry-wait', '0'],
      { OLLAMA_BASE_URL: 'http://127.0.0.1:9/v1' },
    );
    expect(r.code).toBe(0);
    const written = lines(out);
    expect(written).toHaveLength(coach.length);
    for (const l of written) {
      expect(l).toMatchObject({ status: 'failed', failureKind: 'infra', attempts: 2 });
      expect(l.infraErrors).toBeGreaterThanOrEqual(2);
      expect(l.error).toEqual(expect.any(String));
      expect(l.check?.pass).toBe(false);
    }
    expect(r.stderr).toContain('hit an infrastructure error');
  });

  it('records mock runs as single attempts with no failure kind', () => {
    const out = path.join(dir, 'single.jsonl');
    expect(cli(['--models', 'mock', '--features', 'coach', '--out', out]).code).toBe(0);
    for (const l of lines(out)) {
      expect(l).toMatchObject({ attempts: 1, infraErrors: 0, throttledMs: 0, failureKind: null });
    }
  });

  it('--retry-failed reruns infrastructure failures only, keeping the old lines aside', () => {
    const out = path.join(dir, 'repair.jsonl');
    expect(cli(['--models', 'mock', '--features', 'coach', '--out', out]).code).toBe(0);
    const [good, toBreak] = lines(out);
    // An old-style line (no failureKind) that hit the free-tier quota, and a real model failure.
    const quota = { ...toBreak, status: 'failed', error: 'You exceeded your current quota', inputTokens: 0, outputTokens: 0 } as Record<string, unknown>;
    delete quota.failureKind;
    const modelFailure = { ...good, rep: 2, status: 'failed', failureKind: 'model', error: 'No object generated' };
    fs.writeFileSync(out, `${[good, quota, modelFailure].map(l => JSON.stringify(l)).join('\n')}\n`);

    const r = cli(['--models', 'mock', '--features', 'coach', '--reps', '2', '--out', out, '--resume', '--retry-failed']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('1 lines that failed on infrastructure errors moved');

    const after = lines(out);
    const key = (l: ResultLine) => `${l.fixtureId}#${l.rep}`;
    expect(after.find(l => key(l) === key(good))).toEqual(good); // kept, not rerun
    expect(after.find(l => key(l) === key(toBreak))).toMatchObject({ status: 'completed', failureKind: null });
    expect(after.find(l => key(l) === `${good.fixtureId}#2`)).toMatchObject({ status: 'failed', failureKind: 'model' });
    expect(lines(`${out}.failed.jsonl`)).toEqual([quota]);
  });

  it('rejects --retry-failed without --resume', () => {
    expect(cli(['--models', 'mock', '--retry-failed']).stderr).toContain('--retry-failed needs --resume');
  });

  it('stops before any run when a model has no key', () => {
    const out = path.join(dir, 'nokey.jsonl');
    const r = cli(['--models', 'claude-haiku', '--out', out]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('ANTHROPIC_API_KEY');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('rejects unknown models and options', () => {
    expect(cli(['--models', 'nope']).stderr).toContain("Unknown model 'nope'");
    expect(cli(['--bogus']).stderr).toContain("Unknown option '--bogus'");
  });
});
