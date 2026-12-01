import { designPlan } from '../../src/planner/design';
import { runAdapter } from '../harness/features';
import { seedCorpus } from '../harness/seed';
import type { Fixture, PlannerFixture } from '../harness/types';
import { capturingRegistry, context, exampleCorpus, exampleFixture, exampleFixtures } from './helpers';

/**
 * The model must never see the answer key: the team's plans for a planner fixture, or the
 * dataset's own labels and notes. Prompts carry UUIDs, never the readable dataset keys.
 */

const DATASET_KEY = /\bEX-H\d+(-P\d+)?\b/;

async function promptsFor(fixture: Fixture): Promise<string[]> {
  const corpus = fixture.corpus ? exampleCorpus() : null;
  const { registry, calls } = capturingRegistry();
  const ctx = await context(corpus, registry);
  try {
    const result = await runAdapter(ctx, fixture);
    expect(result.status).not.toBe('failed');
  } finally {
    await ctx.knex.destroy();
  }
  expect(calls.length).toBeGreaterThan(0);
  return calls.map(c => `${c.system}\n${c.prompt}`);
}

describe('no answer leakage into prompts', () => {
  const plannerFixture = exampleFixture<PlannerFixture>('planner', 'example-planner-h01');
  const targetPlans = exampleCorpus().hypotheses.find(h => h.key === plannerFixture.input.hypothesis)!.plans!;

  it('has reference plans to hide (sanity check of the example data)', () => {
    expect(targetPlans.length).toBeGreaterThan(0);
  });

  it('never shows the planner the plans the team wrote', async () => {
    const prompts = (await promptsFor(plannerFixture)).join('\n');
    for (const plan of targetPlans) {
      expect(prompts).not.toContain(plan.description);
      expect(prompts).not.toContain(plan.expectedOutcome);
    }
  });

  it('would detect the leak if the plans were seeded (positive control)', async () => {
    const corpus = exampleCorpus();
    const { registry, calls } = capturingRegistry();
    const ctx = await context(corpus, registry);
    try {
      await seedCorpus(ctx.knex, corpus, plannerFixture, ctx.keys); // plans included on purpose
      await designPlan(
        { knex: ctx.knex, logger: ctx.logger, config: ctx.config, models: ctx.models },
        ctx.keys.id(plannerFixture.input.hypothesis),
        null,
      );
    } finally {
      await ctx.knex.destroy();
    }
    const prompts = calls.map(c => c.prompt).join('\n');
    expect(prompts).toContain(targetPlans[0].description);
  });

  it.each(exampleFixtures().map(f => [f.id, f] as const))(
    '%s: prompts contain no dataset keys or fixture notes',
    async (_id, fixture) => {
      const prompts = await promptsFor(fixture);
      const notes = fixture.notes ?? '\u0000no notes';
      for (const prompt of prompts) {
        expect(prompt).not.toMatch(DATASET_KEY);
        expect(prompt).not.toContain(notes);
      }
    },
  );
});
