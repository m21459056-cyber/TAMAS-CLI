import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigSchema, DEFAULT_RAW_CONFIG, type Config } from './schema.js';
import { globalConfigFile, projectDirName, trustFile } from './paths.js';
import { atomicWriteFileSync } from '../util/fsutil.js';
import { ConfigError, errMsg } from '../util/errors.js';

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

export function deepMerge(base: Raw, over: Raw): Raw {
  const out: Raw = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k] as Raw, v) : v;
  }
  return out;
}

function readJson(file: string): Raw {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (!isObj(v)) throw new Error('top-level value must be an object');
    return v;
  } catch (e) {
    throw new ConfigError(`Invalid JSON in ${file}: ${errMsg(e)}`, 'Fix the file or delete it to reset.');
  }
}

export function setByPath(obj: Raw, dotted: string, value: unknown): void {
  const parts = dotted.split('.').filter(Boolean);
  if (!parts.length) throw new ConfigError('Empty config key');
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') throw new ConfigError(`Illegal key: ${p}`);
    if (!isObj(cur[p])) cur[p] = {};
    cur = cur[p] as Raw;
  }
  const last = parts[parts.length - 1]!;
  if (last === '__proto__' || last === 'constructor' || last === 'prototype') throw new ConfigError(`Illegal key: ${last}`);
  cur[last] = value;
}
export function getByPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const p of dotted.split('.').filter(Boolean)) {
    if (!isObj(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}
export function unsetByPath(obj: Raw, dotted: string): void {
  const parts = dotted.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts.slice(0, -1)) { if (!isObj(cur)) return; cur = cur[p]; }
  if (isObj(cur)) delete cur[parts[parts.length - 1]!];
}

/** Keys that can run code, redirect traffic, or loosen security: only honoured from a project config once the user trusts it. */
export const SENSITIVE_PROJECT_KEYS = ['providers', 'mcp', 'permissions', 'search', 'web', 'tools'] as const;

interface TrustData { workspaces: Record<string, string> }
function readTrust(): TrustData {
  try {
    const raw = JSON.parse(readFileSync(trustFile(), 'utf8')) as unknown;
    const ws = raw && typeof raw === 'object' ? (raw as { workspaces?: unknown }).workspaces : undefined;
    return { workspaces: ws && typeof ws === 'object' && !Array.isArray(ws) ? ws as Record<string, string> : {} };
  } catch { return { workspaces: {} }; }
}
export const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export class ConfigManager {
  private globalRaw: Raw;
  private projectRaw: Raw = {};
  private overrides: Raw = {};
  private effective!: Config;
  /** Sensitive project keys that were ignored because the workspace is not trusted. */
  public pendingProjectKeys: string[] = [];
  public readonly projectFile: string;
  private projectText = '';

  constructor(public readonly workspace: string) {
    this.workspace = resolve(workspace);
    this.projectFile = join(this.workspace, projectDirName, 'config.json');
    this.globalRaw = readJson(globalConfigFile());
    this.loadProject();
    this.recompute();
  }

  get globalExists(): boolean { return existsSync(globalConfigFile()); }

  isTrusted(): boolean {
    if (!this.projectText) return true;
    return readTrust().workspaces[this.workspace] === sha(this.projectText);
  }
  trustWorkspace(): void {
    const t = readTrust();
    t.workspaces[this.workspace] = sha(this.projectText);
    atomicWriteFileSync(trustFile(), JSON.stringify(t, null, 2) + '\n', 0o600);
    this.loadProject();
    this.recompute();
  }

  private loadProject(): void {
    this.projectText = existsSync(this.projectFile) ? readFileSync(this.projectFile, 'utf8') : '';
    const raw = readJson(this.projectFile);
    // Project configs must never carry credentials.
    for (const p of Object.values((raw.providers as Raw | undefined) ?? {})) if (isObj(p)) delete p.apiKey;
    this.pendingProjectKeys = [];
    if (!this.isTrusted()) {
      for (const k of SENSITIVE_PROJECT_KEYS) if (k in raw) { this.pendingProjectKeys.push(k); delete raw[k]; }
    }
    this.projectRaw = raw;
  }

  private recompute(): void {
    let merged = deepMerge(DEFAULT_RAW_CONFIG as unknown as Raw, this.globalRaw);
    merged = deepMerge(merged, this.projectRaw);
    merged = deepMerge(merged, envOverrides());
    merged = deepMerge(merged, this.overrides);
    const res = ConfigSchema.safeParse(merged);
    if (!res.success) {
      const issues = res.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
      throw new ConfigError(`Invalid configuration:\n${issues}`, `Check ${globalConfigFile()} and ${this.projectFile}`);
    }
    this.effective = res.data;
  }

  get(): Config { return this.effective; }
  rawGlobal(): Raw { return structuredClone(this.globalRaw); }

  /** Re-read config files from disk (e.g. after editing them) and re-validate. */
  reload(): void {
    this.globalRaw = readJson(globalConfigFile());
    this.loadProject();
    this.recompute();
  }

  /** Runtime-only override (not persisted). */
  override(path: string, value: unknown): void {
    setByPath(this.overrides, path, value);
    this.recompute();
  }

  /** Persist a value in the global config (validated before writing). */
  setGlobal(path: string, value: unknown): void {
    const next = structuredClone(this.globalRaw);
    setByPath(next, path, value);
    const prev = this.globalRaw;
    this.globalRaw = next;
    try { this.recompute(); } catch (e) { this.globalRaw = prev; this.recompute(); throw e; }
    this.saveGlobal();
  }
  unsetGlobal(path: string): void {
    const prev = structuredClone(this.globalRaw);
    unsetByPath(this.globalRaw, path);
    try { this.recompute(); } catch (e) { this.globalRaw = prev; this.recompute(); throw e; }
    this.saveGlobal();
  }
  saveGlobal(): void {
    atomicWriteFileSync(globalConfigFile(), JSON.stringify(this.globalRaw, null, 2) + '\n');
  }
  resetGlobal(): void { this.globalRaw = {}; this.saveGlobal(); this.recompute(); }
}

function envOverrides(): Raw {
  const o: Raw = {};
  if (process.env.TAMAS_PROVIDER) o.activeProvider = process.env.TAMAS_PROVIDER;
  if (process.env.TAMAS_MODEL) o.activeModel = process.env.TAMAS_MODEL;
  if (process.env.TAMAS_PERMISSION_MODE) o.permissions = { mode: process.env.TAMAS_PERMISSION_MODE };
  if (process.env.TAMAS_AGENT) o.activeAgent = process.env.TAMAS_AGENT;
  return o;
}

/** Parse a CLI value: JSON if valid, otherwise the raw string. */
export function parseValue(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}
