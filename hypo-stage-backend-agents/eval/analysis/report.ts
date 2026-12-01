import fs from 'fs';
import path from 'path';
import { SUGGESTION_KINDS } from '../../src/store/suggestions';
import { isBaseline } from './baselines';
import type { LoadedLines } from './load';
import { breakdownRows, dropRows, Estimates, Unit, usageRows } from './metrics';
import type { Estimate } from './stats';

/** Writes the analysis to CSV and JSON files (read by pgfplots/pgfplotstable in the TCC). */

type Cell = string | number | boolean | null | undefined;

export function toCsv(header: string[], rows: Cell[][]): string {
  const cell = (v: Cell) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'number' ? String(Number.isInteger(v) ? v : Number(v.toFixed(6))) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[header, ...rows].map(r => r.map(cell).join(',')).join('\n')}\n`;
}

const est = (e: Estimate | undefined): Cell[] => [e?.value, e?.lo, e?.hi, e?.n];
const EST = (prefix: string) => [`${prefix}`, `${prefix}_lo`, `${prefix}_hi`, `${prefix}_n`];

export interface AnalysisResult {
  meta: Record<string, unknown>;
  units: Unit[];
  estimates: Estimates;
}

export const OUTPUT_FILES = [
  'summary.json',
  'rq1-linkage.csv',
  'rq1-coach.csv',
  'rq1-planner.csv',
  'rq2-tokens-latency.csv',
  'rq3-consistency.csv',
  'rq3-checks-f1.csv',
  'rq3-drops.csv',
  'comparisons.csv',
  'breakdown.csv',
  'per-fixture.csv',
];

export function writeReport(outDir: string, result: AnalysisResult): void {
  fs.mkdirSync(outDir, { recursive: true });
  const { units, estimates } = result;
  const write = (file: string, content: string) => fs.writeFileSync(path.join(outDir, file), content);
  const m = (model: string, name: string) => estimates.byModel[model]?.[name];
  // Consistency and the checks (RQ3) describe model runs; baselines are left out.
  const realModels = estimates.models.filter(x => !isBaseline(x));

  write('summary.json', `${JSON.stringify({ meta: result.meta, metrics: estimates.byModel, comparisons: estimates.comparisons }, null, 2)}\n`);

  // RQ1, pull requests and issues: one row per model × scope × kind ("all" = every kind).
  const linkage: Cell[][] = [];
  for (const model of estimates.models) {
    for (const scope of ['linkage', 'pr', 'issue']) {
      const scoped = units.filter(u => u.model === model && (scope === 'linkage' ? u.feature === 'pr' || u.feature === 'issue' : u.feature === scope));
      if (scoped.length === 0) continue;
      for (const kind of ['all', ...SUGGESTION_KINDS]) {
        const sum = (k: 'tp' | 'fp' | 'fn' | 'acceptable') =>
          scoped.reduce((s, u) => s + Object.entries(u.kinds ?? {}).reduce((t, [kk, c]) => t + (kind === 'all' || kk === kind ? c[k] : 0), 0), 0);
        if (kind !== 'all' && sum('tp') + sum('fp') + sum('fn') + sum('acceptable') === 0) continue;
        const f1 = m(model, kind === 'all' ? `${scope}.f1` : `${scope}.f1.${kind}`);
        linkage.push([
          model, scope, kind, scoped.length, sum('tp'), sum('fn'), sum('fp'), sum('acceptable'),
          kind === 'all' ? m(model, `${scope}.precision`)?.value : null,
          kind === 'all' ? m(model, `${scope}.recall`)?.value : null,
          ...est(f1),
          ...(kind === 'all'
            ? [
                ...est(m(model, `${scope}.relatedF1`)),
                ...est(m(model, `${scope}.passRate`)),
                m(model, `${scope}.reassessDirectionAccuracy`)?.value,
                m(model, `${scope}.reassessLevelAccuracy`)?.value,
                m(model, `${scope}.progressEffectAccuracy`)?.value,
                scope === 'issue' ? m(model, 'issue.evidenceAccuracy')?.value : null,
                scope === 'issue' ? m(model, 'issue.classificationAccuracy')?.value : null,
              ]
            : []),
        ]);
      }
    }
  }
  write(
    'rq1-linkage.csv',
    toCsv(
      ['model', 'scope', 'kind', 'fixtures', 'tp', 'fn', 'fp', 'acceptable', 'precision', 'recall', ...EST('f1'), ...EST('related_f1'), ...EST('pass_rate'),
        'reassess_direction_acc', 'reassess_level_acc', 'progress_effect_acc', 'evidence_acc', 'classification_acc'],
      linkage,
    ),
  );

  write(
    'rq1-coach.csv',
    toCsv(
      ['model', 'subset', ...EST('accuracy'), ...EST('macro_f1'), ...EST('falsifiable_agreement'), ...EST('pass_rate')],
      estimates.models.flatMap(model => [
        [model, 'all', ...est(m(model, 'coach.accuracy')), ...est(m(model, 'coach.macroF1')), ...est(m(model, 'coach.falsifiableAgreement')), ...est(m(model, 'coach.passRate'))],
        [model, 'without_borderline', ...est(m(model, 'coach.accuracyWithoutBorderline')), ...est(m(model, 'coach.macroF1WithoutBorderline')), null, null, null, null, null, null, null, null],
      ]),
    ),
  );

  write(
    'rq1-planner.csv',
    toCsv(
      ['model', ...EST('jaccard'), ...EST('coverage'), ...EST('warnings_per_plan')],
      estimates.models.map(model => [
        model, ...est(m(model, 'planner.jaccard')), ...est(m(model, 'planner.coverage')), ...est(m(model, 'planner.warningsPerPlan')),
      ]),
    ),
  );

  // RQ2: token usage, latency and failures, with the headline quality of each feature for the scatter plot.
  const quality: Record<string, string> = { pr: 'pr.f1', issue: 'issue.f1', coach: 'coach.macroF1', planner: 'planner.jaccard' };
  write(
    'rq2-tokens-latency.csv',
    toCsv(
      ['model', 'provider', 'feature', 'fixtures', 'runs', 'model_failure_rate', 'input_tokens_per_fixture', 'output_tokens_per_fixture',
        'latency_median_ms', 'latency_p90_ms', 'quality_metric', ...EST('quality')],
      usageRows(units).map(r => [
        r.model, String(result.meta.providers && (result.meta.providers as Record<string, string>)[r.model]), r.feature, r.fixtures, r.runs, r.modelFailureRate,
        r.inputTokensPerFixture, r.outputTokensPerFixture, r.latencyMedianMs, r.latencyP90Ms,
        quality[r.feature], ...est(m(r.model, quality[r.feature])),
      ]),
    ),
  );

  write(
    'rq3-consistency.csv',
    toCsv(
      ['model', 'feature', ...EST('mean_pairwise_jaccard'), ...EST('fleiss_kappa'), 'kappa_on'],
      realModels.flatMap(model => [
        [model, 'linkage', ...est(m(model, 'linkage.consistencyJaccard')), ...est(m(model, 'linkage.fleissKappaPass')), 'pass/fail'],
        [model, 'pr', ...est(m(model, 'pr.consistencyJaccard')), ...est(m(model, 'pr.fleissKappaPass')), 'pass/fail'],
        [model, 'issue', ...est(m(model, 'issue.consistencyJaccard')), ...est(m(model, 'issue.fleissKappaPass')), 'pass/fail'],
        [model, 'coach', ...est(m(model, 'coach.consistencyJaccard')), ...est(m(model, 'coach.fleissKappaClass')), 'classification'],
        [model, 'planner', ...est(m(model, 'planner.consistencyJaccard')), null, null, null, null, null],
      ]),
    ),
  );

  write(
    'rq3-checks-f1.csv',
    toCsv(
      ['model', 'scope', ...EST('f1_with_checks'), ...EST('f1_without_checks'), ...EST('gain_from_checks')],
      realModels.flatMap(model =>
        ['linkage', 'pr', 'issue'].map(scope => [
          model, scope, ...est(m(model, `${scope}.f1`)), ...est(m(model, `${scope}.f1WithoutChecks`)), ...est(m(model, `${scope}.f1GainFromChecks`)),
        ]),
      ),
    ),
  );
  write(
    'rq3-drops.csv',
    toCsv(['model', 'stage', 'kind', 'reason', 'is_check', 'drops', 'false_drops', 'correct_drops'], dropRows(units).map(d => [
      d.model, d.stage, d.kind, d.reason, d.isCheck, d.drops, d.falseDrops, d.drops - d.falseDrops,
    ])),
  );

  write(
    'comparisons.csv',
    toCsv(['a', 'b', 'metric', 'difference', 'lo', 'hi', 'n', 'significant'], estimates.comparisons.map(c => [
      c.a, c.b, c.metric, c.value, c.lo, c.hi, c.n, c.lo !== null && c.hi !== null ? c.lo > 0 || c.hi < 0 : null,
    ])),
  );

  write(
    'breakdown.csv',
    toCsv(['model', 'by', 'group', 'feature', 'fixtures', 'metric', 'value'], breakdownRows(units).map(r => [r.model, r.by, r.group, r.feature, r.fixtures, r.metric, r.value])),
  );

  write(
    'per-fixture.csv',
    toCsv(
      ['model', 'fixture', 'feature', 'corpus', 'patterns', 'cluster', 'reps', 'pass_rate', 'consistency', 'tp', 'fn', 'fp', 'acceptable', 'coach_expected', 'coach_predicted', 'planner_jaccard', 'planner_coverage', 'model_failures'],
      [...units]
        .sort((a, b) => a.model.localeCompare(b.model) || a.fixtureId.localeCompare(b.fixtureId))
        .map(u => {
          const s = (k: 'tp' | 'fn' | 'fp' | 'acceptable') => (u.kinds ? Object.values(u.kinds).reduce((t, c) => t + c[k], 0) : null);
          const predicted = u.predicted ? Object.entries(u.predicted).map(([c, p]) => `${c}:${Number(p.toFixed(2))}`).join(' ') : null;
          return [u.model, u.fixtureId, u.feature, u.corpus, u.patterns.join(' '), u.cluster, u.reps, u.passRate, u.consistency, s('tp'), s('fn'), s('fp'), s('acceptable'),
            u.expectedClass, predicted, u.jaccard, u.coverage, u.modelFailures];
        }),
    ),
  );
}

const fmt = (e: Estimate | undefined, pct = true) => {
  if (!e || e.value === null) return 'n/a';
  const f = (v: number) => (pct ? `${(v * 100).toFixed(1)}` : v.toFixed(3));
  return e.lo === null || e.hi === null ? f(e.value) : `${f(e.value)} [${f(e.lo)}, ${f(e.hi)}]`;
};

/** Short Markdown summary for the terminal. */
export function markdownSummary(result: AnalysisResult, loaded: LoadedLines): string {
  const { estimates } = result;
  const rows: Array<[string, string, boolean]> = [
    ['PR + issue F1', 'linkage.f1', true],
    ['PR + issue pass rate', 'linkage.passRate', true],
    ['Related-hypotheses F1', 'linkage.relatedF1', true],
    ['Reassessment direction acc.', 'linkage.reassessDirectionAccuracy', true],
    ['Plan progress acc.', 'linkage.progressEffectAccuracy', true],
    ['F1 without checks', 'linkage.f1WithoutChecks', true],
    ['Coach accuracy', 'coach.accuracy', true],
    ['Coach macro-F1', 'coach.macroF1', true],
    ['Coach macro-F1, no borderline', 'coach.macroF1WithoutBorderline', true],
    ['Planner Jaccard', 'planner.jaccard', true],
    ['Planner coverage of team types', 'planner.coverage', true],
    ['Consistency (PR + issue)', 'linkage.consistencyJaccard', true],
    ['Fleiss κ pass/fail (PR + issue)', 'linkage.fleissKappaPass', false],
  ];
  const out: string[] = [];
  out.push(`Lines: ${loaded.lines.length} (infra failures excluded: ${loaded.infraFailures}, duplicates replaced: ${loaded.duplicates})`);
  for (const w of loaded.warnings) out.push(`Warning: ${w}`);
  const models = estimates.models.filter(m => !isBaseline(m));
  const baselines = estimates.models.filter(isBaseline);
  out.push('', `| Metric (%; κ as is) | ${models.join(' | ')} |`, `|---|${models.map(() => '---|').join('')}`);
  for (const [label, name, pct] of rows) {
    out.push(`| ${label} | ${models.map(m => fmt(estimates.byModel[m][name], pct)).join(' | ')} |`);
  }
  if (baselines.length > 0) {
    const baselineRows: Array<[string, string]> = [
      ['PR + issue F1', 'linkage.f1'],
      ['PR + issue pass rate', 'linkage.passRate'],
      ['Related-hypotheses F1', 'linkage.relatedF1'],
      ['Coach accuracy', 'coach.accuracy'],
      ['Coach macro-F1', 'coach.macroF1'],
      ['Planner Jaccard', 'planner.jaccard'],
      ['Planner coverage of team types', 'planner.coverage'],
    ];
    out.push('', `| Baseline (%) | ${baselines.join(' | ')} |`, `|---|${baselines.map(() => '---|').join('')}`);
    for (const [label, name] of baselineRows) {
      out.push(`| ${label} | ${baselines.map(m => fmt(estimates.byModel[m][name])).join(' | ')} |`);
    }
  }
  const usage = usageRows(result.units);
  out.push('', '| Model | Feature | Input tokens/fixture | Output tokens/fixture | Median latency (s) | p90 (s) | Model failures |', '|---|---|---|---|---|---|---|');
  for (const r of usage) {
    out.push(
      `| ${r.model} | ${r.feature} | ${Math.round(r.inputTokensPerFixture)} | ${Math.round(r.outputTokensPerFixture)} | ${((r.latencyMedianMs ?? 0) / 1000).toFixed(1)} | ${((r.latencyP90Ms ?? 0) / 1000).toFixed(1)} | ${(r.modelFailureRate * 100).toFixed(1)}% |`,
    );
  }
  return out.join('\n');
}
