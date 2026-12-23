import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isolate, mockOpenAI, tmp, type TestServer } from './helpers.js';

const CLI = join(process.cwd(), 'dist/cli.js');
const env = (dirs: ReturnType<typeof isolate>, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...process.env, TAMAS_CONFIG_DIR: dirs.config, TAMAS_DATA_DIR: dirs.data, TAMAS_STATE_DIR: dirs.state, NO_COLOR: '1', CI: '1', FORCE_COLOR: '0', ...extra,
});
const run = (args: string[], dirs: ReturnType<typeof isolate>, o: { cwd?: string; input?: string; extra?: Record<string, string>; timeout?: number } = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd: o.cwd ?? tmp(), env: env(dirs, o.extra), input: o.input ?? '', encoding: 'utf8', timeout: o.timeout ?? 30000 });

/** Async variant: required when the mock model server lives in this process (spawnSync would block its event loop). */
const runA = (args: string[], dirs: ReturnType<typeof isolate>, o: { cwd?: string; input?: string; extra?: Record<string, string>; timeout?: number } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: o.cwd ?? tmp(), env: env(dirs, o.extra), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    const t = setTimeout(() => child.kill('SIGKILL'), o.timeout ?? 25000);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
    child.stdin.end(o.input ?? '');
  });

const servers: TestServer[] = [];
afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

/** Write a global config pointing at a mock server. */
function configure(dirs: ReturnType<typeof isolate>, srv: TestServer, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(dirs.config, 'config.json'), JSON.stringify({ activeProvider: 'mock', activeModel: 'mock-model', providers: { mock: { type: 'openai-compatible', baseUrl: srv.url + '/v1' } }, ...extra }));
}

describe('CLI (built binary)', () => {
  it('requires a build', () => { expect(existsSync(CLI), 'run `npm run build` first').toBe(true); });

  it('--version prints the package version; --help documents everything', () => {
    const d = isolate();
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(run(['--version'], d).stdout.trim()).toBe(pkg.version);
    expect(run(['-v'], d).stdout.trim()).toBe(pkg.version);
    const h = run(['--help'], d).stdout;
    for (const s of ['--model', '--provider', '--prompt', '--permission-mode', '--continue', 'init', 'config', 'Your AI. Your Tools. Your Control.']) expect(h).toContain(s);
  });

  it('`tamas init` creates project files and is idempotent', () => {
    const d = isolate(); const ws = tmp();
    writeFileSync(join(ws, 'package.json'), '{"name":"demo","scripts":{"build":"tsc"}}');
    const a = run(['init'], d, { cwd: ws });
    expect(a.status).toBe(0);
    expect(existsSync(join(ws, '.tamas/config.json'))).toBe(true);
    expect(readFileSync(join(ws, 'TAMAS.md'), 'utf8')).toContain('build: `npm run build`');
    expect(run(['init'], d, { cwd: ws }).stdout).toContain('already initialised');
    expect(run(['init', join(ws, 'nope')], d).status).toBe(1);
  });

  it('`tamas config` show/get/set/unset/path and rejects invalid values', () => {
    const d = isolate();
    expect(JSON.parse(run(['config', 'show'], d).stdout).permissions.mode).toBe('ask');
    expect(run(['config', 'set', 'permissions.mode', 'restricted'], d).stdout).toContain('Set permissions.mode');
    expect(run(['config', 'get', 'permissions.mode'], d).stdout.trim()).toBe('restricted');
    expect(run(['config', 'set', 'permissions.trustedCommands', '["npm test"]'], d).status).toBe(0);
    expect(JSON.parse(readFileSync(join(d.config, 'config.json'), 'utf8')).permissions.trustedCommands).toEqual(['npm test']);
    expect(run(['config', 'set', 'permissions.mode', 'nope'], d).status).toBe(1);
    expect(run(['config', 'path'], d).stdout).toContain(d.config);
    expect(run(['config', 'unset', 'permissions.mode'], d).stdout).toContain('Removed');
  });

  it('-p runs the agent non-interactively with real tools and a streamed answer', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ calls: [{ name: 'write_file', args: { path: 'out.txt', content: 'from cli' } }] }, { text: 'All **done**.' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', 'create out.txt', '--permission-mode', 'restricted'], d, { cwd: ws });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(readFileSync(join(ws, 'out.txt'), 'utf8')).toBe('from cli');
    expect(r.stdout).toContain('write_file');
    expect(r.stdout).toContain('All done.');
  });

  it('-p in ask mode without a terminal denies writes safely (nothing is written)', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ calls: [{ name: 'write_file', args: { path: 'blocked.txt', content: 'x' } }] }, { text: 'could not write' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', 'write blocked.txt'], d, { cwd: ws });
    expect(existsSync(join(ws, 'blocked.txt'))).toBe(false);
    expect(r.stdout).toContain('could not write');
    expect(r.stdout).toMatch(/denied/);
  });

  it('--model and --provider flags override config; unreachable provider exits non-zero with guidance', async () => {
    const d = isolate();
    const srv = await mockOpenAI([{ text: 'hi' }]);
    servers.push(srv);
    configure(d, srv);
    run(['config', 'set', 'providers.dead', '{"type":"openai-compatible","baseUrl":"http://127.0.0.1:9/v1","local":true}'], d);
    const dead = await runA(['-p', 'hello', '--provider', 'dead'], d);
    expect(dead.status).toBe(2);
    expect(dead.stdout).toMatch(/not reachable/);
    const ok = await runA(['-p', 'hello', '--model', 'other-model'], d);
    expect(ok.status).toBe(0);
    expect(srv.requests.filter((q) => q.method === 'POST').at(-1)!.body.model).toBe('other-model');
  });

  it('interactive mode via piped stdin: commands, natural language, permission prompt, session persistence', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([
      { calls: [{ name: 'write_file', args: { path: 'piped.txt', content: 'approved' } }] },
      { text: 'Written.' },
      { text: 'Second answer.' },
    ]);
    servers.push(srv);
    configure(d, srv);
    const input = ['/help', '/status', '/agents', '/tools', '/permissions', '/agent coding', 'make piped.txt', 'y', 'what next?', '/history', '/models', '/model other', '/bogus', '/session', '/exit', ''].join('\n');
    const r = await runA(['.', '--no-animation'], d, { cwd: ws, input });
    const out = r.stdout;
    expect(r.status, r.stderr + out).toBe(0);
    expect(out).toContain('TAMAS CLI');
    expect(out).toContain('██║');
    expect(out).toContain('Your AI. Your Tools. Your Control.');
    expect(out).toContain('/permissions');
    expect(out).toContain('Coding Agent');
    expect(out).toMatch(/Provider\s+mock/);
    expect(out).toContain('mock-model');
    expect(out).toContain('Permission required');
    expect(out).toContain('Written.');
    expect(out).toContain('Second answer.');
    expect(out).toMatch(/1\.\s+make piped\.txt/);
    expect(out).toMatch(/Model → other/);
    expect(out).toMatch(/Unknown command.*\/bogus/);
    expect(readFileSync(join(ws, 'piped.txt'), 'utf8')).toBe('approved');
    // session was persisted and can be resumed
    const files = (await import('node:fs')).readdirSync(join(d.data, 'sessions'));
    expect(files).toHaveLength(1);
    const saved = JSON.parse(readFileSync(join(d.data, 'sessions', files[0]!), 'utf8'));
    expect(saved.messages.filter((m: any) => m.role === 'user')).toHaveLength(2);
    const resumed = await runA(['-c', '--no-animation'], d, { cwd: ws, input: '/history\n/exit\n' });
    expect(resumed.stdout).toContain('resumed session');
    expect(resumed.stdout).toContain('make piped.txt');
  });

  it('shows a helpful message when the local Ollama server is not running', async () => {
    const d = isolate(); const ws = tmp();
    writeFileSync(join(d.config, 'config.json'), JSON.stringify({ activeProvider: 'ollama', activeModel: 'qwen3:4b', providers: { ollama: { type: 'ollama', baseUrl: 'http://127.0.0.1:9' } } }));
    const r = await runA(['--no-animation'], d, { cwd: ws, input: '/exit\n' });
    expect(r.stdout).toMatch(/ollama.*not reachable/i);
    expect(r.stdout).toMatch(/Start the server/);
  });

  it('works with `tamas --model qwen3:4b` against an Ollama-style server (tags check + chat)', async () => {
    const { startServer, ndjsonOut } = await import('./helpers.js');
    const d = isolate(); const ws = tmp();
    const srv = await startServer((req, res, body) => {
      if (req.url === '/api/tags') { res.writeHead(200); res.end(JSON.stringify({ models: [{ name: 'qwen3:4b' }] })); return; }
      ndjsonOut(res, [{ message: { content: 'ollama says hi' }, done: true }]);
    });
    servers.push(srv);
    writeFileSync(join(d.config, 'config.json'), JSON.stringify({ activeProvider: 'ollama', providers: { ollama: { type: 'ollama', baseUrl: srv.url } } }));
    const r = await runA(['--model', 'qwen3:4b', '--no-animation'], d, { cwd: ws, input: 'hello\n/exit\n' });
    expect(r.stdout).toContain('ollama · qwen3:4b');
    expect(r.stdout).toContain('ollama says hi');
    expect(srv.requests.find((q) => q.url === '/api/chat')!.body.model).toBe('qwen3:4b');
  });
});

describe('machine output, automation and diagnostics (built binary)', () => {
  it('-p --json prints one result object with text, tools and usage', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ calls: [{ name: 'write_file', args: { path: 'j.txt', content: 'x' } }] }, { text: 'JSON done.' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', 'write j.txt', '--json', '--permission-mode', 'restricted'], d, { cwd: ws });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out).toMatchObject({ type: 'result', ok: true, exitCode: 0, text: 'JSON done.', agent: 'general', model: 'mock-model' });
    expect(out.usage.requests).toBeGreaterThanOrEqual(1);
    expect(out.tools.some((t: { name: string; ok: boolean }) => t.name === 'write_file' && t.ok)).toBe(true);
    expect(readFileSync(join(ws, 'j.txt'), 'utf8')).toBe('x');
    const saved = JSON.parse(readFileSync(join(d.data, 'sessions', readdirSync(join(d.data, 'sessions'))[0]!), 'utf8'));
    expect(saved.usage.totals.requests).toBeGreaterThanOrEqual(1);
  });

  it('-p - reads the prompt from stdin', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ text: 'from stdin' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', '-', '--json'], d, { cwd: ws, input: 'please do the thing' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim()).text).toBe('from stdin');
    const body = srv.requests.filter((q) => q.method === 'POST')[0]!.body;
    expect(JSON.stringify(body.messages)).toContain('please do the thing');
  });

  it('--output-format stream-json emits NDJSON events ending in a result', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ text: 'streamed answer' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', 'hi', '--output-format', 'stream-json'], d, { cwd: ws });
    expect(r.status, r.stderr).toBe(0);
    const events = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === 'text')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'result', ok: true, text: 'streamed answer' });
  });

  it('--allowed-tools hides every other tool from the model', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ calls: [{ name: 'write_file', args: { path: 'nope.txt', content: 'x' } }] }, { text: 'could not write' }]);
    servers.push(srv);
    configure(d, srv);
    const r = await runA(['-p', 'write nope.txt', '--json', '--permission-mode', 'restricted', '--allowed-tools', 'read_file'], d, { cwd: ws });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(ws, 'nope.txt'))).toBe(false);
    const out = JSON.parse(r.stdout.trim());
    expect(out.tools[0]).toMatchObject({ name: 'write_file', ok: false, summary: 'unknown tool' });
    const tools = srv.requests.filter((q) => q.method === 'POST')[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name);
    expect(tools).toEqual(['read_file']);
  });

  it('`tamas doctor --json --offline` reports structured checks', () => {
    const d = isolate(); const ws = tmp();
    const r = run(['doctor', '--json', '--offline'], d, { cwd: ws });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['runtime', 'config', 'workspace', 'provider']));
    expect(out.checks.some((c: { status: string }) => c.status === 'fail')).toBe(false);
  });

  it('runs a config-defined custom tool through the permission layer', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([{ calls: [{ name: 'make_marker', args: {} }] }, { text: 'marker created' }]);
    servers.push(srv);
    configure(d, srv, {
      permissions: { mode: 'trusted', trustedTools: ['make_marker'] },
      tools: {
        custom: {
          make_marker: {
            description: 'Write a marker file',
            command: 'echo ran > custom-out.txt',
          },
        },
      },
    });
    const r = await runA(['-p', 'use the marker tool', '--json'], d, { cwd: ws });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(ws, 'custom-out.txt'), 'utf8')).toContain('ran');
    const out = JSON.parse(r.stdout.trim());
    expect(out.tools[0]).toMatchObject({ name: 'make_marker', ok: true });
  });
});

describe('interactive workflow commands (built binary, piped stdin)', () => {
  it('shows usage and diff, exports the transcript, rewinds the change and runs doctor presets', async () => {
    const d = isolate(); const ws = tmp();
    const srv = await mockOpenAI([
      { calls: [{ name: 'write_file', args: { path: 'made.txt', content: 'made by agent' } }] },
      { text: 'Made made.txt.' },
    ]);
    servers.push(srv);
    configure(d, srv);
    const input = [
      'create made.txt', 'y',
      '/usage', '/diff --stat', '/export md out.md', '/rewind',
      '/doctor --offline', '/provider presets', '/exit', '',
    ].join('\n');
    const r = await runA(['.', '--no-animation'], d, { cwd: ws, input });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Requests');
    expect(r.stdout).toMatch(/made\.txt/);
    expect(existsSync(join(ws, 'out.md'))).toBe(true);
    expect(readFileSync(join(ws, 'out.md'), 'utf8')).toContain('## You');
    expect(r.stdout).toContain('Reverted 1 change');
    expect(existsSync(join(ws, 'made.txt'))).toBe(false);
    expect(r.stdout).toContain('TAMAS doctor');
    expect(r.stdout).toContain('openrouter');
  });
});

describe('platform commands (built binary)', () => {
  it('documents the GUI, Flow and server commands', () => {
    const d = isolate();
    const help = run(['--help'], d).stdout;
    for (const s of ['gui', 'flow', 'serve', 'completion']) expect(help).toContain(s);
    const gui = run(['gui', '--help'], d).stdout;
    expect(gui).toContain('--port');
    expect(gui).toContain('--no-open');
    expect(run(['flow', '--help'], d).stdout).toContain('workflow');
    expect(run(['serve', '--help'], d).stdout).toContain('--host');
  });

  it('prints shell completion scripts', () => {
    const d = isolate();
    const bash = run(['completion', 'bash'], d);
    expect(bash.status, bash.stderr).toBe(0);
    expect(bash.stdout).toContain('_tamas_completions');
    expect(bash.stdout).toContain('gui');
    const ps = run(['completion', 'powershell'], d);
    expect(ps.stdout).toContain('Register-ArgumentCompleter');
    expect(run(['completion', 'nonsense'], d).status).toBe(1);
  });
});
void spawn; void mkdirSync;
