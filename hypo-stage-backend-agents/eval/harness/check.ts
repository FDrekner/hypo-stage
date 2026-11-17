import { LIKERT_SCALE } from '../../src/domain/archhypo';
import { strategyProfile } from '../../src/planner/strategy';
import type { NormalizedSuggestion } from './features';
import { effectiveHypotheses } from './seed';
import type {
  AdapterResult,
  CheckResult,
  Corpus,
  ExpectedSuggestion,
  Fixture,
  IssueExpected,
  LevelDirection,
  LinkageExpected,
} from './types';

/**
 * Quick per-fixture check, to spot problems while running. The metrics reported in the
 * text (F1, Jaccard, consistency, bootstrap intervals) are computed from the JSONL by
 * `yarn eval:analyze` (eval/analysis/), which reuses the matching rules below.
 */
export function checkResult(fixture: Fixture, corpus: Corpus | null, result: AdapterResult): CheckResult | null {
  if (result.status === 'failed') return { pass: false, details: { reason: 'run failed' } };
  const output = (result.output ?? {}) as Record<string, any>;
  switch (fixture.feature) {
    case 'pr':
      return checkLinkage(fixture.expected, output.suggestions ?? []);
    case 'issue':
      return checkIssue(fixture.expected, output);
    case 'coach': {
      const e = fixture.expected;
      const details: Record<string, unknown> = {
        classification: { expected: e.classification, actual: output.classification ?? null },
      };
      let pass = output.classification === e.classification;
      if (e.verdict !== undefined) {
        details.verdict = { expected: e.verdict, actual: output.verdict ?? null };
        pass = pass && output.verdict === e.verdict;
      }
      if (e.falsifiable !== undefined) {
        details.falsifiable = { expected: e.falsifiable, actual: output.falsifiable ?? null };
        pass = pass && output.falsifiable === e.falsifiable;
      }
      if (e.issueTypes) {
        details.issueTypes = {
          expected: e.issueTypes,
          actual: (output.issues ?? []).map((i: { type: string }) => i.type),
        };
      }
      return { pass, details };
    }
    case 'planner': {
      const h = corpus ? effectiveHypotheses(corpus, fixture).find(x => x.key === fixture.input.hypothesis) : null;
      const expectedProfile =
        fixture.expected.profile ?? (h ? strategyProfile(h.uncertainty, h.impact).profile : null);
      const actualTypes: string[] = (output.actions ?? []).map((a: { actionType: string }) => a.actionType);
      const details: Record<string, unknown> = {
        profile: { expected: expectedProfile, actual: output.profile ?? null },
        actions: actualTypes.length,
        warnings: output.warnings ?? [],
      };
      if (fixture.expected.actionTypes) {
        details.actionTypes = {
          reference: fixture.expected.actionTypes,
          actual: actualTypes,
          jaccard: jaccard(fixture.expected.actionTypes, actualTypes),
        };
      }
      return { pass: output.profile === expectedProfile && actualTypes.length > 0, details };
    }
    default:
      return null;
  }
}

function checkLinkage(expected: LinkageExpected, suggestions: NormalizedSuggestion[]): CheckResult {
  const matched = new Set<number>();
  const missingSuggestions: ExpectedSuggestion[] = [];
  for (const e of expected.suggestions ?? []) {
    const index = suggestions.findIndex((s, i) => !matched.has(i) && matches(e, s));
    if (index >= 0) matched.add(index);
    else missingSuggestions.push(e);
  }
  const leftover = suggestions.filter((_, i) => !matched.has(i));
  const isAcceptable = (s: NormalizedSuggestion) => (expected.acceptable ?? []).some(a => matches(a, s));
  const brief = (s: NormalizedSuggestion) => ({ hypothesis: s.hypothesis, kind: s.kind, planning: s.planning });
  const acceptedSuggestions = leftover.filter(isAcceptable).map(brief);
  const unlistedSuggestions = leftover.filter(s => !isAcceptable(s)).map(brief);

  const expectedRelated = unique(expected.related);
  const actualRelated = unique(suggestions.map(s => s.hypothesis));
  const missingRelated = expectedRelated.filter(h => !actualRelated.includes(h));
  // A hypothesis outside `related` is only an error when it got a suggestion that is not acceptable.
  const extraRelated = actualRelated.filter(
    h => !expectedRelated.includes(h) && unlistedSuggestions.some(s => s.hypothesis === h),
  );

  return {
    pass:
      missingRelated.length === 0 &&
      extraRelated.length === 0 &&
      missingSuggestions.length === 0 &&
      unlistedSuggestions.length === 0,
    details: {
      related: { expected: expectedRelated, actual: actualRelated },
      missingRelated,
      extraRelated,
      missingSuggestions,
      acceptedSuggestions,
      // Neither required nor acceptable: false positives.
      unlistedSuggestions,
    },
  };
}

function checkIssue(expected: IssueExpected, output: Record<string, any>): CheckResult {
  const base = checkLinkage(expected, output.suggestions ?? []);
  const details = { ...base.details };
  let pass = base.pass;

  if (expected.evidence) {
    const actual: Array<{ hypothesis: string; evidenceType: string }> = (output.observations ?? []).flatMap(
      (o: { related: Array<{ hypothesis: string; evidenceType: string }> }) => o.related,
    );
    const missing = expected.evidence.filter(
      e => !actual.some(a => a.hypothesis === e.hypothesis && a.evidenceType === e.evidenceType),
    );
    details.evidence = { expected: expected.evidence, actual, missing };
    pass = pass && missing.length === 0;
  }
  if (expected.classifications) {
    const byNumber = new Map<string, string | null>(
      (output.observations ?? []).map((o: { number: number; classification: string | null }) => [
        String(o.number),
        o.classification,
      ]),
    );
    const wrong = Object.entries(expected.classifications)
      .filter(([n, c]) => byNumber.get(n) !== c)
      .map(([n, c]) => ({ issue: Number(n), expected: c, actual: byNumber.get(n) ?? null }));
    details.classifications = { wrong };
    pass = pass && wrong.length === 0;
  }
  return { pass, details };
}

export const PAYLOAD_FIELDS = ['effect', 'uncertainty', 'impact', 'status', 'actionType', 'evidenceType'] as const;

export function matches(e: ExpectedSuggestion, s: NormalizedSuggestion): boolean {
  if (e.hypothesis !== s.hypothesis) return false;
  // When no planning anchors it, the pipeline carries a reassessment inside the new planning
  // (its payload then has `previous`); a reassessment label accepts that form too.
  const carried = e.kind === 'reassessment' && s.kind === 'new_planning' && isObject(s.payload.previous);
  if (e.kind !== s.kind && !carried) return false;
  if (e.planning !== undefined && e.planning !== s.planning) return false;
  // A reassessment matches on the direction of each level (rule R3). An exact level in the label
  // is the team's calibration: it is turned into the direction it implies from the seeded level
  // (`previous`) and is otherwise graded only by the level-accuracy metric.
  const exact = e.kind === 'reassessment' ? PAYLOAD_FIELDS.filter(f => f !== 'uncertainty' && f !== 'impact') : PAYLOAD_FIELDS;
  if (!exact.every(f => e[f] === undefined || e[f] === s.payload[f])) return false;
  return (['uncertainty', 'impact'] as const).every(field => {
    const wanted = expectedDirection(e, s, field);
    if (wanted === undefined) return true;
    // An exact level whose direction can't be derived (no previous level) never matches.
    return wanted !== null && direction(s.payload, field) === wanted;
  });
}

/**
 * Direction a label asks for: the explicit one, or, for a reassessment with an exact level, the
 * direction from the suggestion's previous level to it (null when that can't be known).
 */
function expectedDirection(
  e: ExpectedSuggestion,
  s: NormalizedSuggestion,
  field: 'uncertainty' | 'impact',
): LevelDirection | null | undefined {
  const given = field === 'uncertainty' ? e.uncertaintyDirection : e.impactDirection;
  if (given !== undefined) return given;
  if (e.kind !== 'reassessment' || e[field] === undefined) return undefined;
  const previous = isObject(s.payload.previous) ? s.payload.previous[field] : undefined;
  return levelDirection(previous, e[field]);
}

/** Direction from one Likert level to another; null if either is not a level. */
export function levelDirection(from: unknown, to: unknown): LevelDirection | null {
  const a = LIKERT_SCALE.indexOf(from as (typeof LIKERT_SCALE)[number]);
  const b = LIKERT_SCALE.indexOf(to as (typeof LIKERT_SCALE)[number]);
  if (a < 0 || b < 0) return null;
  if (b < a) return 'down';
  return b > a ? 'up' : 'same';
}

/** Direction of a reassessment from its payload (`previous` level to new level); null if unknown. */
export function direction(payload: Record<string, unknown>, field: 'uncertainty' | 'impact'): LevelDirection | null {
  const previous = isObject(payload.previous) ? payload.previous[field] : undefined;
  return levelDirection(previous, payload[field]);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function jaccard(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  const union = new Set([...A, ...B]);
  if (union.size === 0) return 1;
  let both = 0;
  for (const x of A) if (B.has(x)) both++;
  return both / union.size;
}
