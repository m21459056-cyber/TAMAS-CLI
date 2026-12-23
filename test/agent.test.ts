import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentEngine } from '../src/agents/engine.js';
import { ProviderManager } from '../src/providers/registry.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { PermissionManager, type ApprovalPrompt, type ActionRequest } from '../src/security/permissions.js';
import { SkillRegistry } from '../src/skills/loader.js';
import { Preferences } from '../src/context/preferences.js';
import { SessionStore } from '../src/context/session.js';
import { FileHistory } from '../src/tools/history.js';
import { NullUi } from '../src/ui/types.js';
import { AGENTS, buildSystemPrompt, getAgent } from '../src/agents/definitions.js';
import { isolate, makeConfig, mockOpenAI, startServer, sse, tmp, type ScriptStep, type TestServer } from './helpers.js';

let servers: TestServer[] = [];
afterEach(async () => { await Promise.all(servers.map((s) => s.close())); servers = []; });
beforeEach(() => { isolate(); });

interface Rig { engine: AgentEngine; ws: string; ui: NullUi; srv: TestServer; asked: ActionRequest[]; session: ReturnType<SessionStore['create']>; run: (input: string, agent?: string, signal?: AbortSignal) => ReturnType<AgentEngine['runTurn']> }

async function rig(script: ScriptStep[], o: { mode?: string; trusted?: string[]; answers?: Array<'yes' | 'always' | 'no' | { choice: 'no'; feedback: string }>; files?: Record<string, string>; config?: Record<string, unknown>; server?: TestServer } = {}): Promise<Rig> {
  const ws = tmp();
  for (const [f, c] of Object.entries(o.files ?? {})) { mkdirSync(join(ws, f, '..'), { recursive: true }); writeFileSync(join(ws, f), c); }
  const srv = o.server ?? (await mockOpenAI(script));
  servers.push(srv);
  const cfg = makeConfig({ activeProvider: 'mock', activeModel: 'mock-model', providers: { mock: { type: 'openai-compatible', baseUrl: srv.url + '/v1' } }, permissions: { mode: o.mode ?? 'ask', trustedCommands: o.trusted ?? [] }, ...(o.config ?? {}) });
  const asked: ActionRequest[] = [];
  const answers = [...(o.answers ?? [])];
  const prompt: ApprovalPrompt = async (req) => { asked.push(req); const a = answers.shift() ?? 'no'; return typeof a === 'string' ? { choice: a } : a; };
  const ui = new NullUi();
  const permissions = new PermissionManager(() => cfg, prompt);
  const skills = new SkillRegistry(ws, tmp());
  const prefs = new Preferences(ws);
  const engine = new AgentEngine({
    workspace: ws, getConfig: () => cfg, providers: new ProviderManager(() => cfg), tools: new ToolRegistry(), permissions, skills, prefs, ui,
    services: { history: new FileHistory('t' + Math.random()), search: { configured: () => false, describe: () => 'none', search: async () => [] }, skills, prefs },
  }, { provider: 'mock', model: 'mock-model' });
  const session = new SessionStore().create({ workspace: ws, provider: 'mock', model: 'mock-model', agent: 'general' });
  return { engine, ws, ui, srv, asked, session, run: (input, agent = 'coding', signal = new AbortController().signal) => engine.runTurn({ agentName: agent, session, input, signal }) };
}

describe('agent loop with real tools', () => {
  it('creates a file after the user approves, and tells the model the real result', async () => {
    const r = await rig([{ calls: [{ name: 'write_file', args: { path: 'hello.txt', content: 'Hello TAMAS\n' } }] }, { text: 'Created hello.txt.' }], { answers: ['yes'] });
    const res = await r.run('create hello.txt');
    expect(res).toMatchObject({ stopped: 'done', finalText: 'Created hello.txt.', toolCalls: 1 });
    expect(readFileSync(join(r.ws, 'hello.txt'), 'utf8')).toBe('Hello TAMAS\n');
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ tool: 'write_file', kind: 'write', target: 'hello.txt' });
    expect(r.asked[0]!.preview).toContain('+ Hello TAMAS');
    expect(r.session.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(r.session.messages[2]!.content).toContain('Wrote');
    const second = r.srv.requests.filter((q) => q.method === 'POST')[1]!.body.messages;
    expect(second.at(-1)).toMatchObject({ role: 'tool' });
    expect(r.ui.log).toContain('start:write_file:hello.txt');
  });

  it('does not touch the file when denied, and passes the user\'s reason to the model', async () => {
    const r = await rig([{ calls: [{ name: 'write_file', args: { path: 'no.txt', content: 'x' } }] }, { text: 'Understood.' }], { answers: [{ choice: 'no', feedback: 'use docs/ instead' }] });
    await r.run('create no.txt');
    expect(existsSync(join(r.ws, 'no.txt'))).toBe(false);
    expect(r.session.messages[2]).toMatchObject({ role: 'tool', isError: true });
    expect(r.session.messages[2]!.content).toContain('use docs/ instead');
    expect(r.ui.log.some((l) => l.startsWith('end:write_file:denied'))).toBe(true);
  });

  it('completes a multi-step coding task: read → edit → run tests (trusted mode, nothing prompted)', async () => {
    const files = { 'calc.js': 'exports.add = (a, b) => a - b;\n', 'check.js': 'const {add}=require("./calc");if(add(2,3)!==5){console.error("FAIL: add(2,3)="+add(2,3));process.exit(1)}console.log("PASS")\n' };
    const r = await rig([
      { calls: [{ name: 'run_command', args: { command: 'node check.js' } }] },
      { calls: [{ name: 'read_file', args: { path: 'calc.js' } }] },
      { calls: [{ name: 'edit_file', args: { path: 'calc.js', old_string: 'a - b', new_string: 'a + b' } }] },
      { calls: [{ name: 'run_command', args: { command: 'node check.js' } }] },
      { text: 'Fixed add(); check.js now passes.' },
    ], { mode: 'trusted', trusted: ['node check.js'], files });
    const res = await r.run('add() is wrong, fix it');
    expect(res.stopped).toBe('done');
    expect(res.toolCalls).toBe(4);
    expect(readFileSync(join(r.ws, 'calc.js'), 'utf8')).toBe('exports.add = (a, b) => a + b;\n');
    const results = r.session.messages.filter((m) => m.role === 'tool');
    expect(results[0]!.content).toContain('FAIL: add(2,3)=-1');
    expect(results[0]!.isError).toBe(true);
    expect(results[3]!.content).toContain('PASS');
    expect(r.asked).toEqual([]); // reads, project edits and the trusted command all ran without prompts
  });

  it('restricted mode auto-approves project edits but still asks before deleting', async () => {
    const r = await rig([
      { calls: [{ name: 'write_file', args: { path: 'a.txt', content: '1' } }, { name: 'delete_file', args: { path: 'a.txt' } }] },
      { text: 'ok' },
    ], { mode: 'restricted', answers: ['no'] });
    await r.run('make and remove a.txt');
    expect(existsSync(join(r.ws, 'a.txt'))).toBe(true);
    expect(r.asked.map((a) => a.kind)).toEqual(['delete']);
  });

  it('blocks path traversal and dangerous commands without ever prompting', async () => {
    const r = await rig([
      { calls: [{ name: 'write_file', args: { path: '../escape.txt', content: 'x' } }, { name: 'read_file', args: { path: '/etc/passwd' } }, { name: 'run_command', args: { command: 'rm -rf /' } }] },
      { text: 'blocked' },
    ], { mode: 'trusted', trusted: ['rm'] });
    await r.run('do bad things');
    expect(r.asked).toHaveLength(0);
    const tr = r.session.messages.filter((m) => m.role === 'tool');
    expect(tr[0]!.content).toMatch(/outside the workspace/);
    expect(tr[1]!.content).toMatch(/outside the workspace/);
    expect(tr[2]!.content).toMatch(/blocked by TAMAS safety policy/);
    expect(existsSync(join(r.ws, '..', 'escape.txt'))).toBe(false);
  });

  it('asks for approval to read protected files', async () => {
    const r = await rig([{ calls: [{ name: 'read_file', args: { path: '.env' } }] }, { text: 'k' }], { files: { '.env': 'TOKEN=abc' }, answers: ['no'] });
    await r.run('show .env');
    expect(r.asked[0]).toMatchObject({ protected: true, kind: 'read' });
    expect(r.session.messages[2]!.content).not.toContain('abc');
  });

  it('feeds tool errors back so the model can recover (bad args, unknown tool)', async () => {
    const r = await rig([
      { calls: [{ name: 'read_file', args: {} }, { name: 'no_such_tool', args: {} }] },
      { text: 'recovered' },
    ]);
    const res = await r.run('x');
    expect(res.finalText).toBe('recovered');
    const tr = r.session.messages.filter((m) => m.role === 'tool');
    expect(tr[0]!.content).toMatch(/Invalid arguments for read_file/);
    expect(tr[1]!.content).toMatch(/Unknown tool "no_such_tool"/);
  });

  it('enforces per-agent tool sets (planning agent is read-only)', async () => {
    const r = await rig([{ calls: [{ name: 'write_file', args: { path: 'p.txt', content: 'x' } }] }, { text: 'cannot' }]);
    await r.run('write', 'planning');
    expect(existsSync(join(r.ws, 'p.txt'))).toBe(false);
    expect(r.session.messages[2]!.content).toMatch(/Unknown tool "write_file"/);
    const sent = r.srv.requests.find((q) => q.method === 'POST')!.body;
    expect(sent.tools.map((t: any) => t.function.name)).not.toContain('write_file');
    expect(sent.tools.map((t: any) => t.function.name)).toContain('read_file');
  });

  it('stops after maxSteps and can be aborted', async () => {
    const loop: ScriptStep = { calls: [{ name: 'list_dir', args: {} }] };
    const r = await rig([loop], { config: { agents: { coding: { maxSteps: 3 } } } });
    const res = await r.run('loop forever');
    expect(res).toMatchObject({ stopped: 'max_steps', steps: 3, toolCalls: 3 });

    const ac = new AbortController();
    const r2 = await rig([() => { setTimeout(() => ac.abort(), 5); return loop as any; }, loop]);
    const res2 = await r2.run('x', 'coding', ac.signal);
    expect(res2.stopped).toBe('aborted');
  });

  it('includes @file context in the request but does not keep it in history', async () => {
    const r = await rig([{ text: 'seen' }], { files: { 'notes.txt': 'UNIQUE-CONTEXT-MARKER' } });
    await r.run('summarise @notes.txt', 'general');
    const sentUser = r.srv.requests.find((q) => q.method === 'POST')!.body.messages.find((m: any) => m.role === 'user').content;
    expect(sentUser).toContain('UNIQUE-CONTEXT-MARKER');
    expect(r.session.messages[0]!.content).toBe('summarise @notes.txt');
    expect(r.session.title).toBe('summarise @notes.txt');
  });

  it('system prompt carries project context, notes, skills and honest search status', async () => {
    const r = await rig([{ text: 'hi' }], { files: { 'TAMAS.md': 'ALWAYS-USE-TABS' } });
    new Preferences(r.ws).add('reply in Turkish', 'user');
    await r.run('hello', 'research');
    const sys = r.srv.requests.find((q) => q.method === 'POST')!.body.messages[0].content as string;
    expect(sys).toContain('ALWAYS-USE-TABS');
    expect(sys).toContain('reply in Turkish');
    expect(sys).toContain('NOT configured');
    expect(sys).toContain('Research Agent');
  });
});

describe('prompted tool protocol (models without native tool calling)', () => {
  it('falls back automatically and still performs real tool calls', async () => {
    let call = 0;
    const srv = await startServer((_req, res, body) => {
      if (body.tools) { res.writeHead(400); res.end(JSON.stringify({ error: { message: 'this model does not support tools' } })); return; }
      call++;
      const text = call === 1
        ? 'I will create it.\n<tool_call>\n{"name":"write_file","arguments":{"path":"fallback.txt","content":"via text protocol"}}\n</tool_call>'
        : 'Done, file created.';
      sse(res, [{ choices: [{ delta: { content: text } }] }], true);
    });
    const r = await rig([], { server: srv, mode: 'restricted' });
    const res = await r.run('make fallback.txt');
    expect(readFileSync(join(r.ws, 'fallback.txt'), 'utf8')).toBe('via text protocol');
    expect(res.finalText).toBe('Done, file created.');
    expect(r.ui.out).not.toContain('<tool_call>');
    expect(r.ui.log.some((l) => /no native tool calling/.test(l))).toBe(true);
    const last = srv.requests.at(-1)!.body;
    expect(last.tools).toBeUndefined();
    expect(last.messages[0].content).toContain('Tool calling protocol');
    expect(last.messages.at(-1).content).toContain('<tool_response name="write_file">');
  });

  it('also executes Hermes-style <tool_call> text emitted in native mode', async () => {
    const r = await rig([{ text: '<tool_call>{"name":"write_file","arguments":{"path":"h.txt","content":"x"}}</tool_call>' }, { text: 'fine' }], { mode: 'restricted' });
    await r.run('go');
    expect(existsSync(join(r.ws, 'h.txt'))).toBe(true);
  });

  it('strips <think> blocks from visible output and stored history', async () => {
    const r = await rig([{ text: '<think>secret reasoning</think>The answer is 4.' }]);
    await r.run('2+2?', 'general');
    expect(r.ui.out).toBe('The answer is 4.');
    expect(r.session.messages.at(-1)!.content).toBe('The answer is 4.');
  });
});

describe('delegation and agent coordination', () => {
  it('lets the general agent delegate to a specialist that uses its own tools, then continues', async () => {
    const r = await rig([
      { calls: [{ name: 'delegate', args: { agent: 'coding', task: 'Create util.txt containing the word ok', context: 'workspace is empty' } }] },
      { calls: [{ name: 'write_file', args: { path: 'util.txt', content: 'ok' } }] }, // specialist
      { text: 'Created util.txt as requested.' }, // specialist's final report
      { text: 'The coding agent finished the job.' }, // general
    ], { mode: 'restricted' });
    const res = await r.run('please have the coder create util.txt', 'general');
    expect(readFileSync(join(r.ws, 'util.txt'), 'utf8')).toBe('ok');
    expect(res.finalText).toBe('The coding agent finished the job.');
    const toolMsg = r.session.messages.find((m) => m.role === 'tool' && m.name === 'delegate')!;
    expect(toolMsg.content).toContain('Coding Agent report');
    expect(toolMsg.content).toContain('Created util.txt as requested.');
    const bodies = r.srv.requests.filter((q) => q.method === 'POST').map((q) => q.body);
    expect(bodies[1].messages[0].content).toContain('Coding Agent'); // specialist got its own system prompt
    expect(bodies[1].messages[1].content).toContain('Context from the delegating agent');
    expect(bodies[1].messages).toHaveLength(2); // fresh context
    expect(bodies[1].tools.map((t: any) => t.function.name)).not.toContain('delegate'); // no recursive delegation
  });

  it('defines all five specialist agents with sensible tool sets', () => {
    expect(AGENTS.map((a) => a.name).sort()).toEqual(['coding', 'debugging', 'general', 'planning', 'research']);
    const reg = new ToolRegistry();
    const names = (a: string) => reg.forAgent(getAgent(a)!.tools).map((t) => t.name);
    expect(names('planning')).not.toContain('run_command');
    expect(names('planning')).not.toContain('write_file');
    expect(names('research')).toEqual(expect.arrayContaining(['web_search', 'web_fetch']));
    expect(names('research')).not.toContain('edit_file');
    expect(names('coding')).toEqual(expect.arrayContaining(['edit_file', 'run_command', 'delete_file']));
    expect(names('debugging')).toContain('run_command');
    expect(names('general')).toContain('delegate');
    for (const a of AGENTS) expect(buildSystemPrompt({ agent: a, workspace: '/w', projectContext: '', notes: [], skills: [], searchStatus: 'none' })).toContain(a.prompt.slice(0, 30));
  });
});

describe('context management inside the loop', () => {
  it('compacts history with a model-written summary when the context budget is exceeded', async () => {
    let n = 0;
    const r = await rig([(body) => { n++; const sys = body.messages[0].content as string; return sys.startsWith('You compress') ? { text: 'SUMMARY: user asked many things' } : { text: `answer ${n}` }; }], { config: { context: { maxTokens: 2048, compactThreshold: 0.5, autoRetrieve: false } } });
    for (let i = 0; i < 6; i++) await r.run(`question number ${i} ` + 'filler '.repeat(120), 'general');
    expect(r.ui.log.some((l) => /context compacted \(summary\)/.test(l))).toBe(true);
    expect(r.session.messages.some((m) => m.content.startsWith('[Summary of earlier conversation]'))).toBe(true);
    expect(r.session.messages.at(-2)!.content).toContain('question number 5');
  });
});
