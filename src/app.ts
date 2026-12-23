import { existsSync, readFileSync } from 'node:fs';
import chalk from 'chalk';
import { TamasCore, type CoreOverrides, type TurnStats } from './core/core.js';
import { historyFile, logFile } from './config/paths.js';
import type { Config } from './config/schema.js';
import { getAgent } from './agents/definitions.js';
import { COMMANDS, findCommand, makeCompleter, parseInput, suggestCommands } from './commands/parser.js';
import { runSetupWizard } from './commands/setup.js';
import { handlers } from './commands/handlers.js';
import { LineReader, makeApprovalPrompt } from './ui/input.js';
import { TerminalUi } from './ui/terminal.js';
import type { CommandMenuItem } from './ui/command-menu.js';
import { renderMarkdown } from './ui/markdown.js';
import { RETRIEVED_BLOCK } from './context/session.js';
import { CapturingUi, JsonStreamUi } from './ui/json.js';
import { printLogo } from './ui/logo.js';
import { GREEN, YELLOW, t } from './ui/theme.js';
import { atomicWriteFileSync } from './util/fsutil.js';
import { costOf, formatCost, formatTokens } from './context/usage.js';
import { errMsg, TamasError } from './util/errors.js';
import { logger, type LogLevel } from './util/logger.js';
import { VERSION } from './version.js';

export interface AppOptions extends CoreOverrides {
  workspace: string;
  continueLast?: boolean;
  resume?: string;
  noAnimation?: boolean;
  debug?: boolean;
  skipSetup?: boolean;
  oneShot?: boolean;
  /** text (default) prints for humans; json/stream-json are stable machine formats for scripts and CI. */
  outputFormat?: 'text' | 'json' | 'stream-json';
}

/** TIER 1 — the terminal interface. All product logic lives in TamasCore. */
export class App extends TamasCore {
  public reader!: LineReader;
  public opts: AppOptions;
  public override ui: TerminalUi | CapturingUi | JsonStreamUi;
  private exiting = false;
  private lastSigint = 0;
  private shutDown = false;

  constructor(opts: AppOptions) {
    const ui = new TerminalUi();
    super({
      workspace: opts.workspace,
      ui,
      overrides: {
        provider: opts.provider, model: opts.model, agent: opts.agent, permissionMode: opts.permissionMode,
        maxSteps: opts.maxSteps, allowedTools: opts.allowedTools, disallowedTools: opts.disallowedTools,
      },
      continueLast: opts.continueLast,
      resume: opts.resume,
      hooks: {
        confirmTrust: (info) => this.confirmTrust(info),
        askUser: (q) => this.askUser(q),
      },
    });
    this.opts = opts;
    this.ui = ui;
    this.reader = new LineReader({
      completer: makeCompleter(() => this.skills?.list().map((s) => s.name) ?? []),
      history: this.loadInputHistory(),
      suggest: () => this.commandMenuItems(),
      historyView: () => this.historyLines(),
      busy: () => this.running,
    });
  }

  /** Persistent conversation rendered as terminal lines for the Ctrl+O pager (source of truth: the session). */
  private historyLines(): string[] {
    const lines: string[] = [];
    const push = (s: string): void => { lines.push(...s.split('\n')); };
    push(chalk.bold(`Session ${this.session.id}`) + chalk.dim(` · ${this.session.title}`));
    push('');
    for (const m of this.session.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') {
        const text = m.content.replace(RETRIEVED_BLOCK, '').trim();
        if (!text) continue;
        push(text.startsWith('[Summary of earlier') ? chalk.hex(GREEN).bold('Summary') : chalk.hex(GREEN).bold('You'));
        push(renderMarkdown(text));
        push('');
      } else if (m.role === 'assistant') {
        if (m.content.trim()) { push(chalk.hex(YELLOW).bold('TAMAS')); push(renderMarkdown(m.content.trim())); }
        for (const c of m.toolCalls ?? []) push(chalk.dim(`  ⚙ ${c.name} ${JSON.stringify(c.args).slice(0, 140)}`));
        push('');
      } else if (m.role === 'tool') {
        const body = m.content.split('\n');
        push(chalk.dim(`  ↳ ${m.name ?? 'tool'}${m.isError ? ' (error)' : ''}`));
        for (const l of body.slice(0, 12)) push(chalk.dim('    ' + l.slice(0, 160)));
        if (body.length > 12) push(chalk.dim(`    … ${body.length - 12} more lines`));
        push('');
      }
    }
    // The pager keeps a bounded number of rendered lines; the session itself is untouched.
    const MAX = 5000;
    if (lines.length > MAX) return [chalk.dim(`… ${lines.length - MAX} earlier lines omitted; the full session is on disk (use /export)`), ...lines.slice(-MAX)];
    return lines;
  }

  /** Everything the slash menu can offer: the command registry plus loaded skills. */
  private commandMenuItems(): CommandMenuItem[] {
    return [
      ...COMMANDS.map((c) => ({ name: c.name, description: c.description, usage: c.usage, group: c.group })),
      ...(this.skills?.list().map((s) => ({ name: s.name, description: s.description, group: 'Skills' })) ?? []),
    ];
  }

  override get config(): Config { return this.cfg.get(); }
  /** True when stdout is reserved for a machine-readable result. */
  get machine(): boolean { return (this.opts.outputFormat ?? 'text') !== 'text'; }
  print(s = ''): void { (this.machine ? process.stderr : process.stdout).write(s + '\n'); }

  private emitJson(ev: unknown): void { process.stdout.write(JSON.stringify(ev) + '\n'); }

  private loadInputHistory(): string[] {
    try { return existsSync(historyFile()) ? (JSON.parse(readFileSync(historyFile(), 'utf8')) as string[]) : []; } catch { return []; }
  }

  override async init(): Promise<void> {
    this.ui = this.opts.outputFormat === 'stream-json' ? new JsonStreamUi((ev) => this.emitJson(ev))
      : this.opts.outputFormat === 'json' ? new CapturingUi() : new TerminalUi();
    logger.configure({ level: (process.env.TAMAS_LOG_LEVEL as LogLevel) ?? (this.opts.debug ? 'debug' : 'info'), file: logFile(), echo: false });
    await this.reader.init(!!this.opts.oneShot);
    await super.init();
    if (this.reader.canAsk) this.setApprovalPrompt(makeApprovalPrompt(this.reader, () => this.ui.idle()));
  }

  /** Terminal approval of an untrusted project configuration. */
  private async confirmTrust(info: { keys: string[]; file: string }): Promise<boolean> {
    if (!this.reader.interactive) return false;
    this.print(`\n  ${chalk.hex(YELLOW)('!')} This project's ${chalk.bold('.tamas/config.json')} defines ${chalk.bold(info.keys.join(', '))}.`);
    this.print(chalk.dim('    These settings can start programs (MCP), redirect model traffic, use custom tools, or relax permissions.'));
    const a = (await this.reader.ask(`  Trust this project's configuration? [y/N] `))?.trim().toLowerCase();
    const yes = a === 'y' || a === 'yes';
    if (yes) this.print(`  ${chalk.hex(GREEN)('✓')} Trusted.`);
    return yes;
  }

  private async askUser(question: string): Promise<string> {
    if (!this.reader.canAsk) return '';
    this.ui.idle();
    return (await this.reader.ask(`\n  ${chalk.hex(YELLOW)('?')} ${question}\n  ${chalk.hex(YELLOW)('›')} `)) ?? '';
  }

  protected override emitLine(line: string): void { this.print(`  ${line}`); }

  /** One dim line after each turn with this turn's token/cost deltas. */
  protected override emitTurn(stats: TurnStats): void {
    if (this.machine || !this.config.ui.showUsage) return;
    const dIn = stats.afterTokens.inputTokens - stats.beforeTokens.inputTokens;
    const dOut = stats.afterTokens.outputTokens - stats.beforeTokens.outputTokens;
    if (!dIn && !dOut && stats.afterTokens.requests === stats.beforeTokens.requests) return;
    const parts = dIn || dOut
      ? [`${formatTokens(dIn)} in`, `${formatTokens(dOut)} out`]
      : ['token counts not reported by the provider'];
    parts.push(`~${formatTokens(stats.contextTokens)} ctx`);
    if ((dIn || dOut) && Object.keys(this.config.pricing).length) parts.push(formatCost(stats.cost.usd - stats.costBefore));
    this.print(`  ${chalk.dim('⤷ ' + parts.join(' · '))}`);
  }

  override printError(e: unknown): void {
    this.ui.idle();
    const msg = errMsg(e);
    this.lastError = e instanceof TamasError && e.hint ? `${msg} (${e.hint})` : msg;
    this.print(`\n  ${chalk.red('✗')} ${msg}`);
    if (e instanceof TamasError && e.hint) this.print(chalk.dim(`    ${e.hint}`));
    logger.error('error', { error: msg, stack: e instanceof Error ? e.stack : undefined });
  }

  // ---------- terminal entry points ----------

  async runInteractive(): Promise<void> {
    try {
      await this.init();
      const animate = !!process.stdout.isTTY && this.config.ui.animation && !this.opts.noAnimation && !process.env.CI && !process.env.NO_COLOR;
      await printLogo(process.stdout, VERSION, animate);
      if (!this.cfg.globalExists && !this.opts.skipSetup && this.reader.interactive && !this.opts.model) {
        this.print(`\n  ${t.dim('First run detected.')}`);
        await runSetupWizard(this.cfg, this.reader);
      }
      await this.prepare();
      this.print();
      await this.checkProvider();
      this.print(`  ${chalk.dim('agent')} ${getAgent(this.agentName)!.label}  ${chalk.dim('·  permissions')} ${this.config.permissions.mode}  ${chalk.dim('·  workspace')} ${this.workspace}`);
      if (this.session.messages.length) this.print(`  ${chalk.dim(`resumed session ${this.session.id} (${this.session.messages.length} messages)`)}`);
      this.print(`  ${chalk.dim('Type a request, or /help for commands. Tab completes, Ctrl+O history, Ctrl+C interrupts.')}\n`);
      this.setupSignals();
      await this.repl();
    } finally {
      // Always restore the terminal, even when startup or a turn throws.
      await this.shutdown();
    }
  }

  /** One-shot mode: run a single prompt and exit. Returns process exit code. */
  async runOnce(prompt: string): Promise<number> {
    try {
      this.opts.oneShot = true;
      const t0 = Date.now();
      await this.init();
      await this.prepare();
      this.setupSignals();
      const reachable = await this.checkProvider(false);
      if (!reachable) this.lastError ??= 'The selected provider is not reachable.';
      const before = this.session.messages.length;
      const okRun = reachable ? await this.runAgent(prompt) : false;
      const added = this.session.messages.length > before;
      const code = !reachable ? 2 : added && okRun ? 0 : 1;
      if (this.machine) this.emitJson(this.resultPayload(code === 0, code, Date.now() - t0));
      else this.print();
      return code;
    } finally {
      await this.shutdown();
    }
  }

  private resultPayload(ok: boolean, exitCode: number, durationMs: number): Record<string, unknown> {
    const { provider, model } = this.engine.active;
    const totals = this.engine.usage.totals();
    const snap = this.engine.usage.snapshot();
    const pricing = this.config.pricing;
    const cost = costOf(snap.byModel, pricing);
    const cap = this.ui instanceof CapturingUi ? this.ui : undefined;
    return {
      type: 'result',
      ok,
      exitCode,
      text: this.lastResult?.finalText ?? (cap?.textOut ?? ''),
      sessionId: this.session.id,
      provider,
      model,
      agent: this.agentName,
      workspace: this.workspace,
      steps: this.lastResult?.steps ?? 0,
      stopped: this.lastResult?.stopped ?? (ok ? 'done' : 'error'),
      toolCalls: this.lastResult?.toolCalls ?? 0,
      ...(cap ? { tools: cap.tools } : {}),
      usage: {
        requests: totals.requests,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        tokensReported: snap.tokensReported,
        ...(Object.keys(pricing).length ? { costUsd: Number(cost.usd.toFixed(6)) } : {}),
        ...(cost.unpriced.length ? { unpricedModels: cost.unpriced } : {}),
      },
      durationMs,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private setupSignals(): void {
    const onSigint = (): void => {
      if (this.running) { this.abort(); this.ui.idle(); this.reader.cancelPending(); return; }
      const now = Date.now();
      if (now - this.lastSigint < 1500) { void this.shutdown().then(() => process.exit(130)); return; }
      this.lastSigint = now;
      this.print(chalk.dim('\n  (Press Ctrl+C again or type /exit to quit)'));
    };
    if (this.reader.interactive) this.reader.onSigint(onSigint);
    else process.on('SIGINT', onSigint);
  }

  promptString(): string {
    const ag = this.agentName === 'general' ? '' : chalk.dim(`[${this.agentName}] `);
    return `${ag}${chalk.hex(GREEN).bold('tamas')} ${chalk.hex(YELLOW)('›')} `;
  }

  private async readInput(): Promise<string | undefined> {
    let line = await this.reader.ask(this.promptString(), { menu: true });
    if (line === undefined) return undefined;
    while (line.endsWith('\\')) {
      const next = await this.reader.ask(chalk.dim('  … '));
      if (next === undefined) break;
      line = line.slice(0, -1) + '\n' + next;
    }
    return line;
  }

  private async repl(): Promise<void> {
    while (!this.exiting) {
      const line = await this.readInput();
      if (line === undefined) break;
      try { await this.handleLine(line); }
      catch (e) { this.printError(e); }
    }
  }

  async handleLine(line: string): Promise<void> {
    const p = parseInput(line);
    if (p.kind === 'empty') return;
    if (p.kind === 'message') { await this.runAgent(p.text); this.print(); return; }
    if (p.name === '' || p.name === '?') { await handlers.help(this, [], ''); return; }
    const spec = findCommand(p.name);
    if (spec) { await handlers[spec.name]!(this, p.args, p.rest); return; }
    const skill = this.skills.get(p.name);
    if (skill) { await handlers.skills(this, ['run', skill.name, ...p.args], `run ${skill.name} ${p.rest}`); return; }
    const sugg = suggestCommands(p.name, [...COMMANDS.map((c) => c.name), ...this.skills.list().map((s) => s.name)]);
    this.print(`  ${chalk.red('Unknown command')} /${p.name}${sugg.length ? chalk.dim(`  — did you mean ${sugg.map((s) => '/' + s).join(', ')}?`) : ''}  ${chalk.dim('(see /help)')}`);
  }

  /** Keep the /session list fresh after programmatic switches. */
  requestExit(): void { this.exiting = true; }

  async shutdown(): Promise<void> {
    if (this.shutDown) return;
    this.shutDown = true;
    this.exiting = true;
    this.persist();
    // Only an interactive reader owns a history; writing [] from a piped/one-shot
    // run would erase the user's saved prompts.
    if (this.reader.interactive) {
      try { atomicWriteFileSync(historyFile(), JSON.stringify(this.reader.history.slice(0, 300))); } catch { /* ignore */ }
    }
    try { await this.close(); } finally { this.reader.close(); }
  }
}
