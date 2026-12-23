import type { Config } from '../config/schema.js';
import { estimateTokens } from '../context/tokens.js';
import { compactMessages } from '../context/compaction.js';
import { formatRetrieved, retrieveRelevantFiles } from '../context/retrieval.js';
import { gitBranch, loadProjectContext } from '../context/project-context.js';
import { titleFrom, RETRIEVED_BLOCK, type SessionData } from '../context/session.js';
import { UsageTracker } from '../context/usage.js';
import type { Preferences } from '../context/preferences.js';
import type { Message, Provider } from '../providers/types.js';
import type { ProviderManager } from '../providers/registry.js';
import type { PermissionManager } from '../security/permissions.js';
import type { SkillRegistry } from '../skills/loader.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { Services, ToolContext } from '../tools/types.js';
import type { AgentUi } from '../ui/types.js';
import { ConfigError, TamasError } from '../util/errors.js';
import { buildSystemPrompt, getAgent, type AgentDef } from './definitions.js';
import { runAgentLoop, type RunResult } from './runner.js';

export interface EngineDeps {
  workspace: string;
  getConfig: () => Config;
  providers: ProviderManager;
  tools: ToolRegistry;
  permissions: PermissionManager;
  services: Omit<Services, 'delegate'>;
  skills: SkillRegistry;
  prefs: Preferences;
  ui: AgentUi;
}

export class AgentEngine {
  public active: { provider: string; model: string };
  /** Token/cost accounting for the whole session (including delegated sub-agents). */
  public readonly usage = new UsageTracker();
  /** Set by --max-steps to bound every agent, overriding per-agent config. */
  public maxStepsOverride?: number;
  /** Set by --allowed-tools / --disallowed-tools (exact tool names). */
  public allowedTools?: string[];
  public disallowedTools?: string[];
  private prompted = new Map<string, { prompted: boolean }>();
  private services: Services;

  constructor(private d: EngineDeps, initial: { provider: string; model: string }) {
    this.active = { ...initial };
    this.services = { ...d.services, delegate: (agent, task, context, parent) => this.delegate(agent, task, context, parent) };
  }

  /** Resolve provider/model for an agent (per-agent overrides in config, else the active selection). */
  resolve(agentName: string): { providerId: string; model: string } {
    const o = this.d.getConfig().agents[agentName];
    const providerId = o?.provider ?? this.active.provider;
    const model = o?.model ?? (o?.provider && o.provider !== this.active.provider ? this.d.getConfig().providers[o.provider]?.defaultModel ?? '' : this.active.model);
    return { providerId, model };
  }

  currentProvider(): Provider { return this.d.providers.get(this.active.provider); }
  private promptedState(p: string, m: string): { prompted: boolean } {
    const k = `${p}|${m}`;
    let s = this.prompted.get(k);
    if (!s) { s = { prompted: false }; this.prompted.set(k, s); }
    return s;
  }

  private systemPrompt(def: AgentDef): string {
    const cfg = this.d.getConfig();
    return buildSystemPrompt({
      agent: def,
      workspace: this.d.workspace,
      projectContext: loadProjectContext(this.d.workspace, cfg.context.projectFiles),
      gitBranch: gitBranch(this.d.workspace),
      notes: this.d.prefs.all().map((n) => ({ scope: n.scope, note: n.note })),
      skills: this.d.skills.list().map((s) => ({ name: s.name, description: s.description })),
      searchStatus: this.d.services.search.configured() ? `available via ${this.d.services.search.describe()}` : `NOT configured (${this.d.services.search.describe()}); web_fetch can still read specific URLs`,
      appendix: cfg.agents[def.name]?.systemPromptAppend,
    });
  }

  async runTurn(o: { agentName: string; session: SessionData; input: string; signal: AbortSignal; onPersist?: () => void }): Promise<RunResult> {
    const def = getAgent(o.agentName);
    if (!def) throw new TamasError(`Unknown agent "${o.agentName}"`);
    const cfg = this.d.getConfig();
    const { providerId, model } = this.resolve(def.name);
    if (!model) throw new ConfigError('No model selected.', 'Use /models to list models and /model <name> to choose one (or start with --model).');
    const provider = this.d.providers.get(providerId);
    // Changes made during this turn can be rewound as a unit (/rewind).
    this.d.services.history.beginTurn();

    let content = o.input;
    if (cfg.context.autoRetrieve) {
      try {
        const found = await retrieveRelevantFiles(this.d.workspace, o.input, { topK: cfg.context.retrieveTopK, protectedPatterns: cfg.permissions.protectedPatterns, extraAllowed: cfg.permissions.extraAllowedPaths });
        if (found.length) { content += formatRetrieved(found); this.d.ui.notice(`context: ${found.map((f) => f.rel).join(', ')}`, 'info'); }
      } catch { /* retrieval is best-effort */ }
    }
    const userMsg: Message = { role: 'user', content };
    o.session.messages.push(userMsg);
    if (o.session.title === 'New session') o.session.title = titleFrom(o.input);
    o.session.provider = providerId;
    o.session.model = model;
    o.session.agent = def.name;

    try {
      return await this.loop(def, provider, model, o.session.messages, o.signal, 0, def.maxSteps ?? cfg.maxSteps, () => o.onPersist?.(), (m) => { if (m !== userMsg) o.onPersist?.(); });
    } finally {
      userMsg.content = userMsg.content.replace(RETRIEVED_BLOCK, '');
      o.onPersist?.();
    }
  }

  private loop(def: AgentDef, provider: Provider, model: string, messages: Message[], signal: AbortSignal, depth: number, maxSteps: number, persist: () => void, onMessage: (m: Message) => void): Promise<RunResult> {
    const cfg = this.d.getConfig();
    const sys = this.systemPrompt(def);
    let tools = this.d.tools.forAgent(def.tools);
    if (this.allowedTools?.length) tools = tools.filter((t) => this.allowedTools!.includes(t.name));
    if (this.disallowedTools?.length) tools = tools.filter((t) => !this.disallowedTools!.includes(t.name));
    if (depth >= 1) tools = tools.filter((t) => t.name !== 'delegate');
    const ctx: ToolContext = { workspace: this.d.workspace, signal, config: cfg, agentName: def.name, depth, services: this.services };
    const toolTokens = estimateTokens(JSON.stringify(tools.map((t) => t.parameters))) + tools.length * 40;
    const ps = this.promptedState(provider.id, model);
    return runAgentLoop({
      agentName: def.name, provider, model, systemPrompt: sys, messages, tools, ctx, permissions: this.d.permissions, ui: this.d.ui,
      maxSteps: this.maxStepsOverride ?? cfg.agents[def.name]?.maxSteps ?? maxSteps, promptedState: ps, showThinking: cfg.ui.showThinking,
      onMessage,
      onUsage: (u) => this.usage.add(provider.id, model, u),
      beforeStep: async () => {
        const limit = cfg.context.maxTokens - estimateTokens(sys) - toolTokens;
        const r = await compactMessages(messages, { limitTokens: Math.max(limit, 1024), threshold: cfg.context.compactThreshold, provider, model, signal });
        if (r.compacted) { this.d.ui.notice(`context compacted (${r.method}): ~${r.before} → ~${r.after} tokens`, 'info'); persist(); }
      },
    });
  }

  /** Manual compaction (/compact). */
  async compact(session: SessionData, signal: AbortSignal): Promise<string> {
    const cfg = this.d.getConfig();
    const { providerId, model } = this.resolve(session.agent || 'general');
    const r = await compactMessages(session.messages, { limitTokens: cfg.context.maxTokens, threshold: cfg.context.compactThreshold, provider: this.d.providers.get(providerId), model, signal, force: true });
    return r.compacted ? `Compacted context (${r.method}): ~${r.before} → ~${r.after} tokens` : 'Nothing to compact yet.';
  }

  private async delegate(agentName: string, task: string, context: string | undefined, parent: ToolContext): Promise<string> {
    const def = getAgent(agentName);
    if (!def) throw new TamasError(`Unknown agent "${agentName}"`);
    const { providerId, model } = this.resolve(def.name);
    if (!model) throw new ConfigError('No model selected.');
    const provider = this.d.providers.get(providerId);
    const messages: Message[] = [{ role: 'user', content: context ? `${task}\n\nContext from the delegating agent:\n${context}` : task }];
    const res = await this.loop(def, provider, model, messages, parent.signal, parent.depth + 1, def.maxSteps ?? 30, () => undefined, () => undefined);
    const report = res.finalText || '(the specialist finished without a written report)';
    return `[${def.label} report — ${res.steps} steps, ${res.toolCalls} tool calls${res.stopped !== 'done' ? `, stopped: ${res.stopped}` : ''}]\n${report}`;
  }
}
