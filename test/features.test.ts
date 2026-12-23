import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { fileDiff, unifiedDiff } from '../src/util/diff.js';
import { UsageTracker, costOf, formatTokens, priceFor } from '../src/context/usage.js';
import { FileHistory } from '../src/tools/history.js';
import { customTools, renderCommand, shellQuote } from '../src/tools/custom.js';
import { PRESETS, findPreset, presetConfig } from '../src/providers/presets.js';
import { isolate, makeConfig, makeCtx, tmp } from './helpers.js';
import { runAgentLoop } from '../src/agents/runner.js';
import { PermissionManager } from '../src/security/permissions.js';
import { NullUi } from '../src/ui/types.js';
import { ConfigManager } from '../src/config/store.js';
import { runDoctor } from '../src/commands/doctor.js';
import type { Provider } from '../src/providers/types.js';

beforeEach(() => { isolate(); });

describe('diff engine', () => {
  it('reports no change for identical text', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n')).toEqual({ text: '', added: 0, removed: 0 });
  });
  it('produces a unified diff with hunk headers and correct counts', () => {
    const r = unifiedDiff('one\ntwo\nthree\n', 'one\nTWO\nthree\n');
    expect(r.added).toBe(1);
    expect(r.removed).toBe(1);
    expect(r.text).toContain('@@ -1,3 +1,3 @@');
    expect(r.text).toContain('-two');
    expect(r.text).toContain('+TWO');
  });
  it('marks created and deleted files', () => {
    expect(fileDiff('x.txt', undefined, 'hi\n')).toMatchObject({ created: true, added: 1 });
    expect(fileDiff('x.txt', 'hi\n', undefined)).toMatchObject({ deleted: true, removed: 1 });
  });
  it('keeps large inputs bounded and still reports the changed region', () => {
    const a = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n');
    const b = a.replace('line 1000', 'line 1000 changed');
    const r = unifiedDiff(a, b);
    expect(r.added).toBe(1);
    expect(r.removed).toBe(1);
  });
});

describe('usage accounting', () => {
  it('accumulates per model and merges persisted counters', () => {
    const u = new UsageTracker();
    u.add('ollama', 'qwen3', { inputTokens: 100, outputTokens: 20 });
    u.add('ollama', 'qwen3', { inputTokens: 50, outputTokens: 10 });
    u.add('openai', 'gpt-4.1', {});
    expect(u.totals()).toEqual({ requests: 3, inputTokens: 150, outputTokens: 30 });
    const json = u.toJSON();
    expect(json.byModel).toHaveLength(2);

    const resumed = new UsageTracker();
    resumed.merge(json);
    expect(resumed.totals()).toEqual({ requests: 3, inputTokens: 150, outputTokens: 30 });
    expect(resumed.snapshot().tokensReported).toBe(true);
  });
  it('counts requests exactly even when the provider reports no tokens', () => {
    const u = new UsageTracker();
    u.add('local', 'm', undefined);
    expect(u.totals()).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
    expect(u.snapshot().tokensReported).toBe(false);
  });
  it('prices by provider/model, model, or wildcard and lists unpriced models', () => {
    const u = new UsageTracker();
    u.add('openai', 'gpt-4.1', { inputTokens: 1_000_000, outputTokens: 0 });
    u.add('local', 'free', { inputTokens: 1_000_000, outputTokens: 0 });
    expect(priceFor({ 'openai/gpt-4.1': { input: 2, output: 0 } }, 'openai', 'gpt-4.1')).toEqual({ input: 2, output: 0 });
    const cost = costOf(u.snapshot().byModel, { 'openai/gpt-4.1': { input: 2, output: 10 } });
    expect(cost.usd).toBeCloseTo(2);
    expect(cost.unpriced).toEqual(['local/free']);
  });
  it('formats token counts readably', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(2_000_000)).toBe('2.00M');
  });
});

describe('checkpoints (/rewind, /diff)', () => {
  it('rewinds whole turns and keeps an accurate diff', async () => {
    const ws = tmp();
    const file = join(ws, 'notes.txt');
    const h = new FileHistory('rewind-' + Math.random().toString(36).slice(2));
    writeFileSync(file, 'v1\n');

    h.beginTurn();
    await h.record(file, 'notes.txt', 'edit');
    writeFileSync(file, 'v2\n');

    h.beginTurn();
    await h.record(file, 'notes.txt', 'edit');
    writeFileSync(file, 'v3\n');

    const d = await h.diff();
    expect(d).toHaveLength(1);
    expect(d[0]!.text).toContain('-v1');
    expect(d[0]!.text).toContain('+v3');

    const undone = await h.rewind(1);
    expect(undone).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe('v2\n');

    await h.rewind(1);
    expect(readFileSync(file, 'utf8')).toBe('v1\n');
    expect(h.empty).toBe(true);
  });

  it('removes files that the agent created when rewinding', async () => {
    const ws = tmp();
    const file = join(ws, 'new.txt');
    const h = new FileHistory('rewind-new-' + Math.random().toString(36).slice(2));
    h.beginTurn();
    await h.record(file, 'new.txt', 'write');
    writeFileSync(file, 'created');
    await h.rewind();
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });

  it('keeps a change journaled when reverting it fails', async () => {
    const ws = tmp();
    const file = join(ws, 'keep.txt');
    const h = new FileHistory('rewind-fail-' + Math.random().toString(36).slice(2));
    writeFileSync(file, 'before');
    h.beginTurn();
    await h.record(file, 'keep.txt', 'edit');
    writeFileSync(file, 'after');
    unlinkSync(h.changes()[0]!.backup!);
    await expect(h.undo()).rejects.toThrow(/Cannot restore/);
    expect(h.size).toBe(1); // the entry survives a failed revert and can be retried
  });
});

describe('custom tools from config', () => {
  it('renders arguments shell-quoted and validates them', () => {
    expect(shellQuote("it's", 'linux')).toBe("'it'\\''s'");
    expect(shellQuote('hello world', 'linux')).toBe("'hello world'");
    expect(shellQuote('a "b" c', 'win32')).toBe('"a "b" c"');
    expect(renderCommand('echo ${name}', { name: 'hello world' }, 'linux')).toBe("echo 'hello world'");
    const cfg = makeConfig({
      tools: {
        custom: {
          greet: {
            description: 'Greets someone',
            command: 'echo ${name}',
            args: { name: { type: 'string', required: true, description: 'who' } },
          },
        },
      },
    });
    const { tools, errors } = customTools(cfg);
    expect(errors).toEqual([]);
    expect(tools.map((t) => t.name)).toEqual(['greet']);
    const t = tools[0]!;
    expect(t.parameters).toMatchObject({ type: 'object', required: ['name'] });
    expect(t.parse({ name: 'Ada' })).toEqual({ name: 'Ada' });
    expect(() => t.parse({})).toThrow(/Missing required argument/);
    expect(() => t.parse({ name: 'Ada', extra: 1 })).toThrow(/Unknown argument/);
    expect(t.label({ name: 'Ada' })).toContain('echo');
  });

  it('applies the command safety policy to custom tools', async () => {
    const cfg = makeConfig({ tools: { custom: { nuke: { description: 'bad', command: 'rm -rf /' } } } });
    const t = customTools(cfg).tools[0]!;
    expect(() => t.describe!({}, {} as never)).toThrow(/blocked by TAMAS safety policy/i);
  });

  it('rejects invalid and reserved names without breaking the registry', () => {
    const cfg = makeConfig({
      tools: { custom: { 'Bad Name': { description: 'x', command: 'echo' }, run_command: { description: 'x', command: 'echo' }, web_fetch: { description: 'x', command: 'echo' } } },
    });
    const { tools, errors } = customTools(cfg);
    expect(tools).toEqual([]);
    expect(errors).toHaveLength(3);
  });

  it('rejects commands that reference undeclared placeholders', () => {
    const cfg = makeConfig({ tools: { custom: { broken: { description: 'x', command: 'echo ${nope}' } } } });
    const { tools, errors } = customTools(cfg);
    expect(tools).toEqual([]);
    expect(errors[0]).toContain('${nope}');
  });
});

describe('provider presets', () => {
  it('offers local and hosted options with unique ids', () => {
    const ids = PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(findPreset('groq')?.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(findPreset('OLLAMA')?.local).toBe(true);
    expect(presetConfig(findPreset('lmstudio')!)).toMatchObject({ type: 'openai-compatible', local: true });
    expect(presetConfig(findPreset('openrouter')!).apiKeyEnv).toBe('OPENROUTER_API_KEY');
    // Every preset must be reachable through /provider add <preset> and carry no credentials.
    for (const p of PRESETS) expect(JSON.stringify(presetConfig(p))).not.toMatch(/sk-|api[_-]?key["']?\s*:/i);
  });
});

describe('agent loop usage reporting', () => {
  it('forwards provider token counts exactly once per completed request', async () => {
    const cfg = makeConfig();
    const seen: Array<{ inputTokens?: number; outputTokens?: number }> = [];
    const provider = {
      id: 'fake', type: 'openai-compatible', baseUrl: '',
      async *chat() {
        yield { type: 'text', delta: 'hi' };
        yield { type: 'done', usage: { inputTokens: 11, outputTokens: 7 } };
      },
      async listModels() { return []; },
      async check() { return { ok: true }; },
    } as unknown as Provider;
    const res = await runAgentLoop({
      agentName: 'general', provider, model: 'm', systemPrompt: 's',
      messages: [{ role: 'user', content: 'hi' }], tools: [], ctx: makeCtx(tmp(), { config: cfg }),
      permissions: new PermissionManager(() => cfg, undefined), ui: new NullUi(), maxSteps: 2,
      promptedState: { prompted: false }, onUsage: (u) => seen.push(u),
    });
    expect(res.finalText).toBe('hi');
    expect(seen).toEqual([{ inputTokens: 11, outputTokens: 7 }]);
  });
});

describe('doctor', () => {
  it('reports a healthy isolated setup without network access', async () => {
    const ws = tmp();
    const cfg = new ConfigManager(ws);
    const checks = await runDoctor(cfg, { offline: true, workspace: ws });
    const by = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(by.runtime?.status).toBe('ok');
    expect(by.workspace?.status).toBe('ok');
    expect(by.provider?.status).toBe('skip');
    expect(checks.some((c) => c.status === 'fail')).toBe(false);
  });
});
