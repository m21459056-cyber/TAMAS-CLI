import type { ProviderConfig, ProviderType } from '../config/schema.js';

/**
 * Known endpoints, so switching to another provider never requires editing JSON by hand.
 * These are public, documented API bases; every field can be overridden in the config
 * (`/provider add <id> <type> <baseUrl>` or `tamas config set providers.<id>.baseUrl …`).
 *
 * TAMAS does not bundle, resell or proxy any of these services: you bring your own key.
 * Local presets need no key and no network account at all.
 */
export interface ProviderPreset {
  id: string;
  label: string;
  type: ProviderType;
  baseUrl: string;
  apiKeyEnv?: string;
  defaultModel?: string;
  local?: boolean;
  note?: string;
}

export const PRESETS: readonly ProviderPreset[] = [
  { id: 'ollama', label: 'Ollama (local)', type: 'ollama', baseUrl: 'http://localhost:11434', local: true },
  { id: 'lmstudio', label: 'LM Studio (local)', type: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', local: true },
  { id: 'llamacpp', label: 'llama.cpp server (local)', type: 'openai-compatible', baseUrl: 'http://localhost:8080/v1', local: true },
  { id: 'vllm', label: 'vLLM (local)', type: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', local: true },
  { id: 'tabby', label: 'TabbyML (local)', type: 'openai-compatible', baseUrl: 'http://localhost:8080/v1', local: true },
  { id: 'openai', label: 'OpenAI', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-4.1' },
  { id: 'anthropic', label: 'Anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-5' },
  { id: 'gemini', label: 'Google Gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-flash' },
  { id: 'openrouter', label: 'OpenRouter (many models)', type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
  { id: 'deepseek', label: 'DeepSeek', type: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-chat' },
  { id: 'groq', label: 'Groq', type: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_API_KEY' },
  { id: 'mistral', label: 'Mistral AI', type: 'openai-compatible', baseUrl: 'https://api.mistral.ai/v1', apiKeyEnv: 'MISTRAL_API_KEY' },
  { id: 'xai', label: 'xAI (Grok)', type: 'openai-compatible', baseUrl: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY' },
  { id: 'moonshot', label: 'Moonshot / Kimi', type: 'openai-compatible', baseUrl: 'https://api.moonshot.ai/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
  { id: 'together', label: 'Together AI', type: 'openai-compatible', baseUrl: 'https://api.together.xyz/v1', apiKeyEnv: 'TOGETHER_API_KEY' },
  { id: 'fireworks', label: 'Fireworks AI', type: 'openai-compatible', baseUrl: 'https://api.fireworks.ai/inference/v1', apiKeyEnv: 'FIREWORKS_API_KEY' },
  { id: 'cerebras', label: 'Cerebras', type: 'openai-compatible', baseUrl: 'https://api.cerebras.ai/v1', apiKeyEnv: 'CEREBRAS_API_KEY' },
  { id: 'perplexity', label: 'Perplexity', type: 'openai-compatible', baseUrl: 'https://api.perplexity.ai', apiKeyEnv: 'PERPLEXITY_API_KEY' },
  { id: 'zhipu', label: 'Zhipu / GLM', type: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'ZHIPU_API_KEY' },
  { id: 'github', label: 'GitHub Models', type: 'openai-compatible', baseUrl: 'https://models.github.ai/inference', apiKeyEnv: 'GITHUB_MODELS_TOKEN' },
  { id: 'nvidia', label: 'NVIDIA NIM', type: 'openai-compatible', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKeyEnv: 'NVIDIA_API_KEY' },
];

export const presetIds = (): string[] => PRESETS.map((p) => p.id);

export function findPreset(id: string): ProviderPreset | undefined {
  const key = id.toLowerCase();
  return PRESETS.find((p) => p.id === key);
}

/** Convert a preset into a provider config object (no credentials — keys stay in the secrets file or env). */
export function presetConfig(p: ProviderPreset): ProviderConfig {
  const out: ProviderConfig = { type: p.type, baseUrl: p.baseUrl };
  if (p.apiKeyEnv) out.apiKeyEnv = p.apiKeyEnv;
  if (p.defaultModel) out.defaultModel = p.defaultModel;
  if (p.local) out.local = true;
  return out;
}

/** Human-readable one-liner for listings. */
export function describePreset(p: ProviderPreset): string {
  const where = p.local ? 'local, no key' : p.apiKeyEnv ?? 'key required';
  return `${p.type.padEnd(18)} ${p.baseUrl.padEnd(48)} ${where}`;
}
