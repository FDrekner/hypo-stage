import type { NormalizedSuggestion } from '../harness/features';
import { checkResult, direction, isObject, jaccard, levelDirection, matches, unique } from '../harness/check';
import type {
  AdapterResult,
  CoachExpected,
  Corpus,
  ExpectedSuggestion,
  Fixture,
  IssueExpected,
  LevelDirection,
  LinkageExpected,
  PlannerExpected,
  ResultLine,
} from '../harness/types';

/**
 * Grades one result line against a label, with the matching rules of harness/check.ts. Unlike the
 * harness's `check`, it returns counts (true positives, false negatives, false positives) so that
 * metrics can be summed over fixtures.
 */

export interface Ratio {
  correct: number;
  total: number;
}

export interface KindCounts {
  tp: number;
  fn: number;
  fp: number;
  /** Acceptable suggestions: counted nowhere in precision or recall. */
  acceptable: number;
}

export interface LinkageGrade {
  feature: 'pr' | 'issue';
  pass: boolean;
  /** Per suggestion kind: TP and FN by the label's kind, FP and acceptable by the suggestion's kind. */
  kinds: Record<string, KindCounts>;
  /** Hypotheses that received suggestions, against the label's related set. */
  related: { tp: number; fp: number; fn: number };
  /** Required reassessments whose hypothesis got a reassessment: was the direction right? */
  reassessDirection: Ratio;
  /** Required reassessments with an exact level, among those whose hypothesis got a reassessment. */
  reassessLevel: Ratio;
  /** Required progress labels with an effect, among those whose plan got a progress suggestion. */
  progressEffect: Ratio;
  /** Issues: labeled evidence found with the right type. */
  evidence: Ratio;
  /** Issues: labeled classifications. */
  classification: Ratio;
  /** Required labels left unmatched (for the false-drop analysis). */
  missed: ExpectedSuggestion[];
  /** Identity of each suggestion, for consistency across repetitions. */
  identities: string[];
}

export interface CoachGrade {
  feature: 'coach';
  pass: boolean;
  expected: string;
  predicted: string | null;
  correct: boolean;
  /** Agreement on falsifiability; null when the label does not set it. */
  falsifiable: boolean | null;
  borderline: boolean;
}

export interface PlannerGrade {
  feature: 'planner';
  pass: boolean;
  actionTypes: string[];
  /** Jaccard index against the team's plan; null without a reference plan. */
  jaccard: number | null;
  /** Share of the team's action types the plan includes (extra types are not penalized); null without a reference. */
  coverage: number | null;
  warnings: number;
}

export type Grade = LinkageGrade | CoachGrade | PlannerGrade;

const emptyCounts = (): KindCounts => ({ tp: 0, fn: 0, fp: 0, acceptable: 0 });
const ratio = (): Ratio => ({ correct: 0, total: 0 });

/** Identity of a suggestion: what it proposes, without its wording. */
export function suggestionIdentity(s: NormalizedSuggestion): string {
  const p = s.payload ?? {};
  const field = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '');
  return [s.hypothesis, s.kind, s.planning ?? '', field('effect'), field('status'), field('actionType'), field('uncertainty'), field('impact')].join('|');
}

const isCarried = (s: NormalizedSuggestion) => s.kind === 'new_planning' && isObject(s.payload?.previous);


/** Grades suggestions against a pull request or issue label (suggestions part only). */
export function gradeSuggestions(
  feature: 'pr' | 'issue',
  expected: LinkageExpected,
  suggestions: NormalizedSuggestion[],
): LinkageGrade {
  const kinds: Record<string, KindCounts> = {};
  const counts = (kind: string) => (kinds[kind] ??= emptyCounts());

  const matched = new Set<number>();
  const missed: ExpectedSuggestion[] = [];
  for (const e of expected.suggestions ?? []) {
    const index = suggestions.findIndex((s, i) => !matched.has(i) && matches(e, s));
    if (index >= 0) {
      matched.add(index);
      counts(e.kind).tp++;
    } else {
      missed.push(e);
      counts(e.kind).fn++;
    }
  }
  const unlisted: NormalizedSuggestion[] = [];
  suggestions.forEach((s, i) => {
    if (matched.has(i)) return;
    if ((expected.acceptable ?? []).some(a => matches(a, s))) counts(s.kind).acceptable++;
    else {
      counts(s.kind).fp++;
      unlisted.push(s);
    }
  });

  const expectedRelated = unique(expected.related);
  const actualRelated = unique(suggestions.map(s => s.hypothesis));
  const missingRelated = expectedRelated.filter(h => !actualRelated.includes(h));
  // As in the harness: a hypothesis outside `related` is an error only with an unlisted suggestion.
  const extraRelated = actualRelated.filter(h => !expectedRelated.includes(h) && unlisted.some(s => s.hypothesis === h));
  const related = {
    tp: expectedRelated.length - missingRelated.length,
    fp: extraRelated.length,
    fn: missingRelated.length,
  };

  const reassessDirection = ratio();
  const reassessLevel = ratio();
  const progressEffect = ratio();
  for (const e of expected.suggestions ?? []) {
    if (e.kind === 'reassessment') {
      const candidates = suggestions.filter(s => s.hypothesis === e.hypothesis && (s.kind === 'reassessment' || isCarried(s)));
      if (candidates.length === 0) continue;
      const wanted = (c: NormalizedSuggestion, field: 'uncertainty' | 'impact'): LevelDirection | undefined => {
        const given = field === 'uncertainty' ? e.uncertaintyDirection : e.impactDirection;
        if (given) return given;
        const previous = isObject(c.payload.previous) ? c.payload.previous[field] : undefined;
        return e[field] !== undefined ? (levelDirection(previous, e[field]) ?? undefined) : undefined;
      };
      const hasDirection = candidates.some(c => wanted(c, 'uncertainty') || wanted(c, 'impact'));
      if (hasDirection) {
        reassessDirection.total++;
        const ok = candidates.some(c =>
          (['uncertainty', 'impact'] as const).every(f => {
            const w = wanted(c, f);
            return w === undefined || direction(c.payload, f) === w;
          }),
        );
        if (ok) reassessDirection.correct++;
      }
      if (e.uncertainty !== undefined || e.impact !== undefined) {
        reassessLevel.total++;
        const ok = candidates.some(
          c =>
            (e.uncertainty === undefined || c.payload.uncertainty === e.uncertainty) &&
            (e.impact === undefined || c.payload.impact === e.impact),
        );
        if (ok) reassessLevel.correct++;
      }
    }
    if (e.kind === 'planning_progress' && e.planning !== undefined && e.effect !== undefined) {
      const candidates = suggestions.filter(
        s => s.kind === 'planning_progress' && s.hypothesis === e.hypothesis && s.planning === e.planning,
      );
      if (candidates.length === 0) continue;
      progressEffect.total++;
      if (candidates.some(c => c.payload.effect === e.effect)) progressEffect.correct++;
    }
  }

  return {
    feature,
    pass: missingRelated.length === 0 && extraRelated.length === 0 && missed.length === 0 && unlisted.length === 0,
    kinds,
    related,
    reassessDirection,
    reassessLevel,
    progressEffect,
    evidence: ratio(),
    classification: ratio(),
    missed,
    identities: [...new Set(suggestions.map(suggestionIdentity))].sort(),
  };
}

type Output = Record<string, any>;

function gradeIssueParts(grade: LinkageGrade, expected: IssueExpected, output: Output): LinkageGrade {
  let pass = grade.pass;
  const evidence = ratio();
  const classification = ratio();
  const observations: Array<{ number: number; classification: string | null; related: Array<{ hypothesis: string; evidenceType: string }> }> =
    output.observations ?? [];
  if (expected.evidence) {
    const actual = observations.flatMap(o => o.related ?? []);
    for (const e of expected.evidence) {
      evidence.total++;
      if (actual.some(a => a.hypothesis === e.hypothesis && a.evidenceType === e.evidenceType)) evidence.correct++;
    }
    pass = pass && evidence.correct === evidence.total;
  }
  if (expected.classifications) {
    const byNumber = new Map(observations.map(o => [String(o.number), o.classification]));
    for (const [n, c] of Object.entries(expected.classifications)) {
      classification.total++;
      if (byNumber.get(n) === c) classification.correct++;
    }
    pass = pass && classification.correct === classification.total;
  }
  return { ...grade, pass, evidence, classification };
}

/** Share of the reference action types present in the plan, as sets (1 for an empty reference). */
export function typeCoverage(reference: string[], actual: string[]): number {
  const ref = new Set(reference);
  if (ref.size === 0) return 1;
  const got = new Set(actual);
  return [...ref].filter(t => got.has(t)).length / ref.size;
}

/** Grades a result line. `expected` defaults to the fixture's current label. */
export function gradeLine(
  line: ResultLine,
  fixture: Fixture,
  corpus: Corpus | null,
  expected: unknown = fixture.expected,
): Grade {
  // A run that failed produced nothing a team would see: an empty output.
  const failed = line.status === 'failed';
  const output: Output = failed ? {} : ((line.output ?? {}) as Output);
  switch (fixture.feature) {
    // A failed run never passes, as in the harness, even on a negative fixture.
    case 'pr': {
      const g = gradeSuggestions('pr', expected as LinkageExpected, output.suggestions ?? []);
      return failed ? { ...g, pass: false } : g;
    }
    case 'issue': {
      const e = expected as IssueExpected;
      const g = gradeIssueParts(gradeSuggestions('issue', e, output.suggestions ?? []), e, output);
      return failed ? { ...g, pass: false } : g;
    }
    case 'coach': {
      const e = expected as CoachExpected;
      const predicted = typeof output.classification === 'string' ? output.classification : null;
      const correct = predicted === e.classification;
      const falsifiable = e.falsifiable === undefined ? null : output.falsifiable === e.falsifiable;
      const verdictOk = e.verdict === undefined || output.verdict === e.verdict;
      return {
        feature: 'coach',
        pass: !failed && correct && verdictOk && falsifiable !== false,
        expected: e.classification,
        predicted,
        correct,
        falsifiable,
        borderline: /^Borderline:/.test(fixture.notes ?? ''),
      };
    }
    case 'planner': {
      const e = expected as PlannerExpected;
      const actionTypes: string[] = (output.actions ?? []).map((a: { actionType: string }) => a.actionType);
      return {
        feature: 'planner',
        // Profile computed from the seeded levels, and at least one action (as in the harness).
        pass: checkResult({ ...fixture, expected: e } as Fixture, corpus, {
          status: line.status,
          output: line.output,
        } as AdapterResult)!.pass,
        actionTypes,
        jaccard: e.actionTypes ? jaccard(e.actionTypes, actionTypes) : null,
        coverage: e.actionTypes ? typeCoverage(e.actionTypes, actionTypes) : null,
        warnings: Array.isArray(output.warnings) ? output.warnings.length : 0,
      };
    }
    default:
      throw new Error(`Unknown feature in fixture ${(fixture as Fixture).id}`);
  }
}
