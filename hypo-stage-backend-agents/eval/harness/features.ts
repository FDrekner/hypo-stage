import type { Knex } from 'knex';
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { AgentsConfig } from '../../src/config';
import type { ModelRegistry } from '../../src/providers/models';
import { runPullRequestPipeline } from '../../src/pipeline/run';
import { runIssueTriage } from '../../src/issues/triage';
import { reviewHypothesis } from '../../src/coach/review';
import { designPlan } from '../../src/planner/design';
import { toArtifactRef } from '../../src/github/webhook';
import { insertIssueLink, listObservations, toIssueRef } from '../../src/store/issues';
import { getRunDetail, RunTrace } from '../../src/store/runs';
import { AgentSuggestion, getSuggestion } from '../../src/store/suggestions';
import { strategyProfile } from '../../src/planner/strategy';
import { FakeGitHub } from './github';
import type { KeyMap } from './ids';
import { effectiveHypotheses, seedCorpus } from './seed';
import type {
  AdapterResult,
  CoachFixture,
  Corpus,
  Fixture,
  IssueFixture,
  PlannerFixture,
  PrFixture,
} from './types';

export interface AdapterContext {
  knex: Knex;
  config: AgentsConfig;
  models: ModelRegistry;
  keys: KeyMap;
  corpus: Corpus | null;
  logger: LoggerService;
}

export function quietLogger(sink: string[] = [], verbose = false): LoggerService {
  const log = (level: string) => (message: string, meta?: unknown) => {
    const line = `[${level}] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`;
    if (level !== 'info' && level !== 'debug') sink.push(line);
    if (verbose) console.error(line);
  };
  const logger: LoggerService = {
    error: log('error'),
    warn: log('warn'),
    info: log('info'),
    debug: log('debug'),
    child: () => logger,
  };
  return logger;
}

export async function runAdapter(ctx: AdapterContext, fixture: Fixture): Promise<AdapterResult> {
  switch (fixture.feature) {
    case 'pr':
      return runPr(ctx, fixture);
    case 'issue':
      return runIssue(ctx, fixture);
    case 'coach':
      return runCoach(ctx, fixture);
    case 'planner':
      return runPlanner(ctx, fixture);
    default:
      throw new Error(`Unknown feature in fixture ${(fixture as Fixture).id}`);
  }
}

function requireCorpus(ctx: AdapterContext, fixture: Fixture): Corpus {
  if (!ctx.corpus) throw new Error(`Fixture ${fixture.id} needs a corpus`);
  return ctx.corpus;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------------------------------ pull requests

async function runPr(ctx: AdapterContext, fixture: PrFixture): Promise<AdapterResult> {
  const corpus = requireCorpus(ctx, fixture);
  await seedCorpus(ctx.knex, corpus, fixture, ctx.keys);
  const { input } = fixture;
  const number = input.number ?? 1;
  const url = `https://github.com/${corpus.repository}/pull/${number}`;

  for (const link of input.planIssues ?? []) {
    const plan = findPlan(corpus, link.planning);
    await insertIssueLink(ctx.knex, {
      technicalPlanningId: ctx.keys.id(link.planning),
      hypothesisId: ctx.keys.id(plan.hypothesis),
      repository: corpus.repository,
      issueNumber: link.number,
      issueUrl: `https://github.com/${corpus.repository}/issues/${link.number}`,
      createdBy: 'eval',
    });
  }

  const github = new FakeGitHub();
  github.addPullRequest({
    repository: corpus.repository,
    number,
    title: input.title,
    body: input.body ?? null,
    url,
    author: input.author ?? 'developer',
    merged: input.merged,
    headSha: `sha-${fixture.id}`,
    files: input.files.map(f => ({
      filename: f.filename,
      status: f.status ?? 'modified',
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0,
      patch: f.patch ?? null,
    })),
  });

  let runId: string | null = null;
  let status: AdapterResult['status'] = 'completed';
  let error: string | null = null;
  try {
    const result = await runPullRequestPipeline(
      pipelineDeps(ctx, github, corpus),
      {
        repository: corpus.repository,
        number,
        artifactRef: toArtifactRef(corpus.repository, number),
        url,
        headSha: `sha-${fixture.id}`,
        action: input.action ?? (input.merged ? 'closed' : 'opened'),
        merged: input.merged,
        deliveryId: null,
      },
    );
    runId = result.runId;
    status = result.status;
  } catch (e) {
    status = 'failed';
    error = errorMessage(e);
    runId = await lastRunId(ctx.knex);
  }

  const traces = runId ? [await traceOf(ctx.knex, runId)] : [];
  const suggestions = await pendingSuggestions(ctx);
  return {
    status,
    error,
    output: { suggestions: suggestions.map(s => normalizeSuggestion(ctx.keys, s)), githubWrites: github.writes },
    ...fromTraces(ctx.keys, traces),
  };
}

// ------------------------------------------------------------------ issues

async function runIssue(ctx: AdapterContext, fixture: IssueFixture): Promise<AdapterResult> {
  const corpus = requireCorpus(ctx, fixture);
  await seedCorpus(ctx.knex, corpus, fixture, ctx.keys);
  const github = new FakeGitHub();
  const traces: Array<RunTrace | null> = [];
  const runs: Array<{ issue: number; status: string; error: string | null }> = [];

  for (const ev of fixture.input.events) {
    const i = ev.issue;
    const url = `https://github.com/${corpus.repository}/issues/${i.number}`;
    github.addIssue({
      repository: corpus.repository,
      number: i.number,
      url,
      title: i.title,
      body: i.body ?? null,
      state: i.state ?? 'open',
      stateReason: i.stateReason ?? null,
      author: i.author ?? 'reporter',
      labels: i.labels ?? [],
      createdAt: i.createdAt ?? new Date().toISOString(),
      closedAt: i.closedAt ?? null,
      comments: i.comments ?? i.commentThread?.length ?? 0,
      commentThread: i.commentThread ?? [],
      reopened: i.reopened ?? 0,
      closingPullRequest: null,
      isPullRequest: false,
    });

    try {
      const result = await runIssueTriage(pipelineDeps(ctx, github, corpus), {
        event: 'issues',
        action: ev.action ?? 'opened',
        repository: corpus.repository,
        number: i.number,
        url,
        artifactRef: toIssueRef(corpus.repository, i.number),
        labels: i.labels ?? [],
        sender: i.author ?? 'reporter',
        deliveryId: null,
      });
      runs.push({ issue: i.number, status: result.status, error: null });
      if (result.runId) traces.push(await traceOf(ctx.knex, result.runId));
    } catch (e) {
      runs.push({ issue: i.number, status: 'failed', error: errorMessage(e) });
      const runId = await lastRunId(ctx.knex);
      if (runId) traces.push(await traceOf(ctx.knex, runId));
    }
  }

  const failed = runs.filter(r => r.status === 'failed');
  const observations = await listObservations(ctx.knex);
  const suggestions = await pendingSuggestions(ctx);
  return {
    status: issueStatus(runs),
    error: failed.length > 0 ? failed.map(f => `#${f.issue}: ${f.error}`).join('; ') : null,
    output: {
      runs,
      suggestions: suggestions.map(s => normalizeSuggestion(ctx.keys, s)),
      observations: ctx.keys.rekey(
        observations.map(o => ({
          number: o.number,
          classification: o.classification,
          qualityAttributes: o.qualityAttributes,
          related: o.related.map(r => ({ hypothesis: r.hypothesisId, evidenceType: r.evidenceType })),
        })),
      ),
    },
    ...fromTraces(ctx.keys, traces),
  };
}

function issueStatus(runs: Array<{ status: string }>): AdapterResult['status'] {
  if (runs.some(r => r.status === 'failed')) return 'failed';
  if (runs.every(r => r.status === 'skipped')) return 'skipped';
  return 'completed';
}

// ------------------------------------------------------------------ coach

async function runCoach(ctx: AdapterContext, fixture: CoachFixture): Promise<AdapterResult> {
  if (ctx.corpus) await seedCorpus(ctx.knex, ctx.corpus, fixture, ctx.keys);
  const deps = { knex: ctx.knex, logger: ctx.logger, config: ctx.config, models: ctx.models };
  let status: AdapterResult['status'] = 'completed';
  let error: string | null = null;
  let review: unknown = null;
  try {
    review = await reviewHypothesis(deps, { ...fixture.input, hypothesisId: null }, 'on_demand', null);
  } catch (e) {
    status = 'failed';
    error = errorMessage(e);
  }
  const row = await ctx.knex('agent_hypothesis_reviews').orderBy('createdAt', 'desc').first();
  return {
    status,
    error,
    output: review,
    dropped: [],
    proposals: [],
    trace: row ? { durationMs: row.duration_ms, error: row.error ?? null } : null,
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
  };
}

// ------------------------------------------------------------------ planner

async function runPlanner(ctx: AdapterContext, fixture: PlannerFixture): Promise<AdapterResult> {
  const corpus = requireCorpus(ctx, fixture);
  const target = fixture.input.hypothesis;
  const hypothesis = effectiveHypotheses(corpus, fixture).find(h => h.key === target);
  if (!hypothesis) throw new Error(`Fixture ${fixture.id}: unknown hypothesis ${target}`);
  // The team's plans are the reference answer: never show them to the model.
  await seedCorpus(ctx.knex, corpus, fixture, ctx.keys, { withoutPlans: [target] });
  const deps = { knex: ctx.knex, logger: ctx.logger, config: ctx.config, models: ctx.models };

  let status: AdapterResult['status'] = 'completed';
  let error: string | null = null;
  let proposal: unknown = null;
  try {
    proposal = await designPlan(deps, ctx.keys.id(target), null);
  } catch (e) {
    status = 'failed';
    error = errorMessage(e);
  }
  const row = await ctx.knex('agent_plan_proposals').orderBy('createdAt', 'desc').first();
  return {
    status,
    error,
    output: proposal
      ? ctx.keys.rekey(proposal)
      : { profile: strategyProfile(hypothesis.uncertainty, hypothesis.impact).profile },
    dropped: [],
    proposals: [],
    trace: row ? { durationMs: row.duration_ms, error: row.error ?? null } : null,
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
  };
}

// ------------------------------------------------------------------ helpers

function pipelineDeps(ctx: AdapterContext, github: FakeGitHub, corpus: Corpus) {
  return {
    knex: ctx.knex,
    logger: ctx.logger,
    config: ctx.config,
    github,
    models: ctx.models,
    resolveRepositoryEntityRefs: async () => corpus.entityRefs,
  };
}

function findPlan(corpus: Corpus, planKey: string): { hypothesis: string } {
  for (const h of corpus.hypotheses) {
    if ((h.plans ?? []).some(p => p.key === planKey)) return { hypothesis: h.key };
  }
  throw new Error(`Unknown planning ${planKey} in corpus ${corpus.id}`);
}

async function lastRunId(knex: Knex): Promise<string | null> {
  const row = await knex('agent_runs').orderBy('started_at', 'desc').first('id');
  return row?.id ?? null;
}

async function traceOf(knex: Knex, runId: string): Promise<RunTrace | null> {
  return (await getRunDetail(knex, runId))?.trace ?? null;
}

async function pendingSuggestions(ctx: AdapterContext): Promise<AgentSuggestion[]> {
  // Every suggestion in the fresh database comes from this fixture.
  const rows = await ctx.knex('agent_suggestions').where('status', 'pending').orderBy('createdAt', 'asc');
  const out: AgentSuggestion[] = [];
  for (const r of rows) {
    const s = await getSuggestion(ctx.knex, r.id);
    if (s) out.push(s);
  }
  return out;
}

export interface NormalizedSuggestion {
  hypothesis: string;
  planning: string | null;
  kind: string;
  payload: Record<string, unknown>;
  confidence: number;
  rationale: string;
  evidence: unknown[];
}

function normalizeSuggestion(keys: KeyMap, s: AgentSuggestion): NormalizedSuggestion {
  return keys.rekey({
    hypothesis: s.hypothesisId,
    planning: s.technicalPlanningId,
    kind: s.kind,
    payload: s.payload,
    confidence: s.confidence,
    rationale: s.rationale,
    evidence: s.evidence,
  });
}

/** Tokens, raw model proposals and dropped proposals from one or more run traces. */
function fromTraces(keys: KeyMap, traces: Array<RunTrace | null>) {
  let inputTokens = 0;
  let outputTokens = 0;
  const dropped: unknown[] = [];
  const proposals: unknown[] = [];
  for (const trace of traces) {
    for (const step of trace?.steps ?? []) {
      inputTokens += step.inputTokens ?? 0;
      outputTokens += step.outputTokens ?? 0;
      const details = step.details ?? {};
      const hypothesis = (details.hypothesisId as string | undefined) ?? null;
      if (Array.isArray(details.dropped)) {
        for (const d of details.dropped) dropped.push({ step: step.step, hypothesis, ...(d as object) });
      }
      if (step.step === 'assess' && details.model) {
        proposals.push({ hypothesis, model: details.model, kept: details.kept ?? [] });
      }
    }
  }
  return {
    dropped: keys.rekey(dropped),
    proposals: keys.rekey(proposals),
    trace: keys.rekey(traces.length === 1 ? traces[0] : traces),
    inputTokens,
    outputTokens,
  };
}
