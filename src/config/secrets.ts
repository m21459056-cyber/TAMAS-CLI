import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { secretsFile } from './paths.js';
import { atomicWriteFileSync } from '../util/fsutil.js';
import type { ProviderConfig } from './schema.js';
import { FALLBACK_KEY_ENV } from './schema.js';

interface SecretsData { providers: Record<string, string>; search?: string }

function load(): SecretsData {
  try {
    if (!existsSync(secretsFile())) return { providers: {} };
    const data = JSON.parse(readFileSync(secretsFile(), 'utf8')) as Partial<SecretsData>;
    return { providers: data.providers ?? {}, search: data.search };
  } catch {
    return { providers: {} };
  }
}
function save(data: SecretsData): void {
  // 0600: readable only by the current user. API keys are never written to config files.
  atomicWriteFileSync(secretsFile(), JSON.stringify(data, null, 2) + '\n', 0o600);
  try { chmodSync(secretsFile(), 0o600); } catch { /* not supported on this platform */ }
}

export const secrets = {
  getProviderKey(id: string): string | undefined { return load().providers[id]; },
  setProviderKey(id: string, key: string): void { const d = load(); d.providers[id] = key; save(d); },
  removeProviderKey(id: string): void { const d = load(); delete d.providers[id]; save(d); },
  hasProviderKey(id: string): boolean { return !!load().providers[id]; },
  getSearchKey(): string | undefined { return load().search; },
  setSearchKey(key: string): void { const d = load(); d.search = key; save(d); },
};

export type KeySource = 'env' | 'secrets' | 'none';

/** Resolve an API key: environment variable first, then the secrets file. */
export function resolveApiKey(id: string, cfg: ProviderConfig): { key?: string; source: KeySource } {
  const envNames = [process.env.TAMAS_API_KEY_OVERRIDE ? 'TAMAS_API_KEY_OVERRIDE' : '', cfg.apiKeyEnv ?? '',
    `TAMAS_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`, ...(FALLBACK_KEY_ENV[id] ?? [])].filter(Boolean);
  for (const n of envNames) {
    const v = process.env[n];
    if (v) return { key: v, source: 'env' };
  }
  const s = secrets.getProviderKey(id);
  return s ? { key: s, source: 'secrets' } : { source: 'none' };
}

export function maskKey(key: string): string {
  return key.length <= 8 ? '****' : `${key.slice(0, 3)}…${key.slice(-3)}`;
}
