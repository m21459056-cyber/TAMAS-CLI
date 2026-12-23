import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { runShell } from '../tools/exec.js';
import { hardBlockReason } from '../security/commands.js';
import { isPrivateAddress } from '../tools/web.js';
import type { ActionRequest } from '../security/permissions.js';
import type { ToolContext } from '../tools/types.js';
import type { TamasCore } from '../core/core.js';
import { evaluate, renderDeep, ExpressionError } from './expression.js';
import type { FlowLogEntry, FlowNodeRun, FlowRun, WorkflowStore } from './store.js';
import { validateWorkflow, type FlowNode, type Workflow } from './schema.js';
import { TamasError } from '../util/errors.js';
import { discardBody, readCappedText } from '../util/http-body.js';
import { mcpToolName } from '../mcp/manager.js';

export type FlowEvent =
  | { type: 'run_start'; run: FlowRun }
  | { type: 'node_start'; runId: string; nodeId: string; name: string; nodeType: string }
  | { type: 'node_end'; runId: string; nodeId: string; status: string; output?: unknown; error?: string }
  | { type: 'log'; runId: string; nodeId?: string; level: 'info' | 'warn' | 'error'; message: string; at: string }
  | { type: 'run_end'; run: FlowRun };

export interface FlowRuntime {
  core: TamasCore;
  store: WorkflowStore;
  emit?: (e: FlowEvent) => void;
  signal?: AbortSignal;
  trigger?: FlowRun['trigger'];
  depth?: number;
  ancestors?: string[];
  /** Called whenever the run record changes (streaming persistence). */
  onRunUpdate?: (run: FlowRun) => void;
}

interface NodeResult { output: unknown; port: string }

const MAX_HTTP_BYTES = 1_000_000;
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((res, rej) => {
  if (signal?.aborted) { rej(new TamasError('Run cancelled.')); return; }
  const onAbort = (): void => { clearTimeout(t); rej(new TamasError('Run cancelled.')); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); res(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Execute a workflow graph. One engine instance is stateless; runs are independent. */
export class FlowEngine {
  constructor(private store: WorkflowStore) {}

  async run(workflow: Workflow, input: unknown, rt: FlowRuntime): Promise<FlowRun> {
    const issues = validateWorkflow(workflow).filter((i) => i.level === 'error');
    if (issues.length) throw new TamasError(`Cannot run "${workflow.name}": ${issues.map((i) => i.message).join('; ')}`);
    const run = this.store.newRun(workflow, input, rt.trigger ?? 'manual');
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    rt.signal?.addEventListener('abort', onAbort, { once: true });
    const signal = abort.signal;
    this.emit(rt, { type: 'run_start', run });
    this.persist(run, rt);

    const outputs = new Map<string, unknown>();
    const edgeState = new Map<string, 'active' | 'skip'>();

    const incoming = new Map<string, typeof workflow.edges>();
    const outgoing = new Map<string, typeof workflow.edges>();
    for (const n of workflow.nodes) { incoming.set(n.id, []); outgoing.set(n.id, []); }
    for (const e of workflow.edges) { incoming.get(e.to)?.push(e); outgoing.get(e.from)?.push(e); }

    const counts = new Map<string, { remaining: number; active: number }>();
    for (const n of workflow.nodes) counts.set(n.id, { remaining: incoming.get(n.id)!.length, active: 0 });

    const ready: string[] = [];
    const start = workflow.nodes.find((n) => n.type === 'start');
    if (start) ready.push(start.id);
    else for (const n of workflow.nodes) if (counts.get(n.id)!.remaining === 0) ready.push(n.id);

    let active = 0;
    let fatal: string | undefined;
    let lastOutput: unknown = input;

    const log = (nodeId: string | undefined, level: FlowLogEntry['level'], message: string): void => {
      const entry: FlowLogEntry = { at: new Date().toISOString(), level, message, ...(nodeId ? { nodeId } : {}) };
      run.logs.push(entry);
      this.emit(rt, { type: 'log', runId: run.id, nodeId, level, message, at: entry.at });
    };

    const resolveEdges = (nodeId: string, port: string): void => {
      for (const e of outgoing.get(nodeId) ?? []) {
        const state = e.fromPort === port ? 'active' : 'skip';
        edgeState.set(e.id, state);
        const target = counts.get(e.to)!;
        if (state === 'active') target.active++;
        target.remaining--;
        if (target.remaining === 0) {
          if (target.active > 0) ready.push(e.to);
          else skip(e.to);
        }
      }
    };

    const skip = (nodeId: string): void => {
      const node = workflow.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const rec = run.nodes[nodeId]!;
      if (rec.status !== 'pending') return;
      rec.status = 'skipped';
      rec.endedAt = new Date().toISOString();
      run.logs.push({ at: rec.endedAt, level: 'info', nodeId, message: 'skipped (no active incoming branch)' });
      this.emit(rt, { type: 'node_end', runId: run.id, nodeId, status: 'skipped' });
      this.persist(run, rt);
      resolveEdges(nodeId, '__never__');
    };

    const nodeInputOf = (nodeId: string): unknown => {
      const preds = (incoming.get(nodeId) ?? []).filter((e) => edgeState.get(e.id) === 'active').map((e) => outputs.get(e.from));
      if (preds.length === 0) return input;
      return preds.length === 1 ? preds[0] : preds;
    };

    const execute = async (node: FlowNode): Promise<void> => {
      const rec = run.nodes[node.id]!;
      if (rec.status !== 'pending' || signal.aborted) return;
      rec.status = 'running';
      rec.startedAt = new Date().toISOString();
      this.emit(rt, { type: 'node_start', runId: run.id, nodeId: node.id, name: rec.name, nodeType: node.type });
      this.persist(run, rt);
      const nodeInput = nodeInputOf(node.id);
      const ctx = this.context(workflow, run, input, nodeInput, outputs);
      const attempts = node.retry?.attempts ?? 0;
      let lastErr: unknown;
      for (let attempt = 0; attempt <= attempts; attempt++) {
        rec.attempts = attempt + 1;
        try {
          const nodeSignal = node.timeoutSeconds
            ? AbortSignal.any([signal, AbortSignal.timeout(node.timeoutSeconds * 1000)])
            : signal;
          const result = await this.executeNode(node, nodeInput, ctx, rt, nodeSignal, workflow);
          outputs.set(node.id, result.output);
          rec.status = 'done';
          rec.output = result.output;
          rec.port = result.port;
          rec.endedAt = new Date().toISOString();
          lastOutput = result.output;
          log(node.id, 'info', `completed${result.port !== 'out' ? ` (port ${result.port})` : ''}`);
          this.emit(rt, { type: 'node_end', runId: run.id, nodeId: node.id, status: 'done', output: result.output });
          this.persist(run, rt);
          resolveEdges(node.id, result.port);
          return;
        } catch (e) {
          lastErr = e;
          if (attempt < attempts) {
            log(node.id, 'warn', `attempt ${attempt + 1} failed: ${this.msg(e)}; retrying`);
            await sleep(node.retry?.delayMs ?? 500, signal).catch(() => undefined);
            if (signal.aborted) break;
            continue;
          }
        }
      }

      const message = this.msg(lastErr);
      rec.status = 'error';
      rec.error = message;
      rec.endedAt = new Date().toISOString();
      log(node.id, 'error', message);
      this.emit(rt, { type: 'node_end', runId: run.id, nodeId: node.id, status: 'error', error: message });
      if (node.onError === 'continue' && !signal.aborted) {
        const hasErrorPort = (outgoing.get(node.id) ?? []).some((e) => e.fromPort === 'error');
        outputs.set(node.id, { error: message });
        resolveEdges(node.id, hasErrorPort ? 'error' : 'out');
        this.persist(run, rt);
        return;
      }
      fatal = `Node "${rec.name}" failed: ${message}`;
      abort.abort();
      this.persist(run, rt);
    };

    await new Promise<void>((resolve) => {
      const pump = (): void => {
        if (fatal || signal.aborted) {
          if (active === 0) resolve();
          return;
        }
        while (ready.length && active < workflow.settings.concurrency && !fatal && !signal.aborted) {
          const id = ready.shift()!;
          const node = workflow.nodes.find((n) => n.id === id);
          if (!node) continue;
          active++;
          void execute(node).finally(() => { active--; pump(); });
        }
        if (active === 0) resolve();
      };
      pump();
    });
    rt.signal?.removeEventListener('abort', onAbort);

    const ends = workflow.nodes.filter((n) => n.type === 'end' && run.nodes[n.id]!.status === 'done');
    run.output = ends.length > 1 ? ends.map((n) => outputs.get(n.id)) : ends.length === 1 ? outputs.get(ends[0]!.id) : lastOutput;
    for (const n of workflow.nodes) if (run.nodes[n.id]!.status === 'pending') run.nodes[n.id]!.status = 'skipped';
    run.endedAt = new Date().toISOString();
    if (rt.signal?.aborted) {
      run.status = 'cancelled';
      run.error ??= 'Cancelled.';
    } else if (fatal) {
      run.status = 'error';
      run.error = fatal;
    } else if (abort.signal.aborted) {
      run.status = 'cancelled';
      run.error ??= 'Cancelled.';
    } else {
      run.status = 'success';
    }
    this.persist(run, rt);
    this.emit(rt, { type: 'run_end', run });
    return run;
  }

  private context(w: Workflow, run: FlowRun, input: unknown, nodeInput: unknown, outputs: Map<string, unknown>): Record<string, unknown> {
    const nodes: Record<string, unknown> = {};
    for (const [id, value] of outputs) nodes[id] = { json: value, ok: true };
    return {
      $input: input,
      $json: nodeInput,
      $vars: { ...w.variables },
      $nodes: nodes,
      $workflow: { id: w.id, name: w.name },
      $run: { id: run.id, workflowId: w.id },
    };
  }

  private async executeNode(node: FlowNode, input: unknown, ctx: Record<string, unknown>, rt: FlowRuntime, signal: AbortSignal, workflow: Workflow): Promise<NodeResult> {
    const core = rt.core;
    const cfg = renderDeep(node.config, ctx) as Record<string, unknown>;
    switch (node.type) {
      case 'start': return { output: input, port: 'out' };
      case 'end': return { output: input, port: 'out' };
      case 'delay': {
        const ms = Math.min(60_000, Math.max(0, Number(cfg.ms ?? 1000)));
        await sleep(ms, signal);
        return { output: input, port: 'out' };
      }
      case 'transform': {
        const set = cfg.set ?? cfg.values ?? {};
        const base = cfg.mergeInput === false ? {} : isObject(input) ? input : {};
        return { output: { ...base, ...(isObject(set) ? set : {}) }, port: 'out' };
      }
      case 'merge': {
        const values = Array.isArray(input) ? input : [input];
        const strategy = String(cfg.strategy ?? 'array');
        if (strategy === 'object') {
          const obj: Record<string, unknown> = {};
          values.forEach((v, i) => { obj[`input${i}`] = v; });
          return { output: obj, port: 'out' };
        }
        return { output: values.length === 1 ? values[0] : values, port: 'out' };
      }
      case 'condition': {
        const raw = node.config.expression;
        let value: unknown;
        try {
          value = typeof raw === 'boolean' ? raw : typeof raw === 'string' && raw.includes('{{') ? cfg.expression : evaluate(String(raw ?? 'false'), ctx);
        } catch (e) {
          if (e instanceof ExpressionError) throw new TamasError(`Condition error: ${e.message}`);
          throw e;
        }
        return { output: { value: Boolean(value), input }, port: value ? 'true' : 'false' };
      }
      case 'agent': {
        const prompt = String(cfg.prompt ?? '').trim();
        if (!prompt) throw new TamasError('Agent node needs a "prompt"');
        const agent = String(cfg.agent ?? 'general');
        const ok = await this.withAgentLock(() => core.runAgent(prompt, agent, signal));
        const res = core.lastResult;
        if (!ok) throw new TamasError(core.lastError ?? 'The agent turn failed.');
        return { output: { text: res?.finalText ?? '', steps: res?.steps ?? 0, toolCalls: res?.toolCalls ?? 0, agent }, port: 'out' };
      }
      case 'mcp':
      case 'tool': {
        const name = node.type === 'mcp'
          ? (String(cfg.tool ?? '').startsWith('mcp__') ? String(cfg.tool) : mcpToolName(String(cfg.server ?? ''), String(cfg.tool ?? '')))
          : String(cfg.tool ?? '');
        const tool = core.tools.get(name);
        if (!tool) throw new TamasError(`Unknown tool "${name}". Available: ${core.tools.all().map((t) => t.name).join(', ')}`);
        const args = tool.parse(cfg.args ?? {});
        const toolCtx: ToolContext = {
          workspace: core.workspace, signal, config: core.config, agentName: 'flow', depth: 0,
          services: {
            history: core.history, search: core.search, skills: core.skills, prefs: core.prefs,
            delegate: async () => 'Agent delegation is not available inside Flow tool nodes.',
          },
        };
        const req = await tool.describe?.(args, toolCtx);
        if (req) {
          const d = await core.permissions.check(req);
          if (!d.allowed) throw new TamasError(d.reason ?? 'Permission denied.');
        }
        const r = await tool.execute(args, toolCtx);
        if (r.isError) throw new TamasError(r.content);
        return { output: { content: r.content, tool: name }, port: 'out' };
      }
      case 'script': {
        const command = String(cfg.command ?? '').trim();
        if (!command) throw new TamasError('Script node needs a "command"');
        const blocked = hardBlockReason(command);
        if (blocked) throw new TamasError(`Command blocked by TAMAS safety policy: ${blocked}`);
        const req: ActionRequest = { tool: 'flow_script', kind: 'exec', title: 'Run workflow script', target: command.slice(0, 120), preview: `$ ${command}`, command, grantKey: 'exec:flow' };
        const d = await core.permissions.check(req);
        if (!d.allowed) throw new TamasError(d.reason ?? 'Permission denied.');
        const res = await runShell(command, core.workspace, (Number(cfg.timeoutSeconds) || 120) * 1000, signal);
        const output = { code: res.code, output: res.output.trim(), timedOut: res.timedOut };
        if (res.timedOut) throw new TamasError(`Script timed out after ${Number(cfg.timeoutSeconds) || 120}s`);
        if (res.code !== 0) throw new TamasError(`Script exited with code ${res.code}: ${res.output.slice(-2000)}`);
        return { output, port: 'out' };
      }
      case 'http': {
        const url = String(cfg.url ?? '');
        const method = String(cfg.method ?? 'GET').toUpperCase();
        if (!/^https?:\/\//i.test(url)) throw new TamasError('HTTP node needs an http(s) URL');
        const allowPrivate = core.config.web.allowPrivateHosts;
        await assertSafeUrl(url, allowPrivate);
        const d = await core.permissions.check({
          tool: 'flow_http', kind: 'network', title: 'HTTP request', target: url, preview: `${method} ${url}`, grantKey: `network:${new URL(url).host}`,
        });
        if (!d.allowed) throw new TamasError(d.reason ?? 'Permission denied.');
        const body = cfg.body === undefined ? undefined : typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body);
        const headers: Record<string, string> = {};
        if (isObject(cfg.headers)) for (const [k, v] of Object.entries(cfg.headers)) headers[k] = String(v);
        if (body && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
        const res = await fetchSafe(url, { method, headers, body, signal, allowPrivate });
        const text = res.text.slice(0, MAX_HTTP_BYTES);
        let parsed: unknown = text;
        try { parsed = JSON.parse(text) as unknown; } catch { /* keep text */ }
        return { output: { status: res.status, ok: res.ok, headers: res.headers, body: parsed }, port: 'out' };
      }
      case 'subflow': {
        const id = String(cfg.workflowId ?? '');
        return { output: await this.runChild(id, cfg.input !== undefined ? cfg.input : input, rt, workflow.id, signal), port: 'out' };
      }
      case 'loop': {
        let items = renderDeep(node.config.items, ctx);
        if (typeof items === 'string') items = evaluate(items, ctx);
        if (!Array.isArray(items)) throw new TamasError('Loop node "items" must evaluate to an array');
        const id = String(cfg.workflowId ?? '');
        if (!id) return { output: { items, count: items.length }, port: 'out' };
        const limit = Math.min(5, Math.max(1, Number(cfg.concurrency) || 1));
        const results: unknown[] = new Array(items.length);
        let next = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            if (signal.aborted) throw new TamasError('Run cancelled.');
            const i = next++;
            if (i >= items.length) return;
            results[i] = await this.runChild(id, { item: items[i], index: i }, rt, workflow.id, signal);
          }
        };
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
        return { output: { items: results, count: results.length }, port: 'out' };
      }
      default:
        throw new TamasError(`Unknown node type "${(node as { type: string }).type}"`);
    }
  }

  private async runChild(id: string, input: unknown, rt: FlowRuntime, parentId: string, signal?: AbortSignal): Promise<unknown> {
    if (!id) throw new TamasError('Sub-workflow node needs a "workflowId"');
    const depth = rt.depth ?? 0;
    const ancestors = rt.ancestors ?? [];
    if (depth >= 5) throw new TamasError('Sub-workflow nesting limit reached (5)');
    if (ancestors.includes(id) || id === parentId) throw new TamasError(`Sub-workflow cycle detected: ${[...ancestors, parentId, id].join(' → ')}`);
    const child = this.store.get(id);
    if (!child) throw new TamasError(`Sub-workflow "${id}" not found`);
    const run = await this.run(child, input, { ...rt, signal: signal ?? rt.signal, trigger: 'subflow', depth: depth + 1, ancestors: [...ancestors, parentId] });
    if (run.status !== 'success') throw new TamasError(`Sub-workflow "${child.name}" ${run.status}: ${run.error ?? ''}`);
    return run.output;
  }

  /** Agent turns share one TAMAS session, so parallel agent nodes are serialized. */
  private agentLock: Promise<void> = Promise.resolve();
  private withAgentLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.agentLock.then(fn, fn);
    this.agentLock = next.then(() => undefined, () => undefined);
    return next;
  }

  private persist(run: FlowRun, rt: FlowRuntime): void {
    try { this.store.saveRun(run); } catch { /* history persistence must never break a run */ }
    rt.onRunUpdate?.(run);
  }

  private emit(rt: FlowRuntime, e: FlowEvent): void { try { rt.emit?.(e); } catch { /* ignore listener errors */ } }

  private msg(e: unknown): string {
    if (e instanceof Error) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'timed out or cancelled';
      return e.message;
    }
    return String(e);
  }
}

async function assertSafeUrl(url: string, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.some(isPrivateAddress)) throw new TamasError(`Refusing to call ${host}: it resolves to a private/loopback address (set web.allowPrivateHosts to allow).`);
}

async function fetchSafe(url: string, o: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; allowPrivate: boolean }): Promise<{ status: number; ok: boolean; headers: Record<string, string>; text: string }> {
  let current = url;
  let headers = { ...o.headers };
  const originOf = (u: string): string => new URL(u).origin;
  for (let hop = 0; hop < 4; hop++) {
    if (hop > 0) await assertSafeUrl(current, o.allowPrivate);
    const res = await fetch(current, { method: o.method, headers, body: o.body, redirect: 'manual', signal: o.signal });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await discardBody(res);
      const next = new URL(res.headers.get('location')!, current).toString();
      // Credentials must not follow a redirect to another origin.
      if (originOf(next) !== originOf(current)) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie|proxy-authorization)$/i.test(k)));
      }
      current = next;
      continue;
    }
    const text = await readCappedText(res, MAX_HTTP_BYTES);
    return { status: res.status, ok: res.ok, headers: Object.fromEntries(res.headers.entries()), text };
  }
  throw new TamasError('Too many redirects');
}
