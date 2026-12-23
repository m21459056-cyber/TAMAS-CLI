import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TamasServer, type ServerHandle } from '../src/server/server.js';
import { isolate, mockOpenAI, tmp, type TestServer } from './helpers.js';

let servers: TamasServer[] = [];
let handles: ServerHandle[] = [];
let mock: TestServer[] = [];
const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

beforeEach(() => { isolate(); });
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close().catch(() => undefined)));
  await Promise.all(mock.map((s) => s.close().catch(() => undefined)));
  servers = []; handles = []; mock = [];
});

function writeConfig(extra: Record<string, unknown> = {}): void {
  const dirs = { config: process.env.TAMAS_CONFIG_DIR!, data: process.env.TAMAS_DATA_DIR! };
  writeFileSync(join(dirs.config, 'config.json'), JSON.stringify({
    activeProvider: 'mock', activeModel: 'mock-model',
    providers: { mock: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', local: true } },
    ...extra,
  }));
}

async function boot(workspace: string): Promise<{ base: string; api: (p: string, o?: RequestInit) => Promise<unknown>; raw: (p: string, o?: RequestInit) => Promise<Response> }> {
  const server = new TamasServer({ workspace, port: 0 });
  const handle = await server.start();
  servers.push(server);
  handles.push(handle);
  const base = `http://127.0.0.1:${handle.port}`;
  const raw = (p: string, o: RequestInit = {}) => fetch(base + p, { ...o, headers: { 'content-type': 'application/json', 'x-tamas-token': handle.token, ...(o.headers as Record<string, string> | undefined) } });
  const api = async (p: string, o: RequestInit = {}) => {
    const res = await raw(p, o);
    const type = res.headers.get('content-type') ?? '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error(`${p}: ${JSON.stringify(data)}`);
    return data;
  };
  return { base, api, raw };
}

async function waitForRun(base: string, token: string, runId: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const start = Date.now();
  for (;;) {
    const res = await fetch(`${base}/api/runs/${runId}`, { headers: { 'x-tamas-token': token } });
    const data = await res.json() as { status: string };
    if (data.status !== 'running') return data as unknown as Record<string, unknown>;
    if (Date.now() - start > timeoutMs) throw new Error(`run ${runId} did not finish`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('TAMAS server API', () => {
  it('serves the GUI/Flow apps and protects the API with a token', async () => {
    writeConfig();
    const ws = tmp();
    const { base, raw } = await boot(ws);
    const token = handles[0]!.token;

    const gui = await fetch(`${base}/gui/?token=${token}`);
    expect(await gui.text()).toContain('TAMAS GUI');
    const flow = await fetch(`${base}/flow/?token=${token}`);
    expect(await flow.text()).toContain('TAMAS Flow');

    const denied = await fetch(`${base}/api/status`);
    expect(denied.status).toBe(401);
    const wrong = await fetch(`${base}/api/status?token=nope`);
    expect(wrong.status).toBe(401);

    const status = await (await raw('/api/status')).json() as { version: string; tools: number; mcp: unknown[] };
    expect(status.version).toBe(pkgVersion.version);
    expect(status.tools).toBeGreaterThan(5);
    expect(Array.isArray(status.mcp)).toBe(true);
    const meta = await (await raw('/api/flow/meta')).json() as { nodeTypes: unknown[]; agents: unknown[]; mcp: unknown[] };
    expect(meta.nodeTypes.length).toBe(13);
    expect(meta.agents.length).toBe(5);
    expect(Array.isArray(meta.mcp)).toBe(true);
  });

  it('exposes the control endpoints used by the GUI', async () => {
    writeConfig();
    const { api } = await boot(tmp());
    const agents = await api('/api/agents') as { active: string; agents: Array<{ name: string }> };
    expect(agents.agents.map((a) => a.name)).toEqual(expect.arrayContaining(['general', 'coding', 'research']));
    await api('/api/agents/active', { method: 'POST', body: JSON.stringify({ name: 'coding' }) });
    expect((await api('/api/agents') as { active: string }).active).toBe('coding');

    const providers = await api('/api/providers') as { active: string; providers: Array<{ id: string }>; presets: unknown[] };
    expect(providers.active).toBe('mock');
    expect(providers.providers.some((p) => p.id === 'mock')).toBe(true);
    expect(providers.presets.length).toBeGreaterThan(10);

    const perms = await api('/api/permissions') as { mode: string };
    expect(perms.mode).toBe('ask');
    await api('/api/permissions/mode', { method: 'POST', body: JSON.stringify({ mode: 'restricted' }) });
    expect((await api('/api/permissions') as { mode: string }).mode).toBe('restricted');

    const tools = await api('/api/tools') as { tools: Array<{ name: string; kind: string }> };
    expect(tools.tools.some((t) => t.name === 'read_file')).toBe(true);
    const skills = await api('/api/skills') as { skills: unknown[] };
    expect(Array.isArray(skills.skills)).toBe(true);
    const usage = await api('/api/usage') as { totals: { requests: number }; contextWindow: number };
    expect(usage.totals.requests).toBe(0);
    expect(usage.contextWindow).toBeGreaterThan(1000);
    const doctor = await api('/api/doctor?offline=1') as { checks: Array<{ status: string }> };
    expect(doctor.checks.some((c) => c.status === 'fail')).toBe(false);

    // Provider management: add from a preset, store a key, remove it.
    await api('/api/providers', { method: 'POST', body: JSON.stringify({ preset: 'groq' }) });
    let providers2 = await api('/api/providers') as { providers: Array<{ id: string; key?: string }> };
    expect(providers2.providers.some((p) => p.id === 'groq')).toBe(true);
    const keyed = await api('/api/providers/key', { method: 'POST', body: JSON.stringify({ id: 'groq', key: 'test-key-value' }) }) as { masked: string };
    expect(keyed.masked).not.toContain('test-key-value');
    await api('/api/providers/groq', { method: 'DELETE' });
    providers2 = await api('/api/providers') as { providers: Array<{ id: string; key?: string }> };
    expect(providers2.providers.some((p) => p.id === 'groq')).toBe(false);

    const runs = await api('/api/runs') as { runs: unknown[] };
    expect(Array.isArray(runs.runs)).toBe(true);
    await expect(api('/api/nope')).rejects.toThrow(/No route|404/);
  });

  it('exposes project files, sessions and memory', async () => {
    writeConfig();
    const ws = tmp();
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
    const { api } = await boot(ws);

    const tree = await api('/api/fs/tree?path=.&depth=2') as { entries: Array<{ path: string; dir: boolean }> };
    expect(tree.entries.map((e) => e.path)).toContain('src');
    expect(tree.entries.map((e) => e.path)).toContain('src/a.ts');

    const file = await api('/api/fs/file?path=src/a.ts') as { content: string };
    expect(file.content).toContain('export const a');
    await api('/api/fs/file', { method: 'POST', body: JSON.stringify({ path: 'src/b.ts', content: 'export const b = 2;' }) });
    expect(readFileSync(join(ws, 'src', 'b.ts'), 'utf8')).toContain('b = 2');
    await expect(api('/api/fs/file?path=../escape.txt')).rejects.toThrow();

    const created = await api('/api/sessions/new', { method: 'POST', body: '{}' }) as { session: { id: string } };
    expect(created.session.id).toBeTruthy();
    const list = await api('/api/sessions') as { sessions: unknown[]; current: string };
    expect(list.current).toBe(created.session.id);
    expect(list.sessions.length).toBeGreaterThanOrEqual(1);

    await api('/api/memory', { method: 'POST', body: JSON.stringify({ note: 'prefers tabs' }) });
    const mem = await api('/api/memory') as { notes: Array<{ note: string }> };
    expect(mem.notes.some((n) => n.note === 'prefers tabs')).toBe(true);
  });

  it('runs a workflow end-to-end through the API and stores its history', async () => {
    writeConfig();
    const ws = tmp();
    const { base, api } = await boot(ws);
    const created = await api('/api/workflows', { method: 'POST', body: JSON.stringify({ name: 'api flow' }) }) as { workflow: { id: string } };
    const wfId = created.workflow.id;
    const wf = {
      id: wfId, name: 'api flow', version: 1, variables: {},
      nodes: [
        { id: 'start', type: 'start', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 't', type: 'transform', name: 'Hello', position: { x: 200, y: 0 }, config: { set: { hello: 'hi {{ $json.who }}' } } },
        { id: 'end', type: 'end', name: 'End', position: { x: 400, y: 0 }, config: {} },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 't', fromPort: 'out', toPort: 'in' },
        { id: 'e2', from: 't', to: 'end', fromPort: 'out', toPort: 'in' },
      ],
      triggers: [{ type: 'manual', enabled: true }],
      settings: { concurrency: 3 },
    };
    const saved = await api(`/api/workflows/${wfId}`, { method: 'PUT', body: JSON.stringify({ workflow: wf }) }) as { issues: unknown[] };
    expect(saved.issues.filter((i) => (i as { level: string }).level === 'error')).toHaveLength(0);

    const started = await api(`/api/workflows/${wfId}/run`, { method: 'POST', body: JSON.stringify({ input: { who: 'TAMAS' } }) }) as { runId: string };
    const rec = await waitForRun(base, handles[0]!.token, started.runId) as { status: string; events: Array<Record<string, unknown>> };
    expect(rec.status).toBe('done');
    const result = (rec.events as Array<Record<string, unknown>>).filter((e) => e.type === 'result').at(-1)!;
    expect(result.ok).toBe(true);
    expect((result.workflowRun as { output: { hello: string } }).output.hello).toBe('hi TAMAS');

    const history = await api(`/api/workflows/${wfId}/runs`) as { runs: Array<{ status: string }> };
    expect(history.runs[0]!.status).toBe('success');

    // SSE replays the buffered events for a completed run.
    const sse = await fetch(`${base}/api/runs/${started.runId}/events?token=${handles[0]!.token}`);
    const text = await sse.text();
    expect(text).toContain('data:');
    expect(text).toContain('run_end');
  });

  it('starts a workflow from a webhook trigger', async () => {
    writeConfig();
    const ws = tmp();
    const { base, api } = await boot(ws);
    const wf = {
      id: 'wf_hook', name: 'hook flow', version: 1, variables: {},
      nodes: [
        { id: 'start', type: 'start', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'end', type: 'end', name: 'End', position: { x: 200, y: 0 }, config: {} },
      ],
      edges: [{ id: 'e1', from: 'start', to: 'end', fromPort: 'out', toPort: 'in' }],
      triggers: [{ type: 'webhook', enabled: true, token: 'wh_test_token' }],
      settings: { concurrency: 1 },
    };
    await api('/api/flow/import', { method: 'POST', body: JSON.stringify({ workflow: wf }) });
    const res = await fetch(`${base}/hooks/wf_hook/wh_test_token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'hook' }) });
    expect(res.status).toBe(202);
    const body = await res.json() as { runId: string };
    const rec = await waitForRun(base, handles[0]!.token, body.runId) as { status: string; events: Array<Record<string, unknown>> };
    expect(rec.status).toBe('done');
    const result = rec.events.filter((e) => e.type === 'result').at(-1)!;
    expect((result.workflowRun as { trigger: string }).trigger).toBe('webhook');
    const bad = await fetch(`${base}/hooks/wf_hook/wrongtoken`, { method: 'POST', body: '{}' });
    expect(bad.status).toBe(401);
  });

  it('runs a chat turn through the API with live events and a real tool call', async () => {
    const srv = await mockOpenAI([
      { calls: [{ name: 'write_file', args: { path: 'gui.txt', content: 'from the GUI' } }] },
      { text: 'Wrote gui.txt.' },
    ]);
    mock.push(srv);
    const ws = tmp();
    writeFileSync(join(process.env.TAMAS_CONFIG_DIR!, 'config.json'), JSON.stringify({
      activeProvider: 'mock', activeModel: 'mock-model',
      providers: { mock: { type: 'openai-compatible', baseUrl: srv.url + '/v1', local: true } },
      permissions: { mode: 'restricted' },
    }));
    const { base, api } = await boot(ws);
    const started = await api('/api/chat', { method: 'POST', body: JSON.stringify({ message: 'write gui.txt' }) }) as { runId: string; sessionId: string };
    const rec = await waitForRun(base, handles[0]!.token, started.runId) as { status: string; events: Array<Record<string, unknown>> };
    expect(rec.status).toBe('done');
    const types = rec.events.map((e) => e.type);
    expect(types).toContain('text');
    expect(types).toContain('tool_start');
    expect(types).toContain('tool_end');
    const result = rec.events.filter((e) => e.type === 'result').at(-1)!;
    expect(result).toMatchObject({ ok: true, text: 'Wrote gui.txt.', sessionId: started.sessionId });
    expect(existsSync(join(ws, 'gui.txt'))).toBe(true);
    expect(readFileSync(join(ws, 'gui.txt'), 'utf8')).toBe('from the GUI');

    const sessions = await api('/api/sessions') as { sessions: Array<{ id: string }> };
    expect(sessions.sessions.some((s) => s.id === started.sessionId)).toBe(true);
  });

  it('never exposes provider or MCP credentials through the config API', async () => {
    writeConfig({
      providers: { mock: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', local: true, headers: { Authorization: 'Bearer hdr-secret' } } },
      mcp: { servers: { quiet: { command: 'npx', disabled: true, env: { MCP_TOKEN: 'env-secret' }, headers: { Authorization: 'Bearer mcp-secret' } } } },
    });
    const { api } = await boot(tmp());
    const cfg = await api('/api/config') as { mcp: { servers: Record<string, { headers: Record<string, string>; env: Record<string, string> }> }; providers: Record<string, { headers: Record<string, string> }> };
    const text = JSON.stringify(cfg);
    expect(text).not.toContain('hdr-secret');
    expect(text).not.toContain('mcp-secret');
    expect(text).not.toContain('env-secret');
    expect(cfg.providers.mock!.headers.Authorization).toBe('***');
    expect(cfg.mcp.servers.quiet!.headers.Authorization).toBe('***');
    expect(cfg.mcp.servers.quiet!.env.MCP_TOKEN).toBe('***');

    await expect(api('/api/config', { method: 'POST', body: JSON.stringify({ path: 'nope.nope', value: 1 }) })).rejects.toThrow(/Unknown config path/);
    await expect(api('/api/config', { method: 'POST', body: JSON.stringify({ path: 'providers.mock.apiKey', value: 'sk-x' }) })).rejects.toThrow();
    await api('/api/config', { method: 'POST', body: JSON.stringify({ path: 'permissions.mode', value: 'trusted' }) });
    expect((await api('/api/permissions') as { mode: string }).mode).toBe('trusted');
  });

  it('refuses GUI writes to protected files', async () => {
    writeConfig();
    const ws = tmp();
    writeFileSync(join(ws, '.env'), 'SECRET=1');
    const { api } = await boot(ws);
    await expect(api('/api/fs/file', { method: 'POST', body: JSON.stringify({ path: '.env', content: 'pwned' }) })).rejects.toThrow(/protected/);
    expect(readFileSync(join(ws, '.env'), 'utf8')).toBe('SECRET=1');
  });
});
