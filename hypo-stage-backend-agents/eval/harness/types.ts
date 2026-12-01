/**
 * Dataset and output types of the offline evaluation harness.
 * Dataset files use readable keys (e.g. "PS-H03", "PS-H03-P1"); the harness maps them to
 * UUIDs before seeding and maps the agents' output back to keys (see ids.ts).
 */

export type Feature = 'pr' | 'issue' | 'coach' | 'planner';
export const FEATURES: Feature[] = ['pr', 'issue', 'coach', 'planner'];

export interface CorpusPlan {
  key: string;
  actionType: string;
  description: string;
  expectedOutcome: string;
  targetDate?: string;
  entityRef?: string;
  /** Provenance and analysis data (source, inferred values, outcomes). Never seeded, never in a prompt. */
  curation?: Record<string, unknown>;
}

export interface CorpusHypothesis {
  key: string;
  statement: string;
  sourceType?: string;
  qualityAttributes?: string[];
  uncertainty: string;
  impact: string;
  status?: string;
  entityRefs?: string[];
  notes?: string | null;
  plans?: CorpusPlan[];
  /** Provenance and analysis data (source, inferred values, outcomes). Never seeded, never in a prompt. */
  curation?: Record<string, unknown>;
}

export interface Corpus {
  id: string;
  description?: string;
  /** Full citations of the sources the corpus was transcribed from. */
  sources?: string[];
  example?: boolean;
  /** owner/name used for the repository the fixtures happen in. */
  repository: string;
  /** Catalog entities of that repository (scoping); default for hypotheses without their own. */
  entityRefs: string[];
  hypotheses: CorpusHypothesis[];
}

/** Direction of a level change, from the payload's `previous` level to its new one. */
export type LevelDirection = 'down' | 'same' | 'up';

/**
 * One expected suggestion. Fields other than hypothesis/kind/planning/direction are compared with
 * the payload. See LABELING.md for when each field is set.
 */
export interface ExpectedSuggestion {
  hypothesis: string;
  kind: string;
  planning?: string;
  effect?: string;
  uncertainty?: string;
  impact?: string;
  status?: string;
  actionType?: string;
  evidenceType?: string;
  /** Reassessments: required direction of the uncertainty change (rule R3). */
  uncertaintyDirection?: LevelDirection;
  /** Reassessments: required direction of the impact change (rule R3). */
  impactDirection?: LevelDirection;
}

interface FixtureBase<F extends Feature, I, E> {
  id: string;
  feature: F;
  /** Corpus id; optional for coach fixtures. */
  corpus?: string;
  example?: boolean;
  notes?: string;
  /** Structural patterns B1–B5 (Lima Neto, Table 5.6) of the hypotheses the fixture is about; for analysis only. */
  patterns?: string[];
  /** Per-hypothesis field overrides applied when seeding (e.g. a later status or levels). */
  hypotheses?: Record<string, Partial<Omit<CorpusHypothesis, 'key'>>>;
  input: I;
  expected: E;
}

export interface PrInput {
  number?: number;
  action?: string;
  merged: boolean;
  title: string;
  body?: string | null;
  author?: string;
  files: Array<{
    filename: string;
    status?: string;
    additions?: number;
    deletions?: number;
    patch?: string | null;
  }>;
  /** Plan issues created by HypoStage that exist before the PR (for "Fixes #N"). */
  planIssues?: Array<{ number: number; planning: string }>;
}

export interface LinkageExpected {
  /** Hypotheses that should receive at least one suggestion. Empty = the PR/issue is unrelated. */
  related: string[];
  /** Required suggestions: each must be matched by a distinct actual suggestion. */
  suggestions?: ExpectedSuggestion[];
  /**
   * Suggestions a reasonable rater could also accept: neither required nor penalized. Each entry is
   * a pattern and may accept several actual suggestions. Anything neither required nor acceptable
   * fails the check.
   */
  acceptable?: ExpectedSuggestion[];
}

export interface IssueInputEvent {
  action?: string;
  issue: {
    number: number;
    title: string;
    body?: string | null;
    state?: 'open' | 'closed';
    stateReason?: string | null;
    author?: string;
    labels?: string[];
    createdAt?: string;
    closedAt?: string | null;
    comments?: number;
    commentThread?: Array<{ author: string | null; body: string; createdAt: string }>;
    reopened?: number;
  };
}

export interface IssueExpected extends LinkageExpected {
  /** Evidence recorded across all issues of the fixture. */
  evidence?: Array<{ hypothesis: string; evidenceType: string }>;
  /** Expected classification per issue number. */
  classifications?: Record<string, string>;
}

export interface CoachInput {
  statement: string;
  sourceType?: string | null;
  qualityAttributes?: string[];
  entityRefs?: string[];
  notes?: string | null;
}

export interface CoachExpected {
  classification: string;
  verdict?: 'ok' | 'needs_work';
  falsifiable?: boolean;
  /** Informational only. */
  issueTypes?: string[];
}

export interface PlannerInput {
  hypothesis: string;
}

export interface PlannerExpected {
  /** Defaults to the profile computed from the hypothesis levels. */
  profile?: string;
  /** Action types of the plan the team wrote (reference; informational). */
  actionTypes?: string[];
}

export type PrFixture = FixtureBase<'pr', PrInput, LinkageExpected>;
export type IssueFixture = FixtureBase<'issue', { events: IssueInputEvent[] }, IssueExpected>;
export type CoachFixture = FixtureBase<'coach', CoachInput, CoachExpected>;
export type PlannerFixture = FixtureBase<'planner', PlannerInput, PlannerExpected>;
export type Fixture = PrFixture | IssueFixture | CoachFixture | PlannerFixture;

export interface EvalModel {
  key: string;
  provider: 'anthropic' | 'openai' | 'google' | 'ollama';
  modelId: string;
  maxInputChars?: number;
  concurrency?: number;
  /** Scripted model, no network. */
  mock?: boolean;
  /** Space call starts to respect the provider's per-minute limit (e.g. free tiers). */
  requestsPerMinute?: number;
  price?: { inputPerMTok: number | null; outputPerMTok: number | null };
  note?: string;
}

/** What a feature adapter returns. */
export interface AdapterResult {
  status: 'completed' | 'skipped' | 'failed';
  error: string | null;
  output: unknown;
  /** Proposals removed by the deterministic checks, with their reasons. */
  dropped: unknown[];
  /** Raw model proposals (before the checks), when the trace records them. */
  proposals: unknown[];
  trace: unknown;
  inputTokens: number;
  outputTokens: number;
}

export interface CheckResult {
  pass: boolean;
  details: Record<string, unknown>;
}

export interface ResultLine {
  harnessRun: string;
  commit: string | null;
  timestamp: string;
  feature: Feature;
  fixtureId: string;
  corpus: string | null;
  example: boolean;
  model: string;
  provider: string;
  modelId: string;
  rep: number;
  status: AdapterResult['status'];
  error: string | null;
  /** `infra`: rate limit, overload or connection; `model`: anything else; null when not failed. */
  failureKind: 'infra' | 'model' | null;
  /** Run attempts; more than 1 only after infrastructure failures. */
  attempts: number;
  /** Infrastructure errors over all attempts, including the SDK's internal retries. */
  infraErrors: number;
  /** Time the final attempt waited for the rate limiter (already excluded from durationMs). */
  throttledMs: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  output: unknown;
  proposals: unknown[];
  dropped: unknown[];
  trace: unknown;
  expected: unknown;
  check: CheckResult | null;
}
