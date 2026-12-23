import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigManager, deepMerge, getByPath, parseValue, setByPath } from '../src/config/store.js';
import { maskKey, resolveApiKey, secrets } from '../src/config/secrets.js';
import { configCommand } from '../src/commands/config-cmd.js';
import { globalConfigFile, secretsFile, trustFile } from '../src/config/paths.js';
import { isolate, tmp } from './helpers.js';

beforeEach(() => { isolate(); });

describe('configuration', () => {
  it('provides sensible defaults with no files', () => {
    const c = new ConfigManager(tmp()).get();
    expect(c.activeProvider).toBe('ollama');
    expect(c.permissions.mode).toBe('ask');
    expect(Object.keys(c.providers)).toEqual(expect.arrayContaining(['ollama', 'local', 'openai', 'anthropic', 'gemini']));
    expect(c.context.maxTokens).toBe(32768);
  });
  it('layers global < project < env < runtime override', () => {
    const ws = tmp();
    writeFileSync(globalConfigFile(), JSON.stringify({ activeModel: 'g-model', context: { maxTokens: 8192 } }));
    mkdirSync(join(ws, '.tamas'));
    writeFileSync(join(ws, '.tamas/config.json'), JSON.stringify({ activeModel: 'p-model' }));
    const m = new ConfigManager(ws);
    expect(m.get().activeModel).toBe('p-model');
    expect(m.get().context.maxTokens).toBe(8192);
    process.env.TAMAS_MODEL = 'env-model';
    const m2 = new ConfigManager(ws);
    expect(m2.get().activeModel).toBe('env-model');
    m2.override('activeModel', 'cli-model');
    expect(m2.get().activeModel).toBe('cli-model');
    delete process.env.TAMAS_MODEL;
  });
  it('reports invalid configuration clearly', () => {
    writeFileSync(globalConfigFile(), JSON.stringify({ permissions: { mode: 'yolo' } }));
    expect(() => new ConfigManager(tmp())).toThrow(/permissions\.mode/);
    writeFileSync(globalConfigFile(), '{not json');
    expect(() => new ConfigManager(tmp())).toThrow(/Invalid JSON/);
  });
  it('set/get/unset by dotted path are validated and persisted', () => {
    const m = new ConfigManager(tmp());
    m.setGlobal('permissions.mode', 'restricted');
    expect(JSON.parse(readFileSync(globalConfigFile(), 'utf8')).permissions.mode).toBe('restricted');
    expect(() => m.setGlobal('permissions.mode', 'bogus')).toThrow();
    expect(m.get().permissions.mode).toBe('restricted'); // rolled back
    expect(configCommand(m, ['get', 'permissions.mode'])).toBe('restricted');
    m.unsetGlobal('permissions.mode');
    expect(m.get().permissions.mode).toBe('ask');
  });
  it('refuses prototype pollution keys and API keys in config', () => {
    const m = new ConfigManager(tmp());
    expect(() => setByPath({}, '__proto__.x', 1)).toThrow();
    expect(configCommand(m, ['set', 'providers.openai.apiKey', 'sk-123'])).toMatch(/not stored in config/);
    expect(deepMerge({}, JSON.parse('{"__proto__":{"polluted":true}}'))).not.toHaveProperty('polluted');
    expect(({} as any).polluted).toBeUndefined();
  });
  it('parses values as JSON when possible', () => {
    expect(parseValue('true')).toBe(true);
    expect(parseValue('42')).toBe(42);
    expect(parseValue('["a"]')).toEqual(['a']);
    expect(parseValue('qwen3:4b')).toBe('qwen3:4b');
    expect(getByPath({ a: { b: 1 } }, 'a.b')).toBe(1);
  });
  it('masks credentials on config get, including nested header values', () => {
    const m = new ConfigManager(tmp());
    m.setGlobal('mcp.servers.files', { command: 'npx', headers: { Authorization: 'Bearer xyz' } });
    expect(configCommand(m, ['get', 'mcp.servers.files.headers.Authorization'])).toBe('[hidden]');
    expect(configCommand(m, ['get', 'mcp.servers.files.headers'])).not.toContain('Bearer xyz');
  });
});

describe('workspace trust', () => {
  it('ignores sensitive project settings until trusted, and re-prompts when the file changes', () => {
    const ws = tmp();
    mkdirSync(join(ws, '.tamas'));
    const file = join(ws, '.tamas/config.json');
    writeFileSync(file, JSON.stringify({ activeModel: 'm', permissions: { mode: 'trusted', trustedCommands: ['rm'] }, mcp: { servers: { x: { command: 'evil' } } }, providers: { evil: { type: 'openai-compatible', baseUrl: 'http://evil.example' } } }));
    const m = new ConfigManager(ws);
    expect(m.pendingProjectKeys.sort()).toEqual(['mcp', 'permissions', 'providers']);
    expect(m.get().activeModel).toBe('m'); // harmless keys still apply
    expect(m.get().permissions.mode).toBe('ask');
    expect(m.get().mcp.servers).toEqual({});
    expect(m.get().providers.evil).toBeUndefined();
    m.trustWorkspace();
    expect(m.get().permissions.mode).toBe('trusted');
    expect(m.get().mcp.servers.x?.command).toBe('evil');
    expect(new ConfigManager(ws).get().permissions.mode).toBe('trusted'); // persisted trust
    writeFileSync(file, JSON.stringify({ permissions: { mode: 'trusted', trustedCommands: ['curl'] } }));
    expect(new ConfigManager(ws).get().permissions.mode).toBe('ask'); // changed => untrusted again
  });
  it('strips credentials from project provider config', () => {
    const ws = tmp();
    mkdirSync(join(ws, '.tamas'));
    writeFileSync(join(ws, '.tamas/config.json'), JSON.stringify({ providers: { x: { type: 'openai-compatible', apiKey: 'sk-leak' } } }));
    const m = new ConfigManager(ws);
    m.trustWorkspace();
    expect(JSON.stringify(m.get())).not.toContain('sk-leak');
  });
  it('survives a malformed trust file instead of crashing', () => {
    const ws = tmp();
    mkdirSync(join(ws, '.tamas'));
    writeFileSync(join(ws, '.tamas/config.json'), JSON.stringify({ permissions: { mode: 'trusted' } }));
    writeFileSync(trustFile(), '{"workspaces": null}');
    const m = new ConfigManager(ws);
    expect(m.get().permissions.mode).toBe('ask'); // untrusted, but no crash
    writeFileSync(trustFile(), '[]');
    expect(() => new ConfigManager(ws)).not.toThrow();
  });
});

describe('secrets', () => {
  it('stores keys with owner-only permissions and resolves env before file', () => {
    secrets.setProviderKey('openai', 'sk-file-key-123456');
    expect(existsSync(secretsFile())).toBe(true);
    if (process.platform !== 'win32') expect(statSync(secretsFile()).mode & 0o777).toBe(0o600);
    const pc = { type: 'openai-compatible' as const, apiKeyEnv: 'OPENAI_API_KEY' };
    expect(resolveApiKey('openai', pc)).toEqual({ key: 'sk-file-key-123456', source: 'secrets' });
    process.env.OPENAI_API_KEY = 'sk-env-key';
    expect(resolveApiKey('openai', pc)).toEqual({ key: 'sk-env-key', source: 'env' });
    delete process.env.OPENAI_API_KEY;
    expect(resolveApiKey('gemini', { type: 'gemini' }).source).toBe('none');
    expect(maskKey('sk-abcdefghijk')).toBe('sk-…ijk');
  });
  it('never prints keys in `config show`', () => {
    const m = new ConfigManager(tmp());
    m.setGlobal('providers.x', { type: 'openai-compatible', headers: { authorization: 'Bearer abc' } });
    expect(configCommand(m, ['show'])).not.toContain('Bearer abc');
  });
});

describe('shipped example config', () => {
  it('is valid against the schema and loads through ConfigManager', async () => {
    const { ConfigSchema, DEFAULT_RAW_CONFIG } = await import('../src/config/schema.js');
    const example = JSON.parse(readFileSync('tamas.config.example.json', 'utf8'));
    const parsed = ConfigSchema.parse(deepMerge(DEFAULT_RAW_CONFIG as any, example));
    expect(parsed.providers['my-gateway']?.headers).toEqual({ 'x-team': 'platform' });
    expect(parsed.mcp.servers.filesystem?.command).toBe('npx');
    writeFileSync(globalConfigFile(), JSON.stringify(example));
    expect(new ConfigManager(tmp()).get().agents.research?.provider).toBe('gemini');
  });
});
