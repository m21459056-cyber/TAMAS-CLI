import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { TamasCore } from '../core/core.js';
import { AGENTS, getAgent } from '../agents/definitions.js';
import { WorkflowStore, type FlowRun } from '../flow/store.js';
import { FlowEngine } from '../flow/engine.js';
import { FLOW_NODE_INFO, emptyWorkflow } from '../flow/schema.js';
import { cronMatches, describeCron } from '../flow/cron.js';
import { Router, sendJson, sendError, readJsonBody, secureEqual, sseStart, sseSend, serveStatic, type RequestContext } from './http.js';
import type { AgentUi } from '../ui/types.js';
import type { ActionRequest, ApprovalPrompt, PromptChoice } from '../security/permissions.js';
import { resolvePath, isProtectedPath } from '../security/paths.js';
import { walk, isBinaryFileSync, atomicWriteFileSync } from '../util/fsutil.js';
import { errMsg } from '../util/errors.js';
import { PROVIDER_TYPES } from '../config/schema.js';
import { getByPath } from '../config/store.js';
import { PRESETS, findPreset, presetConfig } from '../providers/presets.js';
import { resolveApiKey, secrets, maskKey } from '../config/secrets.js';
import { BUILTIN_TOOLS } from '../tools/registry.js';
import { runDoctor, formatDoctor } from '../commands/doctor.js';
import { estimateMessages } from '../context/tokens.js';
import { costOf } from '../context/usage.js';
import { VERSION } from '../version.js';

export interface TamasServerOptions {
  workspace: string;
  port?: number;
  host?: string;
  token?: string;
}

export interface ServerHandle {
  url: string;
  guiUrl: string;
  flowUrl: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

type ServerEvent = Record<string, unknown> & { type: string };

interface RunRecord {
  id: string;
  kind: 'chat' | 'flow';
  status: 'running' | 'done' | 'error' | 'cancelled';
  startedAt: string;
  events: ServerEvent[];
  listeners: Set<ServerResponse>;
  approvals: Map<string, (choice: PromptChoice) => void>;
  controller: AbortController;
  /** Monotonic SSE event id; independent of the (trimmed) event array. */
  seq: number;
  sessionId?: string;
  workflowId?: string;
  run?: FlowRun;
  endedAt?: string;
}

/** Routes every core UI event to the currently active run (chat) or to a flow run. */
class RoutingUi implements AgentUi {
  public target?: AgentUi;
  text(d: string): void { this.target?.text(d); }
  endText(): void { this.target?.endText(); }
  thinking(d: string): void { this.target?.thinking(d); }
  toolStart(i: Parameters<AgentUi['toolStart']>[0]): void { this.target?.toolStart(i); }
  toolEnd(i: Parameters<AgentUi['toolEnd']>[0]): void { this.target?.toolEnd(i); }
  notice(m: string, l?: 'info' | 'warn' | 'error'): void { this.target?.notice(m, l); }
  busy(l?: string): void { this.target?.busy(l); }
  idle(): void { this.target?.idle(); }
}

/** Converts AgentUi callbacks into JSON events for one run. */
class RunUi implements AgentUi {
  constructor(private emit: (e: ServerEvent) => void) {}
  text(delta: string): void { this.emit({ type: 'text', delta }); }
  endText(): void { /* deltas are self-delimiting */ }
  thinking(delta: string): void { this.emit({ type: 'thinking', delta }); }
  toolStart(i: Parameters<AgentUi['toolStart']>[0]): void { this.emit({ type: 'tool_start', name: i.name, label: i.label, kind: i.kind, agent: i.agent }); }
  toolEnd(i: Parameters<AgentUi['toolEnd']>[0]): void { this.emit({ type: 'tool_end', name: i.name, ok: i.ok, summary: i.summary, denied: i.denied }); }
  notice(message: string, level: 'info' | 'warn' | 'error' = 'info'): void { this.emit({ type: 'notice', level, message }); }
  busy(): void { /* no spinner in the API */ }
  idle(): void { /* no-op */ }
}

/**
 * TIER 2/3 back end — one local HTTP server exposing the shared TAMAS core to the GUI and Flow
 * editors. It serves the static apps and a token-protected JSON/SSE API documented in docs/API.md.
 */
export class TamasServer {
  public core!: TamasCore;
  public store!: WorkflowStore;
  public engine!: FlowEngine;
  public token: string;
  private readonly workspace: string;
  private readonly routing = new RoutingUi();
  private readonly router = new Router();
  private readonly runs = new Map<string, RunRecord>();
  private server?: Server;
  private scheduler?: NodeJS.Timeout;
  private lastScheduleMinute = '';
  private activeChatRun?: RunRecord;
  private activeFlowCores = new Set<TamasCore>();
  private inFlight = new Set<Promise<void>>();
  private webRoot = '';
  private port = 0;

  constructor(private opts: TamasServerOptions) {
    this.workspace = opts.workspace;
    this.token = opts.token ?? randomBytes(24).toString('hex');
    const here = fileURLToPath(new URL('.', import.meta.url));
    this.webRoot = [join(here, '..', 'web'), join(here, '..', '..', 'web')].find((p) => existsSync(p)) ?? join(here, '..', 'web');
    this.registerRoutes();
  }

  async start(): Promise<ServerHandle> {
    this.store = new WorkflowStore();
    this.engine = new FlowEngine(this.store);
    const mainApprove: ApprovalPrompt = (req, can) => this.activeChatRun
      ? this.approvalFor(this.activeChatRun, req, can)
      : Promise.resolve({ choice: 'no' });
    this.core = new TamasCore({
      workspace: this.workspace,
      ui: this.routing,
      approve: mainApprove,
      hooks: { confirmTrust: async () => false },
    });
    await this.core.init();
    await this.core.prepare();

    this.server = createServer((req, res) => { void this.dispatch(req, res); });
    this.server.keepAliveTimeout = 65_000;
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.opts.port ?? 4780, this.opts.host ?? '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : (this.opts.port ?? 4780);

    this.scheduler = setInterval(() => { void this.tickScheduler(); }, 30_000);
    this.scheduler.unref();

    const base = `http://127.0.0.1:${this.port}`;
    return {
      url: `${base}/?token=${this.token}`,
      guiUrl: `${base}/gui/?token=${this.token}`,
      flowUrl: `${base}/flow/?token=${this.token}`,
      port: this.port,
      token: this.token,
      close: () => this.close(),
    };
  }

  async close(): Promise<void> {
    if (this.scheduler) clearInterval(this.scheduler);
    for (const r of this.runs.values()) r.controller.abort();
    // Let aborted runs unwind before closing the cores they use.
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      new Promise<void>((resolve) => { const t = setTimeout(resolve, 5000); t.unref(); }),
    ]);
    for (const c of this.activeFlowCores) await c.close().catch(() => undefined);
    await this.core?.close().catch(() => undefined);
    this.runs.clear();
    await new Promise<void>((resolve) => { if (!this.server) return resolve(); this.server.close(() => resolve()); this.server.closeAllConnections?.(); });
  }

  // ---------------------------------------------------------------- dispatch

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '') || '';
      if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return sendError(res, 403, 'Only local connections are allowed.');
      const url = new URL(req.url ?? '/', `http://${host}`);
      const method = req.method ?? 'GET';

      if (method === 'GET' || method === 'HEAD') {
        const page = this.routeStatic(url.pathname, req, res);
        if (page) return;
      }

      // Webhook triggers authenticate with their own per-workflow token.
      const hook = /^\/hooks\/([A-Za-z0-9_-]{3,64})\/([A-Za-z0-9_-]{8,128})\/?$/.exec(url.pathname);
      if (hook && method === 'POST') return this.handleWebhook(req, res, hook[1]!, hook[2]!);

      if (url.pathname.startsWith('/api/')) {
        const token = url.searchParams.get('token') ?? String(req.headers['x-tamas-token'] ?? '');
        if (!this.token || !secureEqual(token, this.token)) return sendError(res, 401, 'Unauthorized: missing or invalid TAMAS token.');
      }

      const match = this.router.match(method, url.pathname);
      if (!match) return sendError(res, 404, `No route for ${method} ${url.pathname}`);
      let body: unknown;
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        try { body = await readJsonBody(req); }
        catch (e) { return sendError(res, 400, errMsg(e)); }
      }
      const ctx: RequestContext = { req, res, url, method, body: (body ?? {}) as unknown, token: this.token, params: match.params };
      await match.handler(ctx);
    } catch (e) {
      if (!res.headersSent) sendError(res, 500, errMsg(e));
      else res.end();
    }
  }

  private routeStatic(pathname: string, req: IncomingMessage, res: ServerResponse): boolean {
    if (pathname === '/') { res.writeHead(302, { location: `/gui/${req.url?.includes('token=') ? req.url.slice(req.url.indexOf('?')) : ''}` }); res.end(); return true; }
    const map: Array<[string, string]> = [['/gui', 'gui'], ['/flow', 'flow'], ['/shared', 'shared']];
    for (const [prefix, dir] of map) {
      if (pathname === prefix || pathname === `${prefix}/`) return serveStatic(req, res, join(this.webRoot, dir), 'index.html');
      if (pathname.startsWith(`${prefix}/`)) {
        const rel = pathname.slice(prefix.length + 1);
        return serveStatic(req, res, join(this.webRoot, dir), rel);
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- runs

  private newRun(kind: RunRecord['kind'], extra: Partial<RunRecord> = {}): RunRecord {
    this.pruneRuns();
    const run: RunRecord = {
      id: `run_${randomUUID().slice(0, 8)}`, kind, status: 'running', startedAt: new Date().toISOString(),
      events: [], listeners: new Set(), approvals: new Map(), controller: new AbortController(), seq: 0, ...extra,
    };
    this.runs.set(run.id, run);
    return run;
  }

  /** Keep the run registry bounded: finished runs are replayable for a while, then evicted. */
  private pruneRuns(): void {
    if (this.runs.size < 100) return;
    const finished = [...this.runs.values()].filter((r) => r.status !== 'running').sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const r of finished) {
      if (this.runs.size < 100) break;
      this.runs.delete(r.id);
    }
  }

  private push(run: RunRecord, event: ServerEvent): void {
    const full = { ...event, runId: run.id, seq: ++run.seq, at: new Date().toISOString() };
    run.events.push(full);
    if (run.events.length > 5000) run.events.splice(0, 1000);
    for (const listener of run.listeners) {
      try { sseSend(listener, full.seq as number, full); } catch { run.listeners.delete(listener); }
    }
  }

  /** Resolve every pending approval as denied (abort, shutdown, timeout). */
  private denyApprovals(run: RunRecord, feedback: string): void {
    const pending = [...run.approvals.entries()];
    run.approvals.clear();
    for (const [, resolve] of pending) resolve({ choice: 'no', feedback });
  }

  private finish(run: RunRecord, status: RunRecord['status']): void {
    if (run.status !== 'running') return;
    run.status = status;
    run.endedAt = new Date().toISOString();
    this.push(run, { type: 'end', status });
    for (const l of run.listeners) { try { l.end(); } catch { /* ignore */ } }
    run.listeners.clear();
    this.denyApprovals(run, 'The run ended.');
    // Full event replay stays available, but completed runs do not retain an unbounded stream.
    if (run.events.length > 1000) run.events.splice(0, run.events.length - 1000);
  }

  private approvalFor(run: RunRecord, req: ActionRequest, canRemember: boolean): Promise<PromptChoice> {
    const id = randomUUID().slice(0, 8);
    return new Promise<PromptChoice>((resolve) => {
      const timer = setTimeout(() => { if (run.approvals.delete(id)) resolve({ choice: 'no', feedback: 'Approval timed out.' }); }, 5 * 60 * 1000);
      timer.unref();
      run.approvals.set(id, (choice) => { clearTimeout(timer); resolve(choice); });
      this.push(run, {
        type: 'approval', id, canRemember,
        request: { tool: req.tool, kind: req.kind, title: req.title, target: req.target, preview: req.preview, warning: req.warning, protected: req.protected },
      });
    });
  }

  private async executeChat(run: RunRecord, message: string, agent: string): Promise<void> {
    this.activeChatRun = run;
    const ui = new RunUi((e) => this.push(run, e));
    this.routing.target = ui;
    try {
      const ok = await this.core.runAgent(message, agent);
      const usage = this.core.engine.usage.snapshot();
      const cost = costOf(usage.byModel, this.core.config.pricing);
      this.push(run, {
        type: 'result', ok, text: this.core.lastResult?.finalText ?? '', sessionId: this.core.session.id,
        provider: this.core.engine.active.provider, model: this.core.engine.active.model, agent: this.core.agentName,
        steps: this.core.lastResult?.steps ?? 0, toolCalls: this.core.lastResult?.toolCalls ?? 0,
        stopped: this.core.lastResult?.stopped ?? (ok ? 'done' : 'error'),
        usage: { ...usage.totals, tokensReported: usage.tokensReported, ...(Object.keys(this.core.config.pricing).length ? { costUsd: Number(cost.usd.toFixed(6)) } : {}) },
        ...(this.core.lastError ? { error: this.core.lastError } : {}),
      });
      this.finish(run, ok ? 'done' : 'error');
    } catch (e) {
      this.push(run, { type: 'error', message: errMsg(e) });
      this.finish(run, 'error');
    } finally {
      if (this.activeChatRun === run) this.activeChatRun = undefined;
      if (this.routing.target === ui) this.routing.target = undefined;
    }
  }

  private async startFlow(workflowId: string, input: unknown, trigger: 'manual' | 'schedule' | 'webhook'): Promise<string> {
    const wf = this.store.get(workflowId);
    if (!wf) throw new Error(`Workflow "${workflowId}" not found`);
    const run = this.newRun('flow', { workflowId: wf.id });
    const task = (async () => {
      const core = new TamasCore({
        workspace: this.workspace,
        ui: new RunUi((e) => this.push(run, e)),
        // Only manual runs have a human watching the approval channel; scheduled/webhook runs deny
        // immediately instead of waiting five minutes for an approval nobody will give.
        approve: trigger === 'manual'
          ? (req, can) => this.approvalFor(run, req, can)
          : async () => ({ choice: 'no', feedback: 'Unattended run: grant this operation in the config or run the workflow manually.' }),
        connectMcp: false,
        persistSessions: false,
        skipModelProbe: true,
        overrides: {
          provider: this.core.engine.active.provider,
          model: this.core.engine.active.model || this.core.config.activeModel || undefined,
          ...(wf.settings.permissionMode ? { permissionMode: wf.settings.permissionMode } : {}),
        },
      });
      this.activeFlowCores.add(core);
      try {
        await core.init();
        await core.prepare();
        for (const t of this.core.mcp.getTools()) core.tools.register(t);
        const result = await this.engine.run(wf, input, {
          core, store: this.store, trigger, signal: run.controller.signal,
          emit: (e) => this.push(run, e as unknown as ServerEvent),
          onRunUpdate: (r) => { run.run = r; },
        });
        this.push(run, { type: 'result', ok: result.status === 'success', status: result.status, output: result.output, workflowRun: result });
        this.finish(run, result.status === 'success' ? 'done' : result.status === 'cancelled' ? 'cancelled' : 'error');
      } catch (e) {
        this.push(run, { type: 'error', message: errMsg(e) });
        this.finish(run, 'error');
      } finally {
        this.activeFlowCores.delete(core);
        await core.close().catch(() => undefined);
      }
    })().finally(() => { this.inFlight.delete(task); });
    this.inFlight.add(task);
    return run.id;
  }

  private async tickScheduler(): Promise<void> {
    const now = new Date();
    const key = now.toISOString().slice(0, 16);
    if (key === this.lastScheduleMinute) return;
    this.lastScheduleMinute = key;
    for (const summary of this.store.list()) {
      const wf = this.store.get(summary.id);
      if (!wf) continue;
      for (const t of wf.triggers) {
        if (t.type !== 'schedule' || !t.enabled || !t.cron) continue;
        if (cronMatches(t.cron, now)) {
          try { await this.startFlow(wf.id, { scheduledAt: now.toISOString() }, 'schedule'); } catch { /* logged in the run */ }
          break;
        }
      }
    }
  }

  private async handleWebhook(req: IncomingMessage, res: ServerResponse, id: string, token: string): Promise<void> {
    const wf = this.store.get(id);
    if (!wf) return sendError(res, 404, 'Workflow not found');
    const trigger = wf.triggers.find((t) => t.type === 'webhook' && t.enabled && t.token === token);
    if (!trigger) return sendError(res, 401, 'Invalid webhook token');
    let body: unknown;
    try { body = await readJsonBody(req); } catch { body = undefined; }
    const runId = await this.startFlow(wf.id, body, 'webhook');
    sendJson(res, 202, { accepted: true, runId });
  }

  // ---------------------------------------------------------------- routes

  private cfgHandler = (fn: (ctx: RequestContext) => unknown) => async (ctx: RequestContext): Promise<void> => {
    try { sendJson(ctx.res, 200, await fn(ctx)); }
    catch (e) {
      const status = /not found|unknown/i.test(errMsg(e)) ? 404 : /already running|permission/i.test(errMsg(e)) ? 409 : 400;
      sendError(ctx.res, status, errMsg(e));
    }
  };

  private body<T>(ctx: RequestContext): T { return (ctx.body ?? {}) as T; }
  private params(ctx: RequestContext): Record<string, string> { return ctx.params; }

  private registerRoutes(): void {
    const r = this.router;
    const h = this.cfgHandler;

    r.add('GET', '/api/status', h(() => ({ ...this.core.status(), version: VERSION, port: this.port, uptimeSec: Math.round(process.uptime()), runs: [...this.runs.values()].slice(-10).map((x) => ({ id: x.id, kind: x.kind, status: x.status, startedAt: x.startedAt })) })));
    r.add('GET', '/api/config', h(() => publicConfig(this.core)));
    r.add('POST', '/api/config', h((ctx) => {
      const b = this.body<{ path?: string; value?: unknown }>(ctx);
      if (!b.path) throw new Error('path is required');
      // Only existing leaves may be edited, and credentials never belong in config.json.
      if (getByPath(this.core.cfg.get(), b.path) === undefined) throw new Error(`Unknown config path "${b.path}"`);
      if (/(api[_-]?key|secret|token|password|credential|authorization)/i.test(b.path) && !/Env$/.test(b.path)) {
        throw new Error('Credentials are not stored in config. Use /api/providers/key or the provider API key environment variable.');
      }
      this.core.cfg.setGlobal(b.path, b.value);
      this.core.syncFromConfig(true);
      return { ok: true, config: publicConfig(this.core) };
    }));

    r.add('GET', '/api/agents', h(() => ({ active: this.core.agentName, agents: AGENTS.map((a) => ({ name: a.name, label: a.label, description: a.description, tools: a.tools, maxSteps: a.maxSteps })) })));
    r.add('POST', '/api/agents/active', h((ctx) => {
      const name = String(this.body<{ name?: string }>(ctx).name ?? '');
      if (!getAgent(name)) throw new Error(`Unknown agent "${name}"`);
      this.core.agentName = name;
      this.core.cfg.override('activeAgent', name);
      return { ok: true, agent: name };
    }));

    r.add('GET', '/api/providers', h(() => ({
      active: this.core.engine.active.provider,
      providers: Object.entries(this.core.config.providers).map(([id, p]) => ({
        id, type: p.type, baseUrl: p.baseUrl, local: !!p.local, defaultModel: p.defaultModel,
        key: p.local ? 'none' : resolveApiKey(id, p).key ? 'set' : 'missing',
      })),
      presets: PRESETS,
      types: PROVIDER_TYPES,
    })));
    r.add('POST', '/api/providers/active', h(async (ctx) => {
      const id = String(this.body<{ id?: string }>(ctx).id ?? '');
      const pc = this.core.config.providers[id];
      if (!pc) throw new Error(`Unknown provider "${id}"`);
      const check = await this.core.providers.get(id).check(AbortSignal.timeout(8000));
      if (!check.ok) throw new Error(`${id} is not reachable: ${check.error}`);
      const model = pc.defaultModel ?? check.models?.[0] ?? '';
      this.core.engine.active = { provider: id, model };
      this.core.cfg.override('activeProvider', id);
      if (model) this.core.cfg.override('activeModel', model);
      this.core.lastModels = check.models ?? [];
      return { ok: true, provider: id, model, models: this.core.lastModels };
    }));
    r.add('GET', '/api/models', h(async (ctx) => {
      const id = ctx.url.searchParams.get('provider') ?? this.core.engine.active.provider;
      const list = await this.core.providers.get(id).listModels(AbortSignal.timeout(10000));
      return { provider: id, models: list, active: this.core.engine.active.model };
    }));
    r.add('POST', '/api/models/active', h((ctx) => {
      const model = String(this.body<{ model?: string }>(ctx).model ?? '').trim();
      if (!model) throw new Error('model is required');
      this.core.engine.active.model = model;
      this.core.cfg.override('activeModel', model);
      return { ok: true, model };
    }));
    r.add('POST', '/api/providers', h((ctx) => {
      const b = this.body<{ preset?: string; id?: string; type?: string; baseUrl?: string; apiKeyEnv?: string; defaultModel?: string }>(ctx);
      if (b.preset) {
        const preset = findPreset(b.preset);
        if (!preset) throw new Error(`Unknown preset "${b.preset}"`);
        if (this.core.config.providers[preset.id]) throw new Error(`Provider "${preset.id}" is already configured`);
        this.core.cfg.setGlobal(`providers.${preset.id}`, presetConfig(preset));
        this.core.syncFromConfig(false);
        return { ok: true, id: preset.id, provider: presetConfig(preset) };
      }
      const id = String(b.id ?? '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Provider id may only contain letters, digits, - and _');
      if (this.core.config.providers[id]) throw new Error(`Provider "${id}" already exists`);
      if (!b.type || !(PROVIDER_TYPES as readonly string[]).includes(b.type)) throw new Error(`type must be one of: ${PROVIDER_TYPES.join(', ')}`);
      const cfg: Record<string, unknown> = { type: b.type };
      if (b.baseUrl) cfg.baseUrl = b.baseUrl;
      if (b.apiKeyEnv) cfg.apiKeyEnv = b.apiKeyEnv;
      if (b.defaultModel) cfg.defaultModel = b.defaultModel;
      this.core.cfg.setGlobal(`providers.${id}`, cfg);
      this.core.syncFromConfig(false);
      return { ok: true, id, provider: cfg };
    }));
    r.add('POST', '/api/providers/key', h((ctx) => {
      const b = this.body<{ id?: string; key?: string }>(ctx);
      const id = String(b.id ?? '');
      if (!this.core.config.providers[id]) throw new Error(`Unknown provider "${id}"`);
      const key = String(b.key ?? '').trim();
      if (!key) throw new Error('key is required');
      secrets.setProviderKey(id, key);
      this.core.syncFromConfig(false);
      return { ok: true, id, masked: maskKey(key) };
    }));
    r.add('POST', '/api/providers/test', h(async (ctx) => {
      const id = String(this.body<{ id?: string }>(ctx).id ?? '');
      if (!this.core.config.providers[id]) throw new Error(`Unknown provider "${id}"`);
      const r = await this.core.providers.get(id).check(AbortSignal.timeout(8000));
      return { id, ok: r.ok, error: r.error, models: r.models ?? [] };
    }));
    r.add('DELETE', '/api/providers/:id', h((ctx) => {
      const id = this.params(ctx).id!;
      if (!this.core.config.providers[id]) throw new Error(`Unknown provider "${id}"`);
      if (id === this.core.engine.active.provider) throw new Error('Cannot remove the active provider; switch first.');
      this.core.cfg.unsetGlobal(`providers.${id}`);
      secrets.removeProviderKey(id);
      this.core.syncFromConfig(false);
      return { ok: true };
    }));

    r.add('GET', '/api/tools', h(() => ({ tools: this.core.tools.all().map((t) => ({ name: t.name, kind: t.kind, description: t.description, parameters: t.parameters, custom: !BUILTIN_TOOLS.some((b) => b.name === t.name) && !t.name.startsWith('mcp__') })) })));
    r.add('GET', '/api/skills', h(() => ({ skills: this.core.skills.list().map((s) => ({ name: s.name, description: s.description, source: s.source })) })));
    r.add('GET', '/api/mcp', h(() => ({ servers: this.core.mcp.getStatus() })));
    r.add('POST', '/api/mcp/reload', h(async () => { await this.core.connectMcp(); return { servers: this.core.mcp.getStatus() }; }));

    r.add('GET', '/api/permissions', h(() => ({ mode: this.core.config.permissions.mode, grants: this.core.permissions.listGrants(), trustedCommands: this.core.config.permissions.trustedCommands, trustedTools: this.core.config.permissions.trustedTools })));
    r.add('POST', '/api/permissions/mode', h((ctx) => {
      const mode = String(this.body<{ mode?: string }>(ctx).mode ?? '');
      if (!['ask', 'restricted', 'trusted'].includes(mode)) throw new Error('mode must be ask, restricted or trusted');
      this.core.cfg.override('permissions.mode', mode);
      return { ok: true, mode };
    }));
    r.add('POST', '/api/permissions/reset', h(() => { this.core.permissions.resetGrants(); return { ok: true }; }));

    r.add('GET', '/api/sessions', h(() => ({ sessions: this.core.sessions.list(this.core.workspace, 100), current: this.core.session.id })));
    r.add('GET', '/api/sessions/:id', h((ctx) => {
      const s = this.core.sessions.load(this.params(ctx).id!);
      return { session: s, active: s.id === this.core.session.id };
    }));
    r.add('POST', '/api/sessions/new', h(() => {
      if (this.core.running) throw new Error('A turn is already running; wait for it to finish before switching sessions.');
      this.core.newSession();
      return { session: this.core.session };
    }));
    r.add('POST', '/api/sessions/:id/load', h((ctx) => {
      if (this.core.running) throw new Error('A turn is already running; wait for it to finish before switching sessions.');
      const s = this.core.sessions.load(this.params(ctx).id!);
      this.core.adoptSession(s);
      return { session: s };
    }));
    r.add('POST', '/api/sessions/:id/rename', h((ctx) => {
      const title = String(this.body<{ title?: string }>(ctx).title ?? '').trim();
      if (!title) throw new Error('title is required');
      const s = this.core.sessions.load(this.params(ctx).id!);
      s.title = title.slice(0, 100);
      this.core.sessions.save(s);
      if (s.id === this.core.session.id) this.core.session.title = s.title;
      return { ok: true };
    }));
    r.add('DELETE', '/api/sessions/:id', h(async (ctx) => { await this.core.sessions.delete(this.params(ctx).id!); return { ok: true }; }));

    r.add('GET', '/api/memory', h(() => ({ notes: this.core.prefs.all() })));
    r.add('POST', '/api/memory', h((ctx) => {
      const b = this.body<{ note?: string; scope?: 'user' | 'project' }>(ctx);
      const note = String(b.note ?? '').trim();
      if (!note) throw new Error('note is required');
      this.core.prefs.add(note, b.scope === 'project' ? 'project' : 'user');
      return { notes: this.core.prefs.all() };
    }));
    r.add('POST', '/api/memory/delete', h((ctx) => {
      const index = Number(this.body<{ index?: number }>(ctx).index);
      return { removed: this.core.prefs.remove(index), notes: this.core.prefs.all() };
    }));

    r.add('GET', '/api/fs/tree', h(async (ctx) => {
      const p = ctx.url.searchParams.get('path') ?? '.';
      const depth = Math.min(4, Math.max(1, Number(ctx.url.searchParams.get('depth') ?? 2)));
      const resolved = resolvePath(this.core.workspace, p, this.core.config.permissions.extraAllowedPaths);
      const entries = await walk({ root: resolved.abs, maxDepth: depth - 1, includeDirs: true, maxFiles: 800 });
      const rel = (x: string): string => p === '.' ? x : `${p.replace(/[/\\]$/, '')}/${x}`;
      return {
        path: resolved.rel,
        entries: entries.map((e) => ({ path: rel(e.rel), name: e.rel.split('/').pop() ?? e.rel, dir: e.isDir })),
      };
    }));
    r.add('GET', '/api/fs/file', h((ctx) => {
      const p = ctx.url.searchParams.get('path') ?? '';
      const resolved = resolvePath(this.core.workspace, p, this.core.config.permissions.extraAllowedPaths);
      if (!existsSync(resolved.abs)) throw new Error(`File not found: ${p}`);
      const st = statSyncSafe(resolved.abs);
      if (!st || !st.isFile()) throw new Error(`Not a file: ${p}`);
      if (st.size > 2_000_000) throw new Error('File is too large to open in the GUI (limit 2 MB)');
      if (isBinaryFileSync(resolved.abs)) throw new Error('Binary file; the GUI only edits text files');
      return { path: resolved.rel, content: readFileSync(resolved.abs, 'utf8'), size: st.size };
    }));
    r.add('POST', '/api/fs/file', h(async (ctx) => {
      const b = this.body<{ path?: string; content?: string }>(ctx);
      if (!b.path || typeof b.content !== 'string') throw new Error('path and content are required');
      const cfg = this.core.config;
      const resolved = resolvePath(this.core.workspace, b.path, cfg.permissions.extraAllowedPaths);
      if (!resolved.inside) throw new Error('Writing outside the workspace is not allowed.');
      if (isProtectedPath(resolved.rel, cfg.permissions.protectedPatterns) || (resolved.realRel !== resolved.rel && isProtectedPath(resolved.realRel, cfg.permissions.protectedPatterns))) {
        throw new Error(`Refusing to write protected file "${resolved.rel}" from the GUI. Use the terminal agent, which asks for approval, or edit it yourself.`);
      }
      await this.core.history.record(resolved.abs, resolved.rel, 'write');
      atomicWriteFileSync(resolved.abs, b.content);
      return { ok: true, path: resolved.rel, size: b.content.length };
    }));

    r.add('POST', '/api/chat', h((ctx) => {
      const b = this.body<{ message?: string; agent?: string }>(ctx);
      const message = String(b.message ?? '').trim();
      if (!message) throw new Error('message is required');
      if (this.core.running) throw new Error('A turn is already running. Wait for it to finish or abort it.');
      const agent = b.agent && getAgent(b.agent) ? b.agent : this.core.agentName;
      const run = this.newRun('chat', { sessionId: this.core.session.id });
      this.push(run, { type: 'start', kind: 'chat', sessionId: run.sessionId!, agent });
      void this.executeChat(run, message, agent);
      return { runId: run.id, sessionId: run.sessionId };
    }));
    r.add('GET', '/api/runs/:id/events', (ctx) => {
      const run = this.runs.get(this.params(ctx).id!);
      if (!run) return sendError(ctx.res, 404, 'Run not found');
      sseStart(ctx.res);
      for (const e of run.events) sseSend(ctx.res, e.seq as number, e);
      if (run.status !== 'running') { ctx.res.end(); return; }
      run.listeners.add(ctx.res);
      ctx.req.on('close', () => run.listeners.delete(ctx.res));
      const beat = setInterval(() => { try { ctx.res.write(': ping\n\n'); } catch { clearInterval(beat); } }, 20_000);
      beat.unref();
      ctx.res.on('close', () => clearInterval(beat));
    });
    r.add('GET', '/api/runs', h(() => ({
      runs: [...this.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 50).map((run) => ({
        id: run.id, kind: run.kind, status: run.status, startedAt: run.startedAt, endedAt: run.endedAt,
        sessionId: run.sessionId, workflowId: run.workflowId, workflowName: run.run?.workflowName,
        trigger: run.run?.trigger, error: run.run?.error ?? (run.events.filter((e) => e.type === 'error').at(-1)?.message as string | undefined),
      })),
    })));
    r.add('GET', '/api/runs/:id', h((ctx) => {
      const run = this.runs.get(this.params(ctx).id!);
      if (!run) throw new Error('Run not found');
      return { id: run.id, kind: run.kind, status: run.status, startedAt: run.startedAt, events: run.events.slice(-200) };
    }));
    r.add('POST', '/api/runs/:id/abort', h((ctx) => {
      const run = this.runs.get(this.params(ctx).id!);
      if (!run) throw new Error('Run not found');
      run.controller.abort();
      if (run.kind === 'chat') this.core.abort();
      // A run waiting on an approval would otherwise stay stuck until the 5-minute timeout.
      this.denyApprovals(run, 'Aborted by the user.');
      this.push(run, { type: 'abort_requested' });
      return { ok: true };
    }));
    r.add('POST', '/api/runs/:id/approvals/:aid', h((ctx) => {
      const run = this.runs.get(this.params(ctx).id!);
      if (!run) throw new Error('Run not found');
      const resolve = run.approvals.get(this.params(ctx).aid!);
      if (!resolve) throw new Error('No pending approval with that id');
      run.approvals.delete(this.params(ctx).aid!);
      const b = this.body<{ choice?: string; feedback?: string }>(ctx);
      const choice = b.choice === 'always' ? 'always' : b.choice === 'yes' ? 'yes' : 'no';
      resolve({ choice, feedback: b.feedback });
      this.push(run, { type: 'approval_resolved', id: this.params(ctx).aid, choice });
      return { ok: true, choice };
    }));

    // ---- Flow ----
    r.add('GET', '/api/workflows', h(() => ({ workflows: this.store.list() })));
    r.add('POST', '/api/workflows', h((ctx) => {
      const name = String(this.body<{ name?: string }>(ctx).name ?? '').trim() || 'New workflow';
      return { workflow: this.store.create(name) };
    }));
    r.add('GET', '/api/workflows/:id', h((ctx) => {
      const w = this.store.get(this.params(ctx).id!);
      if (!w) throw new Error('Workflow not found');
      return { workflow: w, issues: this.store.issues(w.id) };
    }));
    r.add('PUT', '/api/workflows/:id', h((ctx) => {
      const id = this.params(ctx).id!;
      const incoming = this.body<{ workflow?: Record<string, unknown> }>(ctx).workflow ?? (ctx.body as Record<string, unknown>);
      const saved = this.store.save({ ...incoming, id });
      return { workflow: saved, issues: this.store.issues(saved.id) };
    }));
    r.add('DELETE', '/api/workflows/:id', h((ctx) => ({ removed: this.store.remove(this.params(ctx).id!) })));
    r.add('POST', '/api/workflows/:id/run', h(async (ctx) => {
      if (this.core.running && this.activeChatRun) throw new Error('A GUI chat turn is running; wait for it to finish before starting a flow.');
      const b = this.body<{ input?: unknown }>(ctx);
      const runId = await this.startFlow(this.params(ctx).id!, b.input, 'manual');
      return { runId };
    }));
    r.add('GET', '/api/workflows/:id/runs', h((ctx) => ({ runs: this.store.listRuns(this.params(ctx).id!, 30) })));
    r.add('GET', '/api/flow/runs', h((ctx) => ({ runs: this.store.listRuns(ctx.url.searchParams.get('workflowId') ?? undefined, 50) })));
    r.add('GET', '/api/flow/runs/:id', h((ctx) => {
      const id = this.params(ctx).id!;
      const run = this.store.getRun(id) ?? this.runs.get(id)?.run;
      if (!run) throw new Error('Run not found');
      return { run };
    }));
    r.add('GET', '/api/flow/meta', h(() => ({
      nodeTypes: Object.entries(FLOW_NODE_INFO).map(([type, info]) => ({ type, ...info })),
      agents: AGENTS.map((a) => ({ name: a.name, label: a.label })),
      tools: this.core.tools.all().map((t) => ({ name: t.name, kind: t.kind, description: t.description })),
      mcp: this.core.mcp.getStatus().map((s) => ({ name: s.name, state: s.state, tools: s.tools })),
      workflows: this.store.list(),
      templates: { blank: emptyWorkflow('Example') },
    })));
    r.add('POST', '/api/flow/import', h((ctx) => {
      const wf = this.body<{ workflow?: unknown }>(ctx).workflow ?? ctx.body;
      const saved = this.store.save(wf);
      return { workflow: saved, issues: this.store.issues(saved.id) };
    }));
    r.add('GET', '/api/flow/export/:id', h((ctx) => {
      const w = this.store.get(this.params(ctx).id!);
      if (!w) throw new Error('Workflow not found');
      return { workflow: w };
    }));
    r.add('GET', '/api/flow/schedules', h(() => ({
      schedules: this.store.list().flatMap((s) => {
        const w = this.store.get(s.id);
        return (w?.triggers ?? []).filter((t) => t.type === 'schedule').map((t) => ({ workflowId: s.id, name: s.name, cron: t.cron, valid: !!t.cron && describeCron(t.cron) === t.cron }));
      }),
    })));

    r.add('GET', '/api/doctor', h(async (ctx) => {
      const checks = await runDoctor(this.core.cfg, { workspace: this.core.workspace, offline: ctx.url.searchParams.get('offline') === '1' });
      return { checks, text: formatDoctor(checks) };
    }));
    r.add('GET', '/api/usage', h(() => {
      const snap = this.core.engine.usage.snapshot();
      const cost = costOf(snap.byModel, this.core.config.pricing);
      return { ...snap, contextTokens: estimateMessages(this.core.session.messages), contextWindow: this.core.config.context.maxTokens, priced: Object.keys(this.core.config.pricing).length > 0, costUsd: cost.usd, unpriced: cost.unpriced };
    }));
  }
}

function statSyncSafe(p: string): ReturnType<typeof statSync> | undefined {
  try { return statSync(p); } catch { return undefined; }
}

/** Config exposed to the GUI: never include header or environment values (they may carry credentials). */
function publicConfig(core: TamasCore): unknown {
  const cfg = JSON.parse(JSON.stringify(core.cfg.get())) as Record<string, unknown>;
  const mask = (v: unknown, inSecret: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => mask(x, inSecret));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, mask(val, inSecret || k === 'headers' || k === 'env')]));
    }
    return inSecret && typeof v === 'string' && v ? '***' : v;
  };
  return mask(cfg, false);
}

/** Open a URL in the user's default browser without blocking or piping. */
export function openBrowser(url: string): void {
  try {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const child = spawn(cmd[0] as string, cmd[1] as string[], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch { /* the URL is printed anyway */ }
}

export { publicConfig };
