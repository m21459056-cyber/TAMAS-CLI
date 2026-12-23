import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema, DEFAULT_RAW_CONFIG, type Config } from '../src/config/schema.js';
import { FileHistory } from '../src/tools/history.js';
import type { Services, ToolContext } from '../src/tools/types.js';
import { deepMerge } from '../src/config/store.js';

export function tmp(prefix = 'tamas-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Creating symlinks needs Developer Mode (or elevation) on Windows and is blocked in some CI
 * sandboxes. Probe once so tests that require them can be skipped instead of failing.
 */
export function canCreateSymlinks(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'tamas-symlink-probe-'));
  const link = `${dir}-link`;
  try {
    symlinkSync(dir, link);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(link, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Point TAMAS config/data/state at throwaway directories. */
export function isolate(): { config: string; data: string; state: string } {
  const d = { config: tmp('tamas-cfg-'), data: tmp('tamas-data-'), state: tmp('tamas-state-') };
  process.env.TAMAS_CONFIG_DIR = d.config;
  process.env.TAMAS_DATA_DIR = d.data;
  process.env.TAMAS_STATE_DIR = d.state;
  for (const k of ['TAMAS_PROVIDER', 'TAMAS_MODEL', 'TAMAS_PERMISSION_MODE', 'TAMAS_AGENT', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete process.env[k];
  return d;
}

export function makeConfig(over: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse(deepMerge(DEFAULT_RAW_CONFIG as unknown as Record<string, unknown>, over));
}

export function makeCtx(workspace: string, o: { config?: Config; signal?: AbortSignal; services?: Partial<Services> } = {}): ToolContext {
  const services: Services = {
    history: new FileHistory('test-' + Math.random().toString(36).slice(2)),
    search: { configured: () => false, describe: () => 'none', search: async () => [] },
    skills: { get: () => undefined, list: () => [] },
    prefs: { add: () => undefined },
    delegate: async () => 'delegated',
    ...o.services,
  };
  return { workspace, signal: o.signal ?? new AbortController().signal, config: o.config ?? makeConfig(), agentName: 'test', depth: 0, services };
}

export interface TestServer { url: string; port: number; requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: any }>; close(): Promise<void> }

export async function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: any, n: number) => void): Promise<TestServer> {
  const requests: TestServer['requests'] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      handler(req, res, body, requests.length - 1);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export const sse = (res: ServerResponse, events: unknown[], done = false): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  if (done) res.write('data: [DONE]\n\n');
  res.end();
};
export const ndjsonOut = (res: ServerResponse, events: unknown[]): void => {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  for (const e of events) res.write(JSON.stringify(e) + '\n');
  res.end();
};

export type ScriptStep = { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> } | ((body: any) => { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> });

/** OpenAI-compatible server that replays a scripted sequence of assistant turns (one per request). */
export async function mockOpenAI(script: ScriptStep[], models = ['mock-model']): Promise<TestServer> {
  let i = 0;
  return startServer((req, res, body) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: models.map((id) => ({ id })) })); return; }
    const raw = script[Math.min(i++, script.length - 1)]!;
    const step = typeof raw === 'function' ? raw(body) : raw;
    const events: unknown[] = [];
    if (step.text) for (const part of step.text.match(/.{1,12}/gs) ?? []) events.push({ choices: [{ delta: { content: part } }] });
    (step.calls ?? []).forEach((c, idx) => {
      const args = JSON.stringify(c.args);
      events.push({ choices: [{ delta: { tool_calls: [{ index: idx, id: `call_${i}_${idx}`, function: { name: c.name, arguments: args.slice(0, 10) } }] } }] });
      events.push({ choices: [{ delta: { tool_calls: [{ index: idx, function: { arguments: args.slice(10) } }] } }] });
    });
    events.push({ choices: [{ delta: {}, finish_reason: step.calls?.length ? 'tool_calls' : 'stop' }] });
    sse(res, events, true);
  });
}
