import { checkResult } from '../harness/check';
import type { NormalizedSuggestion } from '../harness/features';
import type {
  AdapterResult,
  CoachFixture,
  Corpus,
  ExpectedSuggestion,
  IssueFixture,
  PlannerFixture,
  PrFixture,
} from '../harness/types';
import { exampleCorpus } from './helpers';

function result(output: unknown, status: AdapterResult['status'] = 'completed'): AdapterResult {
  return { status, error: null, output, dropped: [], proposals: [], trace: null, inputTokens: 0, outputTokens: 0 };
}

function suggestion(
  hypothesis: string,
  kind: string,
  extra: { planning?: string | null; payload?: Record<string, unknown> } = {},
): NormalizedSuggestion {
  return {
    hypothesis,
    kind,
    planning: extra.planning ?? null,
    payload: extra.payload ?? {},
    confidence: 0.9,
    rationale: 'test',
    evidence: [],
  };
}

function pr(related: string[], suggestions?: ExpectedSuggestion[]): PrFixture {
  return {
    id: 'test-pr',
    feature: 'pr',
    corpus: 'example',
    input: { merged: true, title: 't', files: [] },
    expected: { related, suggestions },
  };
}

const checkPr = (fixture: PrFixture, suggestions: NormalizedSuggestion[]) =>
  checkResult(fixture, null, result({ suggestions }))!;

describe('checkResult: pull request linkage', () => {
  it('passes when the related set matches exactly', () => {
    const c = checkPr(
      pr(['H1', 'H2'], [
        { hypothesis: 'H1', kind: 'link' },
        { hypothesis: 'H2', kind: 'link' },
      ]),
      [suggestion('H2', 'link'), suggestion('H1', 'link')],
    );
    expect(c.pass).toBe(true);
  });

  it('fails when an expected hypothesis is missing', () => {
    const c = checkPr(pr(['H1', 'H2']), [suggestion('H1', 'link')]);
    expect(c.pass).toBe(false);
    expect(c.details.missingRelated).toEqual(['H2']);
  });

  it('fails when an unexpected hypothesis is linked', () => {
    const c = checkPr(pr(['H1']), [suggestion('H1', 'link'), suggestion('H3', 'link')]);
    expect(c.pass).toBe(false);
    expect(c.details.extraRelated).toEqual(['H3']);
  });

  it('passes an unrelated PR with no suggestions, and fails it with any suggestion', () => {
    expect(checkPr(pr([]), []).pass).toBe(true);
    const c = checkPr(pr([]), [suggestion('H1', 'link')]);
    expect(c.pass).toBe(false);
    expect(c.details.extraRelated).toEqual(['H1']);
  });

  it('counts several suggestions for one hypothesis as one related hypothesis', () => {
    const c = checkPr(
      pr(['H1'], [
        { hypothesis: 'H1', kind: 'link' },
        { hypothesis: 'H1', kind: 'reassessment' },
      ]),
      [suggestion('H1', 'link'), suggestion('H1', 'reassessment')],
    );
    expect(c.pass).toBe(true);
    expect(c.details.related).toEqual({ expected: ['H1'], actual: ['H1'] });
  });

  it('fails when an expected suggestion has the wrong kind', () => {
    const c = checkPr(pr(['H1'], [{ hypothesis: 'H1', kind: 'planning_progress' }]), [suggestion('H1', 'link')]);
    expect(c.pass).toBe(false);
    expect(c.details.missingSuggestions).toEqual([{ hypothesis: 'H1', kind: 'planning_progress' }]);
  });

  it('fails when the planning or a payload field differs', () => {
    const expected = [{ hypothesis: 'H1', kind: 'planning_progress', planning: 'P1', effect: 'completes' }];
    const wrongPlanning = suggestion('H1', 'planning_progress', { planning: 'P2', payload: { effect: 'completes' } });
    const wrongEffect = suggestion('H1', 'planning_progress', { planning: 'P1', payload: { effect: 'advances' } });
    const right = suggestion('H1', 'planning_progress', { planning: 'P1', payload: { effect: 'completes' } });
    expect(checkPr(pr(['H1'], expected), [wrongPlanning]).pass).toBe(false);
    expect(checkPr(pr(['H1'], expected), [wrongEffect]).pass).toBe(false);
    expect(checkPr(pr(['H1'], expected), [right]).pass).toBe(true);
  });

  describe('reassessment direction (rule R3)', () => {
    const reassess = (uncertainty: string, previous: string, kind = 'reassessment') =>
      suggestion('H1', kind, {
        payload: { uncertainty, impact: 'High', previous: { uncertainty: previous, impact: 'High' } },
      });
    const down: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'reassessment', uncertaintyDirection: 'down' }];

    it('matches an exact level by the direction it implies from the previous level', () => {
      const exact: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'reassessment', uncertainty: 'Low' }];
      // From High, "Low" means down: any lower level matches, the exact one included.
      expect(checkPr(pr(['H1'], exact), [reassess('Low', 'High')]).pass).toBe(true);
      expect(checkPr(pr(['H1'], exact), [reassess('Very Low', 'High')]).pass).toBe(true);
      expect(checkPr(pr(['H1'], exact), [reassess('High', 'High')]).pass).toBe(false);
      expect(checkPr(pr(['H1'], exact), [reassess('Very High', 'High')]).pass).toBe(false);
      // An exact level equal to the previous one asks for "same".
      expect(checkPr(pr(['H1'], exact), [reassess('Low', 'Low')]).pass).toBe(true);
      expect(checkPr(pr(['H1'], exact), [reassess('Very Low', 'Low')]).pass).toBe(false);
      // Without a previous level the direction can't be derived, so nothing matches.
      const bare = suggestion('H1', 'reassessment', { payload: { uncertainty: 'Low' } });
      expect(checkPr(pr(['H1'], exact), [bare]).pass).toBe(false);
    });

    it('checks an exact level and a direction on different fields together', () => {
      const e: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'reassessment', impact: 'Low', uncertaintyDirection: 'same' }];
      const ok = suggestion('H1', 'reassessment', {
        payload: { uncertainty: 'Low', impact: 'Medium', previous: { uncertainty: 'Low', impact: 'High' } },
      });
      const impactSame = suggestion('H1', 'reassessment', {
        payload: { uncertainty: 'Low', impact: 'High', previous: { uncertainty: 'Low', impact: 'High' } },
      });
      expect(checkPr(pr(['H1'], e), [ok]).pass).toBe(true);
      expect(checkPr(pr(['H1'], e), [impactSame]).pass).toBe(false);
    });

    it('keeps exact matching for the payload fields of other kinds', () => {
      const e: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'status_change', status: 'Validated' }];
      expect(checkPr(pr(['H1'], e), [suggestion('H1', 'status_change', { payload: { status: 'Validated' } })]).pass).toBe(true);
      expect(checkPr(pr(['H1'], e), [suggestion('H1', 'status_change', { payload: { status: 'Discarded' } })]).pass).toBe(false);
    });

    it('accepts any level in the required direction', () => {
      expect(checkPr(pr(['H1'], down), [reassess('Medium', 'High')]).pass).toBe(true);
      expect(checkPr(pr(['H1'], down), [reassess('Very Low', 'High')]).pass).toBe(true);
    });

    it('rejects the wrong direction, an unchanged level and a payload without previous levels', () => {
      expect(checkPr(pr(['H1'], down), [reassess('Very High', 'High')]).pass).toBe(false);
      expect(checkPr(pr(['H1'], down), [reassess('High', 'High')]).pass).toBe(false);
      const bare = suggestion('H1', 'reassessment', { payload: { uncertainty: 'Low' } });
      expect(checkPr(pr(['H1'], down), [bare]).pass).toBe(false);
    });

    it('checks impact independently, and "same" requires an unchanged level', () => {
      const e: ExpectedSuggestion[] = [
        { hypothesis: 'H1', kind: 'reassessment', uncertaintyDirection: 'down', impactDirection: 'same' },
      ];
      expect(checkPr(pr(['H1'], e), [reassess('Low', 'High')]).pass).toBe(true);
      const impactUp = suggestion('H1', 'reassessment', {
        payload: { uncertainty: 'Low', impact: 'Very High', previous: { uncertainty: 'High', impact: 'High' } },
      });
      expect(checkPr(pr(['H1'], e), [impactUp]).pass).toBe(false);
    });

    it('accepts a reassessment carried by a new planning, but not a plain new planning', () => {
      expect(checkPr(pr(['H1'], down), [reassess('Low', 'High', 'new_planning')]).pass).toBe(true);
      const exact: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'reassessment', uncertainty: 'Low' }];
      expect(checkPr(pr(['H1'], exact), [reassess('Very Low', 'High', 'new_planning')]).pass).toBe(true);
      const plain = suggestion('H1', 'new_planning', { payload: { actionType: 'Spike' } });
      expect(checkPr(pr(['H1'], down), [plain]).pass).toBe(false);
    });
  });

  it('ignores fields that the expected suggestion leaves out', () => {
    const c = checkPr(pr(['H1'], [{ hypothesis: 'H1', kind: 'planning_progress' }]), [
      suggestion('H1', 'planning_progress', { planning: 'P9', payload: { effect: 'advances' } }),
    ]);
    expect(c.pass).toBe(true);
  });

  it('does not let one actual suggestion satisfy two expected ones', () => {
    const expected = [
      { hypothesis: 'H1', kind: 'link' },
      { hypothesis: 'H1', kind: 'link' },
    ];
    expect(checkPr(pr(['H1'], expected), [suggestion('H1', 'link')]).pass).toBe(false);
    expect(checkPr(pr(['H1'], expected), [suggestion('H1', 'link'), suggestion('H1', 'link')]).pass).toBe(true);
  });

  it('fails on an unlisted suggestion and reports it, even when its hypothesis is expected', () => {
    const c = checkPr(pr(['H1'], [{ hypothesis: 'H1', kind: 'link' }]), [
      suggestion('H1', 'link'),
      suggestion('H1', 'new_planning'),
    ]);
    expect(c.pass).toBe(false);
    expect(c.details.unlistedSuggestions).toEqual([{ hypothesis: 'H1', kind: 'new_planning', planning: null }]);
    expect(c.details.extraRelated).toEqual([]);
  });

  it('treats a missing suggestions list as none', () => {
    expect(checkResult(pr([]), null, result({}))!.pass).toBe(true);
    expect(checkResult(pr(['H1']), null, result(null))!.pass).toBe(false);
  });
});

function issue(expected: IssueFixture['expected']): IssueFixture {
  return { id: 'test-issue', feature: 'issue', corpus: 'example', input: { events: [] }, expected };
}

describe('checkResult: acceptable suggestions', () => {
  const required: ExpectedSuggestion[] = [{ hypothesis: 'H1', kind: 'link' }];
  const validated: ExpectedSuggestion = { hypothesis: 'H1', kind: 'status_change', status: 'Validated' };
  const withAcceptable = (acceptable: ExpectedSuggestion[], related = ['H1']): PrFixture => {
    const f = pr(related, required);
    f.expected.acceptable = acceptable;
    return f;
  };

  it('passes with an acceptable suggestion and reports it apart from the unlisted ones', () => {
    const c = checkPr(withAcceptable([validated]), [
      suggestion('H1', 'link'),
      suggestion('H1', 'status_change', { payload: { status: 'Validated' } }),
    ]);
    expect(c.pass).toBe(true);
    expect(c.details.acceptedSuggestions).toEqual([{ hypothesis: 'H1', kind: 'status_change', planning: null }]);
    expect(c.details.unlistedSuggestions).toEqual([]);
  });

  it('passes when the acceptable suggestion is absent', () => {
    expect(checkPr(withAcceptable([validated]), [suggestion('H1', 'link')]).pass).toBe(true);
  });

  it('lets one acceptable entry accept several suggestions', () => {
    const c = checkPr(withAcceptable([{ hypothesis: 'H1', kind: 'new_planning' }]), [
      suggestion('H1', 'link'),
      suggestion('H1', 'new_planning', { payload: { actionType: 'Spike' } }),
      suggestion('H1', 'new_planning', { payload: { actionType: 'Trigger' } }),
    ]);
    expect(c.pass).toBe(true);
    expect(c.details.acceptedSuggestions).toHaveLength(2);
  });

  it('enforces the payload fields of an acceptable entry', () => {
    const c = checkPr(withAcceptable([validated]), [
      suggestion('H1', 'link'),
      suggestion('H1', 'status_change', { payload: { status: 'Rejected' } }),
    ]);
    expect(c.pass).toBe(false);
    expect(c.details.unlistedSuggestions).toEqual([{ hypothesis: 'H1', kind: 'status_change', planning: null }]);
  });

  it('does not count a hypothesis that only got acceptable suggestions as extra', () => {
    const c = checkPr(withAcceptable([{ hypothesis: 'H2', kind: 'link' }]), [
      suggestion('H1', 'link'),
      suggestion('H2', 'link'),
    ]);
    expect(c.pass).toBe(true);
    expect(c.details.extraRelated).toEqual([]);
    expect(c.details.related).toEqual({ expected: ['H1'], actual: ['H1', 'H2'] });
  });

  it('still counts a hypothesis as extra when one of its suggestions is not acceptable', () => {
    const c = checkPr(withAcceptable([{ hypothesis: 'H2', kind: 'link' }]), [
      suggestion('H1', 'link'),
      suggestion('H2', 'link'),
      suggestion('H2', 'reassessment'),
    ]);
    expect(c.pass).toBe(false);
    expect(c.details.extraRelated).toEqual(['H2']);
  });

  it('never satisfies a required suggestion from the acceptable list', () => {
    const c = checkPr(withAcceptable([{ hypothesis: 'H1', kind: 'link' }]), []);
    expect(c.pass).toBe(false);
    expect(c.details.missingSuggestions).toEqual(required);
  });

  it('counts a suggestion matching a required entry as required, not accepted', () => {
    const c = checkPr(withAcceptable([{ hypothesis: 'H1', kind: 'link' }]), [
      suggestion('H1', 'link'),
      suggestion('H1', 'link'),
    ]);
    expect(c.pass).toBe(true);
    expect(c.details.acceptedSuggestions).toHaveLength(1); // the second link only
    expect(c.details.missingSuggestions).toEqual([]);
  });
});

describe('checkResult: issues', () => {
  const observations = [
    { number: 77, classification: 'bug', related: [{ hypothesis: 'H1', evidenceType: 'trigger_fired' }] },
  ];
  const output = { suggestions: [suggestion('H1', 'status_change')], observations };

  it('passes when linkage, evidence and classification all match', () => {
    const c = checkResult(
      issue({
        related: ['H1'],
        suggestions: [{ hypothesis: 'H1', kind: 'status_change' }],
        evidence: [{ hypothesis: 'H1', evidenceType: 'trigger_fired' }],
        classifications: { '77': 'bug' },
      }),
      null,
      result(output),
    )!;
    expect(c.pass).toBe(true);
  });

  it('applies the linkage rules', () => {
    expect(checkResult(issue({ related: [] }), null, result(output))!.pass).toBe(false);
    // An unlisted suggestion fails an issue fixture too.
    const unlisted = checkResult(issue({ related: ['H1'] }), null, result(output))!;
    expect(unlisted.pass).toBe(false);
    expect(unlisted.details.unlistedSuggestions).toEqual([{ hypothesis: 'H1', kind: 'status_change', planning: null }]);
  });

  it('fails on a missing evidence pair', () => {
    const c = checkResult(
      issue({ related: ['H1'], evidence: [{ hypothesis: 'H1', evidenceType: 'contradicts' }] }),
      null,
      result(output),
    )!;
    expect(c.pass).toBe(false);
    expect((c.details.evidence as { missing: unknown[] }).missing).toHaveLength(1);
  });

  it('fails on a wrong or missing classification', () => {
    const wrong = checkResult(issue({ related: ['H1'], classifications: { '77': 'feature' } }), null, result(output))!;
    expect(wrong.pass).toBe(false);
    const missing = checkResult(issue({ related: ['H1'], classifications: { '78': 'bug' } }), null, result(output))!;
    expect(missing.pass).toBe(false);
    expect(missing.details.classifications).toEqual({ wrong: [{ issue: 78, expected: 'bug', actual: null }] });
  });
});

function coach(expected: CoachFixture['expected']): CoachFixture {
  return { id: 'test-coach', feature: 'coach', input: { statement: 's' }, expected };
}

describe('checkResult: coach', () => {
  const output = {
    classification: 'hypothesis',
    verdict: 'ok',
    falsifiable: true,
    issues: [{ type: 'vague' }],
  };

  it('passes when every labeled field matches', () => {
    const c = checkResult(coach({ classification: 'hypothesis', verdict: 'ok', falsifiable: true }), null, result(output))!;
    expect(c.pass).toBe(true);
  });

  it('fails on each field on its own', () => {
    expect(checkResult(coach({ classification: 'requirement' }), null, result(output))!.pass).toBe(false);
    expect(
      checkResult(coach({ classification: 'hypothesis', verdict: 'needs_work' }), null, result(output))!.pass,
    ).toBe(false);
    expect(
      checkResult(coach({ classification: 'hypothesis', falsifiable: false }), null, result(output))!.pass,
    ).toBe(false);
  });

  it('only checks the fields that are labeled', () => {
    expect(checkResult(coach({ classification: 'hypothesis' }), null, result({ ...output, verdict: 'x' }))!.pass).toBe(
      true,
    );
  });

  it('reports issue types without grading them', () => {
    const c = checkResult(coach({ classification: 'hypothesis', issueTypes: ['untestable'] }), null, result(output))!;
    expect(c.pass).toBe(true);
    expect(c.details.issueTypes).toEqual({ expected: ['untestable'], actual: ['vague'] });
  });
});

function planner(expected: PlannerFixture['expected'], hypothesis = 'EX-H01'): PlannerFixture {
  return { id: 'test-planner', feature: 'planner', corpus: 'example', input: { hypothesis }, expected };
}

describe('checkResult: planner', () => {
  const corpus: Corpus = exampleCorpus();
  const actions = (...types: string[]) => types.map(actionType => ({ actionType }));

  it('defaults the expected profile to the strategy profile of the hypothesis levels', () => {
    // EX-H01 is High uncertainty / High impact.
    const c = checkResult(planner({}), corpus, result({ profile: 'act_now', actions: actions('Spike') }))!;
    expect(c.pass).toBe(true);
    expect(c.details.profile).toEqual({ expected: 'act_now', actual: 'act_now' });
    expect(checkResult(planner({}), corpus, result({ profile: 'investigate', actions: actions('Spike') }))!.pass).toBe(
      false,
    );
  });

  it('uses fixture overrides of the levels for the default profile', () => {
    const fixture = { ...planner({}), hypotheses: { 'EX-H01': { uncertainty: 'Low' as const, impact: 'Low' as const } } };
    const c = checkResult(fixture, corpus, result({ profile: 'act_now', actions: actions('Spike') }))!;
    expect(c.pass).toBe(false);
  });

  it('lets an explicit expected profile override the default', () => {
    const c = checkResult(planner({ profile: 'monitor' }), corpus, result({ profile: 'monitor', actions: actions('Trigger') }))!;
    expect(c.pass).toBe(true);
  });

  it('fails a plan with no actions', () => {
    expect(checkResult(planner({}), corpus, result({ profile: 'act_now', actions: [] }))!.pass).toBe(false);
  });

  it('computes the Jaccard overlap of action types', () => {
    const jaccard = (reference: string[], actual: string[]) =>
      (
        checkResult(planner({ actionTypes: reference }), corpus, result({ profile: 'act_now', actions: actions(...actual) }))!
          .details.actionTypes as { jaccard: number }
      ).jaccard;
    expect(jaccard(['Spike', 'Trigger'], ['Trigger', 'Spike'])).toBe(1);
    expect(jaccard(['Spike'], ['Trigger'])).toBe(0);
    expect(jaccard([], [])).toBe(1);
    expect(jaccard(['Spike', 'Trigger'], ['Spike', 'Experiment'])).toBeCloseTo(1 / 3);
    expect(jaccard(['Spike'], ['Spike', 'Spike'])).toBe(1);
  });
});

describe('checkResult: failed runs', () => {
  it('never passes a failed run', () => {
    expect(checkResult(pr([]), null, result({ suggestions: [] }, 'failed'))).toEqual({
      pass: false,
      details: { reason: 'run failed' },
    });
    expect(checkResult(coach({ classification: 'hypothesis' }), null, result({ classification: 'hypothesis' }, 'failed'))!.pass).toBe(false);
  });
});
