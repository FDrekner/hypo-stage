# Labeling guide

How to write the `expected` block of a fixture. The rules are meant to be precise enough that another rater, given the same fixture input and the same corpus, could check each label or reproduce it. The TCC's Appendix B is built from this file.

## General rules

- **G1. Label before running.** Write `expected` before any model has seen the fixture, and never change a label because of a model's output. If a run reveals a real labeling mistake, fix it, record the fix in `notes`, and regrade every saved run.
- **G2. Label from the source, not from intuition.** Every fixture is built from an event the source describes, such as a sprint transition in PropSEP, a plan in the case study, or a hypothesis statement. Its `notes` start with `Source:` and give the passage (paper, section or page, figure or table). A label the source can't justify goes in `acceptable`, never in `suggestions`.
- **G3. Judge the state the agent sees.** Label against the hypothesis as seeded for that fixture: the corpus plus the fixture's `hypotheses` overrides. Don't label against what happened later in the study. For example, if PS-H05 is at Medium uncertainty in sprint 2, a PR from sprint 2 is judged from Medium.
- **G4. Three outcomes per suggestion.**

  | Outcome | Where | Use it when |
  |---|---|---|
  | Required | `suggestions` | The source shows this action follows from the event, and a competent team member would do it. |
  | Acceptable | `acceptable` | A reasonable rater could defend it, but the source doesn't require it. |
  | Unlisted | nowhere | Anything else. A suggestion here fails the check and counts as a false positive. |

  When unsure between required and acceptable, choose acceptable. When unsure between acceptable and unlisted, ask whether you would reject the suggestion in the HypoStage UI. If you would, leave it unlisted.

## Pull request and issue labels

### R1. Link: always required for a related event

- If the PR or issue is genuinely related to a hypothesis, put the hypothesis in `related` and add a required `{ "kind": "link" }` for it.
- "Genuinely related" means the change produces or touches evidence about the hypothesis: it implements, tests, measures or monitors what the statement or one of its plans is about. Touching the same component is not enough on its own.
- If the event is unrelated to every hypothesis, use `related: []` with no suggestions. These negative fixtures are needed to measure false positives.
- If two hypotheses are plausibly related but the source only ties the event to one, the other gets an acceptable link. It does not go in `related`.

### R2. Validated: tiered by what the source says

| The source says | Label for `{ "kind": "status_change", "status": "Validated" }` |
|---|---|
| This event confirmed the hypothesis (for example, PS-H01's sprint-1 measurements) | Required |
| The evidence is strong, but the source confirms it later, or with other plans still open | Acceptable |
| Nothing about confirmation, or the hypothesis stayed monitored (for example, PS-H06, H07, H08, H09) | Unlisted |

The same tiers apply to `Discarded`. Status changes are proposed only for merged PRs, so on an unmerged PR any status change is unlisted.

`Trigger-Fired` is required when the event meets the stated condition of a Trigger plan. It is acceptable when the event is close to the condition but doesn't clearly meet it.

### R3. Reassessment: direction, plus the exact level when it is sourced

- A reassessment label gives the **direction** of each level that should change: `uncertaintyDirection` and/or `impactDirection`, each `down`, `same` or `up`. A direction that isn't given is not checked.
- Give an exact `uncertainty` / `impact` **only** when the source records the level after the event. In practice this means PropSEP's per-sprint trajectory in `curation.trajectory`, read from Fig. 1. Otherwise give only the direction.
- **Matching uses the direction.** An exact level records the team's calibration, which a PR does not determine, so a reassessment matches (for F1 and pass) when each level moves in the direction the exact level implies from the seeded level. The exact level itself is graded only by the separate level-accuracy metric. For example, `uncertainty: "Low"` from a seeded `High` is matched by any lower level, and counts as level-accurate only at `Low`.
- Require a reassessment only when the source shows the levels changed because of this event. If the event produced evidence but the source shows no change, a reassessment is unlisted. If the source is silent, it is acceptable.
- **Attribution in PropSEP.** A change in Fig. 1 counts as caused by an event only when it happens in the sprint in which the plan that the event carries out was done. A guideline or monitoring plan doesn't own the change, so its reassessment is only acceptable. The fixture seeds the levels of the sprint the event happens in (`hypotheses` overrides) and, where required, the exact levels of the next sprint.
- **Confirming events in PropSEP.** For H1 and H2, which the article reports as confirmed by a specific event, and H3, which its supplementary Appendix III reports as confirmed by its implementation, Fig. 1 shows both levels at Low after that event. The sources explain the uncertainty drop by the confirmation but name no action that reduced the impact (for H1 the article says the impact-reducing action proved unnecessary). So in those fixtures the uncertainty drop stays required where there is one and impact is left unconstrained; if no required change remains (H3, whose uncertainty was already Low), the reassessment is acceptable. H4's last step follows a monitoring service (its data was watched until the end), so its reassessment is acceptable under the attribution rule above. None of this applies to hypotheses the article says stayed uncertain to the end (H6 to H8).
- A reassessment can arrive in either of two forms. The pipeline records it on the plan the PR advances or completes. If there is no such plan, it carries the levels inside a `new_planning` suggestion. The grader accepts both forms for a reassessment label.

Example, a PR in sprint 2 that completes the measurements for PS-H01 (trajectory High → Low for both levels; it matches any lowering of both, and is level-accurate at Low/Low):

```json
{ "hypothesis": "PS-H01", "kind": "reassessment", "uncertainty": "Low", "impact": "Low" }
```

Without a recorded trajectory, the same label is written as:

```json
{ "hypothesis": "PS-H01", "kind": "reassessment", "uncertaintyDirection": "down" }
```

### R4. Planning progress

- `completes` is required when the PR is merged and delivers the plan's expected outcome, as stated in the plan or the source.
- `advances` is required when the PR delivers part of the outcome, for example one of several measurements.
- When it is unclear whether the outcome is fully met, require the plan (`planning`) without fixing `effect`.
- Progress on a plan that isn't the one the event serves is unlisted.

### R5. New planning

- A new plan is required only when the source says the team created a plan in response to this event. Label `actionType` only if the source gives it, and map it as in `curation.originalType`.
- A new plan that fills an obvious gap (for example, a Trigger plan to monitor a risk the event exposed) is acceptable.
- Every other new plan is unlisted.

### R6. Issue evidence and classification

- `evidence` uses `supports`, `contradicts` or `trigger_fired` for each related hypothesis. `trigger_fired` is used only when a Trigger plan's condition is met; otherwise use `supports` or `contradicts` according to what the issue shows.
- The evidence type is judged against the hypothesis statement as written, not against its uncertainty and impact levels. When a statement is phrased as a risk ("the lack of redundancy can cause problems"), a report that the problem occurred `supports` it, even though it is bad news for the system. This is the same principle as the coach labels.
- `classifications` follow the issue's own content: `bug` for a defect, `improvement` for a change request, `question` or `other` otherwise. They do not follow its labels.

## Coach labels

- `classification` uses ArchHypo's definitions (Silva et al., TSE, Section II-B) and classifies the statement **as written**, whatever the team registered it as:
  - `hypothesis`: an uncertain, falsifiable statement about the architecture, based on limited evidence and meant to guide investigation. It may concern a requirement without being one (for example, whether users will manage a task);
  - `requirement`: something the system must do, assumed true when written ("must support");
  - `risk`: the possibility of an event and its impact, with nothing framed for investigation ("can cause problems");
  - `decision`: a choice made or prescribed ("should be exposed", "Decouple … by …");
  - `other`.
- The 27 corpus statements were all registered as hypotheses by the teams. Six of them are another class by these definitions: CS-H01 (a risk), HC-H02 and HC-H03 (decisions), and HC-H04, H07 and H08 (requirements). They are labeled with that class, and their `notes` start with `Borderline:`, so results can be reported with and without them. The negative fixtures are rewrites of corpus statements into each other class, and each fixture's `notes` say which statement was rewritten.
- Set `verdict` only when it is clear-cut: `ok` for a corpus statement classified as a hypothesis, `needs_work` for any statement of another class. Set `falsifiable` only when the statement names (or clearly lacks) a measurable condition. A requirement with a measurable condition ("must process 1 GB per minute") is testable, so `falsifiable` stays unset for requirement rewrites.
- `issueTypes` is informational. It is never a reason to fail a fixture.

## Planner labels

- `profile` is computed from the seeded levels. Don't set it by hand unless the fixture overrides the levels.
- `actionTypes` is the team's recorded plan, after the mapping in `curation.originalType`. It's a reference for the Jaccard score, not a correct answer.
- A hypothesis with no recorded plan (HC-H01, HC-H02, HC-H04) gets a coverage-only fixture with no `actionTypes`. It still runs and its guardrail warnings are recorded, but it is excluded from the Jaccard analysis. The profile check alone isn't evidence of quality, since the profile is computed in code (`strategyProfile`).
- Planner fixtures for HC-H05, HC-H06 and HC-H07 must override `notes` to `null`. Their notes describe their own plans (see `curation.plannerLeak`).

## Single rater

All labels were written by one rater; there is no second rater. Results are therefore agreement with these labels, and the TCC reports this as a threat to validity. Corrections follow G1 and are recorded in the fixture's `notes`. The guide and the dataset are published, so anyone can re-label a sample of fixtures from `input`, the corpus and this guide, and compare.
