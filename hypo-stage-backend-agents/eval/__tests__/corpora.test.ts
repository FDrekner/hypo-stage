import fs from 'fs';
import path from 'path';
import {
  ACTION_TYPES,
  HYPOTHESIS_STATUSES,
  LIKERT_SCALE,
  MAX_TEXT_LENGTH,
  QUALITY_ATTRIBUTES,
  SOURCE_TYPES,
} from '../../src/domain/archhypo';
import { runAdapter } from '../harness/features';
import { seedCorpus } from '../harness/seed';
import type { Corpus, Fixture, PlannerFixture, PrFixture } from '../harness/types';
import { capturingRegistry, context, EVAL_DIR } from './helpers';

/**
 * The real corpora, transcribed from the published studies. These tests check that every value
 * is one the backend accepts, and that the provenance kept in `curation` never reaches the
 * database or a prompt.
 */

const CORPORA_DIR = path.join(EVAL_DIR, 'dataset', 'corpora');
const EXPECTED_COUNTS: Record<string, { hypotheses: number; plans: number }> = {
  'catch-solve': { hypotheses: 4, plans: 7 },
  propsep: { hypotheses: 10, plans: 19 },
  'hypostage-case-study': { hypotheses: 13, plans: 14 },
};
const ENTITY_REF = /^[a-z]+:[a-z0-9-]+\/[a-z0-9-]+$/;

function load(id: string): Corpus {
  return JSON.parse(fs.readFileSync(path.join(CORPORA_DIR, `${id}.json`), 'utf8'));
}

/** Every string inside the corpus's curation blocks that is long enough to be distinctive. */
function curationStrings(corpus: Corpus): string[] {
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.length >= 25) found.push(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const h of corpus.hypotheses) {
    walk(h.curation);
    for (const p of h.plans ?? []) walk(p.curation);
  }
  return found;
}

const real = fs
  .readdirSync(CORPORA_DIR)
  .filter(f => f.endsWith('.json'))
  .map(f => f.replace(/\.json$/, ''))
  .filter(id => !load(id).example)
  .sort();

it('finds exactly the three real corpora', () => {
  expect(real).toEqual(Object.keys(EXPECTED_COUNTS).sort());
});

describe.each(real)('corpus %s', id => {
  const corpus = load(id);
  const plans = corpus.hypotheses.flatMap(h => h.plans ?? []);

  it('has its id, sources and the expected number of hypotheses and plans', () => {
    expect(corpus.id).toBe(id);
    expect(corpus.sources?.length).toBeGreaterThan(0);
    expect(corpus.hypotheses).toHaveLength(EXPECTED_COUNTS[id].hypotheses);
    expect(plans).toHaveLength(EXPECTED_COUNTS[id].plans);
  });

  it('uses only values the backend accepts', () => {
    for (const h of corpus.hypotheses) {
      expect(LIKERT_SCALE).toContain(h.uncertainty);
      expect(LIKERT_SCALE).toContain(h.impact);
      expect(HYPOTHESIS_STATUSES).toContain(h.status ?? 'Open');
      expect(SOURCE_TYPES).toContain(h.sourceType ?? 'Other');
      for (const qa of h.qualityAttributes ?? []) expect(QUALITY_ATTRIBUTES).toContain(qa);
      expect(h.statement.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    }
    for (const p of plans) {
      expect(ACTION_TYPES).toContain(p.actionType);
      expect(p.description.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
      expect(p.expectedOutcome.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    }
    const dates = plans.flatMap(p => (p.targetDate ? [p.targetDate] : []));
    for (const d of dates) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('has unique keys, plan keys under their hypothesis, and well-formed entity refs', () => {
    const keys = [...corpus.hypotheses.map(h => h.key), ...plans.map(p => p.key)];
    expect(new Set(keys).size).toBe(keys.length);
    for (const h of corpus.hypotheses) {
      for (const p of h.plans ?? []) expect(p.key.startsWith(`${h.key}-P`)).toBe(true);
      for (const ref of h.entityRefs ?? []) expect(corpus.entityRefs).toContain(ref);
    }
    for (const ref of corpus.entityRefs) expect(ref).toMatch(ENTITY_REF);
  });

  it('records the provenance of every hypothesis', () => {
    for (const h of corpus.hypotheses) expect(h.curation?.source).toEqual(expect.any(String));
  });

  it('tags structural patterns B1–B5 only in the case study, where they are defined', () => {
    const tagged = corpus.hypotheses.filter(h => h.curation?.pattern !== undefined);
    for (const h of tagged) expect(['B1', 'B2', 'B3', 'B4', 'B5']).toContain(h.curation?.pattern);
    expect(tagged).toHaveLength(id === 'hypostage-case-study' ? 11 : 0);
  });

  it('seeds without curation data reaching the database', async () => {
    const fixture: PrFixture = {
      id: `${id}-seed`,
      feature: 'pr',
      corpus: id,
      input: { merged: true, title: 't', files: [] },
      expected: { related: [] },
    };
    const { registry } = capturingRegistry();
    const ctx = await context(corpus, registry);
    try {
      await seedCorpus(ctx.knex, corpus, fixture, ctx.keys);
      const tables: Array<{ name: string }> = await ctx.knex
        .select('name')
        .from('sqlite_master')
        .where('type', 'table');
      let dump = '';
      for (const { name } of tables) dump += JSON.stringify(await ctx.knex(name).select());
      for (const h of corpus.hypotheses) expect(dump).toContain(h.statement.slice(0, 40));
      for (const s of curationStrings(corpus)) expect(dump).not.toContain(s);
    } finally {
      await ctx.knex.destroy();
    }
  });

  it('never shows curation data in a prompt (pull request and planner)', async () => {
    const target = corpus.hypotheses.find(h => (h.plans ?? []).length > 0)!;
    const fixtures: Fixture[] = [
      {
        id: `${id}-pr`,
        feature: 'pr',
        corpus: id,
        input: { merged: true, title: 'Refactor', body: 'Touches the main flows.', files: [{ filename: 'a.ts', patch: '+x' }] },
        expected: { related: [] },
      } as PrFixture,
      { id: `${id}-planner`, feature: 'planner', corpus: id, input: { hypothesis: target.key }, expected: {} } as PlannerFixture,
    ];
    const curation = curationStrings(corpus);
    expect(curation.length).toBeGreaterThan(0);
    for (const fixture of fixtures) {
      const { registry, calls } = capturingRegistry();
      const ctx = await context(corpus, registry);
      try {
        await runAdapter(ctx, fixture);
      } finally {
        await ctx.knex.destroy();
      }
      expect(calls.length).toBeGreaterThan(0);
      const prompts = calls.map(c => `${c.system}\n${c.prompt}`).join('\n');
      for (const s of curation) expect(prompts).not.toContain(s);
    }
  });
});
