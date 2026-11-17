import { APICallError } from '@ai-sdk/provider';
import fs from 'fs';
import path from 'path';
import type { Knex } from 'knex';
import { createTestDatabase, scriptedModel } from '../../src/__testUtils__/fixtures';
import type { ModelRegistry } from '../../src/providers/models';
import { AdapterContext, quietLogger } from '../harness/features';
import { KeyMap } from '../harness/ids';
import { evalConfig, mockResponse } from '../harness/models';
import type { Corpus, EvalModel, Feature, Fixture } from '../harness/types';

export const EVAL_DIR = path.resolve(__dirname, '..');
const DATASET = path.join(EVAL_DIR, 'dataset');

export const MOCK_MODEL: EvalModel = { key: 'mock', provider: 'ollama', modelId: 'mock', mock: true };

export function exampleCorpus(): Corpus {
  return JSON.parse(fs.readFileSync(path.join(DATASET, 'corpora', 'example.json'), 'utf8'));
}

export function exampleFixture<T extends Fixture = Fixture>(feature: Feature, id: string): T {
  return JSON.parse(fs.readFileSync(path.join(DATASET, feature, `${id}.json`), 'utf8'));
}

/** The invented example fixtures only (the real ones need their own corpora). */
export function exampleFixtures(): Fixture[] {
  return (['pr', 'issue', 'coach', 'planner'] as const).flatMap(feature =>
    fs
      .readdirSync(path.join(DATASET, feature))
      .filter(f => f.endsWith('.json'))
      .sort()
      .map(f => JSON.parse(fs.readFileSync(path.join(DATASET, feature, f), 'utf8')) as Fixture)
      .filter(f => f.example),
  );
}

export interface Call {
  system: string;
  prompt: string;
}

/** Mock model that records every call; answers like the harness's own mock. */
export function capturingRegistry(): { registry: ModelRegistry; calls: Call[] } {
  const calls: Call[] = [];
  const model = scriptedModel((system, prompt) => {
    calls.push({ system, prompt });
    return mockResponse(system, prompt);
  });
  return { registry: { resolve: () => model }, calls };
}

/** Model whose every call fails. */
export function throwingRegistry(): ModelRegistry {
  const model = scriptedModel(() => {
    throw new Error('model unavailable (test)');
  });
  return { resolve: () => model };
}

/** Adapter context on a fresh in-memory database, as `run.ts` builds it for each run. */
export async function context(
  corpus: Corpus | null,
  registry: ModelRegistry,
): Promise<AdapterContext & { knex: Knex }> {
  const knex = await createTestDatabase();
  return {
    knex,
    config: evalConfig(MOCK_MODEL, corpus?.repository ?? 'eval/standalone', {}),
    models: registry,
    keys: new KeyMap(corpus?.id ?? 'standalone'),
    corpus,
    logger: quietLogger(),
  };
}

/** A provider error as the AI SDK raises it (e.g. 429 from a free tier). */
export function apiError(statusCode: number | undefined, extra: { retryAfter?: string; isRetryable?: boolean } = {}) {
  return new APICallError({
    message: `HTTP ${statusCode ?? 'network'} (test)`,
    url: 'https://example.invalid/v1',
    requestBodyValues: {},
    statusCode,
    responseHeaders: extra.retryAfter ? { 'retry-after': extra.retryAfter } : undefined,
    isRetryable: extra.isRetryable,
  });
}
