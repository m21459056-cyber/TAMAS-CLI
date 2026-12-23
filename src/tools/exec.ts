import { spawn, spawnSync } from 'node:child_process';
import { z } from 'zod';
import { defineTool, fail, ok } from './types.js';
import { commandGrantKey, hardBlockReason, sanitizedEnv } from '../security/commands.js';
import { resolvePath } from '../security/paths.js';
import { PermissionDeniedError } from '../util/errors.js';

const MAX_CAPTURE = 400_000;
const MAX_RESULT = 30_000;

export interface ShellResult { code: number | null; output: string; timedOut: boolean; aborted: boolean }

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* already gone */ }
}

export function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env: NodeJS.ProcessEnv = sanitizedEnv(process.env)): Promise<ShellResult> {
  if (signal?.aborted) return Promise.resolve({ code: null, output: '', timedOut: false, aborted: true });
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, cwd, env: { ...env, CI: env.CI ?? '1', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    let out = '';
    let dropped = 0;
    let timedOut = false;
    let aborted = false;
    const add = (b: Buffer): void => {
      out += b.toString('utf8');
      if (out.length > MAX_CAPTURE) { const cut = out.length - MAX_CAPTURE; dropped += cut; out = out.slice(cut); }
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    const onAbort = (): void => { aborted = true; killTree(child.pid); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, output: (dropped ? `…[${dropped} earlier characters dropped]\n` : '') + out, timedOut, aborted });
    };
    child.on('error', (e) => { out += `\n${e.message}`; finish(null); });
    child.on('close', (code) => finish(code));
  });
}

export const runCommand = defineTool({
  name: 'run_command',
  description: 'Run a shell command in the workspace (bash/sh on Linux/macOS, cmd on Windows) and return its combined output and exit code. Commands run non-interactively (no stdin) and are subject to user approval. Use for builds, tests, git, package managers.',
  kind: 'exec',
  schema: z.object({
    command: z.string().min(1),
    cwd: z.string().optional().describe('Working directory relative to workspace (default: root)'),
    timeout_seconds: z.number().int().min(1).max(900).optional().describe('Default 120'),
  }),
  label: (a) => a.command.length > 80 ? a.command.slice(0, 77) + '…' : a.command,
  describe(a, ctx) {
    const why = hardBlockReason(a.command);
    if (why) throw new PermissionDeniedError(`Command blocked by TAMAS safety policy: ${why}.`, 'Run it yourself in a separate terminal if you really intend it.');
    const cwd = resolvePath(ctx.workspace, a.cwd ?? '.', ctx.config.permissions.extraAllowedPaths);
    return { tool: 'run_command', kind: 'exec', title: 'Run command', target: cwd.rel === '.' ? undefined : `in ${cwd.rel}`, preview: `$ ${a.command}`, command: a.command, grantKey: commandGrantKey(a.command) };
  },
  async run(a, ctx) {
    const cwd = resolvePath(ctx.workspace, a.cwd ?? '.', ctx.config.permissions.extraAllowedPaths);
    const res = await runShell(a.command, cwd.abs, (a.timeout_seconds ?? 120) * 1000, ctx.signal);
    let text = res.output.trim();
    if (text.length > MAX_RESULT) text = text.slice(0, MAX_RESULT * 0.4) + `\n…[${text.length - MAX_RESULT} characters truncated]…\n` + text.slice(-MAX_RESULT * 0.6);
    const status = res.aborted ? 'aborted by user' : res.timedOut ? `timed out after ${a.timeout_seconds ?? 120}s` : `exit code ${res.code}`;
    const body = `${text || '(no output)'}\n[${status}]`;
    return res.code === 0 && !res.timedOut && !res.aborted ? ok(body, 'exit 0') : { content: body, summary: status, isError: true };
  },
});
export { fail };
