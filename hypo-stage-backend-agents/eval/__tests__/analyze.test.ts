import fs from 'fs';
import os from 'os';
import path from 'path';
import { CLOSED_STATUSES, LIKERT_SCALE } from '../../src/domain/archhypo';
import { strategyProfile } from '../../src/planner/strategy';
import { parseAnalyzeArgs, runAnalysis } from '../analyze';
import { baselineLines, isBaseline, RANDOM_REPS } from '../analysis/baselines';
import { analyzeDrops, normalizeReason, rebuildWithoutChecks } from '../analysis/checks';
import { gradeLine, gradeSuggestions, LinkageGrade, PlannerGrade, typeCoverage } from '../analysis/grade';
import { loadDataset } from '../analysis/load';
import { buildUnits, clusterOf, dropRows, estimate, usageRows } from '../analysis/metrics';
import { OUTPUT_FILES } from '../analysis/report';
import {
  bootstrap,
  clusterDraws,
  fleissKappa,
  jaccardSets,
  meanPairwiseJaccard,
  pairedBootstrap,
  percentile,
  prf,
} from '../analysis/stats';
import { checkResult } from '../harness/check';
import type { NormalizedSuggestion } from '../harness/features';
import { effectiveHypotheses } from '../harness/seed';
import type {
  AdapterResult,
  Corpus,
  ExpectedSuggestion,
  Fixture,
  IssueExpected,
  LinkageExpected,
  PlannerExpected,
  ResultLine,
} from '../harness/types';

const dataset = loadDataset();
const real = [...dataset.fixtures.values()].filter(f => !f.example);
const corpusOf = (f: Fixture): Corpus | null => (f.corpus ? (dataset.corpora.get(f.corpus) ?? null) : null);

describe('statistics', () => {
  it('computes precision, recall and F1, leaving undefined values null', () => {
    expect(prf(2, 1, 1)).toEqual({ precision: 2 / 3, recall: 2 / 3, f1: 2 / 3 });
    expect(prf(0, 0, 3)).toEqual({ precision: null, recall: 0, f1: 0 });
    expect(prf(0, 0, 0)).toEqual({ precision: null, recall: null, f1: null });
  });

  it('computes Jaccard indices', () => {
    expect(jaccardSets(['a', 'b'], ['b', 'c'])).toBeCloseTo(1 / 3);
    expect(jaccardSets([], [])).toBe(1);
    expect(meanPairwiseJaccard([['a'], ['a'], ['b']])).toBeCloseTo(1 / 3);
    expect(meanPairwiseJaccard([['a']])).toBeNull();
  });

  it("computes Fleiss' κ on hand-worked cases", () => {
    expect(fleissKappa([['a', 'a'], ['b', 'b']])).toBeCloseTo(1);
    // P̄ = (1 + 0) / 2; category shares 3/4 and 1/4, so P̄e = 10/16; κ = (0.5 − 0.625) / 0.375.
    expect(fleissKappa([['a', 'a'], ['a', 'b']])).toBeCloseTo(-1 / 3);
    expect(fleissKappa([['a', 'a', 'a'], ['a', 'a']])).toBeNull();
    expect(fleissKappa([['a']])).toBeNull();
  });

  it('interpolates percentiles', () => {
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2.5);
    expect(percentile([1, 2, 3, 4], 0.9)).toBeCloseTo(3.7);
    expect(percentile([], 0.5)).toBeNull();
  });

  it('bootstraps reproducibly, with an interval around the point estimate', () => {
    const clusters = [[1, 0], [1], [0], [1, 1, 0], [0, 0]];
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const run = () => bootstrap(clusters, clusterDraws(clusters.length, 2000, 7), mean);
    const a = run();
    expect(run()).toEqual(a);
    expect(a.value).toBeCloseTo(4 / 9);
    expect(a.lo!).toBeLessThanOrEqual(a.value!);
    expect(a.hi!).toBeGreaterThanOrEqual(a.value!);
    expect(a.n).toBe(9);
    const paired = pairedBootstrap(clusters.map(c => ({ a: c, b: c })), clusterDraws(clusters.length, 500, 7), mean);
    expect(paired).toEqual({ value: 0, lo: 0, hi: 0, n: 9 });
  });
});

/** Hypotheses a fixture is about; null for coach fixtures, whose input is a bare statement. */
function aboutOf(f: Fixture): string[] | null {
  if (f.feature === 'pr' || f.feature === 'issue') return f.expected.related;
  if (f.feature === 'planner') return [f.input.hypothesis];
  return null;
}

describe('clusters', () => {
  const keys = [...dataset.corpora.values()].flatMap(c => c.hypotheses.map(h => h.key));

  it.each(real.map(f => [f.id, f] as const))('%s is clustered by the hypothesis it is about', (_id, f) => {
    const prefix = f.id.match(/^[a-z]+-h\d{2}(?=-|$)/)?.[0];
    expect(clusterOf(f.id)).toBe(prefix ?? f.id);
    // A prefix names a hypothesis the fixture is about; a fixture without one is a negative.
    const about = aboutOf(f);
    const ok = prefix ? (about ?? keys).includes(prefix.toUpperCase()) : /-none-/.test(f.id) && (about ?? []).length === 0;
    expect(ok).toBe(true);
  });
});

// ------------------------------------------------------------------ synthetic outputs from labels

function step(level: string, dir: string | undefined): string {
  const i = LIKERT_SCALE.indexOf(level as (typeof LIKERT_SCALE)[number]);
  if (dir === 'down') return LIKERT_SCALE[i - 1];
  if (dir === 'up') return LIKERT_SCALE[i + 1];
  return level;
}

/** A suggestion that satisfies a label, as the module would store it. */
function fromLabel(e: ExpectedSuggestion, fixture: Fixture): NormalizedSuggestion {
  const h = effectiveHypotheses(corpusOf(fixture)!, fixture).find(x => x.key === e.hypothesis)!;
  const payload: Record<string, unknown> = {};
  if (e.kind === 'reassessment') {
    payload.uncertainty = e.uncertainty ?? step(h.uncertainty, e.uncertaintyDirection);
    payload.impact = e.impact ?? step(h.impact, e.impactDirection);
    payload.previous = { uncertainty: h.uncertainty, impact: h.impact };
  }
  if (e.kind === 'planning_progress') payload.effect = e.effect ?? 'advances';
  for (const f of ['status', 'actionType', 'evidenceType'] as const) if (e[f] !== undefined) payload[f] = e[f];
  return { hypothesis: e.hypothesis, kind: e.kind, planning: e.planning ?? null, payload, confidence: 1, rationale: '', evidence: [] };
}

function outputFor(fixture: Fixture, suggestions: NormalizedSuggestion[]): Record<string, unknown> {
  if (fixture.feature !== 'issue') return { suggestions };
  const e = fixture.expected as IssueExpected;
  const numbers = fixture.input.events.map(ev => ev.issue.number);
  return {
    suggestions,
    observations: numbers.map((n, i) => ({
      number: n,
      classification: e.classifications?.[String(n)] ?? null,
      related: i === 0 ? (e.evidence ?? []) : [],
    })),
  };
}

function line(fixture: Fixture, output: unknown, extra: Partial<ResultLine> = {}): ResultLine {
  return {
    harnessRun: 'test', commit: 'abc', timestamp: '2026-11-21T00:00:00Z', feature: fixture.feature, fixtureId: fixture.id,
    corpus: fixture.corpus ?? null, example: false, model: 'm1', provider: 'ollama', modelId: 'm1', rep: 1, status: 'completed',
    error: null, failureKind: null, attempts: 1, infraErrors: 0, throttledMs: 0, durationMs: 1000, inputTokens: 100,
    outputTokens: 10, costUsd: 0.001, output, proposals: [], dropped: [], trace: null, expected: fixture.expected, check: null,
    ...extra,
  };
}

const linkageFixtures = real.filter(f => f.feature === 'pr' || f.feature === 'issue');

describe('grading', () => {
  it.each(linkageFixtures.map(f => [f.id, f] as const))(
    '%s: agrees with the harness check, and its label can be satisfied',
    (_id, fixture) => {
      const expected = fixture.expected as LinkageExpected;
      const corpus = corpusOf(fixture)!;
      const exact = (expected.suggestions ?? []).map(e => fromLabel(e, fixture));
      const outsider = corpus.hypotheses.find(
        h => !expected.related.includes(h.key) && !(expected.acceptable ?? []).some(a => a.hypothesis === h.key),
      )!;
      const extra: NormalizedSuggestion = { hypothesis: outsider.key, kind: 'link', planning: null, payload: {}, confidence: 1, rationale: '', evidence: [] };
      for (const suggestions of [exact, [...exact, extra], []]) {
        const l = line(fixture, outputFor(fixture, suggestions));
        const ours = gradeLine(l, fixture, corpus) as LinkageGrade;
        const theirs = checkResult(fixture, corpus, { status: 'completed', output: l.output } as AdapterResult)!;
        expect(ours.pass).toBe(theirs.pass);
      }
      const ok = gradeLine(line(fixture, outputFor(fixture, exact)), fixture, corpus) as LinkageGrade;
      expect(ok.pass).toBe(true);
      const required = (expected.suggestions ?? []).length;
      expect(Object.values(ok.kinds).reduce((s, c) => s + c.tp, 0)).toBe(required);
      const withExtra = gradeLine(line(fixture, outputFor(fixture, [...exact, extra])), fixture, corpus) as LinkageGrade;
      expect(Object.values(withExtra.kinds).reduce((s, c) => s + c.fp, 0)).toBe(1);
      expect(withExtra.related.fp).toBe(1);
      const none = gradeLine(line(fixture, outputFor(fixture, [])), fixture, corpus) as LinkageGrade;
      expect(Object.values(none.kinds).reduce((s, c) => s + c.fn, 0)).toBe(required);
      // A failed run produces nothing, whatever its output holds.
      const failed = gradeLine(line(fixture, outputFor(fixture, exact), { status: 'failed', failureKind: 'model' }), fixture, corpus);
      expect(failed.pass).toBe(false);
    },
  );

  it('accepts a reassessment carried in a new planning, and scores its direction', () => {
    const expected: LinkageExpected = { related: ['H1'], suggestions: [{ hypothesis: 'H1', kind: 'reassessment', uncertaintyDirection: 'down' }] };
    const carried: NormalizedSuggestion = {
      hypothesis: 'H1', kind: 'new_planning', planning: null, confidence: 1, rationale: '', evidence: [],
      payload: { actionType: 'Spike', uncertainty: 'Low', impact: 'High', previous: { uncertainty: 'High', impact: 'High' } },
    };
    const g = gradeSuggestions('pr', expected, [carried]);
    expect(g.kinds.reassessment).toEqual({ tp: 1, fn: 0, fp: 0, acceptable: 0 });
    expect(g.reassessDirection).toEqual({ correct: 1, total: 1 });
    const wrong = gradeSuggestions('pr', expected, [{ ...carried, payload: { ...carried.payload, uncertainty: 'Very High' } }]);
    expect(wrong.reassessDirection).toEqual({ correct: 0, total: 1 });
    expect(wrong.kinds.reassessment.fn).toBe(1);
    expect(wrong.kinds.new_planning.fp).toBe(1);
  });

  it('computes planner coverage of the team types without penalizing extra types', () => {
    expect(typeCoverage(['Spike', 'Experiment'], ['Spike', 'Experiment'])).toBe(1);
    expect(typeCoverage(['Spike', 'Experiment'], ['Spike'])).toBe(0.5);
    expect(typeCoverage(['Spike', 'Experiment'], ['Spike', 'Experiment', 'Guideline', 'Trigger'])).toBe(1);
    expect(typeCoverage(['Spike', 'Experiment'], ['Guideline'])).toBe(0);
    expect(typeCoverage(['Spike', 'Spike'], ['Spike', 'Spike', 'Spike'])).toBe(1);
    expect(typeCoverage([], ['Spike'])).toBe(1);
    const fixture = real.find(f => f.feature === 'planner' && ((f.expected as PlannerExpected).actionTypes ?? []).length > 0)!;
    const types = (fixture.expected as PlannerExpected).actionTypes!;
    const g = gradeLine(line(fixture, { actions: [...types, 'NotAType'].map(actionType => ({ actionType })) }), fixture, corpusOf(fixture)) as PlannerGrade;
    expect(g.coverage).toBe(1);
    expect(g.jaccard).toBeLessThan(1);
  });

  it('grades coach and planner fixtures as the harness does', () => {
    for (const fixture of real.filter(f => f.feature === 'coach' || f.feature === 'planner')) {
      const corpus = corpusOf(fixture);
      const outputs =
        fixture.feature === 'coach'
          ? [
              { classification: fixture.expected.classification, verdict: fixture.expected.verdict, falsifiable: fixture.expected.falsifiable },
              { classification: 'other', verdict: 'needs_work', falsifiable: false },
            ]
          : [{ profile: 'act_now', actions: [{ actionType: 'Spike' }] }, { profile: 'monitor', actions: [] }];
      for (const output of outputs) {
        const ours = gradeLine(line(fixture, output), fixture, corpus);
        const theirs = checkResult(fixture, corpus, { status: 'completed', output } as AdapterResult)!;
        expect(ours.pass).toBe(theirs.pass);
      }
    }
  });
});

describe('deterministic checks', () => {
  const expected: LinkageExpected = { related: ['H1'], suggestions: [{ hypothesis: 'H1', kind: 'link' }, { hypothesis: 'H1', kind: 'status_change', status: 'Validated' }] };

  it('counts a confidence drop of a related hypothesis as a false drop, and the model decision apart', () => {
    const grade = gradeSuggestions('pr', expected, []);
    const drops = analyzeDrops(expected, grade, [
      { step: 'assess', hypothesis: 'H1', kind: 'assessment', reason: 'confidence 0.5 below threshold 0.7' },
      { step: 'assess', hypothesis: 'H2', kind: 'assessment', reason: 'model marked it unrelated' },
      { step: 'triage', hypothesis: null, id: 'H3', relevance: 0.2, reason: 'relevance below 0.4' },
      { step: 'assess', hypothesis: 'H1', kind: 'status_change', reason: 'status changes require a merged PR' },
    ]);
    expect(drops.map(d => [d.reason, d.isCheck, d.falseDrop])).toEqual([
      ['confidence below threshold', true, true],
      ['model marked it unrelated', false, false],
      ['relevance below threshold', true, false],
      ['status changes require a merged PR', true, true],
    ]);
    expect(normalizeReason('relevance below 0.4')).toBe('relevance below threshold');
  });

  it('rebuilds the suggestions the checks removed', () => {
    const fixture = real.find(f => f.id === 'ps-h01-batch-measurement')!;
    const l = line(fixture, { suggestions: [] }, {
      proposals: [
        {
          hypothesis: 'PS-H01',
          model: {
            related: true, confidence: 0.3, reassessment: { uncertainty: 'Low', impact: 'Low' },
            planningProgress: [{ technicalPlanningId: 'PS-H01-P1', effect: 'completes' }], newPlanning: null, statusChange: null,
          },
        },
        { hypothesis: 'PS-H02', model: { related: false, confidence: 0.9 } },
      ],
    });
    const rebuilt = rebuildWithoutChecks(l, fixture, corpusOf(fixture));
    expect(rebuilt.map(s => s.kind)).toEqual(['link', 'planning_progress', 'reassessment']);
    expect(rebuilt[2].planning).toBe('PS-H01-P1');
    expect(rebuilt[2].payload.previous).toBeDefined();
  });
});

describe('analysis command', () => {
  it('parses its options', () => {
    expect(parseAnalyzeArgs(['a.jsonl', '--draws', '50', '--models', 'x,y'])).toMatchObject({
      files: ['a.jsonl'], draws: 50, models: ['x', 'y'], includeExamples: false, baselines: true,
    });
    expect(parseAnalyzeArgs(['a.jsonl', '--no-baselines']).baselines).toBe(false);
    expect(() => parseAnalyzeArgs([])).toThrow(/No result files/);
    expect(() => parseAnalyzeArgs(['a.jsonl', '--draws', '0'])).toThrow(/positive/);
  });

  it('writes every output file for two models with repetitions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-analyze-'));
    try {
      const picked = [
        ...linkageFixtures.slice(0, 6),
        ...real.filter(f => f.feature === 'coach').slice(0, 4),
        ...real.filter(f => f.feature === 'planner').slice(0, 3),
      ];
      const lines: ResultLine[] = [];
      for (const model of ['m1', 'm2']) {
        for (const rep of [1, 2]) {
          for (const f of picked) {
            let output: unknown;
            if (f.feature === 'pr' || f.feature === 'issue') {
              const keep = model === 'm1' || rep === 1;
              output = outputFor(f, keep ? (f.expected.suggestions ?? []).map(e => fromLabel(e, f)) : []);
            } else if (f.feature === 'coach') output = { classification: model === 'm1' ? f.expected.classification : 'risk' };
            else output = { profile: 'act_now', actions: [{ actionType: 'Spike' }] };
            lines.push(line(f, output, { model, modelId: model, rep }));
          }
        }
      }
      lines.push(line(picked[0], {}, { model: 'm1', rep: 3, status: 'failed', failureKind: 'infra' }));
      const file = path.join(dir, 'in.jsonl');
      fs.writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);
      const out = path.join(dir, 'out');
      const summary = runAnalysis({ files: [file], out, draws: 200, seed: 1, includeExamples: false, models: null, baselines: true });
      expect(summary).toMatch(/infra failures excluded: 1/);
      for (const f of OUTPUT_FILES) expect(fs.existsSync(path.join(out, f))).toBe(true);
      const json = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8'));
      expect(json.metrics.m1['linkage.f1'].value).toBe(1);
      expect(json.metrics.m1['linkage.consistencyJaccard'].value).toBe(1);
      expect(json.metrics.m2['coach.accuracy'].value).toBeLessThan(1);
      expect(json.comparisons.some((c: { metric: string }) => c.metric === 'linkage.f1')).toBe(true);
      expect(fs.readFileSync(path.join(out, 'rq2-tokens-latency.csv'), 'utf8').split('\n')[0]).toMatch(/^model,provider,feature,/);
      // Baselines: in the RQ1 tables and the summary, not in comparisons, cost or RQ3.
      expect(summary).toMatch(/\| Baseline \(%\) \|/);
      expect(json.metrics['baseline:none']['linkage.f1'].value).toBe(0);
      expect(json.meta.baselines.relatedShare).toBeGreaterThan(0);
      const csv = (f: string) => fs.readFileSync(path.join(out, f), 'utf8');
      expect(csv('rq1-linkage.csv')).toMatch(/^baseline:all,/m);
      expect(csv('rq1-coach.csv')).toMatch(/^baseline:majority,/m);
      for (const f of ['comparisons.csv', 'rq2-tokens-latency.csv', 'rq3-consistency.csv', 'rq3-checks-f1.csv', 'rq3-drops.csv']) {
        expect(csv(f)).not.toMatch(/baseline:/);
      }
      expect(Object.keys(json.meta.providers)).toEqual(['m1', 'm2']);

      const without = path.join(dir, 'out-nb');
      runAnalysis({ files: [file], out: without, draws: 50, seed: 1, includeExamples: false, models: null, baselines: false });
      expect(fs.readFileSync(path.join(without, 'rq1-linkage.csv'), 'utf8')).not.toMatch(/baseline:/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('averages repetitions within a fixture before estimating', () => {
    const f = linkageFixtures.find(x => (x.expected.suggestions ?? []).length > 0)!;
    const good = line(f, outputFor(f, (f.expected.suggestions ?? []).map(e => fromLabel(e, f))));
    const bad = line(f, outputFor(f, []), { rep: 2 });
    const units = buildUnits([good, bad], dataset);
    expect(units).toHaveLength(1);
    expect(units[0].passRate).toBe(0.5);
    const e = estimate(units, { draws: 50, seed: 1 });
    expect(e.byModel.m1['linkage.recall'].value).toBeCloseTo(0.5);
  });
});

describe('baselines', () => {
  const ids = real.map(f => f.id);
  const { lines, info } = baselineLines(dataset, ids, { seed: 7 });
  const units = buildUnits(lines, dataset);
  const unitsOf = (model: string) => units.filter(u => u.model === model);
  const est = estimate(units, { draws: 50, seed: 1 });
  const value = (model: string, metric: string) => est.byModel[model][metric].value;

  it('covers every analyzed fixture with model keys marked as baselines', () => {
    expect(new Set(lines.map(l => l.model))).toEqual(new Set(['baseline:none', 'baseline:all', 'baseline:random', 'baseline:majority']));
    expect(lines.every(l => isBaseline(l.model) && l.status === 'completed' && l.costUsd === 0)).toBe(true);
    expect(new Set(units.map(u => u.fixtureId))).toEqual(new Set(ids));
    expect(unitsOf('baseline:random').every(u => u.reps === RANDOM_REPS)).toBe(true);
  });

  it('baseline:none scores 0 and passes exactly the fixtures that expect nothing', () => {
    expect(value('baseline:none', 'linkage.f1') ?? 0).toBe(0);
    const expectsNothing = (f: Fixture) => {
      const e = f.expected as IssueExpected;
      return e.related.length === 0 && (e.suggestions ?? []).length === 0 && !(e.evidence ?? []).length && !Object.keys(e.classifications ?? {}).length;
    };
    for (const u of unitsOf('baseline:none')) {
      expect([u.fixtureId, u.passRate]).toEqual([u.fixtureId, expectsNothing(dataset.fixtures.get(u.fixtureId)!) ? 1 : 0]);
    }
  });

  it('baseline:all links every hypothesis in scope, so it finds every related hypothesis', () => {
    for (const u of unitsOf('baseline:all')) expect([u.fixtureId, u.related!.fn]).toEqual([u.fixtureId, 0]);
    // Like the pipeline, closed hypotheses (Validated, Discarded) are out of scope.
    for (const l of lines.filter(x => x.model === 'baseline:all')) {
      const f = dataset.fixtures.get(l.fixtureId)!;
      const closed = effectiveHypotheses(corpusOf(f)!, f).filter(h => CLOSED_STATUSES.includes(h.status ?? 'Open')).map(h => h.key);
      const linked = (l.output as { suggestions: NormalizedSuggestion[] }).suggestions.map(s => s.hypothesis);
      expect(linked.filter(h => closed.includes(h))).toEqual([]);
      expect(linked.length).toBeGreaterThan(0);
    }
  });

  it('baseline:random is seeded and links at about the related share', () => {
    const again = baselineLines(dataset, ids, { seed: 7 }).lines.filter(l => l.model === 'baseline:random');
    expect(again.map(l => l.output)).toEqual(lines.filter(l => l.model === 'baseline:random').map(l => l.output));
    let linked = 0;
    let pairs = 0;
    for (const l of lines.filter(x => x.model === 'baseline:random')) {
      const f = dataset.fixtures.get(l.fixtureId)!;
      const all = lines.find(x => x.model === 'baseline:all' && x.fixtureId === f.id)!;
      pairs += (all.output as { suggestions: unknown[] }).suggestions.length;
      linked += (l.output as { suggestions: unknown[] }).suggestions.length;
    }
    expect(Math.abs(linked / pairs - info.relatedShare!)).toBeLessThan(0.02);
  });

  it('coach majority accuracy equals the share of the majority class', () => {
    const coach = real.filter(f => f.feature === 'coach');
    const share = coach.filter(f => f.expected.classification === info.coachMajority.classification).length / coach.length;
    expect(value('baseline:majority', 'coach.accuracy')).toBeCloseTo(share);
  });

  it('planner majority uses the profile computed in code and gets a Jaccard', () => {
    for (const l of lines.filter(x => x.feature === 'planner')) {
      const f = dataset.fixtures.get(l.fixtureId)!;
      const h = effectiveHypotheses(corpusOf(f)!, f).find(x => x.key === (f.input as { hypothesis: string }).hypothesis)!;
      expect((l.output as { profile: string }).profile).toBe(strategyProfile(h.uncertainty, h.impact).profile);
    }
    expect(value('baseline:majority', 'planner.jaccard')).not.toBeNull();
    expect(value('baseline:majority', 'planner.coverage')).not.toBeNull();
  });

  it('is left out of comparisons, cost and drops', () => {
    const withModel = buildUnits([...lines, ...lines.filter(l => l.model === 'baseline:none').map(l => ({ ...l, model: 'm1', provider: 'x' }))], dataset);
    const e = estimate(withModel, { draws: 20, seed: 1 });
    expect(e.comparisons).toHaveLength(0);
    expect(usageRows(withModel).every(r => r.model === 'm1')).toBe(true);
    expect(dropRows(withModel).some(r => isBaseline(r.model))).toBe(false);
  });
});

describe('reassessment levels (rule R3)', () => {
  it('counts the right direction at another level as a match, and only the level accuracy as wrong', () => {
    const f = dataset.fixtures.get('ps-h05-conversion-replicated')!;
    const e = f.expected as LinkageExpected;
    const label = (e.suggestions ?? []).find(s => s.kind === 'reassessment' && s.uncertainty !== undefined && s.impact !== undefined)!;
    const suggestions = (e.suggestions ?? []).map(s => fromLabel(s, f));
    const r = suggestions.find(s => s.kind === 'reassessment')!;
    // The label asks for Low/Medium from Medium/High; Very Low/Low goes the same way.
    r.payload = { ...r.payload, uncertainty: 'Very Low', impact: 'Low' };
    expect(r.payload.uncertainty).not.toBe(label.uncertainty);
    const g = gradeSuggestions('pr', e, suggestions);
    expect(g.pass).toBe(true);
    expect(g.kinds.reassessment).toMatchObject({ tp: 1, fn: 0, fp: 0 });
    expect(g.reassessDirection).toEqual({ correct: 1, total: 1 });
    expect(g.reassessLevel).toEqual({ correct: 0, total: 1 });
    // The wrong direction for impact (kept High) is still a miss.
    r.payload = { ...r.payload, impact: 'High' };
    expect(gradeSuggestions('pr', e, suggestions).kinds.reassessment).toMatchObject({ tp: 0, fn: 1 });
  });

  it('leaves impact open at the closing step of a PropSEP hypothesis', () => {
    const f = dataset.fixtures.get('ps-h01-batch-measurement')!;
    const e = f.expected as LinkageExpected;
    const suggestions = (e.suggestions ?? []).map(s => fromLabel(s, f));
    const r = suggestions.find(s => s.kind === 'reassessment')!;
    for (const impact of ['High', 'Low']) {
      r.payload = { ...r.payload, uncertainty: 'Low', impact };
      expect(gradeSuggestions('pr', e, suggestions).pass).toBe(true);
    }
    r.payload = { ...r.payload, uncertainty: 'High', impact: 'Low' };
    expect(gradeSuggestions('pr', e, suggestions).pass).toBe(false);
  });
});
