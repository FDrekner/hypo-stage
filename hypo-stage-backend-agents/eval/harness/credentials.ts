import fs from 'fs';
import path from 'path';
import { ConfigSources } from '@backstage/config-loader';
import { AgentsConfig, PROVIDERS, ProviderName, ProviderSettings, readAgentsConfig } from '../../src/config';

export type Providers = AgentsConfig['providers'];
/** `default` is Ollama without settings, which uses the local server. */
export type CredentialSource = 'config' | 'env' | 'missing' | 'default';

/** Environment fallback for each provider setting. */
export const PROVIDER_ENV: Record<ProviderName, { apiKey: string; baseUrl?: string }> = {
  anthropic: { apiKey: 'ANTHROPIC_API_KEY' },
  openai: { apiKey: 'OPENAI_API_KEY' },
  google: { apiKey: 'GOOGLE_GENERATIVE_AI_API_KEY' },
  ollama: { apiKey: 'OLLAMA_API_KEY', baseUrl: 'OLLAMA_BASE_URL' },
};

/**
 * Provider credentials for the run. Only `hypoStage.agents.providers` is read from the given
 * app-config files (parsed by the backend's own `readAgentsConfig`); everything that defines
 * the experiment (models, thresholds, features) stays in the harness. Values from the config
 * win; missing ones fall back to the environment. The loaded config also holds other secrets,
 * so nothing from it is printed or returned besides the provider settings.
 */
export async function loadProviders(
  configPaths: string[],
): Promise<{ providers: Providers; sources: Record<ProviderName, CredentialSource> }> {
  const fromConfig = configPaths.length > 0 ? await readConfigProviders(configPaths) : {};

  const providers: Providers = {};
  const sources = {} as Record<ProviderName, CredentialSource>;
  for (const name of PROVIDERS) {
    const env = PROVIDER_ENV[name];
    const configured: ProviderSettings = fromConfig[name] ?? {};
    const apiKey = configured.apiKey || process.env[env.apiKey] || undefined;
    const baseUrl = configured.baseUrl || (env.baseUrl ? process.env[env.baseUrl] : undefined) || undefined;
    providers[name] = { apiKey, baseUrl };

    // Ollama needs no key; its source is whichever setting is present.
    const fromConfigured = name === 'ollama' ? configured.apiKey || configured.baseUrl : configured.apiKey;
    const fromEnv = name === 'ollama' ? apiKey || baseUrl : apiKey;
    let source: CredentialSource = name === 'ollama' ? 'default' : 'missing';
    if (fromConfigured) source = 'config';
    else if (fromEnv) source = 'env';
    sources[name] = source;
  }
  return { providers, sources };
}

async function readConfigProviders(configPaths: string[]): Promise<Providers> {
  const targets = configPaths.map(p => {
    const target = path.resolve(p);
    if (!fs.existsSync(target)) throw new Error(`--config: file not found: ${target}`);
    return { type: 'path' as const, target };
  });
  const config = await ConfigSources.toConfig(ConfigSources.defaultForTargets({ targets }));
  try {
    return readAgentsConfig(config).providers;
  } finally {
    config.close();
  }
}

/** One line for the console: where each provider's key came from, never the key itself. */
export function describeSources(sources: Record<ProviderName, CredentialSource>): string {
  return `credentials: ${PROVIDERS.map(name => `${name}=${sources[name]}`).join(', ')}`;
}
