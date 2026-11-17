import { SUGGESTION_KINDS } from '../../src/store/suggestions';
import type { Corpus, Feature, LinkageExpected, ResultLine } from '../harness/types';
import { isBaseline } from './baselines';
import { analyzeDrops, DropRecord, rebuildWithoutChecks } from './checks';
import { CoachGrade, gradeLine, gradeSuggestions, LinkageGrade, PlannerGrade } from './grade';
import type { Dataset } from './load';
import {
  bootstrap,
  clusterDraws,
  Estimate,
  fleissKappa,
  hashString,
  mean,
  meanPairwiseJaccard,
  pairedBootstrap,
  percentile,
  prf,
} from './stats';

/**
 * Turns graded runs into the metrics of Section 4.5. The unit of analysis is one fixture × model:
 * its repetitions are averaged first, and fixtures about the same hypothesis form a cluster for
 * the bootstrap.
 */

type Counts = { tp: number; fn: number; fp: number; acceptable: number };
type Ratio = { correct: number; total: number };
const RATIOS = ['reassessDirection', 'reassessLevel', 'progressEffect', 'evidence', 'classification'] as const;
type RatioName = (typeof RATIOS)[number];

/** One fixture × model, with its repetitions averaged. */
export interface Unit {
  model: string;
  fixtureId: string;
  feature: Feature;
  corpus: string | null;
  patterns: string[];
  cluster: string;
  reps: number;
  passRate: number;
  passRatings: string[];
  /** Mean pairwise Jaccard of the outputs across repetitions (null with one repetition). */
  consistency: number | null;
  // pull requests and issues
  kinds?: Record<string, Counts>;
  kindsNoChecks?: Record<string, Counts>;
  related?: { tp: number; fp: number; fn: number };
  ratios?: Record<RatioName, Ratio>;
  drops?: DropRecord[];
  // coach
  expectedClass?: string;
  predicted?: Record<string, number>;
  classRatings?: string[];
  falsifiable?: Ratio;
  borderline?: boolean;
  // planner
  jaccard?: number | null;
  coverage?: number | null;
  warnings?: number;
  // token usage and latency (per run)
  /** Durations of the runs without infrastructure errors. */
  durationsMs: number[];
  modelFailures: number;
  inputTokens: number;
  outputTokens: number;
}

/** Hypothesis a fixture is about, from its id ("ps-h01-…", "ps-h01"); other fixtures are clusters of their own. */
export function clusterOf(fixtureId: string): string {
  return fixtureId.match(/^([a-z]+-h\d{2})(?:-|$)/)?.[1] ?? fixtureId;
}

const avgOver = <T>(items: T[], f: (x: T) => number) => items.reduce((s, x) => s + f(x), 0) / items.length;

function averageCounts(grades: Array<Record<string, Counts>>): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  for (const kind of new Set(grades.flatMap(g => Object.keys(g)))) {
    const get = (g: Record<string, Counts>, k: keyof Counts) => g[kind]?.[k] ?? 0;
    out[kind] = {
      tp: avgOver(grades, g => get(g, 'tp')),
      fn: avgOver(grades, g => get(g, 'fn')),
      fp: avgOver(grades, g => get(g, 'fp')),
      acceptable: avgOver(grades, g => get(g, 'acceptable')),
    };
  }
  return out;
}

export function buildUnits(lines: ResultLine[], dataset: Dataset): Unit[] {
  const groups = new Map<string, ResultLine[]>();
  for (const l of lines) {
    const key = `${l.model}|${l.fixtureId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(l);
  }
  const units: Unit[] = [];
  for (const runs of groups.values()) {
    runs.sort((a, b) => a.rep - b.rep);
    const fixture = dataset.fixtures.get(runs[0].fixtureId)!;
    const corpus: Corpus | null = fixture.corpus ? (dataset.corpora.get(fixture.corpus) ?? null) : null;
    const grades = runs.map(l => gradeLine(l, fixture, corpus));
    const unit: Unit = {
      model: runs[0].model,
      fixtureId: fixture.id,
      feature: fixture.feature,
      corpus: fixture.corpus ?? null,
      patterns: fixture.patterns ?? [],
      cluster: clusterOf(fixture.id),
      reps: runs.length,
      passRate: avgOver(grades, g => (g.pass ? 1 : 0)),
      passRatings: grades.map(g => (g.pass ? 'pass' : 'fail')),
      consistency: null,
      // A run with infrastructure errors may include the SDK's own backoff (see README, Notes).
      durationsMs: runs.filter(l => !(l.infraErrors > 0)).map(l => l.durationMs),
      modelFailures: runs.filter(l => l.status === 'failed').length,
      inputTokens: avgOver(runs, l => l.inputTokens),
      outputTokens: avgOver(runs, l => l.outputTokens),
    };
    if (fixture.feature === 'pr' || fixture.feature === 'issue') {
      const lg = grades as LinkageGrade[];
      const expected = fixture.expected as LinkageExpected;
      const noChecks = runs.map(l => gradeSuggestions(fixture.feature as 'pr' | 'issue', expected, rebuildWithoutChecks(l, fixture, corpus)));
      unit.kinds = averageCounts(lg.map(g => g.kinds));
      unit.kindsNoChecks = averageCounts(noChecks.map(g => g.kinds));
      unit.related = {
        tp: avgOver(lg, g => g.related.tp),
        fp: avgOver(lg, g => g.related.fp),
        fn: avgOver(lg, g => g.related.fn),
      };
      unit.ratios = Object.fromEntries(
        RATIOS.map(r => [r, { correct: avgOver(lg, g => g[r].correct), total: avgOver(lg, g => g[r].total) }]),
      ) as Record<RatioName, Ratio>;
      unit.drops = runs.flatMap((l, i) => (l.status === 'failed' ? [] : analyzeDrops(expected, lg[i], l.dropped ?? [])));
      unit.consistency = meanPairwiseJaccard(lg.map(g => g.identities));
    } else if (fixture.feature === 'coach') {
      const cg = grades as CoachGrade[];
      unit.expectedClass = cg[0].expected;
      unit.predicted = {};
      for (const g of cg) unit.predicted[g.predicted ?? 'none'] = (unit.predicted[g.predicted ?? 'none'] ?? 0) + 1 / cg.length;
      unit.classRatings = cg.map(g => g.predicted ?? 'none');
      unit.borderline = cg[0].borderline;
      const labeled = cg.filter(g => g.falsifiable !== null);
      unit.falsifiable = labeled.length
        ? { correct: avgOver(labeled, g => (g.falsifiable ? 1 : 0)), total: 1 }
        : { correct: 0, total: 0 };
      unit.consistency = meanPairwiseJaccard(cg.map(g => [g.predicted ?? 'none']));
    } else {
      const pg = grades as PlannerGrade[];
      unit.jaccard = pg[0].jaccard === null ? null : avgOver(pg, g => g.jaccard ?? 0);
      unit.coverage = pg[0].coverage === null ? null : avgOver(pg, g => g.coverage ?? 0);
      unit.warnings = avgOver(pg, g => g.warnings);
      unit.consistency = meanPairwiseJaccard(pg.map(g => g.actionTypes));
    }
    units.push(unit);
  }
  return units;
}

// ------------------------------------------------------------------ metric definitions

type MetricFn = (units: Unit[]) => number | null;

export interface MetricDef {
  name: string;
  /** Features whose units the metric is computed on (and bootstrapped over). */
  scope: Feature[];
  fn: MetricFn;
  /** Compared between models with a paired bootstrap. */
  headline?: boolean;
}

const sumCounts = (units: Unit[], field: 'kinds' | 'kindsNoChecks', kind?: string) => {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const u of units) {
    for (const [k, c] of Object.entries(u[field] ?? {})) {
      if (kind && k !== kind) continue;
      tp += c.tp;
      fp += c.fp;
      fn += c.fn;
    }
  }
  return { tp, fp, fn };
};

const f1Of = (units: Unit[], field: 'kinds' | 'kindsNoChecks' = 'kinds', kind?: string) => {
  const c = sumCounts(units, field, kind);
  return prf(c.tp, c.fp, c.fn).f1;
};

const ratioOf = (units: Unit[], r: RatioName) => {
  let correct = 0;
  let total = 0;
  for (const u of units) {
    correct += u.ratios?.[r].correct ?? 0;
    total += u.ratios?.[r].total ?? 0;
  }
  return total > 0 ? correct / total : null;
};

const meanOf = (values: Array<number | null | undefined>) => mean(values.filter((v): v is number => typeof v === 'number'));

const COACH_CLASSES = ['hypothesis', 'requirement', 'risk', 'decision', 'other'];

function coachMacroF1(units: Unit[]): number | null {
  if (units.length === 0) return null;
  const f1s: number[] = [];
  for (const c of COACH_CLASSES) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const u of units) {
      const p = u.predicted?.[c] ?? 0;
      if (u.expectedClass === c) {
        tp += p;
        fn += 1 - p;
      } else fp += p;
    }
    // Only classes that occur in the labels or the predictions of this sample.
    if (tp + fp + fn > 0) f1s.push(prf(tp, fp, fn).f1 ?? 0);
  }
  return mean(f1s);
}

const coachAccuracy: MetricFn = units => meanOf(units.map(u => u.predicted?.[u.expectedClass!] ?? 0));
const notBorderline = (units: Unit[]) => units.filter(u => !u.borderline);

export function metricDefinitions(): MetricDef[] {
  const defs: MetricDef[] = [];
  const linkageScopes: Array<[string, Feature[]]> = [
    ['linkage', ['pr', 'issue']],
    ['pr', ['pr']],
    ['issue', ['issue']],
  ];
  for (const [name, scope] of linkageScopes) {
    const headline = name === 'linkage' || name === 'pr' || name === 'issue';
    defs.push(
      { name: `${name}.precision`, scope, fn: u => { const c = sumCounts(u, 'kinds'); return prf(c.tp, c.fp, c.fn).precision; } },
      { name: `${name}.recall`, scope, fn: u => { const c = sumCounts(u, 'kinds'); return prf(c.tp, c.fp, c.fn).recall; } },
      { name: `${name}.f1`, scope, fn: u => f1Of(u), headline },
      {
        name: `${name}.relatedF1`,
        scope,
        headline: name === 'linkage',
        fn: u => {
          const s = u.reduce((a, x) => ({ tp: a.tp + x.related!.tp, fp: a.fp + x.related!.fp, fn: a.fn + x.related!.fn }), { tp: 0, fp: 0, fn: 0 });
          return prf(s.tp, s.fp, s.fn).f1;
        },
      },
      { name: `${name}.passRate`, scope, fn: u => meanOf(u.map(x => x.passRate)), headline: name === 'linkage' },
      { name: `${name}.reassessDirectionAccuracy`, scope, fn: u => ratioOf(u, 'reassessDirection') },
      { name: `${name}.reassessLevelAccuracy`, scope, fn: u => ratioOf(u, 'reassessLevel') },
      { name: `${name}.progressEffectAccuracy`, scope, fn: u => ratioOf(u, 'progressEffect') },
      { name: `${name}.f1WithoutChecks`, scope, fn: u => f1Of(u, 'kindsNoChecks') },
      {
        name: `${name}.f1GainFromChecks`,
        scope,
        fn: u => {
          const a = f1Of(u);
          const b = f1Of(u, 'kindsNoChecks');
          return a === null || b === null ? null : a - b;
        },
      },
      { name: `${name}.consistencyJaccard`, scope, fn: u => meanOf(u.map(x => x.consistency)) },
      { name: `${name}.fleissKappaPass`, scope, fn: u => fleissKappa(u.map(x => x.passRatings)) },
    );
    for (const kind of SUGGESTION_KINDS) {
      defs.push({ name: `${name}.f1.${kind}`, scope, fn: u => f1Of(u, 'kinds', kind) });
    }
  }
  defs.push(
    { name: 'issue.evidenceAccuracy', scope: ['issue'], fn: u => ratioOf(u, 'evidence') },
    { name: 'issue.classificationAccuracy', scope: ['issue'], fn: u => ratioOf(u, 'classification') },
    { name: 'coach.accuracy', scope: ['coach'], fn: coachAccuracy, headline: true },
    { name: 'coach.macroF1', scope: ['coach'], fn: coachMacroF1, headline: true },
    { name: 'coach.accuracyWithoutBorderline', scope: ['coach'], fn: u => coachAccuracy(notBorderline(u)) },
    { name: 'coach.macroF1WithoutBorderline', scope: ['coach'], fn: u => coachMacroF1(notBorderline(u)) },
    {
      name: 'coach.falsifiableAgreement',
      scope: ['coach'],
      fn: u => {
        const labeled = u.filter(x => x.falsifiable!.total > 0);
        return meanOf(labeled.map(x => x.falsifiable!.correct));
      },
    },
    { name: 'coach.passRate', scope: ['coach'], fn: u => meanOf(u.map(x => x.passRate)) },
    { name: 'coach.consistencyJaccard', scope: ['coach'], fn: u => meanOf(u.map(x => x.consistency)) },
    { name: 'coach.fleissKappaClass', scope: ['coach'], fn: u => fleissKappa(u.map(x => x.classRatings!)) },
    { name: 'planner.jaccard', scope: ['planner'], fn: u => meanOf(u.map(x => x.jaccard)), headline: true },
    { name: 'planner.coverage', scope: ['planner'], fn: u => meanOf(u.map(x => x.coverage)), headline: true },
    { name: 'planner.warningsPerPlan', scope: ['planner'], fn: u => meanOf(u.map(x => x.warnings)) },
    { name: 'planner.consistencyJaccard', scope: ['planner'], fn: u => meanOf(u.map(x => x.consistency)) },
  );
  return defs;
}

// ------------------------------------------------------------------ token usage and latency (RQ2)

export interface UsageRow {
  model: string;
  feature: Feature;
  fixtures: number;
  runs: number;
  modelFailureRate: number;
  inputTokensPerFixture: number;
  outputTokensPerFixture: number;
  latencyMedianMs: number | null;
  latencyP90Ms: number | null;
}

/** Models only: baselines use no tokens and take no time. */
export function usageRows(units: Unit[]): UsageRow[] {
  const rows: UsageRow[] = [];
  const keys = [...new Set(units.filter(u => !isBaseline(u.model)).map(u => `${u.model}|${u.feature}`))].sort();
  for (const key of keys) {
    const [model, feature] = key.split('|') as [string, Feature];
    const us = units.filter(u => u.model === model && u.feature === feature);
    const runs = us.reduce((s, u) => s + u.reps, 0);
    const durations = us.flatMap(u => u.durationsMs);
    rows.push({
      model,
      feature,
      fixtures: us.length,
      runs,
      modelFailureRate: us.reduce((s, u) => s + u.modelFailures, 0) / runs,
      inputTokensPerFixture: mean(us.map(u => u.inputTokens)) ?? 0,
      outputTokensPerFixture: mean(us.map(u => u.outputTokens)) ?? 0,
      latencyMedianMs: percentile(durations, 0.5),
      latencyP90Ms: percentile(durations, 0.9),
    });
  }
  return rows;
}

// ------------------------------------------------------------------ deterministic checks (RQ3)

export interface DropRow {
  model: string;
  stage: string;
  kind: string;
  reason: string;
  isCheck: boolean;
  /** Mean over repetitions, summed over fixtures. */
  drops: number;
  falseDrops: number;
}

export function dropRows(units: Unit[]): DropRow[] {
  const rows = new Map<string, DropRow>();
  for (const u of units) {
    if (isBaseline(u.model)) continue;
    for (const d of u.drops ?? []) {
      const key = [u.model, d.stage, d.kind, d.reason].join('|');
      const row = rows.get(key) ?? { model: u.model, stage: d.stage, kind: d.kind, reason: d.reason, isCheck: d.isCheck, drops: 0, falseDrops: 0 };
      row.drops += 1 / u.reps;
      if (d.falseDrop) row.falseDrops += 1 / u.reps;
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort((a, b) => a.model.localeCompare(b.model) || b.drops - a.drops);
}

// ------------------------------------------------------------------ estimates with intervals

export interface Estimates {
  models: string[];
  /** model → metric → estimate */
  byModel: Record<string, Record<string, Estimate>>;
  comparisons: Array<{ a: string; b: string; metric: string } & Estimate>;
}

function scopeClusters(units: Unit[], scope: Feature[]): string[] {
  return [...new Set(units.filter(u => scope.includes(u.feature)).map(u => u.cluster))].sort();
}

export function estimate(units: Unit[], options: { draws: number; seed: number; defs?: MetricDef[] }): Estimates {
  const defs = options.defs ?? metricDefinitions();
  const models = [...new Set(units.map(u => u.model))].sort();
  const drawCache = new Map<string, { clusters: string[]; draws: Uint16Array[] }>();
  const drawsFor = (scope: Feature[]) => {
    const key = scope.join('+');
    if (!drawCache.has(key)) {
      const clusters = scopeClusters(units, scope);
      drawCache.set(key, { clusters, draws: clusterDraws(clusters.length, options.draws, (options.seed ^ hashString(key)) >>> 0) });
    }
    return drawCache.get(key)!;
  };
  const group = (us: Unit[], clusters: string[]) => {
    const index = new Map(clusters.map((c, i) => [c, i]));
    const out: Unit[][] = clusters.map(() => []);
    for (const u of us) out[index.get(u.cluster)!].push(u);
    return out;
  };

  const byModel: Estimates['byModel'] = {};
  for (const model of models) {
    byModel[model] = {};
    for (const def of defs) {
      const { clusters, draws } = drawsFor(def.scope);
      const us = units.filter(u => u.model === model && def.scope.includes(u.feature));
      byModel[model][def.name] = bootstrap(group(us, clusters), draws, def.fn);
    }
  }

  // Models against each other only: baselines are reference points, not competitors.
  const compared = models.filter(m => !isBaseline(m));
  const comparisons: Estimates['comparisons'] = [];
  for (let i = 0; i < compared.length; i++) {
    for (let j = i + 1; j < compared.length; j++) {
      const [a, b] = [compared[i], compared[j]];
      for (const def of defs.filter(d => d.headline)) {
        const { clusters, draws } = drawsFor(def.scope);
        const inScope = (m: string) => units.filter(u => u.model === m && def.scope.includes(u.feature));
        // Paired: only fixtures both models have results for.
        const idsA = new Set(inScope(a).map(u => u.fixtureId));
        const idsB = new Set(inScope(b).map(u => u.fixtureId));
        const both = (u: Unit) => idsA.has(u.fixtureId) && idsB.has(u.fixtureId);
        const ga = group(inScope(a).filter(both), clusters);
        const gb = group(inScope(b).filter(both), clusters);
        const paired = clusters.map((_, k) => ({ a: ga[k], b: gb[k] }));
        comparisons.push({ a, b, metric: def.name, ...pairedBootstrap(paired, draws, def.fn) });
      }
    }
  }
  return { models, byModel, comparisons };
}

// ------------------------------------------------------------------ breakdowns

export interface BreakdownRow {
  model: string;
  by: 'corpus' | 'pattern';
  group: string;
  feature: string;
  fixtures: number;
  metric: string;
  value: number | null;
}

export function breakdownRows(units: Unit[]): BreakdownRow[] {
  const rows: BreakdownRow[] = [];
  const featureMetrics: Array<[string, Feature[], string, MetricFn]> = [
    ['linkage', ['pr', 'issue'], 'f1', u => f1Of(u)],
    ['linkage', ['pr', 'issue'], 'passRate', u => meanOf(u.map(x => x.passRate))],
    ['coach', ['coach'], 'accuracy', coachAccuracy],
    ['planner', ['planner'], 'jaccard', u => meanOf(u.map(x => x.jaccard))],
    ['planner', ['planner'], 'coverage', u => meanOf(u.map(x => x.coverage))],
  ];
  const models = [...new Set(units.map(u => u.model))].sort();
  for (const model of models) {
    for (const by of ['corpus', 'pattern'] as const) {
      const groupsOf = (u: Unit) => {
        if (by === 'corpus') return [u.corpus ?? 'none'];
        return u.patterns.length > 0 ? u.patterns : ['none'];
      };
      for (const [feature, scope, metric, fn] of featureMetrics) {
        const us = units.filter(u => u.model === model && scope.includes(u.feature));
        for (const g of [...new Set(us.flatMap(groupsOf))].sort()) {
          const members = us.filter(u => groupsOf(u).includes(g));
          rows.push({ model, by, group: g, feature, fixtures: members.length, metric, value: fn(members) });
        }
      }
    }
  }
  return rows;
}

