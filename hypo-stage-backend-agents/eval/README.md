# Offline evaluation harness

This harness replays dataset fixtures through the real agent code and writes one JSONL line per fixture × model × repetition. It uses:

- an in-memory SQLite database with the HypoStage and agents migrations;
- a fake GitHub client that serves the fixture's pull requests and issues and only records writes;
- the real model providers.

Nothing is sent to GitHub, and no Backstage instance is needed. `src/` is not modified: the harness calls the same functions the backend calls.

| Feature | Function called |
|---|---|
| `pr` | `runPullRequestPipeline` (`src/pipeline/run.ts`) |
| `issue` | `runIssueTriage` (`src/issues/triage.ts`) |
| `coach` | `reviewHypothesis` (`src/coach/review.ts`) |
| `planner` | `designPlan` (`src/planner/design.ts`) |

## Running

From `hypo-stage-backend-agents/`:

```bash
yarn eval --models mock --reps 2                       # smoke test, no network, no cost
yarn eval --models claude-sonnet,gpt --reps 5 \
  --out eval/results/main.jsonl --resume               # real run, resumable
yarn eval --features coach --filter catch --models gemini-flash
```

| Option | Meaning |
|---|---|
| `--features pr,issue,coach,planner` | Features to run (default: all) |
| `--models a,b` | Model keys from `models.json` (default: `mock`) |
| `--reps N` | Repetitions per fixture and model (default: 1) |
| `--filter TEXT` | Only fixtures whose id contains `TEXT` |
| `--out FILE` | JSONL output (default: `eval/results/<timestamp>.jsonl`; `results/` is git-ignored) |
| `--resume` | Skip fixture × model × rep combinations already in `--out` |
| `--no-examples` / `--examples-only` | Exclude, or run only, fixtures marked `"example": true` |
| `--verbose` | Print the agents' log lines |
| `--config FILE` | Read provider keys from an app-config file (repeatable; see Credentials) |
| `--max-attempts N` | Attempts per run when it fails on an infrastructure error (default: 3). See Rate limits and retries |
| `--retry-wait SECONDS` | Base wait between those attempts (default: 30) |
| `--retry-failed` | With `--resume`: rerun the lines that failed on infrastructure errors |

The harness refuses to overwrite an existing output file unless `--resume` is given. Lines are appended one at a time, so an interrupted run loses at most the run that was in progress.

### Credentials

Keys can come from the app's config, from environment variables, or both:

```bash
yarn eval --config ../app-config.yaml --models claude-haiku ...
```

**From `--config`.** The harness reads `hypoStage.agents.providers` from the given file, using the backend's own `readAgentsConfig`. Repeat the flag to merge several files; later ones win.

- Only the provider settings are taken.
- The models, thresholds and features still come from `models.json` and the harness. This keeps the experiment defined by committed files, not by a local config.
- `${VAR}` substitution works as in Backstage, so the key doesn't have to be pasted in plaintext:

  ```yaml
  hypoStage:
    agents:
      providers:
        anthropic:
          apiKey: ${ANTHROPIC_API_KEY}
  ```

**From the environment.** Used for any provider setting the config doesn't give, or for all of them when `--config` is not passed:

| Provider | Variable |
|---|---|
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| Google | `GOOGLE_GENERATIVE_AI_API_KEY` |
| Ollama | `OLLAMA_BASE_URL` (default `http://localhost:11434/v1`), optional `OLLAMA_API_KEY` |

At startup the harness prints where each provider's key came from, for example `credentials: anthropic=env, google=config, ...`. Key values are never printed or written to the output. The run stops before the first call if a selected model has no key.

### Rate limits and retries

Free tiers limit requests per minute. Without pacing, the harness would record a provider's rate limit as a model failure. That understates quality and inflates failure rates.

**Pacing.** Give a model `requestsPerMinute` in `models.json`. Its calls are then started at least `60 / rpm` seconds apart, across all runs. The time spent waiting is recorded as `throttledMs` and excluded from `durationMs`.

**Infrastructure errors** are rate limits and timeouts (408, 409, 429), server errors (5xx), and connection failures.

- Every model call goes through `harness/watch.ts`, which counts these errors in `infraErrors`. That includes the errors the AI SDK retried away inside `src/`.
- A run that **failed** because of one is rerun from scratch, on a fresh database, up to `--max-attempts` times.
- The wait between attempts is the provider's `Retry-After`, or `attempt × --retry-wait`, capped at 120 s.

**Model failures are never retried.** These are wrong or malformed output and any other error. Rerunning until the model succeeds would bias the results.

**Repairing a results file:**

```bash
yarn eval ... --out eval/results/run.jsonl --resume --retry-failed
```

This moves the lines with `failureKind: "infra"` to `run.jsonl.failed.jsonl` (appended, so nothing is lost) and reruns those combinations. Lines written before `failureKind` existed count as infrastructure failures when they have 0 tokens and an error such as "quota", "rate limit", 429, 503 or ECONNREFUSED.

### Models

`models.json` lists the models that can be compared. Each entry is a `ModelDefinition` (`key`, `provider`, `modelId`, optional `maxInputChars` and `concurrency`) plus a `price` in USD per million tokens, which is used to compute `costUsd`.

- Fill in the prices on the day of the runs.
- Prefer dated snapshot ids, so the runs can be reproduced.
- `mock` is a scripted model that links the first hypothesis in each prompt. It only tests the harness; its scores mean nothing.

## Dataset

```
dataset/
  corpora/<corpus>.json   hypotheses and their technical plans
  pr/<fixture>.json
  issue/<fixture>.json
  coach/<fixture>.json
  planner/<fixture>.json
```

Fixtures and corpora use readable keys such as `PS-H03` (hypothesis) and `PS-H03-P1` (technical plan). The harness turns each key into a fixed UUID before seeding, so prompts are identical across runs, and turns the UUIDs back into keys in the output. The types are in `harness/types.ts`.

### Corpus

```json
{
  "id": "propsep",
  "repository": "propsep/backend",
  "entityRefs": ["component:default/propsep-backend"],
  "hypotheses": [
    {
      "key": "PS-H03", "statement": "...", "sourceType": "Quality Attribute",
      "qualityAttributes": ["Performance"], "uncertainty": "High", "impact": "Medium",
      "status": "Open",
      "plans": [{ "key": "PS-H03-P1", "actionType": "Spike", "description": "...", "expectedOutcome": "..." }]
    }
  ]
}
```

`entityRefs` are the catalog entities of the repository, used for scoping. A hypothesis without its own `entityRefs` gets the corpus ones.

Optional `sources` (corpus) and `curation` (hypothesis or plan) hold provenance: the citation, where each value came from, which values were inferred, the reported outcome, and for PropSEP the per-sprint uncertainty and impact trajectory. They are never seeded and never reach a prompt (`corpora.test.ts` checks both).

The real corpora, transcribed from the published studies:

| File | Keys | Source |
|---|---|---|
| `catch-solve.json` | `CS-H01`…`CS-H04` | Silva et al., IEEE Software 2024 |
| `propsep.json` | `PS-H01`…`PS-H10` | Silva et al., IEEE TSE 2025, and its supplementary Appendix III |
| `hypostage-case-study.json` | `HC-H01`…`HC-H13` | Lima Neto, MSc thesis (IME-USP, 2026), Appendix B |

PropSEP and Catch Solve are seeded at their initial assessment with status Open. The Hypo-Stage case study is seeded as recorded at the end of its observation window; HC-H07 and HC-H08 are Validated (a closed status), so fixtures about them must override the status.

### Fixtures

Every fixture has `id`, `feature`, `corpus` (optional for coach), `input`, `expected` and optional `notes` and `example`. Write `expected` before running any model. The rules for writing labels are in [LABELING.md](LABELING.md).

Optional `hypotheses: { "PS-H03": { "status": "In Review" } }` overrides corpus fields for that fixture only, for example a hypothesis that has already been reassessed.

**`pr`**

- **`input`:**
  - `merged`, `title`, `body`, and `files` (each with `filename`, `patch`, and optional `status`, `additions`, `deletions`);
  - optional `number` and `action`;
  - optional `planIssues: [{ "number": 12, "planning": "PS-H03-P1" }]`, for plan issues that exist before the PR, so `Fixes #12` can be tested.
- **`expected`:**
  - `related`: the hypotheses that should receive at least one suggestion. `[]` means the PR is unrelated.
  - optional `suggestions`: each has `hypothesis` and `kind`, and optionally `planning`, `effect`, `uncertainty`, `impact`, `status` and `actionType`. Each field given must match, except a reassessment's exact `uncertainty` / `impact`, which matches by the direction it implies from the payload's previous level and is graded exactly only by the level-accuracy metric (rule R3). Reassessments can instead give `uncertaintyDirection` / `impactDirection` (`down`, `same`, `up`), checked against the payload's previous levels; a reassessment label also matches one carried inside a `new_planning`.
  - optional `acceptable`: entries with the same shape as `suggestions`, for judgment calls a reasonable rater could also accept. Each entry is a pattern and may accept several suggestions.

  Every suggestion the model makes falls into one of three outcomes:

  | Outcome | Where it's labeled | Effect on the quick check | Meaning for the metrics |
  |---|---|---|---|
  | Required | `suggestions` (matched one-to-one) | Missing it fails | A miss is a false negative |
  | Acceptable | `acceptable` | Neither required nor penalized; reported in `acceptedSuggestions` | Excluded from precision and recall |
  | Anything else | nowhere | Fails; reported in `unlistedSuggestions` | A false positive |

  A hypothesis outside `related` that only received acceptable suggestions isn't counted as extra. That's useful when several hypotheses compete for the same PR.

**`issue`**

- **`input`:**
  - `events`: a list of issues, processed in order on the same database. One fixture can therefore reach the evidence-alert threshold.
- **`expected`:**
  - `related` and `suggestions`, as for `pr`;
  - optional `evidence: [{ "hypothesis", "evidenceType" }]`;
  - optional `classifications: { "<issue number>": "bug" }`.

**`coach`**

- **`input`:**
  - `statement`, and optionally `sourceType`, `qualityAttributes`, `entityRefs` and `notes`.
- **`expected`:**
  - `classification`;
  - optionally `verdict` (`ok` / `needs_work`) and `falsifiable`;
  - optionally `issueTypes`, which is informational only.

**`planner`**

- **`input`:**
  - `hypothesis` (a key).
- **`expected`:**
  - optional `profile`, which defaults to `strategyProfile(uncertainty, impact)`;
  - optional `actionTypes`: the action types of the plan the team wrote.
- The target hypothesis is seeded **without its plans**. `designPlan` loads the hypothesis together with its plans, so the team's answer would otherwise leak into the prompt.

The `example` corpus and fixtures are invented and exist only for the smoke test. Exclude them from real runs with `--no-examples`.

#### Real fixtures

| Feature | PropSEP | Catch Solve | Hypo-Stage case study | Total |
|---|---|---|---|---|
| `pr` | 14 (2 negatives) | 5 (1 negative) | 10 (2 negatives) | 29 |
| `issue` | 3 (1 negative) | 3 (1 negative) | 4 | 10 |
| `coach` | 10 statements + 8 rewrites | 4 + 3 | 13 + 7 | 45 |
| `planner` | 10 | 4 | 13 | 27 |

- Files are named `<corpus prefix>-<hypothesis>-<slug>.json` (`ps-h01-batch-measurement`), with `none` instead of a hypothesis for negatives; coach rewrites are `<prefix>-<hypothesis>-as-<class>`, planner fixtures `<prefix>-<hypothesis>`.
- PR and issue inputs are **synthetic**: each enacts an event its source describes, and its labels follow the outcome the source reports. `notes` start with `Source:` and end with `Synthetic input.`
- Labels follow [LABELING.md](LABELING.md); `fixtures.test.ts` checks the rules that can be checked mechanically.
- HC-H07 and HC-H08 are Validated (closed), so they have no PR or issue fixtures.
- `patterns` tags a fixture with the structural patterns B1–B5 of the hypotheses it is about, from Lima Neto's Table 5.6: B1 Hypothesis Cluster (HC-H09–H13, the Kafka failure handling), B2 Regulatory Trigger (H03, H04), B3 Service Decomposition (H05), B4 Monitored Quality Attribute (H06), B5 Shared Resource (H07, H08). The patterns are stored in the case-study corpus as `curation.pattern` and are only defined for that corpus; HC-H01 and H02 have none. The tags are for the analysis only and never reach a prompt.
- Planner fixtures for HC-H01, HC-H02 and HC-H04 are coverage only: the team recorded no plans, so they have no `actionTypes` and are left out of the Jaccard analysis.

## Output

Each JSONL line contains:

| Field | Content |
|---|---|
| `harnessRun`, `commit`, `timestamp` | Run id, `git rev-parse HEAD` (with `+dirty` if the tree has changes), time |
| `feature`, `fixtureId`, `corpus`, `example` | What was run |
| `model`, `provider`, `modelId`, `rep` | Which model, and which repetition |
| `status`, `error` | `completed`, `skipped` or `failed`, with the error message |
| `failureKind` | `infra` (rate limit, overload, connection), `model` (anything else), or `null` when the run did not fail |
| `attempts`, `infraErrors`, `throttledMs` | Run attempts, infrastructure errors over all attempts (including the SDK's internal retries), and time waited for pacing |
| `durationMs`, `inputTokens`, `outputTokens`, `costUsd` | Wall-clock time of the final attempt's feature call minus pacing waits, tokens summed over the model calls, and cost (`null` without a price) |
| `output` | **pr/issue:** pending suggestions (and, for issues, the recorded observations). **coach:** the guarded review. **planner:** the guarded plan |
| `proposals` | The model's raw assessment for each candidate, before the deterministic checks (pr/issue) |
| `dropped` | Proposals removed by the checks, each with its step and reason |
| `trace` | The stored run trace (pr/issue), or duration and error (coach/planner) |
| `expected`, `check` | The fixture's labels, and the harness's quick pass/fail with details |

`check` is meant for spotting problems while running. The metrics reported in the text come from `yarn eval:analyze` (below). `proposals` together with `dropped` give the "without the checks" condition for RQ3 without a second run.

## Analysis

```bash
yarn eval:analyze eval/results/main.jsonl                     # → eval/analysis/out/main/
yarn eval:analyze eval/results/main.jsonl eval/results/rerun.jsonl --out eval/analysis/out/final
```

Options: `--out DIR`, `--draws N` (bootstrap draws, default 10000), `--seed N`, `--models a,b`, `--include-examples`, `--no-baselines`. When several files are given, a later line replaces an earlier one for the same fixture × model × repetition.

The analysis **re-grades every line against the labels as they are now**, with the matching rules of `harness/check.ts`, so a label fix (rule G1 of `LABELING.md`) needs no rerun. It does not use the stored `check`.

What counts as what:

- **Infrastructure failures** (`failureKind: "infra"`) are excluded and counted. **Model failures** stay in: the run produced nothing, so its required suggestions are misses, its coach answer is wrong, and it never passes.
- **Repetitions are averaged within each fixture first.** Precision, recall and F1 are micro-averaged over these per-fixture counts. Acceptable suggestions count nowhere.
- **Intervals** are percentile bootstrap 95% CIs, resampling clusters of fixtures. A cluster is the hypothesis in the fixture id (`ps-h01-…`, `ps-h01`); each negative fixture is a cluster of its own. Every pair of models gets a paired bootstrap of the difference on the headline metrics, over the fixtures both have results for.
- **Latency** is the median and p90 of `durationMs`, over runs without infrastructure errors.
- **False drops:** a dropped proposal that would have matched a required label the run missed. Drops are matched on hypothesis, kind and plan, since the trace keeps no payload for them. A dropped assessment (confidence below the threshold) or triage candidate of a related hypothesis is a false drop of its link. "Model marked it unrelated" is the model's own decision and is reported with `is_check: false`.
- **Baselines** (`analysis/baselines.ts`, on by default) are fixed rules scored on the same fixtures, as extra "models" graded by the same code. They're reference points for RQ1, not competitors: they're left out of comparisons, token usage and latency, consistency and the checks.
  - `baseline:none`: PR and issue, no suggestions.
  - `baseline:all`: PR and issue, a link to every hypothesis in the pipeline's scope (open hypotheses of the repository's entities), once per issue for issues.
  - `baseline:random`: PR and issue, each hypothesis linked with probability *p*, the share of related (fixture or issue) × hypothesis pairs; 20 seeded repetitions, averaged per fixture.
  - `baseline:majority`: coach, the most frequent labeled class, falsifiable value and verdict; planner, one action of the most frequent labeled action type, with the profile the module computes from the levels. Its planner pass rate is therefore about 100%: planner "pass" only checks the profile and a non-empty plan, so Jaccard is the planner metric.

  *p* and the majority values come from the labels being evaluated (standard for chance and majority baselines; reported in `summary.json` under `meta.baselines`). Baselines make links only, so their other suggestion kinds score zero.
- **F1 without the checks** rebuilds the suggestions from `proposals`: every hypothesis the model called related, including those below the confidence threshold, with every part of its assessment. Candidates dropped at triage were never assessed, so they can't be rebuilt; they appear in `rq3-drops.csv` instead.

Output files:

| File | Contents |
|---|---|
| `summary.json` | Every metric per model, as `{ value, lo, hi, n }`, plus the comparisons and run metadata (commits, exclusions, warnings) |
| `rq1-linkage.csv` | PR and issue results per model × scope (`linkage`, `pr`, `issue`) × suggestion kind: counts, precision, recall, F1, related-hypotheses F1, pass rate, and the accuracies of reassessment direction and level, plan progress, issue evidence and classification |
| `rq1-coach.csv` | Coach accuracy, macro-F1, falsifiability agreement and pass rate, with and without the borderline statements |
| `rq1-planner.csv` | Planner agreement with the team's plan (fixtures with a reference only): Jaccard of the action types, coverage (share of the team's types the plan includes, extra types not penalized), and guardrail warnings per plan |
| `rq2-tokens-latency.csv` | Per model × feature: failures, input and output tokens per fixture, latency, and the feature's quality metric (for the quality-against-tokens plot) |
| `rq3-consistency.csv` | Mean pairwise Jaccard of outputs across repetitions, and Fleiss' κ (pass/fail; classification for the coach) |
| `rq3-checks-f1.csv` | F1 with and without the checks, and the difference |
| `rq3-drops.csv` | Per check (stage, kind, reason): drops, false drops and correct drops, averaged over repetitions |
| `comparisons.csv` | Paired differences between models, with a `significant` flag (the interval excludes zero) |
| `breakdown.csv` | Point estimates by corpus and by structural pattern B1–B5 |
| `per-fixture.csv` | One row per fixture × model, for reading errors |

`eval/analysis/out/` is git-ignored.

## Notes

- Each fixture × model × repetition gets a **fresh database**, because the issue flows accumulate observations and alerts.
- **Latency analysis** excludes runs with `infraErrors > 0`. Their `durationMs` can include the AI SDK's own backoff inside `src/`, which the harness can't separate out.
- Runs are sequential. Inside one run, the module's own `concurrency` setting still applies to the assessment calls.
- The PR and planner prompts end with `Today: <date>` (set in `src/`), so prompts for the same fixture are identical only within one day.

## Testing the harness

```bash
yarn eval:test                                   # the harness's own tests (eval/__tests__/)
../node_modules/.bin/tsc -p eval/tsconfig.json   # type-check eval/ and its tests
```

`yarn test` runs only the module's tests in `src/`. `yarn eval:test` runs only the harness tests. They use the mock model, in-memory SQLite and temporary files: no API keys, no cost, and no network apart from one connection to a closed local port.

| File | What it guarantees |
|---|---|
| `corpora.test.ts` | The real corpora: only values the backend accepts, unique keys, expected counts, and `curation` never reaching the database or a prompt |
| `fixtures.test.ts` | The real fixtures: counts, ids and file names, `Source:` notes, known hypothesis and planning keys, enum values, R1 (every related hypothesis has a required link), no labels on closed hypotheses, only the suggestion kinds each pipeline can propose, the planner `notes` overrides |
| `check.test.ts` | The grader: related sets, expected suggestions (kind, planning, payload fields, reassessment direction, exact levels matched by direction, and the carried form, one-to-one matching), acceptable suggestions and unlisted ones failing, issue evidence and classifications, coach fields, the planner's default profile and Jaccard; failed runs never pass |
| `leakage.test.ts` | The planner never sees the team's plans, with a positive control showing the check would catch a leak. No prompt contains dataset keys or fixture notes |
| `determinism.test.ts` | The same fixture gives identical prompts across runs, apart from the date line; `KeyMap` ids are stable, version-5 and reversible |
| `adapters.test.ts` | Seeding (including `withoutPlans` and overrides), every example fixture runs, outputs use readable keys, a failing model is recorded as `failed`, token counting, plan issue links, a fresh database for each run, and the fake GitHub only records writes |
| `credentials.test.ts` | Config beats env, env fallback, later files win, `${VAR}` substitution, a missing file is rejected, keys are never printed, and `checkCredentials` |
| `watch.test.ts` | Which errors count as infrastructure (429, 5xx and network errors do; 400, 401, 404 and bad output don't), the SDK's internal retries are seen, and pacing spaces calls and is counted |
| `retry.test.ts` | Only infrastructure failures are retried, up to the limit; `Retry-After` and the backoff cap are respected; old result lines are recognized for `--retry-failed` |
| `cli.test.ts` | `yarn eval` end to end: lines per fixture × repetition, `--resume`, refusing to overwrite, an unreachable model retried and recorded as an infrastructure failure while the batch continues, `--retry-failed` rerunning only infrastructure failures, a missing key stopping the run, unknown options |

Two mutations were checked by hand; the tests caught both:

- dropping the extra-hypothesis condition from the grader fails 3 tests;
- seeding the planner's target with its plans fails the leak test;
- counting every error as an infrastructure error fails 6 tests.
