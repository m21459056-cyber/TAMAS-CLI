import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SessionStore, repairToolPairs, titleFrom } from '../src/context/session.js';
import { SUMMARY_PREFIX, compactMessages, pruneToolOutputs, splitPoint } from '../src/context/compaction.js';
import { estimateMessages } from '../src/context/tokens.js';
import { extractFileMentions, extractKeywords, retrieveRelevantFiles } from '../src/context/retrieval.js';
import { Preferences } from '../src/context/preferences.js';
import { loadProjectContext } from '../src/context/project-context.js';
import { SkillRegistry, parseSkillFile } from '../src/skills/loader.js';
import { initProject } from '../src/commands/init.js';
import { globalSkillsDir } from '../src/config/paths.js';
import type { Message, Provider } from '../src/providers/types.js';
import { isolate, tmp } from './helpers.js';

beforeEach(() => { isolate(); });

describe('sessions', () => {
  it('persists and restores sessions, lists newest first, resolves prefixes', () => {
    const store = new SessionStore();
    const a = store.create({ workspace: '/w', provider: 'p', model: 'm', agent: 'general' });
    a.messages.push({ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi', toolCalls: [{ id: '1', name: 'x', args: { k: [1, 2] } }] });
    a.title = titleFrom('hello   world');
    store.save(a);
    expect(store.load(a.id.slice(0, 12)).id).toBe(a.id); // unique prefix
    const b = store.create({ workspace: '/other', provider: 'p', model: 'm', agent: 'general' });
    b.messages.push({ role: 'user', content: 'zzz' });
    store.save(b);
    const loaded = store.load(a.id);
    expect(loaded.messages).toEqual(a.messages);
    expect(loaded.title).toBe('hello world');
    expect(store.list('/w').map((s) => s.id)).toEqual([a.id]);
    expect(store.list().length).toBe(2);
    expect(() => store.load(a.id.slice(0, 8))).toThrow(/Ambiguous/); // both created today
    expect(store.latest('/w')?.id).toBe(a.id);
    expect(() => store.load('nope')).toThrow(/No session/);
    expect(() => store.load('../../etc/passwd')).toThrow();
  });
  it('deletes sessions', async () => {
    const store = new SessionStore();
    const s = store.create({ workspace: '/w', provider: 'p', model: 'm', agent: 'general' });
    s.messages.push({ role: 'user', content: 'x' });
    store.save(s);
    await store.delete(s.id);
    expect(store.list()).toEqual([]);
  });
  it('repairs dangling tool calls left by an interruption', () => {
    const msgs: Message[] = [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'f', args: {} }, { id: 'b', name: 'g', args: {} }] }, { role: 'tool', content: 'ok', toolCallId: 'a', name: 'f' }];
    expect(repairToolPairs(msgs)).toBe(1);
    expect(msgs[3]).toMatchObject({ role: 'tool', toolCallId: 'b', isError: true });
    expect(repairToolPairs(msgs)).toBe(0);
  });
});

describe('context compaction', () => {
  const longTool = (n: number): Message => ({ role: 'tool', content: 'x'.repeat(n), toolCallId: String(n), name: 'read_file' });
  const turn = (i: number): Message[] => [
    { role: 'user', content: `question ${i}` },
    { role: 'assistant', content: '', toolCalls: [{ id: String(i), name: 'read_file', args: {} }] },
    { ...longTool(5000), toolCallId: String(i) },
    { role: 'assistant', content: `answer ${i}` },
  ];
  const fakeProvider = (reply: string): Provider => ({
    id: 'f', type: 'f', baseUrl: '', listModels: async () => [], check: async () => ({ ok: true }),
    async *chat() { yield { type: 'text', delta: reply }; yield { type: 'done' }; },
  });

  it('estimates tokens', () => { expect(estimateMessages([{ role: 'user', content: 'a'.repeat(350) }])).toBeGreaterThan(100); });
  it('prunes old tool outputs but keeps recent ones', () => {
    const msgs = [...turn(1), ...turn(2), ...turn(3)];
    expect(pruneToolOutputs(msgs, 4)).toBe(2);
    expect(msgs[2]!.content).toMatch(/removed to save context/);
    expect(msgs[10]!.content.length).toBe(5000);
  });
  it('splits at a user message so tool call/result pairs stay together', () => {
    const msgs = [...turn(1), ...turn(2), ...turn(3)];
    const cut = splitPoint(msgs, 2);
    expect(msgs[cut]!.role).toBe('user');
    expect(msgs[cut]!.content).toBe('question 2');
    expect(splitPoint(turn(1), 2)).toBe(0);
  });
  it('does nothing under budget; prunes first; summarises when still too large', async () => {
    const small: Message[] = [{ role: 'user', content: 'hi' }];
    expect((await compactMessages(small, { limitTokens: 10000, threshold: 0.8, provider: fakeProvider('s'), model: 'm' })).compacted).toBe(false);
    const msgs = [...turn(1), ...turn(2), ...turn(3), ...turn(4), ...turn(5)];
    const r = await compactMessages(msgs, { limitTokens: 3000, threshold: 0.5, provider: fakeProvider('<think>x</think>GOALS: fix bug. FILES: a.ts'), model: 'm' });
    expect(r.method).toBe('summary');
    expect(r.after).toBeLessThan(r.before);
    expect(msgs[0]!.content.startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(msgs[0]!.content).toContain('GOALS: fix bug');
    expect(msgs[0]!.content).not.toContain('<think>');
    expect(msgs.find((m) => m.content === 'question 5')).toBeTruthy();
    expect(msgs.find((m) => m.content === 'question 1')).toBeUndefined();
  });
  it('falls back to a mechanical summary when the model fails', async () => {
    const failing: Provider = { ...fakeProvider(''), async *chat() { throw new Error('down'); } };
    const msgs = [...turn(1), ...turn(2), ...turn(3), ...turn(4)];
    await compactMessages(msgs, { limitTokens: 2000, threshold: 0.3, provider: failing, model: 'm' });
    expect(msgs[0]!.content).toContain('User asked: question 1');
  });
});

describe('retrieval', () => {
  it('extracts keywords and @mentions', () => {
    expect(extractKeywords('please fix the parseConfig function in loader')).toEqual(expect.arrayContaining(['parseconfig', 'parse', 'config', 'loader']));
    expect(extractFileMentions('look at @src/a.ts and @README.md.')).toEqual(['src/a.ts', 'README.md']);
  });
  it('retrieves mentioned and keyword-relevant files, skipping protected and ignored ones', async () => {
    const ws = tmp();
    mkdirSync(join(ws, 'src'));
    mkdirSync(join(ws, 'node_modules'));
    writeFileSync(join(ws, 'src/billing.ts'), 'export function calculateInvoiceTotal() { return 1 }');
    writeFileSync(join(ws, 'src/other.ts'), 'export const unrelated = 1');
    writeFileSync(join(ws, 'node_modules/billing.js'), 'calculateInvoiceTotal');
    writeFileSync(join(ws, '.env'), 'calculateInvoiceTotal=1');
    writeFileSync(join(ws, 'notes.md'), 'meeting notes');
    const found = await retrieveRelevantFiles(ws, 'fix calculateInvoiceTotal in billing, also see @notes.md and @.env and @../x', { topK: 3, protectedPatterns: [], extraAllowed: [] });
    const names = found.map((f) => f.rel);
    expect(names).toContain('notes.md');
    expect(names).toContain('src/billing.ts');
    expect(names).not.toContain('.env');
    expect(names.some((n) => n.includes('node_modules'))).toBe(false);
    expect(names).not.toContain('src/other.ts');
  });
});

describe('preferences + project context', () => {
  it('stores user and project notes, dedupes, removes by index', () => {
    const ws = tmp();
    const p = new Preferences(ws);
    p.add('prefer tabs', 'user'); p.add('prefer tabs', 'user'); p.add('use pnpm', 'project');
    expect(p.all()).toEqual([{ scope: 'user', note: 'prefer tabs' }, { scope: 'project', note: 'use pnpm' }]);
    expect(new Preferences(ws).all().length).toBe(2); // persisted
    expect(p.remove(1)).toBe(true);
    expect(p.all()).toEqual([{ scope: 'project', note: 'use pnpm' }]);
    expect(p.remove(9)).toBe(false);
  });
  it('loads TAMAS.md / AGENTS.md', () => {
    const ws = tmp();
    writeFileSync(join(ws, 'TAMAS.md'), '# Rules\nuse tabs');
    expect(loadProjectContext(ws, ['TAMAS.md', 'AGENTS.md'])).toContain('use tabs');
    expect(loadProjectContext(tmp(), ['TAMAS.md'])).toBe('');
  });
  it('tamas init creates config + TAMAS.md without overwriting', async () => {
    const ws = tmp();
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'jest' } }));
    const created = await initProject(ws);
    expect(created.length).toBe(2);
    expect(readFileSync(join(ws, 'TAMAS.md'), 'utf8')).toContain('test: `npm test`');
    writeFileSync(join(ws, 'TAMAS.md'), 'custom');
    expect(await initProject(ws)).toEqual([]);
    expect(readFileSync(join(ws, 'TAMAS.md'), 'utf8')).toBe('custom');
  });
});

describe('skills', () => {
  it('parses frontmatter, falls back to file name and first paragraph', () => {
    expect(parseSkillFile('---\nname: demo\ndescription: "Does a thing"\n---\n\nBody here', 'x')).toEqual({ name: 'demo', description: 'Does a thing', instructions: 'Body here' });
    expect(parseSkillFile('# Title line\n\nmore', 'fallback')).toMatchObject({ name: 'fallback', description: 'Title line' });
    expect(parseSkillFile('---\nname: m\ndescription: >\n  folded\n  text\n---\nB', 'x').description).toBe('folded text');
  });
  it('discovers builtin, global and project skills; project overrides global overrides builtin', () => {
    const ws = tmp(); const builtin = tmp();
    mkdirSync(join(builtin, 'review'), { recursive: true });
    writeFileSync(join(builtin, 'review/SKILL.md'), '---\nname: review\ndescription: builtin review\n---\nbuiltin body');
    mkdirSync(globalSkillsDir(), { recursive: true });
    writeFileSync(join(globalSkillsDir(), 'review.md'), '---\ndescription: global review\n---\nglobal body');
    writeFileSync(join(globalSkillsDir(), 'only-global.md'), 'Global only skill\n\nsteps');
    mkdirSync(join(ws, '.tamas/skills/review'), { recursive: true });
    writeFileSync(join(ws, '.tamas/skills/review/SKILL.md'), '---\nname: review\ndescription: project review\n---\nproject body');
    writeFileSync(join(ws, '.tamas/skills/bad name.md'), '---\nname: bad name!\n---\nx');
    const reg = new SkillRegistry(ws, builtin);
    expect(reg.get('review')).toMatchObject({ source: 'project', description: 'project review', instructions: 'project body' });
    expect(reg.get('ONLY-GLOBAL')?.source).toBe('global');
    expect(reg.list().map((s) => s.name)).toEqual(['only-global', 'review']);
    expect(reg.errors.some((e) => /invalid skill name/.test(e))).toBe(true);
  });
  it('ships working builtin skills', () => {
    const reg = new SkillRegistry(tmp());
    expect(reg.list().length).toBeGreaterThanOrEqual(3);
    for (const s of reg.list()) { expect(s.description.length).toBeGreaterThan(5); expect(s.instructions.length).toBeGreaterThan(50); }
  });
});
