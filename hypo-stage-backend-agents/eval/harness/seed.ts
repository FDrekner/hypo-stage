import type { Knex } from 'knex';
import { insertHypothesis, insertPlanning } from '../../src/__testUtils__/fixtures';
import type { Corpus, CorpusHypothesis, Fixture } from './types';
import type { KeyMap } from './ids';

export interface SeedOptions {
  /** Hypotheses seeded without their technical plans (planner fixtures: no answer leakage). */
  withoutPlans?: string[];
}

/** Applies the fixture's per-hypothesis overrides to the corpus. */
export function effectiveHypotheses(corpus: Corpus, fixture: Fixture): CorpusHypothesis[] {
  const overrides = fixture.hypotheses ?? {};
  for (const key of Object.keys(overrides)) {
    if (!corpus.hypotheses.some(h => h.key === key)) {
      throw new Error(`Fixture ${fixture.id} overrides unknown hypothesis ${key}`);
    }
  }
  return corpus.hypotheses.map(h => ({ ...h, ...(overrides[h.key] ?? {}) }));
}

/** Inserts the corpus hypotheses and plans into a fresh database. */
export async function seedCorpus(
  knex: Knex,
  corpus: Corpus,
  fixture: Fixture,
  keys: KeyMap,
  options: SeedOptions = {},
): Promise<void> {
  for (const h of effectiveHypotheses(corpus, fixture)) {
    const entityRefs = h.entityRefs ?? corpus.entityRefs;
    await insertHypothesis(knex, {
      id: keys.id(h.key),
      statement: h.statement,
      sourceType: h.sourceType ?? 'Other',
      qualityAttributes: JSON.stringify(h.qualityAttributes ?? []),
      uncertainty: h.uncertainty,
      impact: h.impact,
      status: h.status ?? 'Open',
      entityRefs: JSON.stringify(entityRefs),
      notes: h.notes ?? null,
    });
    if (options.withoutPlans?.includes(h.key)) continue;
    for (const p of h.plans ?? []) {
      await insertPlanning(knex, {
        id: keys.id(p.key),
        hypothesisId: keys.id(h.key),
        entityRef: p.entityRef ?? entityRefs[0],
        actionType: p.actionType,
        description: p.description,
        expectedOutcome: p.expectedOutcome,
        targetDate: p.targetDate ?? '2027-01-01',
      });
    }
  }
}
