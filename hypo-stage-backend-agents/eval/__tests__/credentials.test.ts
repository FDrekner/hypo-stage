import fs from 'fs';
import os from 'os';
import path from 'path';
import { describeSources, loadProviders, PROVIDER_ENV } from '../harness/credentials';
import { checkCredentials } from '../harness/models';
import type { EvalModel } from '../harness/types';

/** Fake keys only; the real app-config.yaml is never read here. */
const ENV_VARS = [...Object.values(PROVIDER_ENV).flatMap(v => [v.apiKey, v.baseUrl ?? '']).filter(Boolean), 'EVAL_TEST_KEY'];

let dir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-credentials-'));
  savedEnv = Object.fromEntries(ENV_VARS.map(v => [v, process.env[v]]));
  for (const v of ENV_VARS) delete process.env[v];
});

afterEach(() => {
  for (const [v, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[v];
    else process.env[v] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeConfig(name: string, providers: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `hypoStage:\n  agents:\n    providers:\n${providers}`);
  return file;
}

describe('loadProviders', () => {
  it('uses the environment when no config is given', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key-env';
    const { providers, sources } = await loadProviders([]);
    expect(providers.anthropic?.apiKey).toBe('test-key-env');
    expect(sources).toEqual({ anthropic: 'env', openai: 'missing', google: 'missing', ollama: 'default' });
  });

  it('prefers the config over the environment', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key-env';
    const file = writeConfig('a.yaml', '      anthropic:\n        apiKey: test-key-config\n');
    const { providers, sources } = await loadProviders([file]);
    expect(providers.anthropic?.apiKey).toBe('test-key-config');
    expect(sources.anthropic).toBe('config');
  });

  it('falls back to the environment for providers the config leaves out', async () => {
    process.env.OPENAI_API_KEY = 'test-key-openai';
    const file = writeConfig('a.yaml', '      google:\n        apiKey: test-key-google\n');
    const { providers, sources } = await loadProviders([file]);
    expect(providers.google?.apiKey).toBe('test-key-google');
    expect(providers.openai?.apiKey).toBe('test-key-openai');
    expect(sources).toMatchObject({ google: 'config', openai: 'env', anthropic: 'missing' });
  });

  it('lets later config files override earlier ones', async () => {
    const first = writeConfig('a.yaml', '      google:\n        apiKey: test-key-first\n');
    const second = writeConfig('b.yaml', '      google:\n        apiKey: test-key-second\n');
    expect((await loadProviders([first, second])).providers.google?.apiKey).toBe('test-key-second');
  });

  it('resolves ${VAR} substitution from the environment', async () => {
    process.env.EVAL_TEST_KEY = 'test-key-substituted';
    const file = writeConfig('a.yaml', '      anthropic:\n        apiKey: ${EVAL_TEST_KEY}\n');
    const { providers, sources } = await loadProviders([file]);
    expect(providers.anthropic?.apiKey).toBe('test-key-substituted');
    expect(sources.anthropic).toBe('config');
  });

  it('reads the Ollama base URL from the config or the environment', async () => {
    process.env.OLLAMA_BASE_URL = 'http://env-host:11434/v1';
    expect((await loadProviders([])).providers.ollama?.baseUrl).toBe('http://env-host:11434/v1');
    const file = writeConfig('a.yaml', '      ollama:\n        baseUrl: http://config-host:11434/v1\n');
    const { providers, sources } = await loadProviders([file]);
    expect(providers.ollama?.baseUrl).toBe('http://config-host:11434/v1');
    expect(sources.ollama).toBe('config');
  });

  it('fails clearly on a missing file', async () => {
    await expect(loadProviders([path.join(dir, 'nope.yaml')])).rejects.toThrow(/file not found/);
  });
});

describe('describeSources', () => {
  it('names the sources and never the keys', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key-secret-value';
    const { sources } = await loadProviders([]);
    const line = describeSources(sources);
    expect(line).toBe('credentials: anthropic=env, openai=missing, google=missing, ollama=default');
    expect(line).not.toContain('test-key-secret-value');
  });
});

describe('checkCredentials', () => {
  const model = (m: Partial<EvalModel>): EvalModel => ({ key: 'm', provider: 'anthropic', modelId: 'claude-x', ...m });

  it('reports a missing key with both places to set it', () => {
    const message = checkCredentials(model({}), {});
    expect(message).toContain('hypoStage.agents.providers.anthropic.apiKey');
    expect(message).toContain('ANTHROPIC_API_KEY');
  });

  it('accepts a model whose provider has a key', () => {
    expect(checkCredentials(model({}), { anthropic: { apiKey: 'test-key' } })).toBeNull();
  });

  it('needs no key for Ollama or the mock', () => {
    expect(checkCredentials(model({ provider: 'ollama', modelId: 'qwen' }), {})).toBeNull();
    expect(checkCredentials(model({ mock: true }), {})).toBeNull();
  });

  it('rejects a model id that was not filled in', () => {
    expect(checkCredentials(model({ modelId: 'FILL_IN' }), { anthropic: { apiKey: 'k' } })).toMatch(/not filled in/);
  });
});
