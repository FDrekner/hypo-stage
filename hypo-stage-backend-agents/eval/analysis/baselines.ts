import { CLOSED_STATUSES } from '../../src/domain/archhypo';
import { scopeHypotheses } from '../../src/pipeline/context';
import { strategyProfile } from '../../src/planner/strategy';
import type { NormalizedSuggestion } from '../harness/features';
import { effectiveHypotheses } from '../harness/seed';
import type {
  CoachExpected,
  Corpus,
  Feature,
  Fixture,
  IssueFixture,
  LinkageExpected,
  PlannerExpected,
  ResultLine,
} from '../harness/types';
import type { Dataset } from './load';
import { hashString, mulberry32 } from './stats';

/**
 * Non-LLM baselines: fixed rules that write the output a model would have produced, so they are
 * graded by exactly the same code and metrics as the models. They are lower reference points
 * (what no intelligence scores on these fixtures), not competitors.
 *
 *   baseline:none      PR and issue: no suggestions.
 *   baseline:all       PR and issue: a link to every hypothesis in scope (per issue, for issues);
 *                      the scope is the pipeline's: open hypotheses of the repository's entities.
 *   baseline:random    PR and issue: each hypothesis linked with the dataset's share of related
 *                      pairs; RANDOM_REPS seeded repetitions, averaged per fixture like model runs.
 *   baseline:majority  coach: the most frequent labeled class, falsifiable value and verdict;
 *                      planner: one action of the most frequent labeled action type, with the
 *                      profile the module computes in code from the hypothesis levels.
 *
 * The share of related pairs and the majority values come from the labels being evaluated.
 */

export const BASELINE_PREFIX = 'baseline:';
export const RANDOM_REPS = 20;

export const isBaseline = (model: string): boolean => model.startsWith(BASELINE_PREFIX);

export interface BaselineInfo {
  /** Share of (fixture or issue) × hypothesis pairs that are related, over the PR and issue fixtures. */
  relatedShare: number | null;
  randomReps: number;
  coachMajority: { classification: string | null; falsifiable: boolean | null; verdict: string | null };
  plannerMajorityActionType: string | null;
  seed: number;
}

const COACH_ORDER = ['hypothesis', 'requirement', 'risk', 'decision', 'other'];

/** Most frequent value; ties go to the earliest in `order`, then alphabetical. */
function majority<T extends string | boolean>(values: T[], order: string[] = []): T | null {
  if (values.length === 0) return null;
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const rank = (v: T) => {
    const i = order.indexOf(String(v));
    return i < 0 ? order.length : i;
  };
  return [...counts.entries()].sort(
    ([a, ca], [b, cb]) => cb - ca || rank(a) - rank(b) || String(a).localeCompare(String(b)),
  )[0][0];
}

/** What a run links to: the fixture itself for pull requests, each distinct issue for issues. */
function targets(fixture: Fixture): number {
  if (fixture.feature !== 'issue') return 1;
  return new Set((fixture as IssueFixture).input.events.map(e => e.issue.number)).size;
}

const link = (hypothesis: string): NormalizedSuggestion => ({
  hypothesis,
  planning: null,
  kind: 'link',
  payload: {},
  confidence: 1,
  rationale: 'baseline',
  evidence: [],
});

export function baselineLines(
  dataset: Dataset,
  fixtureIds: string[],
  options: { seed: number; commit?: string | null },
): { lines: ResultLine[]; info: BaselineInfo } {
  const fixtures = [...new Set(fixtureIds)]
    .sort()
    .map(id => dataset.fixtures.get(id))
    .filter((f): f is Fixture => f !== undefined && !f.example);
  const corpusOf = (f: Fixture): Corpus | null => (f.corpus ? (dataset.corpora.get(f.corpus) ?? null) : null);
  // The hypotheses the pipeline puts in scope: open ones, narrowed to the repository's catalog
  // entities when any match (the harness resolves the repository to the corpus entityRefs).
  const scopeOf = (f: Fixture) => {
    const corpus = corpusOf(f);
    if (!corpus) return [];
    // As seeded (seed.ts): status defaults to Open, entity refs to the corpus's.
    const open = effectiveHypotheses(corpus, f)
      .filter(h => !CLOSED_STATUSES.includes(h.status ?? 'Open'))
      .map(h => ({ id: h.key, entityRefs: h.entityRefs ?? corpus.entityRefs }));
    const records = open as unknown as Parameters<typeof scopeHypotheses>[0];
    return scopeHypotheses(records, corpus.entityRefs).hypotheses.map(h => h.id);
  };

  const linkage = fixtures.filter(f => f.feature === 'pr' || f.feature === 'issue');
  let relatedPairs = 0;
  let allPairs = 0;
  for (const f of linkage) {
    const scope = scopeOf(f);
    const related = (f.expected as LinkageExpected).related.filter(h => scope.includes(h));
    // A related hypothesis is linked once per issue of the thread.
    relatedPairs += related.length * targets(f);
    allPairs += scope.length * targets(f);
  }
  const relatedShare = allPairs > 0 ? relatedPairs / allPairs : null;

  const coach = fixtures.filter(f => f.feature === 'coach').map(f => f.expected as CoachExpected);
  const coachMajority = {
    classification: majority(coach.map(e => e.classification), COACH_ORDER),
    falsifiable: majority(coach.flatMap(e => (e.falsifiable === undefined ? [] : [e.falsifiable]))),
    verdict: majority(coach.flatMap(e => (e.verdict === undefined ? [] : [e.verdict]))),
  };
  const planner = fixtures.filter(f => f.feature === 'planner');
  const plannerMajorityActionType = majority(planner.flatMap(f => (f.expected as PlannerExpected).actionTypes ?? []));

  const lines: ResultLine[] = [];
  const line = (f: Fixture, model: string, rule: string, rep: number, output: unknown): ResultLine => ({
    harnessRun: 'baseline',
    commit: options.commit ?? null,
    timestamp: new Date(0).toISOString(),
    feature: f.feature as Feature,
    fixtureId: f.id,
    corpus: f.corpus ?? null,
    example: false,
    model,
    provider: 'baseline',
    modelId: rule,
    rep,
    status: 'completed',
    error: null,
    failureKind: null,
    attempts: 1,
    infraErrors: 0,
    throttledMs: 0,
    durationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    output,
    proposals: [],
    dropped: [],
    trace: null,
    expected: f.expected,
    check: null,
  });

  for (const f of linkage) {
    const scope = scopeOf(f);
    const n = targets(f);
    const perTarget = (pick: (h: string) => boolean) =>
      Array.from({ length: n }, () => scope.filter(pick).map(link)).flat();
    lines.push(line(f, 'baseline:none', 'no suggestions', 1, { suggestions: [] }));
    lines.push(line(f, 'baseline:all', 'link every hypothesis in scope', 1, { suggestions: perTarget(() => true) }));
    if (relatedShare !== null) {
      const random = mulberry32((options.seed ^ hashString(f.id)) >>> 0);
      for (let rep = 1; rep <= RANDOM_REPS; rep++) {
        lines.push(
          line(f, 'baseline:random', `link each hypothesis with p=${relatedShare.toFixed(4)}`, rep, {
            suggestions: perTarget(() => random() < relatedShare),
          }),
        );
      }
    }
  }
  for (const f of fixtures.filter(x => x.feature === 'coach')) {
    lines.push(
      line(f, 'baseline:majority', 'most frequent labeled class', 1, {
        classification: coachMajority.classification,
        falsifiable: coachMajority.falsifiable,
        verdict: coachMajority.verdict,
      }),
    );
  }
  for (const f of planner) {
    const corpus = corpusOf(f);
    const h = corpus ? effectiveHypotheses(corpus, f).find(x => x.key === (f.input as { hypothesis: string }).hypothesis) : undefined;
    lines.push(
      line(f, 'baseline:majority', 'one action of the most frequent labeled type', 1, {
        profile: h ? strategyProfile(h.uncertainty, h.impact).profile : null,
        actions: plannerMajorityActionType ? [{ actionType: plannerMajorityActionType }] : [],
        warnings: [],
      }),
    );
  }

  return {
    lines,
    info: { relatedShare, randomReps: RANDOM_REPS, coachMajority, plannerMajorityActionType, seed: options.seed },
  };
}
