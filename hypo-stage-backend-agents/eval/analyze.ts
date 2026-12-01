/**
 * Analysis of evaluation runs: re-grades every result line against the current labels and
 * computes the metrics of the TCC (Section 4.5) with cluster-bootstrap 95% intervals.
 *
 *   yarn eval:analyze eval/results/main.jsonl
 *   yarn eval:analyze eval/results/a.jsonl eval/results/b.jsonl --out eval/analysis/out/main --draws 10000
 *
 * See eval/README.md, "Analysis".
 */
import path from 'path';
import { baselineLines, isBaseline } from './analysis/baselines';
import { loadDataset, loadLines } from './analysis/load';
import { buildUnits, estimate } from './analysis/metrics';
import { markdownSummary, writeReport } from './analysis/report';

export interface AnalyzeOptions {
  files: string[];
  out: string;
  draws: number;
  seed: number;
  includeExamples: boolean;
  models: string[] | null;
  baselines: boolean;
}

const USAGE = `Usage: yarn eval:analyze <results.jsonl> [more.jsonl ...] [options]
  --out DIR              output directory (default: eval/analysis/out/<name of the first file>)
  --draws N              bootstrap draws (default: 10000)
  --seed N               bootstrap seed (default: 20261121)
  --models a,b           only these model keys (default: all in the files)
  --include-examples     also analyze the invented example fixtures
  --no-baselines         leave out the non-LLM baselines (baseline:none, :all, :random, :majority)
Later files replace earlier lines for the same fixture × model × repetition.`;

export function parseAnalyzeArgs(argv: string[]): AnalyzeOptions {
  const options: AnalyzeOptions = {
    files: [],
    out: '',
    draws: 10000,
    seed: 20261121,
    includeExamples: false,
    models: null,
    baselines: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--out':
        options.out = value();
        break;
      case '--draws':
        options.draws = Number(value());
        if (!Number.isInteger(options.draws) || options.draws < 1) throw new Error('--draws must be a positive integer');
        break;
      case '--seed':
        options.seed = Number(value());
        if (!Number.isInteger(options.seed)) throw new Error('--seed must be an integer');
        break;
      case '--models':
        options.models = value().split(',').map(s => s.trim()).filter(Boolean);
        break;
      case '--include-examples':
        options.includeExamples = true;
        break;
      case '--no-baselines':
        options.baselines = false;
        break;
      case '--help':
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n${USAGE}`);
        options.files.push(arg);
    }
  }
  if (options.files.length === 0) throw new Error(`No result files given\n${USAGE}`);
  if (!options.out) {
    options.out = path.join(__dirname, 'analysis', 'out', path.basename(options.files[0]).replace(/\.jsonl$/, ''));
  }
  return options;
}

export function runAnalysis(options: AnalyzeOptions): string {
  const dataset = loadDataset();
  const loaded = loadLines(options.files, dataset, { includeExamples: options.includeExamples, models: options.models });
  if (loaded.lines.length === 0) throw new Error(`No lines to analyze (${loaded.warnings.join('; ') || 'empty input'})`);
  if (loaded.lines.some(l => isBaseline(l.model))) throw new Error('Result files must not contain baseline:* models');
  // Baselines are scored on the same fixtures as the models.
  const baselines = options.baselines
    ? baselineLines(dataset, loaded.lines.map(l => l.fixtureId), { seed: options.seed, commit: loaded.commits.join(',') })
    : null;
  const units = buildUnits([...loaded.lines, ...(baselines?.lines ?? [])], dataset);
  const estimates = estimate(units, { draws: options.draws, seed: options.seed });
  const providers = Object.fromEntries(loaded.lines.map(l => [l.model, `${l.provider}:${l.modelId}`]));
  const meta = {
    inputs: options.files.map(f => path.relative(process.cwd(), path.resolve(f))),
    generatedAt: new Date().toISOString(),
    commits: loaded.commits,
    lines: loaded.lines.length,
    infraFailuresExcluded: loaded.infraFailures,
    duplicatesReplaced: loaded.duplicates,
    unknownFixtures: loaded.unknownFixtures,
    warnings: loaded.warnings,
    draws: options.draws,
    seed: options.seed,
    includeExamples: options.includeExamples,
    providers,
    baselines: baselines?.info ?? null,
    fixturesPerModel: Object.fromEntries(estimates.models.map(m => [m, units.filter(u => u.model === m).length])),
  };
  const result = { meta, units, estimates };
  writeReport(options.out, result);
  return `${markdownSummary(result, loaded)}\n\nWritten to ${path.relative(process.cwd(), options.out) || '.'}`;
}

if (require.main === module) {
  try {
    console.log(runAnalysis(parseAnalyzeArgs(process.argv.slice(2))));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
