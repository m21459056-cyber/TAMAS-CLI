import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { arch, platform, release } from 'node:os';
import chalk from 'chalk';
import type { ConfigManager } from '../config/store.js';
import { globalConfigFile, projectDirName, secretsFile } from '../config/paths.js';
import { resolveApiKey } from '../config/secrets.js';
import { createProvider } from '../providers/registry.js';
import { SearchService } from '../search/service.js';
import { customTools } from '../tools/custom.js';
import { VERSION } from '../version.js';
import { GREEN, YELLOW } from '../ui/theme.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorOptions {
  /** Skip network calls (provider reachability). */
  offline?: boolean;
  workspace: string;
}

const GIT_HEAD = (ws: string): string | undefined => {
  try {
    const head = readFileSync(join(ws, '.git', 'HEAD'), 'utf8').trim();
    return head.startsWith('ref:') ? head.replace(/^ref:\s*refs\/heads\//, '') : head.slice(0, 8);
  } catch { return undefined; }
};

function checkWorkspace(ws: string): DoctorCheck {
  if (!existsSync(ws)) return { id: 'workspace', title: 'Workspace', status: 'fail', detail: `${ws} does not exist` };
  if (!statSync(ws).isDirectory()) return { id: 'workspace', title: 'Workspace', status: 'fail', detail: `${ws} is not a directory` };
  try {
    accessSync(ws, constants.W_OK);
    const hasProject = existsSync(join(ws, projectDirName, 'config.json'));
    return { id: 'workspace', title: 'Workspace', status: 'ok', detail: `${ws} (writable)${hasProject ? ', project config present' : ''}` };
  } catch {
    return { id: 'workspace', title: 'Workspace', status: 'fail', detail: `${ws} is not writable by this user`, hint: 'Run TAMAS from a directory you can write to.' };
  }
}

function checkSecretsFile(): DoctorCheck {
  const file = secretsFile();
  if (!existsSync(file)) return { id: 'secrets', title: 'Secrets file', status: 'skip', detail: 'not created yet (only needed when you store an API key)' };
  if (process.platform === 'win32') {
    return { id: 'secrets', title: 'Secrets file', status: 'ok', detail: `${file} (protected by your Windows user profile ACL)` };
  }
  try {
    const mode = statSync(file).mode & 0o777;
    const ok = (mode & 0o077) === 0;
    return ok
      ? { id: 'secrets', title: 'Secrets file', status: 'ok', detail: `${file} (mode ${mode.toString(8)})` }
      : { id: 'secrets', title: 'Secrets file', status: 'warn', detail: `${file} is readable by other users (mode ${mode.toString(8)})`, hint: `chmod 600 ${file}` };
  } catch (e) {
    return { id: 'secrets', title: 'Secrets file', status: 'warn', detail: `could not stat ${file}: ${(e as Error).message}` };
  }
}

function checkGit(ws: string): DoctorCheck {
  const branch = GIT_HEAD(ws);
  if (!branch) return { id: 'git', title: 'Git', status: 'skip', detail: 'not a git repository (checkpoints work regardless)' };
  return { id: 'git', title: 'Git', status: 'ok', detail: `branch ${branch}` };
}

async function checkProvider(cfg: ConfigManager, offline: boolean): Promise<DoctorCheck[]> {
  const c = cfg.get();
  const id = c.activeProvider;
  const pc = c.providers[id];
  if (!pc) {
    return [{ id: 'provider', title: 'Provider', status: 'fail', detail: `active provider "${id}" is not configured`, hint: `Add one with /provider add or set activeProvider (known: ${Object.keys(c.providers).join(', ')})` }];
  }
  const checks: DoctorCheck[] = [];
  const key = resolveApiKey(id, pc);
  const keyCheck: DoctorCheck = pc.local || key.key
    ? { id: 'provider-key', title: 'Credentials', status: 'ok', detail: pc.local ? `${id} is local (no key required)` : `key for ${id} found in ${key.source === 'env' ? 'the environment' : 'the secrets file'}` }
    : { id: 'provider-key', title: 'Credentials', status: 'warn', detail: `no API key found for ${id}`, hint: `Run /provider key ${id} or set ${pc.apiKeyEnv ?? `TAMAS_${id.toUpperCase()}_API_KEY`}` };
  checks.push(keyCheck);

  if (offline) {
    checks.push({ id: 'provider', title: 'Connectivity', status: 'skip', detail: `${id} (${pc.baseUrl ?? 'default URL'}) — network check skipped (--offline)` });
    return checks;
  }
  try {
    const provider = createProvider(id, c);
    const r = await provider.check(AbortSignal.timeout(6000));
    if (r.ok) {
      const models = r.models ?? [];
      const model = c.activeModel || pc.defaultModel || '';
      const installed = !model || !models.length || models.includes(model) || models.includes(`${model}:latest`);
      checks.push({ id: 'provider', title: 'Connectivity', status: 'ok', detail: `${id} reachable (${models.length} models)` });
      checks.push(installed
        ? { id: 'model', title: 'Model', status: model ? 'ok' : 'warn', detail: model ? `${model} available` : 'no model selected', hint: model ? undefined : 'Use /models and /model <name>, or start with --model.' }
        : { id: 'model', title: 'Model', status: 'warn', detail: `${model} is not in the model list reported by ${id}`, hint: pc.type === 'ollama' ? `ollama pull ${model}` : 'Check the model name with /models.' });
    } else {
      checks.push({ id: 'provider', title: 'Connectivity', status: 'warn', detail: `${id} not reachable: ${r.error}`, hint: pc.local ? 'Start the local server (e.g. `ollama serve`), or switch provider with /provider <id>.' : 'Check the network, base URL and key.' });
    }
  } catch (e) {
    checks.push({ id: 'provider', title: 'Connectivity', status: 'warn', detail: `${id} could not be tested: ${(e as Error).message}` });
  }
  return checks;
}

/** Run all diagnostics. Never throws for expected problems; returns one entry per check. */
export async function runDoctor(cfg: ConfigManager, o: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push(major >= 22
    ? { id: 'runtime', title: 'Runtime', status: 'ok', detail: `Node.js ${process.version} on ${platform()} ${release()} (${arch()})` }
    : { id: 'runtime', title: 'Runtime', status: 'fail', detail: `Node.js ${process.version} is too old`, hint: 'TAMAS requires Node.js 22 or newer.' });

  const c = cfg.get();
  checks.push({ id: 'config', title: 'Configuration', status: 'ok', detail: `${globalConfigFile()}${cfg.globalExists ? '' : ' (defaults; no global config yet)'}` });
  checks.push({ id: 'active', title: 'Active selection', status: 'ok', detail: `provider ${c.activeProvider} · model ${c.activeModel || '(none)'} · agent ${c.activeAgent} · permissions ${c.permissions.mode}` });
  checks.push(checkWorkspace(o.workspace));
  checks.push(checkSecretsFile());

  try {
    checks.push(...await checkProvider(cfg, !!o.offline));
  } catch (e) {
    checks.push({ id: 'provider', title: 'Provider', status: 'warn', detail: `could not be checked: ${(e as Error).message}` });
  }

  const search = new SearchService(() => c);
  checks.push(search.configured()
    ? { id: 'search', title: 'Web search', status: 'ok', detail: search.describe() }
    : { id: 'search', title: 'Web search', status: 'warn', detail: search.describe(), hint: 'Set search.provider (tavily/brave/searxng/duckduckgo) to let agents search. web_fetch already works.' });

  const servers = Object.entries(c.mcp.servers);
  checks.push(servers.length
    ? { id: 'mcp', title: 'MCP', status: 'ok', detail: `${servers.length} server(s) configured: ${servers.map(([n, s]) => `${n}${s.disabled ? ' (disabled)' : ''}`).join(', ')}`, hint: 'Connection state is shown by /mcp inside a session.' }
    : { id: 'mcp', title: 'MCP', status: 'skip', detail: 'no MCP servers configured' });

  const ct = customTools(c);
  const customProblems = ct.errors.length;
  checks.push(c.tools.custom && Object.keys(c.tools.custom).length
    ? { id: 'custom-tools', title: 'Custom tools', status: customProblems ? 'warn' : 'ok', detail: `${ct.tools.length} usable, ${customProblems} problem(s)${customProblems ? `: ${ct.errors.join('; ')}` : ''}` }
    : { id: 'custom-tools', title: 'Custom tools', status: 'skip', detail: 'none defined (add tools.custom in config)' });

  checks.push(checkGit(o.workspace));
  return checks;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const width = Math.max(...checks.map((c) => c.title.length)) + 2;
  const lines: string[] = ['', `  ${chalk.bold('TAMAS doctor')} ${chalk.dim(`v${VERSION}`)}`, ''];
  for (const c of checks) {
    const icon = c.status === 'ok' ? chalk.hex(GREEN)('✓') : c.status === 'warn' ? chalk.hex(YELLOW)('!') : c.status === 'fail' ? chalk.red('✗') : chalk.dim('–');
    lines.push(`  ${icon} ${chalk.bold(c.title.padEnd(width))}${c.detail}`);
    if (c.hint) lines.push(`    ${' '.repeat(width)}${chalk.dim(c.hint)}`);
  }
  const n = (s: CheckStatus): number => checks.filter((c) => c.status === s).length;
  lines.push('');
  lines.push(`  ${chalk.dim(`${n('ok')} ok · ${n('warn')} warning(s) · ${n('fail')} failure(s) · ${n('skip')} skipped`)}`);
  const fails = checks.filter((c) => c.status === 'fail');
  if (fails.length) lines.push(`  ${chalk.red('Fix the failures above before using TAMAS.')}`);
  lines.push('');
  return lines.join('\n');
}
