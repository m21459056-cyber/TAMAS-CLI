import type { Config, ProviderConfig } from '../config/schema.js';
import { resolveApiKey } from '../config/secrets.js';
import { ConfigError } from '../util/errors.js';
import { createHash } from 'node:crypto';
import type { Provider } from './types.js';
import { OpenAICompatProvider } from './openai.js';
import { OllamaProvider } from './ollama.js';
import { AnthropicProvider } from './anthropic.js';
import { GeminiProvider } from './gemini.js';

type Factory = (id: string, cfg: ProviderConfig, apiKey: string | undefined) => Provider;
const DEFAULT_URLS: Record<string, string> = {
  ollama: 'http://localhost:11434',
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

/** Provider factories are registered by type. Add a new provider by calling registerProviderType(). */
const factories = new Map<string, Factory>([
  ['ollama', (id, c, key) => new OllamaProvider({ id, baseUrl: c.baseUrl ?? DEFAULT_URLS.ollama!, numCtx: c.numCtx, think: c.think, temperature: c.temperature, headers: c.headers, apiKey: key })],
  ['openai-compatible', (id, c, key) => new OpenAICompatProvider({ id, baseUrl: c.baseUrl ?? DEFAULT_URLS['openai-compatible']!, apiKey: key, headers: c.headers, temperature: c.temperature, maxOutputTokens: c.maxOutputTokens })],
  ['anthropic', (id, c, key) => new AnthropicProvider({ id, baseUrl: c.baseUrl ?? DEFAULT_URLS.anthropic!, apiKey: key, authStyle: c.authStyle, headers: c.headers, maxOutputTokens: c.maxOutputTokens, temperature: c.temperature })],
  ['gemini', (id, c, key) => new GeminiProvider({ id, baseUrl: c.baseUrl ?? DEFAULT_URLS.gemini!, apiKey: key, headers: c.headers, maxOutputTokens: c.maxOutputTokens, temperature: c.temperature })],
]);

export function registerProviderType(type: string, factory: Factory): void { factories.set(type, factory); }

export function createProvider(id: string, cfg: Config, ctxTokens?: number): Provider {
  const pc = cfg.providers[id];
  if (!pc) throw new ConfigError(`Unknown provider "${id}"`, `Configured providers: ${Object.keys(cfg.providers).join(', ')}`);
  const f = factories.get(pc.type);
  if (!f) throw new ConfigError(`Unsupported provider type "${pc.type}"`);
  const { key } = resolveApiKey(id, pc);
  // Ollama defaults to a tiny context window; align it with TAMAS's configured context size.
  const effective = pc.type === 'ollama' && !pc.numCtx ? { ...pc, numCtx: ctxTokens ?? cfg.context.maxTokens } : pc;
  return f(id, effective, key);
}

/** Holds the active provider/model and allows switching at runtime without restarting. */
export class ProviderManager {
  private cache = new Map<string, Provider>();
  constructor(private getConfig: () => Config) {}

  invalidate(): void { this.cache.clear(); }
  get(id: string): Provider {
    const cfg = this.getConfig();
    const pc = cfg.providers[id];
    // The key can change without the config object changing (secrets file, env), so it is part of the cache identity.
    const { key } = pc ? resolveApiKey(id, pc) : { key: undefined };
    const keyTag = key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : 'none';
    const cacheKey = `${id}|${JSON.stringify(pc)}|${cfg.context.maxTokens}|${keyTag}`;
    let p = this.cache.get(cacheKey);
    if (!p) { p = createProvider(id, cfg); this.cache.set(cacheKey, p); }
    return p;
  }
}
