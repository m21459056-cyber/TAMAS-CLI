import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigManager } from '../config/store.js';
import type { Config } from '../config/schema.js';
import { AgentEngine } from '../agents/engine.js';
import { getAgent } from '../agents/definitions.js';
import { SessionStore, repairToolPairs, type SessionData } from '../context/session.js';
import { estimateMessages } from '../context/tokens.js';
import { costOf, type CostBreakdown, type UsageSnapshot } from '../context/usage.js';
import { Preferences } from '../context/preferences.js';
import { ProviderManager } from '../providers/registry.js';
import { PermissionManager, type ApprovalPrompt } from '../security/permissions.js';
import { SkillRegistry } from '../skills/loader.js';
import { McpManager } from '../mcp/manager.js';
import { SearchService } from '../search/service.js';
import { ToolRegistry } from '../tools/registry.js';
import { FileHistory } from '../tools/history.js';
import { customTools } from '../tools/custom.js';
import type { AgentUi } from '../ui/types.js';
import type { RunResult } from '../agents/runner.js';
import { errMsg, isAbort, TamasError } from '../util/errors.js';
import { logger } from '../util/logger.js';
import { VERSION } from '../version.js';

export interface CoreOverrides {
  provider?: string;
  model?: string;
  agent?: string;
  permissionMode?: string;
  maxSteps?: number;
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface TurnStats {
  beforeTokens: { requests: number; inputTokens: number; outputTokens: number };
  afterTokens: { requests: number; inputTokens: number; outputTokens: number };
  contextTokens: number;
  cost: CostBreakdown;
  costBefore: number;
}

export interface CoreHooks {
  /** Ask the user to trust a project's config file (sensitive keys). */
  confirmTrust?(info: { keys: string[]; file: string }): Promise<boolean>;
  /** Ask a clarifying question from the agent (ask_user tool). */
  askUser?(question: string): Promise<string>;
  /** Called after every turn with this turn's token/cost deltas. */
  onTurnEnd?(stats: TurnStats): void;
  /** Called when the session changes (new/load/rename/delete) so interfaces can refresh. */
  onSessionChange?(session: SessionData): void;
}

export interface CoreOptions {
  workspace: string;
  ui: AgentUi;
  /** Interface-specific approval prompt. Omit for headless runs (unsafe actions are denied). */
  approve?: ApprovalPrompt;
  overrides?: CoreOverrides;
  hooks?: CoreHooks;
  /** Resume the latest session for the workspace. */
  continueLast?: boolean;
  /** Resume a specific session id/prefix. */
  resume?: string;
  /** Connect configured MCP servers during prepare (default true). */
  connectMcp?: boolean;
  /** Persist sessions to disk (default true). Flow runs set false to keep their scratch sessions out of history. */
  persistSessions?: boolean;
  /** Skip the startup provider probe when no model is configured (headless/flow runs). */
  skipModelProbe?: boolean;
}

/**
 * The single TAMAS core shared by every interface: terminal, GUI (HTTP API) and Flow.
 * It owns configuration, providers, tools, permissions, sessions, context and the agent engine;
 * interfaces only provide presentation (`AgentUi`) and an approval prompt.
 */
export class TamasCore {
  public cfg!: ConfigManager;
  public providers!: ProviderManager;
  public tools!: ToolRegistry;
  public mcp = new McpManager();
  public skills!: SkillRegistry;
  public prefs!: Preferences;
  public search!: SearchService;
  public history!: FileHistory;
  public permissions!: PermissionManager;
  public engine!: AgentEngine;
  public sessions = new SessionStore();
  public session!: SessionData;
  public ui: AgentUi;
  public agentName = 'general';
  public lastModels: string[] = [];
  public lastResult?: RunResult;
  public lastError?: string;
  public readonly workspace: string;
  public readonly options: CoreOptions;
  /** Set when a run is in progress; interfaces use it for status/abort. */
  public running = false;

  protected abortCtl?: AbortController;
  private customToolNames = new Set<string>();
  private prepared = false;

  constructor(opts: CoreOptions) {
    this.options = opts;
    this.workspace = resolve(opts.workspace);
    this.ui = opts.ui;
  }

  get config(): Config { return this.cfg.get(); }
  get aborted(): boolean { return !!this.abortCtl?.signal.aborted; }
  get usage(): AgentEngine['usage'] { return this.engine.usage; }
  get o(): CoreOverrides { return this.options.overrides ?? {}; }

  /** Load config, providers, tools, skills, preferences, search and the permission layer. */
  async init(): Promise<void> {
    const o = this.o;
    this.cfg = new ConfigManager(this.workspace);
    if (o.provider) this.cfg.override('activeProvider', o.provider);
    if (o.model) this.cfg.override('activeModel', o.model);
    if (o.permissionMode) this.cfg.override('permissions.mode', o.permissionMode);
    this.providers = new ProviderManager(() => this.cfg.get());
    this.tools = new ToolRegistry();
    this.registerCustomTools();
    this.skills = new SkillRegistry(this.workspace);
    this.prefs = new Preferences(this.workspace);
    this.search = new SearchService(() => this.cfg.get());
    this.permissions = new PermissionManager(() => this.cfg.get(), this.options.approve);
  }

  /** Replace the approval prompt at runtime (the GUI sets one per run). */
  setApprovalPrompt(p: ApprovalPrompt | undefined): void { this.permissions.setPrompt(p); }

  /** (Re)register tools defined in `tools.custom`; config errors are surfaced, never fatal. */
  registerCustomTools(): void {
    for (const n of this.customToolNames) this.tools.unregisterWhere((t) => t.name === n);
    this.customToolNames.clear();
    const { tools, errors } = customTools(this.config);
    for (const t of tools) { this.tools.register(t); this.customToolNames.add(t.name); }
    for (const e of errors) this.ui.notice(e, 'warn');
  }

  private async maybeTrustProject(): Promise<void> {
    if (!this.cfg.pendingProjectKeys.length) return;
    const keys = this.cfg.pendingProjectKeys;
    const granted = (await this.options.hooks?.confirmTrust?.({ keys, file: this.cfg.projectFile })) ?? false;
    if (granted) this.cfg.trustWorkspace();
    else this.ui.notice(`Ignoring untrusted project settings (${keys.join(', ')}) in ${this.cfg.projectFile}.`, 'warn');
  }

  async resolveStartupModel(): Promise<string> {
    const cfg = this.config;
    if (cfg.activeModel) return cfg.activeModel;
    const pc = cfg.providers[cfg.activeProvider];
    if (pc?.defaultModel) return pc.defaultModel;
    try {
      const r = await this.providers.get(cfg.activeProvider).check(AbortSignal.timeout(4000));
      if (r.ok && r.models?.length) return r.models[0]!;
    } catch { /* reported by checkProvider */ }
    return '';
  }

  /** Build the engine and session once config/provider are settled. */
  async prepare(): Promise<void> {
    await this.maybeTrustProject();
    const model = this.options.skipModelProbe
      ? (this.config.activeModel || this.config.providers[this.config.activeProvider]?.defaultModel || '')
      : await this.resolveStartupModel();
    const agent = this.o.agent && getAgent(this.o.agent) ? this.o.agent : getAgent(this.config.activeAgent) ? this.config.activeAgent : 'general';
    this.agentName = agent;
    this.history = new FileHistory(`run-${Date.now().toString(36)}`);
    const ask = this.options.hooks?.askUser;
    this.engine = new AgentEngine({
      workspace: this.workspace, getConfig: () => this.cfg.get(), providers: this.providers, tools: this.tools, permissions: this.permissions,
      skills: this.skills, prefs: this.prefs, ui: this.ui,
      services: {
        history: this.history, search: this.search, skills: this.skills, prefs: this.prefs,
        askUser: ask ? (q: string) => ask(q) : undefined,
      },
    }, { provider: this.config.activeProvider, model });
    this.loadOrCreateSession();
    this.engine.maxStepsOverride = this.o.maxSteps;
    this.engine.allowedTools = this.o.allowedTools;
    this.engine.disallowedTools = this.o.disallowedTools;
    this.engine.usage.reset();
    this.engine.usage.merge(this.session.usage);
    this.prepared = true;
    if (this.options.connectMcp !== false) await this.connectMcp();
  }

  get isPrepared(): boolean { return this.prepared; }

  private loadOrCreateSession(): void {
    try {
      if (this.options.resume) { this.session = this.sessions.load(this.options.resume); return; }
      if (this.options.continueLast) { const s = this.sessions.latest(this.workspace); if (s) { this.session = s; return; } }
    } catch (e) { this.ui.notice(errMsg(e), 'warn'); }
    this.session = this.sessions.create({ workspace: this.workspace, provider: this.engine.active.provider, model: this.engine.active.model, agent: this.agentName });
  }

  async connectMcp(): Promise<void> {
    this.tools.unregisterWhere((x) => x.name.startsWith('mcp__'));
    const servers = this.config.mcp.servers;
    if (!Object.keys(servers).length) return;
    await this.mcp.connect(servers, this.workspace);
    for (const tool of this.mcp.getTools()) this.tools.register(tool);
  }

  persist(): void {
    try {
      this.session.usage = this.engine?.usage.toJSON();
      if (this.options.persistSessions === false) return;
      if (this.session.messages.length) this.sessions.save(this.session);
    } catch (e) { logger.warn('session save failed', { error: errMsg(e) }); }
  }

  /** Switch to another stored session. */
  adoptSession(s: SessionData): void {
    this.session = s;
    if (this.engine) {
      this.engine.usage.reset();
      this.engine.usage.merge(s.usage);
      if (s.provider) this.engine.active.provider = s.provider;
      if (s.model) this.engine.active.model = s.model;
    }
    if (s.agent && getAgent(s.agent)) this.agentName = s.agent;
    this.options.hooks?.onSessionChange?.(s);
  }

  /** Re-read config-derived runtime state after configuration changes. */
  syncFromConfig(resetModel = true): void {
    this.providers.invalidate();
    this.registerCustomTools();
    if (resetModel && this.engine) {
      const provider = this.config.activeProvider;
      const changed = this.engine.active.provider !== provider;
      this.engine.active.provider = provider;
      // Never carry one provider's model name to another provider.
      if (this.config.activeModel) this.engine.active.model = this.config.activeModel;
      else if (changed) this.engine.active.model = this.config.providers[provider]?.defaultModel ?? '';
    }
  }

  /** Human-readable provider check. Interfaces override `emitLine` to render it. */
  async checkProvider(verbose = true): Promise<boolean> {
    const { provider, model } = this.engine.active;
    let p;
    try { p = this.providers.get(provider); } catch (e) { this.ui.notice(errMsg(e), 'error'); return false; }
    const r = await p.check(AbortSignal.timeout(6000));
    if (!r.ok) {
      this.emitLine(`✗ ${provider} not reachable: ${r.error}`);
      if (this.config.providers[provider]?.local) this.emitLine('Start the server, or switch with /provider <id> (e.g. a cloud provider).');
      return false;
    }
    this.lastModels = r.models ?? [];
    if (!model) this.emitLine(`! Connected to ${provider}, but no model is selected. ${this.lastModels.length ? 'Use /models and /model <name>.' : 'Use /model <name>.'}`);
    else if (this.config.providers[provider]?.type === 'ollama' && this.lastModels.length && !this.lastModels.some((m) => m === model || m === `${model}:latest`)) {
      this.emitLine(`! Model ${model} is not installed in Ollama. Run: ollama pull ${model}  (installed: ${this.lastModels.slice(0, 6).join(', ') || 'none'})`);
    } else if (verbose) this.emitLine(`✓ ${provider} · ${model}`);
    return true;
  }

  /** Interfaces override this to print diagnostics (terminal); headless cores ignore it. */
  protected emitLine(_line: string): void { /* no-op */ }

  /** Called by runAgent so interfaces can show a per-turn usage footer. */
  protected emitTurn(stats: TurnStats): void { this.options.hooks?.onTurnEnd?.(stats); }

  /** Run one agent turn. Returns false on error or abort; the error is reported through the UI. */
  async runAgent(text: string, agentName = this.agentName, externalSignal?: AbortSignal): Promise<boolean> {
    if (this.running) throw new TamasError('A turn is already running.');
    // Results are per-run: never let a consumer read the previous run's outcome.
    this.lastResult = undefined;
    this.lastError = undefined;
    const beforeTokens = this.engine.usage.totals();
    const costBefore = costOf(this.engine.usage.snapshot().byModel, this.config.pricing).usd;
    this.running = true;
    const ctl = externalSignal ? undefined : (this.abortCtl = new AbortController());
    const signal = externalSignal ?? ctl!.signal;
    try {
      const res = await this.engine.runTurn({ agentName, session: this.session, input: text, signal, onPersist: () => this.persist() });
      this.lastResult = res;
      if (res.stopped === 'aborted') { this.ui.notice('Interrupted.', 'warn'); return false; }
      return true;
    } catch (e) {
      if (isAbort(e) || signal.aborted) { this.ui.notice('Interrupted.', 'warn'); return false; }
      this.lastError = errMsg(e);
      this.printError(e);
      return false;
    } finally {
      this.running = false;
      this.ui.idle();
      this.ui.endText();
      repairToolPairs(this.session.messages);
      this.persist();
      const after = this.engine.usage.totals();
      const cost = costOf(this.engine.usage.snapshot().byModel, this.config.pricing);
      this.emitTurn({ beforeTokens, afterTokens: after, contextTokens: estimateMessages(this.session.messages), cost, costBefore });
    }
  }

  abort(): void { this.abortCtl?.abort(); }

  printError(e: unknown): void {
    const msg = errMsg(e);
    this.lastError = e instanceof TamasError && e.hint ? `${msg} (${e.hint})` : msg;
    this.ui.notice(msg, 'error');
    logger.error('error', { error: msg, stack: e instanceof Error ? e.stack : undefined });
  }

  newSession(): void {
    this.persist();
    this.session = this.sessions.create({ workspace: this.workspace, provider: this.engine.active.provider, model: this.engine.active.model, agent: this.agentName });
    this.engine.usage.reset();
    try { this.sessions.save(this.session); } catch { /* history is best-effort */ }
    this.options.hooks?.onSessionChange?.(this.session);
  }

  /** Compact context on demand (used by /compact and the GUI). */
  async compact(): Promise<string> {
    const ac = new AbortController();
    try {
      const r = await this.engine.compact(this.session, ac.signal);
      this.persist();
      return r;
    } finally { this.ui.idle(); }
  }

  /** Runtime status shared by the CLI, the API and the GUI. */
  status() {
    const active = this.engine?.active ?? { provider: this.config.activeProvider, model: this.config.activeModel };
    const usage = this.engine?.usage.snapshot() ?? { totals: { requests: 0, inputTokens: 0, outputTokens: 0 }, byModel: [], tokensReported: false } as UsageSnapshot;
    return {
      version: VERSION,
      workspace: this.workspace,
      provider: active.provider,
      model: active.model,
      agent: this.agentName,
      permissionMode: this.config.permissions.mode,
      contextTokens: this.session ? estimateMessages(this.session.messages) : 0,
      contextWindow: this.config.context.maxTokens,
      session: this.session ? { id: this.session.id, title: this.session.title, messages: this.session.messages.length } : undefined,
      usage,
      pricing: Object.keys(this.config.pricing).length > 0,
      tools: this.tools.all().length,
      skills: this.skills.list().length,
      mcp: this.mcp.getStatus(),
      sessionCount: this.sessions.list(this.workspace, 1000).length,
      running: this.running,
    };
  }

  async close(): Promise<void> {
    this.persist();
    await this.mcp.close();
  }
}
