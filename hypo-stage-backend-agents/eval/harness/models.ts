import fs from 'fs';
import type { AgentsConfig, ModelDefinition } from '../../src/config';
import { scriptedModel, testConfig } from '../../src/__testUtils__/fixtures';
import { createModelRegistry, ModelRegistry } from '../../src/providers/models';
import { ASSESS_SYSTEM_PROMPT, TRIAGE_SYSTEM_PROMPT } from '../../src/pipeline/prompts';
import { ISSUE_ASSESS_SYSTEM_PROMPT, ISSUE_TRIAGE_SYSTEM_PROMPT } from '../../src/issues/prompts';
import { COACH_SYSTEM_PROMPT } from '../../src/coach/prompts';
import { PLANNER_SYSTEM_PROMPT } from '../../src/planner/prompts';
import { PROVIDER_ENV, Providers } from './credentials';
import type { EvalModel } from './types';
import { CallTracker, RateLimiter, watchModel } from './watch';

const DEFAULT_MAX_INPUT_CHARS = 60_000;
const DEFAULT_OLLAMA_MAX_INPUT_CHARS = 12_000;

export function loadModels(file: string): EvalModel[] {
  const models = JSON.parse(fs.readFileSync(file, 'utf8')) as EvalModel[];
  const seen = new Set<string>();
  for (const m of models) {
    if (seen.has(m.key)) throw new Error(`Duplicate model key '${m.key}' in ${file}`);
    seen.add(m.key);
  }
  return models;
}

export function toModelDefinition(m: EvalModel): ModelDefinition {
  return {
    key: m.key,
    provider: m.provider,
    modelId: m.modelId,
    maxInputChars:
      m.maxInputChars ?? (m.provider === 'ollama' ? DEFAULT_OLLAMA_MAX_INPUT_CHARS : DEFAULT_MAX_INPUT_CHARS),
    concurrency: m.concurrency ?? (m.provider === 'ollama' ? 1 : 3),
  };
}

/** Agents configuration for one run: every feature on, one repository, one model. */
export function evalConfig(model: EvalModel, repository: string, providers: Providers): AgentsConfig {
  const base = testConfig();
  return {
    ...base,
    enabled: true,
    providers,
    defaultModel: model.key,
    models: [toModelDefinition(model)],
    repositories: [
      {
        repository,
        model: model.key,
        confidenceThreshold: base.confidenceThreshold,
        issues: { triage: true, planIssues: true, labels: [], ignoreLabels: [] },
      },
    ],
    coach: { ...base.coach, enabled: true, model: model.key },
    planner: { ...base.planner, enabled: true, model: model.key },
  };
}

/** Fails early, before any run, when a model cannot be called. */
export function checkCredentials(model: EvalModel, providers: Providers): string | null {
  if (model.mock) return null;
  if (model.provider !== 'ollama' && !providers[model.provider]?.apiKey) {
    return (
      `${model.key}: no ${model.provider} API key; set hypoStage.agents.providers.${model.provider}.apiKey ` +
      `in a --config file or the ${PROVIDER_ENV[model.provider].apiKey} environment variable`
    );
  }
  if (/FILL_IN/.test(model.modelId)) {
    return `${model.key}: modelId is not filled in (eval/models.json)`;
  }
  return null;
}

/**
 * The registry for one run attempt. Every model call goes through `watchModel`, which paces it
 * (when the model has `requestsPerMinute`) and records infrastructure errors in the tracker.
 */
export function createRegistry(
  model: EvalModel,
  config: AgentsConfig,
  tracker: CallTracker,
  limiter?: RateLimiter,
): ModelRegistry {
  if (model.mock) {
    const mock = watchModel(scriptedModel(mockResponse), tracker, limiter);
    return { resolve: () => mock };
  }
  const real = createModelRegistry(config);
  return { resolve: definition => watchModel(real.resolve(definition), tracker, limiter) };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/**
 * Minimal valid output for each step, chosen by the system prompt. It links the first
 * hypothesis in the prompt, so every code path (triage, assessment, checks, storage) runs.
 * It says nothing about quality; it only tests the harness.
 */
export function mockResponse(system: string, prompt: string): unknown {
  const firstId = prompt.match(UUID)?.[0] ?? null;
  switch (system) {
    case TRIAGE_SYSTEM_PROMPT:
      return {
        candidates: firstId ? [{ hypothesisId: firstId, relevance: 0.9, reason: 'mock' }] : [],
      };
    case ASSESS_SYSTEM_PROMPT:
      return {
        related: true,
        confidence: 0.9,
        rationale: 'mock assessment',
        evidence: [],
        reassessment: null,
        planningProgress: [],
        newPlanning: null,
        statusChange: null,
      };
    case ISSUE_TRIAGE_SYSTEM_PROMPT:
      return {
        classification: 'bug',
        qualityAttributes: [],
        candidates: firstId ? [{ hypothesisId: firstId, relevance: 0.9, reason: 'mock' }] : [],
      };
    case ISSUE_ASSESS_SYSTEM_PROMPT:
      return {
        related: true,
        confidence: 0.9,
        evidenceType: 'supports',
        triggerPlanningId: null,
        rationale: 'mock assessment',
      };
    case COACH_SYSTEM_PROMPT:
      return {
        classification: 'hypothesis',
        classificationReason: 'mock',
        falsifiable: true,
        refutingEvidence: 'mock evidence',
        issues: [],
        rewrites: [],
        splitInto: [],
        suggestedSourceType: null,
        suggestedQualityAttributes: [],
      };
    case PLANNER_SYSTEM_PROMPT:
      return {
        reading: 'mock reading',
        actions: [
          {
            actionType: 'Spike',
            goal: 'reduce_uncertainty',
            description: 'Mock spike for this hypothesis',
            evidence: 'Mock measurable result',
            expectedEffect: { uncertainty: null, impact: null },
            iteration: 1,
            entityRef: null,
            rationale: 'mock',
          },
        ],
      };
    default:
      throw new Error('Mock model: unknown system prompt');
  }
}
