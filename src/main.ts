import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import { App } from './app.js';
import { PERMISSION_MODES } from './config/schema.js';
import { ConfigManager } from './config/store.js';
import { secrets, maskKey } from './config/secrets.js';
import { configCommand } from './commands/config-cmd.js';
import { initProject } from './commands/init.js';
import { runSetupWizard } from './commands/setup.js';
import { formatDoctor, runDoctor } from './commands/doctor.js';
import { completionScript, SHELLS, type Shell } from './commands/completion.js';
import { AGENTS } from './agents/definitions.js';
import { LineReader } from './ui/input.js';
import { errMsg, TamasError } from './util/errors.js';
import { VERSION } from './version.js';

function workspaceOf(p: string | undefined): string {
  const dir = resolve(p ?? '.');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new TamasError(`Workspace directory not found: ${dir}`);
  return dir;
}

function fatal(e: unknown): never {
  process.stderr.write(`${chalk.red('✗')} ${errMsg(e)}\n`);
  if (e instanceof TamasError && e.hint) process.stderr.write(chalk.dim(`  ${e.hint}\n`));
  if (process.env.TAMAS_DEBUG && e instanceof Error) process.stderr.write(`${e.stack}\n`);
  process.exit(1);
}

/** Read the whole of stdin (used for `-p -` and piped prompts). */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk as string;
  return data.trim();
}

function parseSteps(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new TamasError('--max-steps must be an integer between 1 and 1000');
  return n;
}

const listOf = (v: string): string[] => v.split(',').map((s) => s.trim()).filter(Boolean);

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('tamas')
    .description('TAMAS CLI — a modular AI agent platform operating entirely through the terminal.\nYour AI. Your Tools. Your Control.')
    .version(VERSION, '-v, --version', 'print the TAMAS version')
    .argument('[path]', 'project directory to work in', '.')
    .option('-m, --model <name>', 'model to use (e.g. qwen3:4b)')
    .option('-P, --provider <id>', 'provider to use (ollama, local, openai, anthropic, gemini, or a custom id)')
    .addOption(new Option('-a, --agent <name>', 'start with a specific agent').choices(AGENTS.map((a) => a.name)))
    .addOption(new Option('--permission-mode <mode>', 'ask | restricted | trusted').choices([...PERMISSION_MODES]))
    .option('-p, --prompt [text]', 'run one prompt non-interactively and exit (omit the value or use "-" to read stdin)')
    .option('-c, --continue', 'resume the most recent session in this directory')
    .option('-r, --resume <id>', 'resume a specific session by id (or unique prefix)')
    .addOption(new Option('--output-format <format>', 'machine output for -p: text | json | stream-json').choices(['text', 'json', 'stream-json']).default('text'))
    .option('--json', 'shorthand for --output-format json')
    .option('--max-steps <n>', 'maximum agent steps per turn (overrides agent/config limits)', parseSteps)
    .option('--allowed-tools <list>', 'comma-separated tool names the agent may use (others are hidden)', listOf)
    .option('--disallowed-tools <list>', 'comma-separated tool names the agent may not use', listOf)
    .option('--no-animation', 'disable the startup animation')
    .option('--debug', 'verbose logging to the log file')
    .addHelpText('after', `
Examples:
  tamas                         start in the current directory
  tamas .                       same, explicit
  tamas ~/code/app --model qwen3:4b
  tamas -p "explain src/index.ts" --permission-mode restricted
  tamas -p "fix the build" --json          machine-readable result (usage, tools, text)
  echo "review this repo" | tamas -p -     read the prompt from stdin
  tamas init                    create .tamas/ and TAMAS.md for this project
  tamas doctor                  check config, provider connectivity and workspace
  tamas gui                     start the desktop-style GUI (local web app) and open it
  tamas flow                    start the visual workflow editor and runner
  tamas completion bash         print shell completion (bash|zsh|fish|powershell)
  tamas config                  guided setup (or: config show | get | set | path)
`)
    .action(async (path: string, o: Record<string, any>) => {
      try {
        const format: 'text' | 'json' | 'stream-json' = o.json ? 'json' : (o.outputFormat ?? 'text');
        if (format !== 'text' && o.prompt === undefined) throw new TamasError('--output-format json/stream-json needs -p (a single prompt).');
        let prompt: string | undefined;
        if (typeof o.prompt === 'string' && o.prompt !== '-' && o.prompt.trim()) prompt = o.prompt;
        else if (o.prompt === true || o.prompt === '-' || o.prompt === '') prompt = await readStdin();
        if (prompt !== undefined && !prompt.trim()) throw new TamasError('No prompt provided (empty input).');
        const app = new App({
          workspace: workspaceOf(path), model: o.model, provider: o.provider, agent: o.agent, permissionMode: o.permissionMode,
          continueLast: o.continue, resume: o.resume, noAnimation: o.animation === false, debug: o.debug,
          outputFormat: format, maxSteps: o.maxSteps, allowedTools: o.allowedTools, disallowedTools: o.disallowedTools,
        });
        if (prompt !== undefined) process.exitCode = await app.runOnce(prompt);
        else await app.runInteractive();
      } catch (e) { fatal(e); }
    });

  program.command('init [path]').description('initialise TAMAS for a project (.tamas/config.json, TAMAS.md)').action(async (path?: string) => {
    try {
      const ws = workspaceOf(path);
      const created = await initProject(ws);
      process.stdout.write(created.length ? created.map((f) => `${chalk.green('✓')} created ${f}`).join('\n') + '\n' : 'Project already initialised; nothing overwritten.\n');
    } catch (e) { fatal(e); }
  });

  const serverCommand = (kind: 'gui' | 'flow' | 'serve') => async (o: { port?: number; open?: boolean; host?: string }): Promise<void> => {
    try {
      const { TamasServer, openBrowser } = await import('./server/server.js');
      const server = new TamasServer({ workspace: workspaceOf('.'), port: o.port ?? 4780, host: o.host ?? '127.0.0.1' });
      const handle = await server.start();
      const title = kind === 'gui' ? 'TAMAS GUI' : kind === 'flow' ? 'TAMAS Flow' : 'TAMAS server';
      process.stdout.write(`\n  ${title} v${VERSION}\n`);
      process.stdout.write(`  GUI    ${handle.guiUrl}\n`);
      process.stdout.write(`  Flow   ${handle.flowUrl}\n`);
      process.stdout.write(`  Token  ${handle.token}\n`);
      process.stdout.write(`  ${o.host && o.host !== '127.0.0.1' ? chalk.yellow('Warning: bound to a non-loopback address; anyone who can reach it needs the token.') : 'Local only (127.0.0.1).'} Press Ctrl+C to stop.\n\n`);
      if (kind !== 'serve' && o.open !== false) openBrowser(kind === 'flow' ? handle.flowUrl : handle.guiUrl);
      const stop = async (): Promise<void> => { await handle.close(); process.exit(0); };
      process.on('SIGINT', () => { void stop(); });
      process.on('SIGTERM', () => { void stop(); });
      await new Promise<void>(() => { /* keep the process alive while the server runs */ });
    } catch (e) { fatal(e); }
  };

  program.command('gui')
    .description('start the TAMAS GUI: project explorer, chat, agents, providers, permissions, sessions')
    .option('-p, --port <n>', 'port to listen on', (v: string) => Number(v), 4780)
    .option('--host <host>', 'bind address (default 127.0.0.1; keep it local)', '127.0.0.1')
    .option('--no-open', 'do not open the browser')
    .action(serverCommand('gui'));

  program.command('flow')
    .description('start TAMAS Flow: visual workflow editor, runner, schedules and execution history')
    .option('-p, --port <n>', 'port to listen on', (v: string) => Number(v), 4780)
    .option('--host <host>', 'bind address (default 127.0.0.1; keep it local)', '127.0.0.1')
    .option('--no-open', 'do not open the browser')
    .action(serverCommand('flow'));

  program.command('serve')
    .description('start the local API server for GUI and Flow without opening a browser')
    .option('-p, --port <n>', 'port to listen on', (v: string) => Number(v), 4780)
    .option('--host <host>', 'bind address (default 127.0.0.1)', '127.0.0.1')
    .action(serverCommand('serve'));

  program.command('completion [shell]')
    .description('print a shell completion script (bash | zsh | fish | powershell)')
    .action((shell?: string) => {
      try {
        const detected = shell ?? (process.env.SHELL?.includes('zsh') ? 'zsh' : process.env.SHELL?.includes('fish') ? 'fish' : process.env.PSModulePath ? 'powershell' : 'bash');
        if (!(SHELLS as readonly string[]).includes(detected)) throw new TamasError(`Unknown shell "${detected}". Supported: ${SHELLS.join(', ')}`);
        process.stdout.write(completionScript(detected as Shell));
      } catch (e) { fatal(e); }
    });

  program
    .command('doctor')
    .description('diagnose configuration, secrets, provider connectivity, custom tools and the workspace')
    .option('--json', 'machine-readable output')
    .option('--offline', 'skip network checks (provider reachability)')
    .action(async (o: { json?: boolean; offline?: boolean }, cmd: Command) => {
      try {
        const cfg = new ConfigManager(process.cwd());
        const checks = await runDoctor(cfg, { offline: !!o.offline, workspace: process.cwd() });
        const asJson = !!o.json || !!cmd.parent?.opts().json;
        if (asJson) process.stdout.write(JSON.stringify({ tamas: VERSION, node: process.version, checks }, null, 2) + '\n');
        else process.stdout.write(formatDoctor(checks) + '\n');
        process.exitCode = checks.some((c) => c.status === 'fail') ? 1 : 0;
      } catch (e) { fatal(e); }
    });

  program
    .command('config [action] [key] [value...]')
    .description('guided setup, or: show | get <key> | set <key> <value> | unset <key> | path | reset | key <provider>')
    .action(async (action: string | undefined, key: string | undefined, value: string[]) => {
      try {
        const cfg = new ConfigManager(process.cwd());
        if (action === 'setup' || (!action && process.stdin.isTTY)) {
          const reader = new LineReader();
          await reader.init();
          try { await runSetupWizard(cfg, reader); } finally { reader.close(); }
          return;
        }
        if (action === 'key') {
          if (!key || !cfg.get().providers[key]) throw new TamasError('Usage: tamas config key <provider-id>', `Known providers: ${Object.keys(cfg.get().providers).join(', ')}`);
          const reader = new LineReader();
          await reader.init();
          try {
            const k = (await reader.ask(`API key for ${key} (hidden): `, { secret: true }))?.trim();
            if (!k) { process.stdout.write('Cancelled.\n'); return; }
            secrets.setProviderKey(key, k);
            process.stdout.write(`${chalk.green('✓')} key saved (${maskKey(k)}) to the secrets file with owner-only permissions\n`);
          } finally { reader.close(); }
          return;
        }
        process.stdout.write(configCommand(cfg, [action ?? 'show', ...(key ? [key] : []), ...value]) + '\n');
      } catch (e) { fatal(e); }
    });

  return program;
}

export async function main(argv: string[]): Promise<void> {
  await buildProgram().parseAsync(argv);
}
