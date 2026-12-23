import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteFile, editFile, globFiles, listDir, readFile, searchFiles, writeFile } from '../src/tools/fs.js';
import { runCommand, runShell } from '../src/tools/exec.js';
import { htmlToText, isPrivateAddress, webFetch, webSearch } from '../src/tools/web.js';
import { projectInfo } from '../src/tools/meta.js';
import { FileHistory } from '../src/tools/history.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { isolate, makeConfig, makeCtx, startServer, tmp, canCreateSymlinks } from './helpers.js';

isolate();

describe('filesystem tools', () => {
  const ws = tmp();
  const ctx = makeCtx(ws);

  it('writes, reads (with line numbers and ranges) and creates parent dirs', async () => {
    const w = await writeFile.execute(writeFile.parse({ path: 'src/deep/a.txt', content: 'one\ntwo\nthree\nfour' }), ctx);
    expect(w.isError).toBeFalsy();
    expect(readFileSync(join(ws, 'src/deep/a.txt'), 'utf8')).toBe('one\ntwo\nthree\nfour');
    const r = await readFile.execute(readFile.parse({ path: 'src/deep/a.txt', start_line: 2, end_line: 3 }), ctx);
    expect(r.content).toContain('2\ttwo');
    expect(r.content).toContain('3\tthree');
    expect(r.content).not.toContain('4\tfour');
  });
  it('validates arguments with helpful errors', () => {
    expect(() => readFile.parse({})).toThrow(/path/);
    expect(() => writeFile.parse({ path: 'x' })).toThrow(/content/);
    expect(() => readFile.parse({ path: 'x', start_line: 0 })).toThrow();
  });
  it('edits exact unique strings and rejects ambiguous/missing ones', async () => {
    writeFileSync(join(ws, 'e.ts'), 'const a = 1;\nconst b = 1;\n');
    await expect(editFile.describe!(editFile.parse({ path: 'e.ts', old_string: '= 1;', new_string: '= 2;' }), ctx)).rejects.toThrow(/2 places/);
    await expect(editFile.describe!(editFile.parse({ path: 'e.ts', old_string: 'zzz', new_string: 'y' }), ctx)).rejects.toThrow(/not found/);
    const args = editFile.parse({ path: 'e.ts', old_string: 'const a = 1;', new_string: 'const a = 42;' });
    const req = await editFile.describe!(args, ctx);
    expect(req?.preview).toContain('- const a = 1;');
    expect(req?.preview).toContain('+ const a = 42;');
    await editFile.execute(args, ctx);
    expect(readFileSync(join(ws, 'e.ts'), 'utf8')).toBe('const a = 42;\nconst b = 1;\n');
    await editFile.execute(editFile.parse({ path: 'e.ts', old_string: '= ', new_string: '=', replace_all: true }), ctx);
    expect(readFileSync(join(ws, 'e.ts'), 'utf8')).toBe('const a =42;\nconst b =1;\n');
  });
  it.skipIf(!canCreateSymlinks())('refuses to touch anything outside the workspace', async () => {
    expect(() => readFile.describe!(readFile.parse({ path: '../x' }), ctx)).toThrow(/outside/);
    await expect(writeFile.describe!(writeFile.parse({ path: '../x', content: 'a' }), ctx)).rejects.toThrow(/outside/);
    await expect(deleteFile.describe!(deleteFile.parse({ path: '/etc/hosts' }), ctx)).rejects.toThrow();
    const outside = tmp('o-');
    symlinkSync(outside, join(ws, 'lnk'));
    await expect(writeFile.describe!(writeFile.parse({ path: 'lnk/pwn.txt', content: 'x' }), ctx)).rejects.toThrow(/outside/);
    expect(existsSync(join(outside, 'pwn.txt'))).toBe(false);
  });
  it('flags protected files for approval on read and write', async () => {
    writeFileSync(join(ws, '.env'), 'SECRET=1');
    expect((await readFile.describe!(readFile.parse({ path: '.env' }), ctx))?.protected).toBe(true);
    expect((await writeFile.describe!(writeFile.parse({ path: '.env', content: 'x' }), ctx))?.protected).toBe(true);
    expect(await readFile.describe!(readFile.parse({ path: 'e.ts' }), ctx)).toBeNull();
  });
  it('delete: always needs a request, refuses root, requires recursive for dirs, and is undoable', async () => {
    writeFileSync(join(ws, 'victim.txt'), 'precious');
    const a = deleteFile.parse({ path: 'victim.txt' });
    expect((await deleteFile.describe!(a, ctx))?.kind).toBe('delete');
    await expect(deleteFile.describe!(deleteFile.parse({ path: '.' }), ctx)).rejects.toThrow(/root/);
    mkdirSync(join(ws, 'dd'));
    await expect(deleteFile.describe!(deleteFile.parse({ path: 'dd' }), ctx)).rejects.toThrow(/recursive/);
    await deleteFile.execute(a, ctx);
    expect(existsSync(join(ws, 'victim.txt'))).toBe(false);
    expect(await ctx.services.history.undo()).toMatch(/Restored victim.txt/);
    expect(readFileSync(join(ws, 'victim.txt'), 'utf8')).toBe('precious');
  });
  it('undo reverts edits and removes newly created files', async () => {
    const h = new FileHistory('undo-test');
    const c = makeCtx(ws, { services: { history: h } });
    writeFileSync(join(ws, 'u.txt'), 'v1');
    await writeFile.execute(writeFile.parse({ path: 'u.txt', content: 'v2' }), c);
    await writeFile.execute(writeFile.parse({ path: 'brand-new.txt', content: 'n' }), c);
    await h.undo();
    expect(existsSync(join(ws, 'brand-new.txt'))).toBe(false);
    await h.undo();
    expect(readFileSync(join(ws, 'u.txt'), 'utf8')).toBe('v1');
    expect(await h.undo()).toBeUndefined();
  });
  it('lists, globs and searches, skipping ignored dirs and protected files', async () => {
    mkdirSync(join(ws, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(ws, 'node_modules/pkg/i.js'), 'needle');
    writeFileSync(join(ws, 'src/main.ts'), 'export function needleFn() {}\n');
    writeFileSync(join(ws, '.env'), 'needle=secret');
    expect((await listDir.execute(listDir.parse({}), ctx)).content).toContain('src/');
    expect((await listDir.execute(listDir.parse({}), ctx)).content).not.toContain('node_modules');
    expect((await globFiles.execute(globFiles.parse({ pattern: '*.ts' }), ctx)).content).toContain('src/main.ts');
    expect((await globFiles.execute(globFiles.parse({ pattern: 'src/**/*.txt' }), ctx)).content).toContain('src/deep/a.txt');
    const s = await searchFiles.execute(searchFiles.parse({ pattern: 'needle' }), ctx);
    expect(s.content).toContain('src/main.ts:1:');
    expect(s.content).not.toContain('node_modules');
    expect(s.content).not.toContain('.env');
    expect((await searchFiles.execute(searchFiles.parse({ pattern: '(' }), ctx)).isError).toBe(true);
  });
  it('respects .gitignore when walking', async () => {
    const w2 = tmp();
    writeFileSync(join(w2, '.gitignore'), 'secret_dir/\n*.log\n');
    mkdirSync(join(w2, 'secret_dir'));
    writeFileSync(join(w2, 'secret_dir/a.txt'), 'x');
    writeFileSync(join(w2, 'x.log'), 'x');
    writeFileSync(join(w2, 'keep.txt'), 'x');
    const out = (await listDir.execute(listDir.parse({ depth: 3 }), makeCtx(w2))).content;
    expect(out).toContain('keep.txt');
    expect(out).not.toContain('secret_dir');
    expect(out).not.toContain('x.log');
  });
  it('rejects binary files', async () => {
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    expect((await readFile.execute(readFile.parse({ path: 'bin.dat' }), ctx)).isError).toBe(true);
  });
});

describe('run_command', () => {
  const ws = tmp();
  const ctx = makeCtx(ws);
  it('runs real commands and captures output + exit code', async () => {
    const r = await runCommand.execute(runCommand.parse({ command: 'echo hello-tamas' }), ctx);
    expect(r.content).toContain('hello-tamas');
    expect(r.content).toContain('exit code 0');
    const f = await runCommand.execute(runCommand.parse({ command: 'node -e "process.exit(3)"' }), ctx);
    expect(f.isError).toBe(true);
    expect(f.content).toContain('exit code 3');
  });
  it('runs in the workspace cwd', async () => {
    writeFileSync(join(ws, 'marker.txt'), 'm');
    const r = await runCommand.execute(runCommand.parse({ command: 'node -e "console.log(require(\'fs\').existsSync(\'marker.txt\'))"' }), ctx);
    expect(r.content).toContain('true');
  });
  it('times out and kills long-running commands', async () => {
    const t0 = Date.now();
    const r = await runShell('node -e "setTimeout(()=>{},30000)"', ws, 600);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
  it('aborts on signal', async () => {
    const ac = new AbortController();
    const p = runShell('node -e "setTimeout(()=>{},30000)"', ws, 20000, ac.signal);
    setTimeout(() => ac.abort(), 200);
    expect((await p).aborted).toBe(true);
  });
  it('does not start a command when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const marker = join(ws, 'must-not-exist.txt');
    const r = await runShell(`node -e "require('fs').writeFileSync('must-not-exist.txt','x')"`, ws, 5000, ac.signal);
    expect(r.aborted).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
  it('blocks dangerous commands before any prompt and rejects bad cwd', () => {
    expect(() => runCommand.describe!(runCommand.parse({ command: 'rm -rf /' }), ctx)).toThrow(/blocked/);
    expect(() => runCommand.describe!(runCommand.parse({ command: 'echo hi', cwd: '../..' }), ctx)).toThrow(/outside/);
    expect((runCommand.describe!(runCommand.parse({ command: 'npm test' }), ctx) as any).command).toBe('npm test');
  });
  it('does not leak API keys to child processes', async () => {
    process.env.SOME_API_KEY = 'super-secret-value';
    const r = await runCommand.execute(runCommand.parse({ command: 'node -e "console.log(process.env.SOME_API_KEY||\'none\')"' }), ctx);
    delete process.env.SOME_API_KEY;
    expect(r.content).toContain('none');
    expect(r.content).not.toContain('super-secret-value');
  });
  it('closes stdin so interactive programs cannot hang', async () => {
    const r = await runShell('node -e "process.stdin.on(\'end\',()=>console.log(\'EOF\'));process.stdin.resume()"', ws, 5000);
    expect(r.output).toContain('EOF');
  });
});

describe('web tools', () => {
  it('converts HTML to readable text', () => {
    const { title, text } = htmlToText('<html><head><title>Hi &amp; bye</title><style>x{}</style></head><body><script>evil()</script><h1>Head</h1><p>Para <a href="https://a.b/c">link</a></p><ul><li>one</li></ul></body></html>');
    expect(title).toBe('Hi & bye');
    expect(text).toContain('# Head');
    expect(text).toContain('link (https://a.b/c)');
    expect(text).toContain('- one');
    expect(text).not.toContain('evil');
  });
  it('detects private addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.16.5.5', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(a), a).toBe(false);
  });
  it('web_fetch refuses loopback by default and fetches it when allowed', async () => {
    const srv = await startServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>T</title><p>hello page</p>'); });
    const denied = await webFetch.execute(webFetch.parse({ url: srv.url }), makeCtx(tmp()));
    expect(denied.isError).toBe(true);
    expect(denied.content).toMatch(/private/);
    const allowed = await webFetch.execute(webFetch.parse({ url: srv.url }), makeCtx(tmp(), { config: makeConfig({ web: { allowPrivateHosts: true } }) }));
    expect(allowed.content).toContain('hello page');
    expect(allowed.content).toContain(`Source: ${srv.url}`);
    await srv.close();
  });
  it('web_fetch rejects non-http schemes', () => {
    expect(() => webFetch.describe!(webFetch.parse({ url: 'file:///etc/passwd' }), makeCtx(tmp()))).toThrow(/http/);
  });
  it('web_search reports honestly when no provider is configured', async () => {
    const r = await webSearch.execute(webSearch.parse({ query: 'x' }), makeCtx(tmp()));
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not available/);
  });
  it('web_search returns numbered results from a provider', async () => {
    const ctx = makeCtx(tmp(), { services: { search: { configured: () => true, describe: () => 'fake', search: async () => [{ title: 'A', url: 'https://a.example', snippet: 'about a' }] } } });
    const r = await webSearch.execute(webSearch.parse({ query: 'a' }), ctx);
    expect(r.content).toContain('[1] A');
    expect(r.content).toContain('https://a.example');
  });
});

describe('project_info + registry', () => {
  it('summarises a node project', async () => {
    const ws = tmp();
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'vitest', build: 'tsc' } }));
    writeFileSync(join(ws, 'index.ts'), 'export {}');
    writeFileSync(join(ws, 'README.md'), '# Demo\nhello');
    const r = await projectInfo.execute(projectInfo.parse({}), makeCtx(ws));
    expect(r.content).toContain('Project: demo');
    expect(r.content).toContain('test: npm test');
    expect(r.content).toContain('TypeScript');
    expect(r.content).toContain('# Demo');
  });
  it('filters tools per agent', () => {
    const reg = new ToolRegistry();
    const names = reg.forAgent(['read_file', 'mcp']).map((t) => t.name);
    expect(names).toEqual(['read_file']);
    expect(reg.forAgent(['*']).length).toBe(reg.all().length);
    for (const t of reg.all()) expect(t.parameters.type).toBe('object');
  });
});
