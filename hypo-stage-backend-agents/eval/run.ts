/**
 * Offline evaluation harness for the HypoStage agents module.
 * Replays dataset fixtures through the real agent code (in-memory database, fake GitHub,
 * real model providers) and writes one JSONL line per fixture × model × repetition.
 *
 *   yarn eval --models mock --reps 2
 *   yarn eval --features pr,issue --models claude-sonnet,gpt --reps 5 --out eval/results/main.jsonl --resume
 *
 * See eval/README.md.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { createTestDatabase } from '../src/__testUtils__/fixtures';
import { checkResult } from './harness/check';
import { quietLogger, runAdapter } from './harness/features';
import { KeyMap } from './harness/ids';
import { describeSources, loadProviders, Providers } from './harness/credentials';
import { checkCredentials, createRegistry, evalConfig, loadModels } from './harness/models';
import { Attempt, lineFailedOnInfra, runWithRetries } from './harness/retry';
import { Corpus, EvalModel, Feature, FEATURES, Fixture, ResultLine } from './harness/types';
import { newTracker, RateLimiter } from './harness/watch';

const EVAL_DIR = __dirname;
const DATASET_DIR = path.join(EVAL_DIR, 'dataset');
const DEFAULT_REPOSITORY = 'eval/standalone';

interface Options {
  features: Feature[];
  models: string[];
  reps: number;
  filter: string | null;
  out: string;
  resume: boolean;
  examples: 'include' | 'exclude' | 'only';
  verbose: boolean;
  configs: string[];
  maxAttempts: number;
  retryWaitSeconds: number;
  retryFailed: boolean;
}

const USAGE = `Usage: yarn eval [options]
  --features pr,issue,coach,planner   features to run (default: all)
  --models mock,claude-sonnet         model keys from eval/models.json (default: mock)
  --reps N                            repetitions per fixture and model (default: 1)
  --filter TEXT                       only fixtures whose id contains TEXT
  --out FILE                          JSONL output (default: eval/results/<timestamp>.jsonl)
  --resume                            skip fixture × model × rep already in --out
  --no-examples | --examples-only     exclude, or run only, fixtures marked "example": true
  --verbose                           print the agents' log lines
  --config FILE                       read provider keys from an app-config file (repeatable;
                                      later files override earlier ones; env vars are the fallback)
  --max-attempts N                    attempts per run when it fails on rate limits, overload or
                                      connection errors (default: 3); model failures are never retried
  --retry-wait SECONDS                base wait between those attempts (default: 30; × attempt number,
                                      or the provider's Retry-After)
  --retry-failed                      with --resume: rerun lines that failed on infrastructure errors
                                      (moved to <out>.failed.jsonl first)`;

function parseArgs(argv: string[]): Options {
  const options: Options = {
    features: [...FEATURES],
    models: ['mock'],
    reps: 1,
    filter: null,
    out: path.join(EVAL_DIR, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`),
    resume: false,
    examples: 'include',
    verbose: false,
    configs: [],
    maxAttempts: 3,
    retryWaitSeconds: 30,
    retryFailed: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--features':
        options.features = value().split(',').map(f => f.trim()) as Feature[];
        for (const f of options.features) {
          if (!FEATURES.includes(f)) throw new Error(`Unknown feature '${f}'`);
        }
        break;
      case '--models':
        options.models = value().split(',').map(m => m.trim()).filter(Boolean);
        break;
      case '--reps':
        options.reps = Number(value());
        if (!Number.isInteger(options.reps) || options.reps < 1) throw new Error('--reps must be a positive integer');
        break;
      case '--filter':
        options.filter = value();
        break;
      case '--out':
        options.out = path.resolve(value());
        break;
      case '--resume':
        options.resume = true;
        break;
      case '--no-examples':
        options.examples = 'exclude';
        break;
      case '--examples-only':
        options.examples = 'only';
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--config':
        options.configs.push(value());
        break;
      case '--max-attempts':
        options.maxAttempts = Number(value());
        if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
          throw new Error('--max-attempts must be a positive integer');
        }
        break;
      case '--retry-wait':
        options.retryWaitSeconds = Number(value());
        if (!(options.retryWaitSeconds >= 0)) throw new Error('--retry-wait must be a non-negative number');
        break;
      case '--retry-failed':
        options.retryFailed = true;
        break;
      case '--help':
      case '-h':
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown option '${arg}'\n${USAGE}`);
    }
  }
  if (options.retryFailed && !options.resume) throw new Error('--retry-failed needs --resume');
  return options;
}

function readJsonDir<T>(dir: string): Array<{ file: string; data: T }> {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => {
      const file = path.join(dir, f);
      try {
        return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) as T };
      } catch (e) {
        throw new Error(`Invalid JSON in ${file}: ${(e as Error).message}`);
      }
    });
}

function loadDataset(options: Options): { corpora: Map<string, Corpus>; fixtures: Fixture[] } {
  const corpora = new Map<string, Corpus>();
  for (const { file, data } of readJsonDir<Corpus>(path.join(DATASET_DIR, 'corpora'))) {
    if (corpora.has(data.id)) throw new Error(`Duplicate corpus id '${data.id}' (${file})`);
    corpora.set(data.id, data);
  }
  const fixtures: Fixture[] = [];
  const ids = new Set<string>();
  for (const feature of options.features) {
    for (const { file, data } of readJsonDir<Fixture>(path.join(DATASET_DIR, feature))) {
      if (data.feature !== feature) throw new Error(`${file}: feature '${data.feature}' but stored under ${feature}/`);
      if (ids.has(data.id)) throw new Error(`Duplicate fixture id '${data.id}' (${file})`);
      if (data.corpus && !corpora.has(data.corpus)) throw new Error(`${file}: unknown corpus '${data.corpus}'`);
      if (feature !== 'coach' && !data.corpus) throw new Error(`${file}: ${feature} fixtures need a corpus`);
      ids.add(data.id);
      if (options.filter && !data.id.includes(options.filter)) continue;
      if (options.examples === 'exclude' && data.example) continue;
      if (options.examples === 'only' && !data.example) continue;
      fixtures.push(data);
    }
  }
  return { corpora, fixtures };
}

function gitCommit(): string | null {
  try {
    const sha = execSync('git rev-parse HEAD', { cwd: EVAL_DIR, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    const dirty = execSync('git status --porcelain', { cwd: EVAL_DIR, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return null;
  }
}

function readLines(file: string): ResultLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as ResultLine);
}

/**
 * Moves the lines that failed on infrastructure errors to `<out>.failed.jsonl` (appended, so
 * nothing is lost) and rewrites `out` without them, so `--resume` reruns those combinations.
 */
function moveInfraFailures(out: string): number {
  if (!fs.existsSync(out)) return 0;
  const raw = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean);
  const keep: string[] = [];
  const moved: string[] = [];
  for (const text of raw) (lineFailedOnInfra(JSON.parse(text)) ? moved : keep).push(text);
  if (moved.length === 0) return 0;
  fs.appendFileSync(`${out}.failed.jsonl`, `${moved.join('\n')}\n`);
  const tmp = `${out}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, keep.length > 0 ? `${keep.join('\n')}\n` : '');
  fs.renameSync(tmp, out);
  return moved.length;
}

const tripleKey = (feature: string, fixtureId: string, model: string, rep: number) =>
  `${feature}|${fixtureId}|${model}|${rep}`;

function cost(model: EvalModel, inputTokens: number, outputTokens: number): number | null {
  const p = model.price;
  if (model.mock) return 0;
  if (!p || typeof p.inputPerMTok !== 'number' || typeof p.outputPerMTok !== 'number') return null;
  return (inputTokens * p.inputPerMTok + outputTokens * p.outputPerMTok) / 1_000_000;
}

interface RunContext {
  meta: { harnessRun: string; commit: string | null };
  verbose: boolean;
  providers: Providers;
  limiter?: RateLimiter;
}

/** One attempt: fresh database, fresh tracker, the feature called once. */
async function runAttempt(
  fixture: Fixture,
  corpus: Corpus | null,
  model: EvalModel,
  rep: number,
  ctx: RunContext,
): Promise<Attempt<ResultLine>> {
  const knex = await createTestDatabase();
  const keys = new KeyMap(corpus?.id ?? 'standalone');
  const config = evalConfig(model, corpus?.repository ?? DEFAULT_REPOSITORY, ctx.providers);
  const tracker = newTracker();
  const logs: string[] = [];
  const started = Date.now();
  try {
    const result = await runAdapter(
      {
        knex,
        config,
        models: createRegistry(model, config, tracker, ctx.limiter),
        keys,
        corpus,
        logger: quietLogger(logs, ctx.verbose),
      },
      fixture,
    ).catch(e => ({
      status: 'failed' as const,
      error: e instanceof Error ? e.message : String(e),
      output: null,
      dropped: [],
      proposals: [],
      trace: null,
      inputTokens: 0,
      outputTokens: 0,
    }));
    const error = result.error ?? (logs.length > 0 && result.status === 'failed' ? logs.join('\n') : null);
    const line: ResultLine = {
      ...ctx.meta,
      timestamp: new Date().toISOString(),
      feature: fixture.feature,
      fixtureId: fixture.id,
      corpus: corpus?.id ?? null,
      example: Boolean(fixture.example),
      model: model.key,
      provider: model.provider,
      modelId: model.modelId,
      rep,
      status: result.status,
      error,
      failureKind: null,
      attempts: 1,
      infraErrors: tracker.infraErrors,
      throttledMs: tracker.throttledMs,
      // Pacing waits are not the model's latency.
      durationMs: Date.now() - started - tracker.throttledMs,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUsd: cost(model, result.inputTokens, result.outputTokens),
      output: result.output,
      proposals: result.proposals,
      dropped: result.dropped,
      trace: result.trace,
      expected: fixture.expected,
      check: checkResult(fixture, corpus, result),
    };
    return { status: line.status, error, line, tracker };
  } finally {
    await knex.destroy();
  }
}

/** One fixture × model × repetition, with infrastructure failures retried. */
async function runOne(
  fixture: Fixture,
  corpus: Corpus | null,
  model: EvalModel,
  rep: number,
  ctx: RunContext,
  options: Pick<Options, 'maxAttempts' | 'retryWaitSeconds'>,
): Promise<ResultLine> {
  const { last, attempts, infraErrors, failureKind } = await runWithRetries(
    () => runAttempt(fixture, corpus, model, rep, ctx),
    {
      maxAttempts: options.maxAttempts,
      waitMs: options.retryWaitSeconds * 1000,
      onRetry: (n, waitMs, reason) =>
        console.error(
          `  ${model.key} ${fixture.id} rep ${rep}: attempt ${n} hit an infrastructure error ` +
            `(${reason.split('\n')[0].slice(0, 120)}); retrying in ${Math.round(waitMs / 1000)} s`,
        ),
    },
  );
  return { ...last.line, attempts, infraErrors, failureKind };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function printSummary(lines: ResultLine[]): void {
  const groups = new Map<string, ResultLine[]>();
  for (const l of lines) {
    const k = `${l.model}\t${l.feature}`;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const rows = [...groups.entries()].sort().map(([k, ls]) => {
    const [model, feature] = k.split('\t');
    const completed = ls.filter(l => l.status !== 'failed');
    const passed = ls.filter(l => l.check?.pass).length;
    const costs = ls.map(l => l.costUsd);
    return {
      model,
      feature,
      runs: ls.length,
      failed: ls.length - completed.length,
      pass: `${passed}/${ls.length} (${Math.round((100 * passed) / ls.length)}%)`,
      'median ms': Math.round(median(completed.map(l => l.durationMs))),
      'mean in tok': Math.round(completed.reduce((a, l) => a + l.inputTokens, 0) / (completed.length || 1)),
      'mean out tok': Math.round(completed.reduce((a, l) => a + l.outputTokens, 0) / (completed.length || 1)),
      'infra retried': ls.filter(l => (l.attempts ?? 1) > 1).length,
      'cost USD': costs.some(c => c === null) ? 'no price' : costs.reduce((a, c) => a! + c!, 0)!.toFixed(4),
    };
  });
  console.table(rows);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const allModels = loadModels(path.join(EVAL_DIR, 'models.json'));
  const models = options.models.map(key => {
    const m = allModels.find(x => x.key === key);
    if (!m) throw new Error(`Unknown model '${key}'. Known: ${allModels.map(x => x.key).join(', ')}`);
    return m;
  });
  const { providers, sources } = await loadProviders(options.configs);
  console.error(describeSources(sources));
  const problems = models.map(m => checkCredentials(m, providers)).filter((p): p is string => p !== null);
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const { corpora, fixtures } = loadDataset(options);
  if (fixtures.length === 0) throw new Error('No fixtures selected');

  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  if (!options.resume && fs.existsSync(options.out)) {
    throw new Error(`${options.out} exists; pass --resume to continue it or choose another --out`);
  }
  if (options.retryFailed) {
    const moved = moveInfraFailures(options.out);
    if (moved > 0) console.error(`${moved} lines that failed on infrastructure errors moved to ${options.out}.failed.jsonl`);
  }
  const done = new Set(
    readLines(options.out).map(l => tripleKey(l.feature, l.fixtureId, l.model, l.rep)),
  );
  const meta = { harnessRun: crypto.randomUUID(), commit: gitCommit() };
  const limiters = new Map(
    models.filter(m => m.requestsPerMinute).map(m => [m.key, new RateLimiter(m.requestsPerMinute!)] as const),
  );
  if (limiters.size > 0) {
    console.error(`pacing: ${[...limiters].map(([k, l]) => `${k} ${l.requestsPerMinute} rpm`).join(', ')}`);
  }

  const total = fixtures.length * models.length * options.reps;
  console.error(
    `${fixtures.length} fixtures × ${models.length} models × ${options.reps} reps = ${total} runs → ${options.out}`,
  );
  if (meta.commit?.endsWith('+dirty')) console.error('warning: working tree has uncommitted changes');

  let n = 0;
  let skipped = 0;
  for (const model of models) {
    for (const fixture of fixtures) {
      const corpus = fixture.corpus ? corpora.get(fixture.corpus)! : null;
      for (let rep = 1; rep <= options.reps; rep++) {
        n++;
        if (done.has(tripleKey(fixture.feature, fixture.id, model.key, rep))) {
          skipped++;
          continue;
        }
        const line = await runOne(
          fixture,
          corpus,
          model,
          rep,
          { meta, verbose: options.verbose, providers, limiter: limiters.get(model.key) },
          options,
        );
        fs.appendFileSync(options.out, `${JSON.stringify(line)}\n`);
        let mark = line.check?.pass ? 'pass' : 'miss';
        if (line.status === 'failed') mark = 'FAIL';
        if (line.failureKind === 'infra') mark = 'FAIL (infra)';
        const error = line.error ? ` ${line.error.split('\n')[0]}` : '';
        const attempts = line.attempts > 1 ? `, ${line.attempts} attempts` : '';
        console.error(
          `[${n}/${total}] ${model.key} ${fixture.feature} ${fixture.id} rep ${rep}: ${mark} ` +
            `(${line.durationMs} ms, ${line.inputTokens}+${line.outputTokens} tok${attempts})${error}`,
        );
      }
    }
  }
  if (skipped > 0) console.error(`${skipped} runs already in the output file were skipped`);

  const selected = new Set(models.map(m => m.key));
  const ids = new Set(fixtures.map(f => f.id));
  printSummary(readLines(options.out).filter(l => selected.has(l.model) && ids.has(l.fixtureId)));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
