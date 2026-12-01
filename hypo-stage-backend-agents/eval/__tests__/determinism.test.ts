import { runAdapter } from '../harness/features';
import { KeyMap } from '../harness/ids';
import type { Fixture } from '../harness/types';
import { capturingRegistry, context, exampleCorpus, exampleFixtures } from './helpers';

/**
 * The PR and planner prompts end with "Today: <date>" (src/pipeline/prompts.ts,
 * src/planner/prompts.ts). That is the only volatile part; everything else must be identical.
 */
const normalize = (prompt: string) => prompt.replace(/Today: [\d-]{10}/g, 'Today: <date>');

async function promptsFor(fixture: Fixture): Promise<string[]> {
  const { registry, calls } = capturingRegistry();
  const ctx = await context(fixture.corpus ? exampleCorpus() : null, registry);
  try {
    await runAdapter(ctx, fixture);
  } finally {
    await ctx.knex.destroy();
  }
  return calls.map(c => normalize(`${c.system}\n${c.prompt}`));
}

describe('prompts are identical across runs', () => {
  it.each(exampleFixtures().map(f => [f.id, f] as const))('%s', async (_id, fixture) => {
    const first = await promptsFor(fixture);
    const second = await promptsFor(fixture);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });
});

describe('KeyMap', () => {
  const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('gives the same id for the same key and namespace, across instances', () => {
    expect(new KeyMap('propsep').id('PS-H03')).toBe(new KeyMap('propsep').id('PS-H03'));
  });

  it('gives different ids for different keys or namespaces', () => {
    const a = new KeyMap('propsep');
    expect(a.id('PS-H03')).not.toBe(a.id('PS-H04'));
    expect(a.id('PS-H03')).not.toBe(new KeyMap('catch').id('PS-H03'));
  });

  it('produces version-5 UUIDs', () => {
    expect(new KeyMap('x').id('k')).toMatch(UUID_V5);
  });

  it('maps ids back to keys', () => {
    const keys = new KeyMap('x');
    const id = keys.id('H1');
    expect(keys.key(id)).toBe('H1');
    expect(keys.key(null)).toBeNull();
    expect(keys.key(undefined)).toBeNull();
    expect(keys.key('00000000-0000-0000-0000-000000000000')).toBe('00000000-0000-0000-0000-000000000000');
  });

  it('rekeys nested values and leaves unknown UUIDs alone', () => {
    const keys = new KeyMap('x');
    const h = keys.id('H1');
    const p = keys.id('H1-P1');
    const unknown = '11111111-2222-4333-8444-555555555555';
    expect(keys.rekey({ a: h, list: [{ planning: p, text: `see ${h}` }], other: unknown })).toEqual({
      a: 'H1',
      list: [{ planning: 'H1-P1', text: 'see H1' }],
      other: unknown,
    });
    expect(keys.rekey(undefined)).toBeUndefined();
  });
});
