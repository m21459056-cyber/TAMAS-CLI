import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import type { App } from '../app.js';
import { AGENTS, getAgent } from '../agents/definitions.js';
import { COMMANDS, findCommand } from './parser.js';
import { configCommand } from './config-cmd.js';
import { runSetupWizard } from './setup.js';
import { resolveApiKey, secrets, maskKey } from '../config/secrets.js';
import { PROVIDER_TYPES, PERMISSION_MODES, type PermissionMode } from '../config/schema.js';
import { projectDirName } from '../config/paths.js';
import { initProject } from './init.js';
import { estimateMessages } from '../context/tokens.js';
import { costOf, formatCost, formatTokens } from '../context/usage.js';
import { RETRIEVED_BLOCK } from '../context/session.js';
import { PRESETS, findPreset, presetConfig } from '../providers/presets.js';
import { formatDoctor, runDoctor } from './doctor.js';
import { resolvePath } from '../security/paths.js';
import { atomicWriteFileSync } from '../util/fsutil.js';
import { GREEN, YELLOW, t } from '../ui/theme.js';
import { renderMarkdown } from '../ui/markdown.js';
import { errMsg } from '../util/errors.js';

export type Handler = (app: App, args: string[], rest: string) => Promise<void>;

const ok = (s: string): string => `${chalk.hex(GREEN)('✓')} ${s}`;
const warn = (s: string): string => `${chalk.hex(YELLOW)('!')} ${s}`;
const bad = (s: string): string => `${chalk.red('✗')} ${s}`;
const pad = (s: string, n: number): string => s + ' '.repeat(Math.max(1, n - s.length));
function kv(app: App, rows: Array<[string, string]>): void {
  const w = Math.max(...rows.map((r) => r[0].length)) + 2;
  for (const [k, v] of rows) app.print(`  ${chalk.dim(pad(k, w))}${v}`);
}
const flagSave = (args: string[]): { args: string[]; save: boolean } => ({ args: args.filter((a) => a !== '--save'), save: args.includes('--save') });

export const handlers: Record<string, Handler> = {
  async help(app, args) {
    if (args[0]) {
      const c = findCommand(args[0].replace(/^\//, ''));
      if (!c) { app.print(`  ${bad('No such command: ' + args[0])}`); return; }
      app.print(`\n  ${chalk.bold(c.usage)}\n  ${c.description}${c.aliases ? chalk.dim(`\n  aliases: ${c.aliases.map((a) => '/' + a).join(', ')}`) : ''}\n`);
      return;
    }
    app.print();
    for (const g of ['Core', 'Models', 'Agents', 'Workflow', 'Project', 'Safety', 'Session'] as const) {
      app.print(`  ${t.brand(g)}`);
      for (const c of COMMANDS.filter((x) => x.group === g)) app.print(`    ${chalk.hex(YELLOW)(pad('/' + c.name, 14))}${c.description}`);
    }
    const sk = app.skills.list();
    if (sk.length) app.print(`\n  ${t.brand('Skills')} ${chalk.dim('(invoke with /<name> [task])')}\n    ${sk.map((s) => chalk.hex(YELLOW)('/' + s.name)).join('  ')}`);
    app.print(`\n  ${chalk.dim('Anything else is sent to the active agent. Mention files with @path. End a line with \\ to continue it.')}\n`);
  },

  async status(app) {
    const { provider, model } = app.engine.active;
    const c = app.config;
    const check = await app.providers.get(provider).check(AbortSignal.timeout(4000)).catch((e) => ({ ok: false, error: errMsg(e) }));
    const pc = c.providers[provider];
    const mcp = app.mcp.getStatus();
    const tokens = estimateMessages(app.session.messages);
    app.print();
    kv(app, [
      ['Provider', `${provider} ${chalk.dim(`(${pc?.type}, ${pc?.baseUrl ?? 'default url'})`)} ${check.ok ? chalk.hex(GREEN)('● connected') : chalk.red('● unreachable')}`],
      ['Model', model || chalk.hex(YELLOW)('(none — use /model)')],
      ['Agent', `${getAgent(app.agentName)?.label} ${chalk.dim(`(${app.agentName})`)}`],
      ['Permissions', `${c.permissions.mode}${app.permissions.listGrants().length ? chalk.dim(`  (+${app.permissions.listGrants().length} session grants)`) : ''}`],
      ['Context', `~${tokens} / ${c.context.maxTokens} tokens  ${chalk.dim(`(${app.session.messages.length} messages)`)}`],
      ['Tokens', (() => { const u = app.engine.usage.totals(); return u.requests ? `${formatTokens(u.inputTokens)} in · ${formatTokens(u.outputTokens)} out ${chalk.dim(`(${u.requests} requests)`)}` : chalk.dim('none yet'); })()],
      ['Session', `${app.session.id} ${chalk.dim(app.session.title)}`],
      ['Web search', app.search.describe()],
      ['MCP', mcp.length ? mcp.map((m) => `${m.name}:${m.state}(${m.tools.length})`).join(', ') : chalk.dim('no servers configured')],
      ['Skills', String(app.skills.list().length)],
      ['Workspace', app.workspace],
    ]);
    if (!check.ok && 'error' in check && check.error) app.print(`  ${chalk.red(check.error)}`);
    app.print();
  },

  async config(app, args) {
    if (args[0] === 'setup') {
      await runSetupWizard(app.cfg, app.reader);
      app.syncFromConfig(true);
      await app.checkProvider();
      return;
    }
    const out = configCommand(app.cfg, args);
    if (args[0] === 'set' || args[0] === 'unset' || args[0] === 'reset') app.syncFromConfig(/^(active|providers)/.test(args[1] ?? ''));
    app.print(out.split('\n').map((l) => '  ' + l).join('\n'));
  },

  async exit(app) { app.print(chalk.dim('  Session saved. Goodbye.')); app.requestExit(); },

  async models(app) {
    try {
      const list = await app.engine.currentProvider().listModels(AbortSignal.timeout(10000));
      app.lastModels = list;
      if (!list.length) { app.print(`  ${warn('No models reported by ' + app.engine.active.provider)}`); return; }
      app.print();
      list.forEach((m, i) => app.print(`  ${chalk.dim(pad(String(i + 1) + '.', 5))}${m === app.engine.active.model ? chalk.hex(GREEN).bold(m + '  ← current') : m}`));
      app.print(chalk.dim('\n  Switch with /model <name|number>\n'));
    } catch (e) { app.print(`  ${bad(errMsg(e))}`); }
  },

  async model(app, rawArgs) {
    const { args, save } = flagSave(rawArgs);
    const { provider } = app.engine.active;
    if (!args[0]) { app.print(`  ${chalk.dim('provider')} ${provider}  ${chalk.dim('model')} ${chalk.bold(app.engine.active.model || '(none)')}`); return; }
    let name = args.join(' ');
    if (/^\d+$/.test(name) && app.lastModels[Number(name) - 1]) name = app.lastModels[Number(name) - 1]!;
    const pc = app.config.providers[provider];
    if (pc?.type === 'ollama') {
      const r = await app.providers.get(provider).check(AbortSignal.timeout(5000));
      if (!r.ok) { app.print(`  ${bad(r.error ?? 'Ollama unreachable')}`); return; }
      if (r.models?.length && !r.models.some((m) => m === name || m === `${name}:latest`)) {
        app.print(`  ${bad(`"${name}" is not installed.`)} Run ${chalk.bold('ollama pull ' + name)} or choose one of: ${r.models.slice(0, 8).join(', ')}`);
        return;
      }
    }
    app.engine.active.model = name;
    if (save) { app.cfg.setGlobal('activeModel', name); app.cfg.setGlobal(`providers.${provider}.defaultModel`, name); }
    app.print(`  ${ok(`Model → ${chalk.bold(name)}${save ? ' (saved as default)' : ''}`)}`);
  },

  async provider(app, args) {
    const [sub, a, b, c] = args;
    const cfg = app.config;
    if (!sub) {
      app.print();
      for (const [id, p] of Object.entries(cfg.providers)) {
        const key = p.local ? chalk.dim('no key needed') : resolveApiKey(id, p).key ? chalk.hex(GREEN)('key set') : chalk.hex(YELLOW)('no key');
        const cur = id === app.engine.active.provider;
        app.print(`  ${cur ? chalk.hex(GREEN)('●') : ' '} ${chalk.bold(pad(id, 12))}${chalk.dim(pad(p.type, 19))}${pad(p.baseUrl ?? '', 44)}${key}`);
      }
      app.print(chalk.dim('\n  Switch: /provider <id>   Add: /provider add <id> <type> [url]   Key: /provider key <id>   Test: /provider test [id]\n'));
      return;
    }
    if (sub === 'presets') {
      app.print();
      for (const p of PRESETS) {
        const configured = !!cfg.providers[p.id];
        const right = p.local ? chalk.dim('local, no key') : chalk.dim(p.apiKeyEnv ?? 'key required');
        app.print(`  ${configured ? chalk.hex(GREEN)('●') : ' '} ${chalk.bold(pad(p.id, 12))}${chalk.dim(pad(p.type, 19))}${pad(p.baseUrl, 48)}${right}${p.defaultModel ? chalk.dim(`  ${p.defaultModel}`) : ''}`);
      }
      app.print(chalk.dim('\n  Add one: /provider add <preset>   Switch: /provider <id>   Key: /provider key <id>\n'));
      return;
    }
    if (sub === 'add') {
      if (!a) { app.print(`  Usage: /provider add <preset> | /provider add <id> <${PROVIDER_TYPES.join('|')}> [baseUrl]   (see /provider presets)`); return; }
      const preset = b ? undefined : findPreset(a);
      if (preset) {
        if (cfg.providers[preset.id]) { app.print(`  ${warn(`Provider ${preset.id} is already configured`)}  ${chalk.dim(`Switch with /provider ${preset.id}`)}`); return; }
        app.cfg.setGlobal(`providers.${preset.id}`, presetConfig(preset));
        app.syncFromConfig(false);
        app.print(`  ${ok(`Added ${preset.id} (${preset.label}) · ${preset.baseUrl}`)}${preset.local ? chalk.dim('  local, no key needed') : chalk.dim(`\n    Set a key with /provider key ${preset.id}${preset.apiKeyEnv ? ` or export ${preset.apiKeyEnv}` : ''}, then /provider ${preset.id}`)}`);
        return;
      }
      if (!b) { app.print(`  ${bad(`Unknown preset "${a}"`)} ${chalk.dim('see /provider presets')}`); return; }
      if (!/^[A-Za-z0-9_-]+$/.test(a)) { app.print(`  ${bad('Provider id may only contain letters, digits, - and _')}`); return; }
      if (!(PROVIDER_TYPES as readonly string[]).includes(b)) { app.print(`  ${bad('Type must be one of: ' + PROVIDER_TYPES.join(', '))}`); return; }
      app.cfg.setGlobal(`providers.${a}`, { type: b, ...(c ? { baseUrl: c } : {}) });
      app.syncFromConfig(false);
      app.print(`  ${ok(`Added provider ${a}. Set its key with /provider key ${a}, then /provider ${a}`)}`);
      return;
    }
    if (sub === 'key') {
      if (!a || !cfg.providers[a]) { app.print(`  Usage: /provider key <id>   (known: ${Object.keys(cfg.providers).join(', ')})`); return; }
      if (!app.reader.interactive) { app.print(`  ${bad('Hidden key entry needs an interactive terminal. Use the ' + (cfg.providers[a]!.apiKeyEnv ?? 'provider API key') + ' environment variable.')}`); return; }
      const key = (await app.reader.ask(`  API key for ${a} (hidden, empty to cancel): `, { secret: true }))?.trim();
      if (!key) { app.print(chalk.dim('  Cancelled.')); return; }
      secrets.setProviderKey(a, key);
      app.syncFromConfig(false);
      app.print(`  ${ok(`Key saved for ${a} (${maskKey(key)}), stored in the secrets file with owner-only permissions.`)}`);
      return;
    }
    if (sub === 'remove') {
      if (!a || !cfg.providers[a]) { app.print('  Usage: /provider remove <id>'); return; }
      if (a === app.engine.active.provider) { app.print(`  ${bad('Cannot remove the active provider; switch first.')}`); return; }
      app.cfg.unsetGlobal(`providers.${a}`);
      secrets.removeProviderKey(a);
      app.syncFromConfig(false);
      app.print(`  ${ok(`Removed ${a}`)}`);
      return;
    }
    if (sub === 'test') {
      const id = a ?? app.engine.active.provider;
      if (!cfg.providers[id]) { app.print(`  ${bad('Unknown provider ' + id)}`); return; }
      const r = await app.providers.get(id).check(AbortSignal.timeout(8000));
      app.print(`  ${r.ok ? ok(`${id} reachable, ${r.models?.length ?? 0} models`) : bad(`${id}: ${r.error}`)}`);
      return;
    }
    // switch
    const id = sub;
    if (!cfg.providers[id]) { app.print(`  ${bad('Unknown provider "' + id + '"')} ${chalk.dim('known: ' + Object.keys(cfg.providers).join(', '))}`); return; }
    const pc = cfg.providers[id]!;
    const hasKey = pc.local || !!resolveApiKey(id, pc).key;
    const r = await app.providers.get(id).check(AbortSignal.timeout(8000));
    if (!r.ok) {
      app.print(`  ${bad(`Cannot use ${id}: ${r.error}`)}`);
      if (!hasKey) app.print(chalk.dim(`    No API key found. Run /provider key ${id}.`));
      return;
    }
    let model = pc.defaultModel ?? '';
    if (pc.type === 'ollama' || !model) model = r.models?.includes(model) ? model : r.models?.[0] ?? model;
    app.engine.active = { provider: id, model };
    app.lastModels = r.models ?? [];
    app.print(`  ${ok(`Switched to ${chalk.bold(id)}${model ? ` · ${chalk.bold(model)}` : ''}`)}${model ? '' : chalk.dim('  (pick a model with /models)')}`);
  },

  async agent(app, args) {
    if (!args[0]) { app.print(`  ${chalk.dim('active agent')} ${getAgent(app.agentName)?.label} (${app.agentName})`); return; }
    const a = getAgent(args[0]);
    if (!a) { app.print(`  ${bad('Unknown agent. Available: ' + AGENTS.map((x) => x.name).join(', '))}`); return; }
    app.agentName = a.name;
    app.print(`  ${ok(`Agent → ${chalk.bold(a.label)}`)}`);
  },

  async agents(app) {
    app.print();
    for (const a of AGENTS) app.print(`  ${a.name === app.agentName ? chalk.hex(GREEN)('●') : ' '} ${chalk.bold(pad(a.name, 11))}${a.description}`);
    app.print(chalk.dim('\n  Switch with /agent <name>. The general agent can delegate to the specialists automatically.\n'));
  },

  async plan(app, _a, rest) {
    if (!rest) { app.print('  Usage: /plan <what you want to build or change>'); return; }
    const before = app.session.messages.length;
    const okRun = await app.runAgent(rest, 'planning');
    const last = [...app.session.messages.slice(before)].reverse().find((m) => m.role === 'assistant' && m.content && !m.toolCalls?.length);
    if (okRun && last) { app.session.plan = last.content; app.persist(); app.print(`\n  ${chalk.dim('Plan saved. Run')} ${chalk.hex(YELLOW)('/execute')} ${chalk.dim('to implement it, or refine it by replying.')}`); }
  },

  async execute(app, _a, rest) {
    if (!app.session.plan) { app.print(`  ${bad('No plan yet. Create one with /plan <task>.')}`); return; }
    await app.runAgent(`Carry out the following plan step by step. Verify your work (build/tests) as you go and report the result.\n\n<plan>\n${app.session.plan}\n</plan>${rest ? `\n\nAdditional notes from the user: ${rest}` : ''}`, 'coding');
  },

  async undo(app) {
    const r = await app.history.undo();
    app.print(`  ${r ? ok(r) : warn('Nothing to undo (only changes made by the agent in this run are tracked).')}`);
  },

  async rewind(app, args) {
    if (app.history.empty) { app.print(`  ${warn('No agent changes recorded in this run, nothing to rewind.')}`); return; }
    const arg = args[0];
    if (arg && arg !== 'all' && !/^\d+$/.test(arg)) { app.print('  Usage: /rewind [turns|all]   (default: the last turn with changes)'); return; }
    const turns = arg === 'all' ? Infinity : Math.max(1, Number(arg) || 1);
    const done = await app.history.rewind(turns);
    if (!done.length) { app.print(`  ${warn('Nothing to rewind.')}`); return; }
    app.print(`  ${ok(`Reverted ${done.length} change${done.length === 1 ? '' : 's'} (${turns === Infinity ? 'everything from this run' : `${turns} turn${turns === 1 ? '' : 's'}`})`)}`);
    for (const d of done) app.print(chalk.dim(`    ${d}`));
  },

  async diff(app, args) {
    const stat = args.includes('--stat');
    const only = args.find((a) => !a.startsWith('--'));
    const diffs = await app.history.diff(only);
    if (!diffs.length) { app.print(`  ${warn('No agent file changes recorded in this run yet.')}`); return; }
    app.print();
    if (stat) {
      for (const d of diffs) app.print(`  ${pad(d.rel, 46)}${chalk.green(`+${d.added}`)} ${chalk.red(`-${d.removed}`)}${d.created ? chalk.dim(' (new)') : d.deleted ? chalk.dim(' (deleted)') : ''}`);
    } else {
      for (const d of diffs) {
        app.print(`  ${chalk.bold(d.rel)} ${chalk.dim(`+${d.added} -${d.removed}`)}`);
        if (d.binary) { app.print(chalk.dim('    (binary file)')); continue; }
        for (const line of d.text.split('\n')) {
          const c = line.startsWith('+') ? chalk.green : line.startsWith('-') ? chalk.red : line.startsWith('@@') ? chalk.cyan : chalk.dim;
          app.print('    ' + c(line));
        }
      }
    }
    app.print(chalk.dim('\n  /undo reverts the last change · /rewind reverts whole turns\n'));
  },

  async usage(app, args) {
    const c = app.config;
    const snap = app.engine.usage.snapshot();
    const cost = costOf(snap.byModel, c.pricing);
    const context = estimateMessages(app.session.messages);
    const priced = Object.keys(c.pricing).length > 0;
    if (args.includes('--json')) {
      app.print(JSON.stringify({
        totals: snap.totals, byModel: snap.byModel, tokensReported: snap.tokensReported,
        contextTokens: context, contextWindow: c.context.maxTokens,
        cost: priced ? { usd: Number(cost.usd.toFixed(6)), unpriced: cost.unpriced } : null,
      }, null, 2));
      return;
    }
    app.print();
    const pct = Math.min(100, Math.round((context / c.context.maxTokens) * 100));
    kv(app, [
      ['Requests', String(snap.totals.requests)],
      ['Tokens', `${formatTokens(snap.totals.inputTokens)} in · ${formatTokens(snap.totals.outputTokens)} out · ${formatTokens(snap.totals.inputTokens + snap.totals.outputTokens)} total`],
      ['Context', `~${formatTokens(context)} / ${formatTokens(c.context.maxTokens)} (${pct}%)`],
      ['Cost', priced ? formatCost(cost.usd) : chalk.dim('set pricing in the config to estimate cost')],
      ...(cost.unpriced.length ? [['Unpriced', `${cost.unpriced.join(', ')} ${chalk.dim('(add pricing entries)')}`] as [string, string]] : []),
    ]);
    if (snap.byModel.length > 1) {
      app.print();
      for (const m of snap.byModel) app.print(`  ${chalk.dim(pad(`${m.provider}/${m.model}`, 40))}${formatTokens(m.inputTokens)} in · ${formatTokens(m.outputTokens)} out  ${chalk.dim(`(${m.requests} requests)`)}`);
    }
    if (!snap.tokensReported) app.print(chalk.dim('\n  This provider did not report token counts; requests are exact, tokens are not available.'));
    app.print(chalk.dim('\n  Tokens are always visible; cost is only shown for models with a configured price.\n'));
  },

  async export(app, args) {
    const fmt = args[0] === 'json' ? 'json' : 'md';
    const target = args[1] ?? join(projectDirName, 'exports', `${app.session.id}.${fmt}`);
    let resolved;
    try { resolved = resolvePath(app.workspace, target, app.config.permissions.extraAllowedPaths); }
    catch (e) { app.print(`  ${bad(errMsg(e))}`); return; }
    const content = fmt === 'json'
      ? JSON.stringify({ ...app.session, usage: app.engine.usage.toJSON(), exportedAt: new Date().toISOString() }, null, 2) + '\n'
      : renderTranscript(app);
    atomicWriteFileSync(resolved.abs, content);
    app.print(`  ${ok(`Exported the conversation as ${fmt} to ${chalk.bold(resolved.rel)}`)} ${chalk.dim(`(${content.length} bytes)`)}`);
  },

  async doctor(app, args) {
    const checks = await runDoctor(app.cfg, { workspace: app.workspace, offline: args.includes('--offline') });
    app.print(formatDoctor(checks));
  },

  async compact(app) {
    const ac = new AbortController();
    app.ui.busy('compacting');
    try { app.print(`  ${ok(await app.engine.compact(app.session, ac.signal))}`); app.persist(); }
    catch (e) { app.print(`  ${bad(errMsg(e))}`); }
    finally { app.ui.idle(); }
  },

  async tools(app, args) {
    if (args[0] === 'reload') {
      app.cfg.reload();
      app.registerCustomTools();
      app.print(`  ${ok(`Reloaded configuration and custom tools (${app.tools.all().length} tools total)`)}`);
      return;
    }
    app.print();
    for (const tool of app.tools.all()) app.print(`  ${chalk.hex(YELLOW)(pad(tool.name, 26))}${chalk.dim(pad(tool.kind, 9))}${tool.description.split(/(?<=\.)\s/)[0]!.slice(0, 90)}`);
    app.print(chalk.dim('\n  read/meta run freely; write/exec/network/mcp follow the permission mode; delete always asks.'));
    app.print(chalk.dim('  Custom tools come from tools.custom in the config; reload after editing with /tools reload.\n'));
  },

  async skills(app, args, rest) {
    const [sub = 'list', name] = args;
    if (sub === 'reload') { app.skills.reload(); app.print(`  ${ok(`Loaded ${app.skills.list().length} skills`)}`); return; }
    if (sub === 'list') {
      app.print();
      const all = app.skills.list();
      if (!all.length) app.print(chalk.dim('  No skills found. Create one with /skills new <name>.'));
      for (const s of all) app.print(`  ${chalk.hex(YELLOW)(pad('/' + s.name, 20))}${chalk.dim(pad(s.source, 9))}${s.description.slice(0, 90)}`);
      for (const e of app.skills.errors) app.print(`  ${warn(e)}`);
      app.print(chalk.dim('\n  Run: /<name> [task]   Show: /skills show <name>   Project skills live in .tamas/skills/<name>/SKILL.md\n'));
      return;
    }
    if (sub === 'new') {
      if (!name || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) { app.print('  Usage: /skills new <name>   (letters, digits, - and _)'); return; }
      const dir = join(app.workspace, projectDirName, 'skills', name);
      if (existsSync(dir)) { app.print(`  ${bad('Skill already exists: ' + dir)}`); return; }
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Describe in one line when this skill should be used\n---\n\n# ${name}\n\nWrite the step-by-step instructions the agent should follow when this skill is invoked.\n`);
      app.skills.reload();
      app.print(`  ${ok('Created ' + join(dir, 'SKILL.md'))}  ${chalk.dim('Edit it, then /skills reload')}`);
      return;
    }
    const s = name ? app.skills.get(name) : undefined;
    if (!s) { app.print(`  ${bad(name ? 'Unknown skill ' + name : 'Specify a skill name')}  ${chalk.dim('Available: ' + app.skills.list().map((x) => x.name).join(', '))}`); return; }
    if (sub === 'show') { app.print(`\n  ${t.brand(s.name)} ${chalk.dim(`(${s.source})`)}\n  ${s.description}\n`); app.print(renderMarkdown(s.instructions)); return; }
    if (sub === 'run') {
      const task = rest.replace(/^run\s+\S+\s*/, '').trim() || 'Apply this skill to the current project and conversation context.';
      await app.runAgent(`[Skill invoked: ${s.name}]\nFollow these skill instructions:\n\n${s.instructions}\n\nTask: ${task}`);
      return;
    }
    app.print('  Usage: /skills [list|show <name>|run <name> [task]|new <name>|reload]');
  },

  async mcp(app, args) {
    if (args[0] === 'reload') { app.ui.busy('connecting to MCP servers'); await app.connectMcp(); app.ui.idle(); }
    const st = app.mcp.getStatus();
    app.print();
    if (!st.length) {
      app.print(chalk.dim('  No MCP servers configured. Add some to the global or project config, e.g.:'));
      app.print(chalk.dim('    tamas config set mcp.servers.files \'{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}\''));
      app.print();
      return;
    }
    for (const s of st) {
      app.print(`  ${s.state === 'connected' ? chalk.hex(GREEN)('●') : s.state === 'disabled' ? chalk.dim('○') : chalk.red('●')} ${chalk.bold(s.name)} ${chalk.dim(s.state)}${s.error ? chalk.red('  ' + s.error) : ''}`);
      for (const tn of s.tools) app.print(`      ${chalk.dim(tn)}`);
    }
    app.print();
  },

  async init(app) {
    const created = await initProject(app.workspace);
    app.print(created.length ? created.map((f) => `  ${ok('Created ' + f)}`).join('\n') : `  ${warn('Project already initialised (nothing overwritten).')}`);
    app.print(chalk.dim('  Edit TAMAS.md to give the agents project-specific instructions.'));
  },

  async remember(app, args, rest) {
    const project = args[0] === 'project';
    const note = (project ? rest.replace(/^project\s*/, '') : rest).trim();
    if (!note) { app.print('  Usage: /remember [project] <note>'); return; }
    app.prefs.add(note, project ? 'project' : 'user');
    app.print(`  ${ok('Noted (' + (project ? 'project' : 'user') + ')')}`);
  },
  async memory(app) {
    const all = app.prefs.all();
    app.print();
    if (!all.length) app.print(chalk.dim('  No saved notes. Add one with /remember <note>.'));
    all.forEach((n, i) => app.print(`  ${chalk.dim(String(i + 1) + '.')} ${chalk.dim(`[${n.scope}]`)} ${n.note}`));
    app.print();
  },
  async forget(app, args) {
    const n = Number(args[0]);
    app.print(Number.isInteger(n) && app.prefs.remove(n) ? `  ${ok('Removed note ' + n)}` : '  Usage: /forget <n>  (see /memory)');
  },

  async permissions(app, rawArgs) {
    const { args, save } = flagSave(rawArgs);
    const [sub, ...more] = args;
    const p = app.config.permissions;
    if (!sub) {
      app.print();
      kv(app, [
        ['Mode', chalk.bold(p.mode)],
        ['Trusted commands', p.trustedCommands.length ? p.trustedCommands.join(', ') : chalk.dim('(none)')],
        ['Trusted tools', p.trustedTools.length ? p.trustedTools.join(', ') : chalk.dim('(none)')],
        ['Session grants', app.permissions.listGrants().join(', ') || chalk.dim('(none)')],
        ['Extra protected', p.protectedPatterns.join(', ') || chalk.dim('(defaults only: .env, keys, .git …)')],
      ]);
      app.print(chalk.dim('\n  ask: confirm all writes/commands · restricted: auto-approve project edits + read-only commands · trusted: also your trusted lists'));
      app.print(chalk.dim('  Deleting files and touching protected files always asks. Change: /permissions <mode> [--save]\n'));
      return;
    }
    if ((PERMISSION_MODES as readonly string[]).includes(sub)) {
      app.cfg.override('permissions.mode', sub as PermissionMode);
      if (save) app.cfg.setGlobal('permissions.mode', sub);
      app.print(`  ${ok(`Permission mode → ${chalk.bold(sub)}${save ? ' (saved)' : ' (this session)'}`)}`);
      return;
    }
    const cmd = more.join(' ');
    if (sub === 'trust' || sub === 'untrust') {
      if (!cmd) { app.print(`  Usage: /permissions ${sub} <command prefix>   e.g. npm test`); return; }
      const list = app.cfg.rawGlobal().permissions as { trustedCommands?: string[] } | undefined;
      const cur = list?.trustedCommands ?? [];
      const next = sub === 'trust' ? [...new Set([...cur, cmd])] : cur.filter((c) => c !== cmd);
      app.cfg.setGlobal('permissions.trustedCommands', next);
      app.print(`  ${ok(`${sub === 'trust' ? 'Trusted' : 'Untrusted'}: ${cmd}`)}${sub === 'trust' && p.mode !== 'trusted' ? chalk.dim('  (takes effect in "trusted" mode: /permissions trusted)') : ''}`);
      return;
    }
    if (sub === 'reset') { app.permissions.resetGrants(); app.print(`  ${ok('Session grants cleared')}`); return; }
    app.print(`  Usage: /permissions [${PERMISSION_MODES.join('|')}] | trust <cmd> | untrust <cmd> | reset`);
  },

  async session(app, args, rest) {
    const [sub = 'list', a] = args;
    if (sub === 'list') {
      const list = app.sessions.list(app.workspace, 15);
      app.print();
      if (!list.length) app.print(chalk.dim('  No saved sessions for this workspace yet.'));
      for (const s of list) app.print(`  ${s.id === app.session.id ? chalk.hex(GREEN)('●') : ' '} ${chalk.hex(YELLOW)(s.id)}  ${chalk.dim(s.updated.slice(0, 16).replace('T', ' '))}  ${chalk.dim(pad(String(s.messageCount) + ' msgs', 9))} ${s.title}`);
      app.print(chalk.dim('\n  /session load <id|prefix>   /session new   /session rename <title>   /session delete <id>\n'));
    } else if (sub === 'new') { app.newSession(); app.print(`  ${ok('New session ' + app.session.id)}`); }
    else if (sub === 'load') {
      if (!a) { app.print('  Usage: /session load <id>'); return; }
      app.persist();
      app.adoptSession(app.sessions.load(a));
      app.print(`  ${ok(`Loaded ${app.session.id} — ${app.session.title} (${app.session.messages.length} messages)`)}`);
    } else if (sub === 'rename') {
      const title = rest.replace(/^rename\s*/, '').trim();
      if (!title) { app.print('  Usage: /session rename <title>'); return; }
      app.session.title = title.slice(0, 80); app.persist(); app.print(`  ${ok('Renamed')}`);
    } else if (sub === 'delete') {
      if (!a) { app.print('  Usage: /session delete <id>'); return; }
      await app.sessions.delete(a);
      app.print(`  ${ok('Deleted')}`);
    } else if (sub === 'info') {
      const s = app.session;
      kv(app, [['Id', s.id], ['Title', s.title], ['Created', s.created], ['Updated', s.updated], ['Messages', String(s.messages.length)], ['Model', `${s.provider}/${s.model}`], ['Plan', s.plan ? 'yes' : 'no']]);
    } else app.print('  Usage: /session [list|new|load <id>|rename <title>|delete <id>|info]');
  },

  async history(app, args) {
    const n = Number(args[0]) || 20;
    const users = app.session.messages.filter((m) => m.role === 'user' && !m.content.startsWith('[Summary of earlier'));
    app.print();
    if (!users.length) app.print(chalk.dim('  No prompts in this session yet.'));
    users.slice(-n).forEach((m, i, arr) => app.print(`  ${chalk.dim(pad(String(users.length - arr.length + i + 1) + '.', 5))}${m.content.replace(RETRIEVED_BLOCK, '').replace(/\s+/g, ' ').slice(0, 110)}`));
    app.print();
  },

  async clear(app) {
    process.stdout.write('\u001b[2J\u001b[3J\u001b[H');
    app.session.messages = [];
    app.session.plan = undefined;
    app.permissions.resetGrants();
    app.persist();
    app.print(`  ${t.brand('TAMAS')} ${chalk.dim('· conversation cleared (session ' + app.session.id + ')')}\n`);
  },
};

/** Markdown transcript used by /export. */
function renderTranscript(app: App): string {
  const s = app.session;
  const u = app.engine.usage.totals();
  const lines: string[] = [
    `# ${s.title}`,
    '',
    `- Session: \`${s.id}\``,
    `- Workspace: \`${s.workspace}\``,
    `- Model: \`${s.provider}/${s.model}\``,
    `- Created: ${s.created}`,
    `- Exported: ${new Date().toISOString()}`,
    `- Tokens: ${u.inputTokens} in / ${u.outputTokens} out over ${u.requests} requests`,
    '',
  ];
  for (const m of s.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      const text = m.content.replace(RETRIEVED_BLOCK, '').trim();
      lines.push(text.startsWith('[Summary of earlier') ? '## Summary' : '## You', '', text, '');
    } else if (m.role === 'assistant') {
      if (m.content.trim()) lines.push('## TAMAS', '', m.content.trim(), '');
      for (const c of m.toolCalls ?? []) lines.push('```tool', `${c.name} ${JSON.stringify(c.args)}`, '```', '');
    } else if (m.role === 'tool') {
      lines.push(
        `<details><summary>${m.name ?? 'tool'} result${m.isError ? ' (error)' : ''}</summary>`, '',
        '```', m.content.slice(0, 4000), '```', '', '</details>', '',
      );
    }
  }
  return lines.join('\n');
}
