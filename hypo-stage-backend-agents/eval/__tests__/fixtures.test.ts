import fs from 'fs';
import path from 'path';
import { CLASSIFICATIONS } from '../../src/coach/schemas';
import {
  ACTION_TYPES,
  CLOSED_STATUSES,
  HYPOTHESIS_STATUSES,
  LIKERT_SCALE,
} from '../../src/domain/archhypo';
import { EVIDENCE_TYPES, ISSUE_CLASSIFICATIONS } from '../../src/issues/schemas';
import { SUGGESTION_KINDS } from '../../src/store/suggestions';
import { effectiveHypotheses } from '../harness/seed';
import type { Corpus, ExpectedSuggestion, Feature, Fixture, LinkageExpected } from '../harness/types';
import { FEATURES } from '../harness/types';
import { EVAL_DIR } from './helpers';

/**
 * Static checks on the real fixtures (not the examples): every key, enum value and label shape
 * is one the harness and the backend accept, and the rules of LABELING.md that can be checked
 * mechanically hold.
 */

const DATASET = path.join(EVAL_DIR, 'dataset');
const EXPECTED_COUNTS: Record<Feature, number> = { pr: 29, issue: 10, coach: 45, planner: 27 };
const PLANNER_LEAKS = ['HC-H05', 'HC-H06', 'HC-H07'];
const DIRECTIONS = ['down', 'same', 'up'];
const HC_PREFIX = /^hc-(h\d{2})-/;

const defined = <T>(...values: Array<T | undefined>): T[] => values.filter((v): v is T => v !== undefined);

const corpora = new Map<string, Corpus>(
  fs
    .readdirSync(path.join(DATASET, 'corpora'))
    .map(f => JSON.parse(fs.readFileSync(path.join(DATASET, 'corpora', f), 'utf8')) as Corpus)
    .map(c => [c.id, c]),
);

const fixtures: Array<{ file: string; dir: string; fixture: Fixture }> = FEATURES.flatMap(dir =>
  fs
    .readdirSync(path.join(DATASET, dir))
    .filter(f => f.endsWith('.json'))
    .map(file => ({ file, dir, fixture: JSON.parse(fs.readFileSync(path.join(DATASET, dir, file), 'utf8')) as Fixture }))
    .filter(x => !x.fixture.example),
);

it('has the planned number of real fixtures per feature, with unique ids', () => {
  for (const feature of FEATURES) {
    expect(fixtures.filter(x => x.fixture.feature === feature)).toHaveLength(EXPECTED_COUNTS[feature]);
  }
  const ids = fixtures.map(x => x.fixture.id);
  expect(new Set(ids).size).toBe(ids.length);
});

describe.each(fixtures.map(x => [x.fixture.id, x] as const))('fixture %s', (_id, { file, dir, fixture }) => {
  const corpus = fixture.corpus ? corpora.get(fixture.corpus) : undefined;
  const keys = new Set(corpus?.hypotheses.map(h => h.key) ?? []);
  const planOwner = new Map(corpus?.hypotheses.flatMap(h => (h.plans ?? []).map(p => [p.key, h.key] as const)) ?? []);

  it('is named after its id, stored under its feature, and cites its source', () => {
    expect(file).toBe(`${fixture.id}.json`);
    expect(dir).toBe(fixture.feature);
    expect(fixture.notes).toMatch(/^(Borderline: .*)?Source: /);
    expect(fixture.feature === 'coach' || corpus !== undefined).toBe(true);
  });

  it('is tagged with the structural patterns of the hypotheses it is about', () => {
    const hc = corpora.get('hypostage-case-study')!;
    const pattern = new Map(hc.hypotheses.map(h => [h.key, h.curation?.pattern as string | undefined]));
    let about: string[] = [];
    if (fixture.feature === 'pr' || fixture.feature === 'issue') about = fixture.expected.related;
    if (fixture.feature === 'planner') about = [fixture.input.hypothesis];
    if (fixture.feature === 'coach') about = defined(fixture.id.match(HC_PREFIX)?.[1]).map(h => `HC-${h.toUpperCase()}`);
    const tags = [...new Set(defined(...about.map(h => pattern.get(h))))].sort();
    expect(fixture.patterns ?? []).toEqual(tags);
  });

  it('overrides only known hypotheses with valid values', () => {
    for (const [key, o] of Object.entries(fixture.hypotheses ?? {})) {
      expect(keys).toContain(key);
      for (const level of [o.uncertainty, o.impact].filter(v => v !== undefined)) expect(LIKERT_SCALE).toContain(level);
      for (const s of [o.status].filter(v => v !== undefined)) expect(HYPOTHESIS_STATUSES).toContain(s);
    }
  });

  if (fixture.feature === 'pr' || fixture.feature === 'issue') {
    const expected: LinkageExpected = fixture.expected;
    const labels: ExpectedSuggestion[] = [...(expected.suggestions ?? []), ...(expected.acceptable ?? [])];
    const effective = new Map(effectiveHypotheses(corpus!, fixture).map(h => [h.key, h]));
    const merged = fixture.feature === 'pr' ? fixture.input.merged : false;

    it('labels only known hypotheses and plannings, with valid values', () => {
      for (const h of expected.related) expect(keys).toContain(h);
      for (const s of labels) {
        expect(keys).toContain(s.hypothesis);
        expect(SUGGESTION_KINDS).toContain(s.kind);
        for (const planning of defined(s.planning)) expect(planOwner.get(planning)).toBe(s.hypothesis);
        for (const status of defined(s.status)) expect(HYPOTHESIS_STATUSES).toContain(status);
        for (const actionType of defined(s.actionType)) expect(ACTION_TYPES).toContain(actionType);
        for (const evidenceType of defined(s.evidenceType)) expect(EVIDENCE_TYPES).toContain(evidenceType);
        for (const level of [s.uncertainty, s.impact].filter(v => v !== undefined)) expect(LIKERT_SCALE).toContain(level);
        for (const d of [s.uncertaintyDirection, s.impactDirection].filter(v => v !== undefined)) {
          expect(DIRECTIONS).toContain(d);
        }
      }
    });

    it('requires suggestions only for related hypotheses that are open', () => {
      for (const s of expected.suggestions ?? []) expect(expected.related).toContain(s.hypothesis);
      for (const h of expected.related) expect(CLOSED_STATUSES).not.toContain(effective.get(h)?.status ?? 'Open');
      // R1: every related hypothesis has a required link.
      for (const h of expected.related) {
        expect((expected.suggestions ?? []).some(s => s.hypothesis === h && s.kind === 'link')).toBe(true);
      }
    });

    it('labels status changes and completions only where the pipeline can propose them', () => {
      const required = expected.suggestions ?? [];
      const unmergedPr = fixture.feature === 'pr' && !merged;
      expect(required.filter(s => unmergedPr && (s.kind === 'status_change' || s.effect === 'completes'))).toEqual([]);
      // Issue triage proposes links, Trigger-Fired and evidence alerts only.
      const issueAllowed = (s: ExpectedSuggestion) =>
        ['link', 'evidence_alert'].includes(s.kind) || (s.kind === 'status_change' && s.status === 'Trigger-Fired');
      expect(required.filter(s => fixture.feature === 'issue' && !issueAllowed(s))).toEqual([]);
    });
  }

  if (fixture.feature === 'issue') {
    it('uses valid evidence types and classifications for the issues it contains', () => {
      const numbers = fixture.input.events.map(e => String(e.issue.number));
      for (const e of fixture.expected.evidence ?? []) {
        expect(keys).toContain(e.hypothesis);
        expect(EVIDENCE_TYPES).toContain(e.evidenceType);
      }
      for (const [n, c] of Object.entries(fixture.expected.classifications ?? {})) {
        expect(numbers).toContain(n);
        expect(ISSUE_CLASSIFICATIONS).toContain(c);
      }
    });
  }

  if (fixture.feature === 'coach') {
    it('uses a valid classification and verdict', () => {
      expect(CLASSIFICATIONS).toContain(fixture.expected.classification);
      expect([undefined, 'ok', 'needs_work']).toContain(fixture.expected.verdict);
    });
  }

  if (fixture.feature === 'planner') {
    it('targets a known hypothesis, hides leaking notes, and references the team plan', () => {
      const target = fixture.input.hypothesis;
      expect(keys).toContain(target);
      expect(PLANNER_LEAKS.includes(target) ? fixture.hypotheses?.[target]?.notes : null).toBeNull();
      const plans = corpus!.hypotheses.find(h => h.key === target)!.plans ?? [];
      expect(fixture.expected.actionTypes ?? []).toEqual(plans.map(p => p.actionType));
    });
  }
});
