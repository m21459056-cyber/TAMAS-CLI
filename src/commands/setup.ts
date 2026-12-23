import chalk from 'chalk';
import type { ConfigManager } from '../config/store.js';
import { maskKey, resolveApiKey, secrets } from '../config/secrets.js';
import type { ProviderConfig } from '../config/schema.js';
import { createProvider } from '../providers/registry.js';
import type { LineReader } from '../ui/input.js';
import { GREEN, YELLOW, t } from '../ui/theme.js';

async function choose(reader: LineReader, title: string, options: string[], def = 1): Promise<number> {
  const o = reader.out;
  o.write(`\n  ${chalk.bold(title)}\n`);
  options.forEach((x, i) => o.write(`    ${chalk.hex(GREEN)(String(i + 1))}. ${x}\n`));
  for (;;) {
    const a = (await reader.ask(`  ${chalk.hex(YELLOW)('›')} [${def}] `))?.trim();
    if (a === undefined) return def;
    if (a === '') return def;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n;
    o.write(chalk.red('    Please enter a number from the list.\n'));
  }
}

async function ask(reader: LineReader, q: string, def = ''): Promise<string> {
  const a = (await reader.ask(`  ${q}${def ? chalk.dim(` [${def}]`) : ''}: `))?.trim();
  return a ? a : def;
}

const PROVIDER_CHOICES: Array<{ label: string; id: string; type: ProviderConfig['type']; baseUrl?: string; env?: string; local?: boolean; model?: string }> = [
  { label: 'Ollama (local, recommended)', id: 'ollama', type: 'ollama', baseUrl: 'http://localhost:11434', local: true },
  { label: 'OpenAI-compatible local server (LM Studio, llama.cpp, vLLM…)', id: 'local', type: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', local: true },
  { label: 'OpenAI', id: 'openai', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', model: 'gpt-4.1' },
  { label: 'Anthropic (Claude)', id: 'anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com', env: 'ANTHROPIC_API_KEY', model: 'claude-sonnet-4-5' },
  { label: 'Google Gemini', id: 'gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', env: 'GEMINI_API_KEY', model: 'gemini-2.5-flash' },
  { label: 'Custom OpenAI-compatible or Anthropic-compatible endpoint', id: 'custom', type: 'openai-compatible' },
];

/** Interactive first-run / `tamas config` setup. Persists to the global config; API keys go to the secrets file (0600). */
export async function runSetupWizard(cfg: ConfigManager, reader: LineReader): Promise<void> {
  const o = reader.out;
  o.write(`\n  ${t.brand('TAMAS setup')} ${chalk.dim('— press Enter to accept [defaults]; Ctrl+C to abort')}\n`);
  const pick = PROVIDER_CHOICES[(await choose(reader, 'Which AI provider do you want to use?', PROVIDER_CHOICES.map((p) => p.label))) - 1]!;
  let { id, type, baseUrl } = pick;
  if (pick.id === 'custom') {
    id = await ask(reader, 'Provider id (e.g. mygateway)', 'custom');
    type = (['openai-compatible', 'anthropic'] as const)[(await choose(reader, 'API style', ['OpenAI-compatible (/chat/completions)', 'Anthropic-compatible (/v1/messages)'])) - 1]!;
    baseUrl = await ask(reader, 'Base URL (e.g. https://host/v1)');
  } else if (pick.local) baseUrl = await ask(reader, 'Server URL', pick.baseUrl);

  const provCfg: ProviderConfig = { type, baseUrl, ...(pick.env ? { apiKeyEnv: pick.env } : {}), ...(pick.local ? { local: true } : {}) };
  if (!pick.local) {
    const existing = resolveApiKey(id, provCfg);
    if (existing.key) o.write(`  ${chalk.hex(GREEN)('✓')} API key found in ${existing.source === 'env' ? 'environment' : 'secrets store'} (${maskKey(existing.key)})\n`);
    else {
      const key = (await reader.ask(`  API key ${chalk.dim('(hidden; blank to set the ' + (pick.env ?? 'TAMAS_' + id.toUpperCase() + '_API_KEY') + ' env var yourself)')}: `, { secret: true }))?.trim();
      if (key) { secrets.setProviderKey(id, key); o.write(`  ${chalk.hex(GREEN)('✓')} Key saved to the secrets file (readable only by you).\n`); }
    }
  }
  cfg.setGlobal(`providers.${id}`, provCfg);
  cfg.setGlobal('activeProvider', id);

  // model selection
  let models: string[] = [];
  try {
    const res = await createProvider(id, cfg.get()).check(AbortSignal.timeout(8000));
    if (res.ok) { models = res.models ?? []; o.write(`  ${chalk.hex(GREEN)('✓')} Connected to ${id} (${models.length} models)\n`); }
    else o.write(`  ${chalk.hex(YELLOW)('!')} Could not connect: ${res.error}\n    You can continue; TAMAS will retry at startup.\n`);
  } catch (e) { o.write(`  ${chalk.hex(YELLOW)('!')} ${(e as Error).message}\n`); }
  let model = pick.model ?? '';
  if (models.length) {
    const shown = models.slice(0, 15);
    const def = Math.max(1, shown.findIndex((m) => m === pick.model) + 1);
    const n = await choose(reader, 'Choose a default model', [...shown, ...(models.length > 15 ? [chalk.dim(`(${models.length - 15} more — enter a name instead)`)] : []), 'Type a model name'].slice(0, shown.length + 1 + (models.length > 15 ? 1 : 0)), def);
    model = n <= shown.length ? shown[n - 1]! : await ask(reader, 'Model name', pick.model ?? 'qwen3:4b');
  } else model = await ask(reader, 'Model name', pick.model ?? (type === 'ollama' ? 'qwen3:4b' : ''));
  if (model) { cfg.setGlobal('activeModel', model); cfg.setGlobal(`providers.${id}.defaultModel`, model); }

  const mode = (['ask', 'restricted', 'trusted'] as const)[(await choose(reader, 'Permission mode', [
    'ask         — confirm every file change and command (recommended)',
    'restricted  — auto-approve edits inside the project and read-only commands; confirm the rest',
    'trusted     — like restricted, plus operations you list in permissions.trustedCommands/trustedTools',
  ])) - 1]!;
  cfg.setGlobal('permissions.mode', mode);

  const s = await choose(reader, 'Web search for the Research Agent', ['None for now', 'DuckDuckGo (no key, best-effort)', 'Tavily (API key)', 'Brave Search (API key)', 'SearXNG (your own instance)']);
  const sp = (['none', 'duckduckgo', 'tavily', 'brave', 'searxng'] as const)[s - 1]!;
  cfg.setGlobal('search.provider', sp);
  if (sp === 'tavily' || sp === 'brave') {
    const env = sp === 'tavily' ? 'TAVILY_API_KEY' : 'BRAVE_API_KEY';
    if (!process.env[env]) {
      const k = (await reader.ask(`  ${sp} API key ${chalk.dim('(hidden; blank to use the ' + env + ' env var)')}: `, { secret: true }))?.trim();
      if (k) secrets.setSearchKey(k);
    }
  } else if (sp === 'searxng') cfg.setGlobal('search.baseUrl', await ask(reader, 'SearXNG URL', 'http://localhost:8080'));

  o.write(`\n  ${chalk.hex(GREEN)('✓')} Saved. Provider ${chalk.bold(id)}, model ${chalk.bold(model || '(choose with /model)')}, permissions ${chalk.bold(mode)}.\n`);
}
