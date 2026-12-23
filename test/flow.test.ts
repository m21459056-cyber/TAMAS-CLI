import { beforeEach, describe, expect, it } from 'vitest';
import { FlowEngine, type FlowRuntime } from '../src/flow/engine.js';
import { WorkflowStore } from '../src/flow/store.js';
import { WorkflowSchema, validateWorkflow, type Workflow } from '../src/flow/schema.js';
import { cronMatches, parseCron } from '../src/flow/cron.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { makeConfig, isolate, tmp } from './helpers.js';
import type { TamasCore } from '../src/core/core.js';

beforeEach(() => { isolate(); });

function wf(nodes: unknown[], edges: unknown[], extra: Record<string, unknown> = {}): Workflow {
  return WorkflowSchema.parse({ id: `wf_${Math.random().toString(36).slice(2, 8)}`, name: 'test', nodes, edges, ...extra });
}

function fakeCore(o: { failAgentTimes?: number; alwaysFail?: boolean } = {}) {
  let failsLeft = o.alwaysFail ? 999 : (o.failAgentTimes ?? 0);
  const calls = { agent: 0 };
  const core = {
    workspace: tmp(),
    config: makeConfig(),
    permissions: { check: async () => ({ allowed: true }) },
    tools: new ToolRegistry([]),
    session: { id: 's', messages: [] },
    lastError: undefined as string | undefined,
    lastResult: { finalText: 'agent-ok', steps: 1, toolCalls: 0, stopped: 'done' },
    history: {},
    search: { search: async () => [], configured: () => false, describe: () => 'none' },
    skills: { list: () => [], get: () => undefined },
    prefs: { add: () => undefined },
    async runAgent() {
      calls.agent++;
      if (failsLeft > 0) { failsLeft--; (core as { lastError?: string }).lastError = 'agent exploded'; return false; }
      (core as { lastError?: string }).lastError = undefined;
      return true;
    },
  };
  return { core: core as unknown as TamasCore, calls };
}

async function runWorkflow(workflow: Workflow, input: unknown, core: TamasCore, store?: WorkflowStore) {
  const s = store ?? new WorkflowStore();
  const engine = new FlowEngine(s);
  const events: Array<{ type: string }> = [];
  const rt: FlowRuntime = { core, store: s, emit: (e) => events.push(e), trigger: 'manual' };
  const run = await engine.run(workflow, input, rt);
  return { run, events, store: s };
}

const START = { id: 'start', type: 'start', name: 'Start', position: { x: 0, y: 0 }, config: {} };
const END = { id: 'end', type: 'end', name: 'End', position: { x: 0, y: 0 }, config: {} };

describe('flow engine', () => {
  it('runs a linear workflow and passes transformed data to the end', async () => {
    const { core } = fakeCore();
    const workflow = wf([
      START,
      { id: 't', type: 'transform', name: 'Set', position: { x: 0, y: 0 }, config: { set: { greeting: 'hello {{ $json.name }}' } } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 't', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 't', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run, events } = await runWorkflow(workflow, { name: 'world' }, core);
    expect(run.status).toBe('success');
    expect(run.output).toEqual({ name: 'world', greeting: 'hello world' });
    expect(run.nodes.end!.status).toBe('done');
    expect(events.some((e) => e.type === 'run_end')).toBe(true);
  });

  it('branches on a condition and skips the untaken side', async () => {
    const { core } = fakeCore();
    const workflow = wf([
      START,
      { id: 'c', type: 'condition', name: 'Big?', position: { x: 0, y: 0 }, config: { expression: '$json.n > 2' } },
      { id: 'big', type: 'transform', name: 'Big', position: { x: 0, y: 0 }, config: { set: { branch: 'big' } } },
      { id: 'small', type: 'transform', name: 'Small', position: { x: 0, y: 0 }, config: { set: { branch: 'small' } } },
      { id: 'end', type: 'end', name: 'End', position: { x: 0, y: 0 }, config: {} },
    ], [
      { id: 'e1', from: 'start', to: 'c', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'c', to: 'big', fromPort: 'true', toPort: 'in' },
      { id: 'e3', from: 'c', to: 'small', fromPort: 'false', toPort: 'in' },
      { id: 'e4', from: 'big', to: 'end', fromPort: 'out', toPort: 'in' },
      { id: 'e5', from: 'small', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const big = await runWorkflow(workflow, { n: 5 }, core);
    expect(big.run.output).toMatchObject({ branch: 'big' });
    expect(big.run.nodes.small!.status).toBe('skipped');

    const small = await runWorkflow(workflow, { n: 1 }, core);
    expect(small.run.output).toMatchObject({ branch: 'small' });
    expect(small.run.nodes.big!.status).toBe('skipped');
  });

  it('runs parallel branches through a merge node', async () => {
    const { core } = fakeCore();
    const workflow = wf([
      START,
      { id: 'a', type: 'transform', name: 'A', position: { x: 0, y: 0 }, config: { set: { a: 1 } } },
      { id: 'b', type: 'transform', name: 'B', position: { x: 0, y: 0 }, config: { set: { b: 2 } } },
      { id: 'm', type: 'merge', name: 'Merge', position: { x: 0, y: 0 }, config: {} },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'a', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'start', to: 'b', fromPort: 'out', toPort: 'in' },
      { id: 'e3', from: 'a', to: 'm', fromPort: 'out', toPort: 'in' },
      { id: 'e4', from: 'b', to: 'm', fromPort: 'out', toPort: 'in' },
      { id: 'e5', from: 'm', to: 'end', fromPort: 'out', toPort: 'in' },
    ], { settings: { concurrency: 2 } });
    const { run } = await runWorkflow(workflow, {}, core);
    expect(run.status).toBe('success');
    expect(Array.isArray(run.output)).toBe(true);
    expect((run.output as unknown[]).length).toBe(2);
  });

  it('loops over items with a reusable sub-workflow', async () => {
    const { core } = fakeCore();
    const store = new WorkflowStore();
    const child = store.save(wf([
      START,
      { id: 'dbl', type: 'transform', name: 'Double', position: { x: 0, y: 0 }, config: { set: { doubled: '{{ $json.item * 2 }}', index: '{{ $json.index }}' } } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'dbl', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'dbl', to: 'end', fromPort: 'out', toPort: 'in' },
    ]));
    const parent = wf([
      START,
      { id: 'loop', type: 'loop', name: 'Each', position: { x: 0, y: 0 }, config: { items: '$input.values', workflowId: child.id, concurrency: 2 } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'loop', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'loop', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run } = await runWorkflow(parent, { values: [1, 2, 3] }, core, store);
    expect(run.status).toBe('success');
    const out = run.output as { count: number; items: Array<{ doubled: number; index: number }> };
    expect(out.count).toBe(3);
    expect(out.items.map((x) => x.doubled)).toEqual([2, 4, 6]);
  });

  it('retries a failing agent node before giving up', async () => {
    const { core, calls } = fakeCore({ failAgentTimes: 1 });
    const workflow = wf([
      START,
      { id: 'agent', type: 'agent', name: 'Ask', position: { x: 0, y: 0 }, config: { agent: 'general', prompt: 'hello' }, retry: { attempts: 2, delayMs: 1 } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'agent', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'agent', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run } = await runWorkflow(workflow, {}, core);
    expect(run.status).toBe('success');
    expect(calls.agent).toBe(2);
    expect(run.nodes.agent!.attempts).toBe(2);
    expect(run.output).toMatchObject({ text: 'agent-ok' });
  });

  it('routes failures to an error port when onError=continue', async () => {
    const { core } = fakeCore({ alwaysFail: true });
    const workflow = wf([
      START,
      { id: 'agent', type: 'agent', name: 'Ask', position: { x: 0, y: 0 }, config: { prompt: 'x' }, onError: 'continue' },
      { id: 'ok', type: 'transform', name: 'Ok', position: { x: 0, y: 0 }, config: { set: { path: 'ok' } } },
      { id: 'err', type: 'transform', name: 'Err', position: { x: 0, y: 0 }, config: { set: { path: 'error' } } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'agent', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'agent', to: 'ok', fromPort: 'out', toPort: 'in' },
      { id: 'e3', from: 'agent', to: 'err', fromPort: 'error', toPort: 'in' },
      { id: 'e4', from: 'err', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run } = await runWorkflow(workflow, {}, core);
    expect(run.status).toBe('success');
    expect(run.output).toMatchObject({ path: 'error' });
    expect(run.nodes.ok!.status).toBe('skipped');
  });

  it('calls a tool exposed by an MCP server through the mcp node', async () => {
    const { core } = fakeCore();
    const tool = {
      name: 'mcp__demo__ping', description: 'ping', kind: 'mcp' as const, parameters: {},
      parse: (a: unknown) => (a ?? {}) as Record<string, unknown>,
      label: () => 'ping',
      describe: () => ({ tool: 'mcp__demo__ping', kind: 'mcp' as const, title: 'MCP tool', grantKey: 'mcp:ping' }),
      execute: async (a: unknown) => ({ content: `pong ${(a as { x?: string }).x ?? ''}` }),
    };
    (core.tools as ToolRegistry).register(tool);
    const workflow = wf([
      START,
      { id: 'mcp', type: 'mcp', name: 'Ping', position: { x: 0, y: 0 }, config: { server: 'demo', tool: 'ping', args: { x: 'flow' } } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'mcp', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'mcp', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run } = await runWorkflow(workflow, {}, core);
    expect(run.status).toBe('success');
    expect(run.output).toMatchObject({ content: 'pong flow', tool: 'mcp__demo__ping' });
  });

  it('stops the run when a node fails and onError=stop', async () => {
    const { core } = fakeCore({ alwaysFail: true });
    const workflow = wf([
      START,
      { id: 'agent', type: 'agent', name: 'Ask', position: { x: 0, y: 0 }, config: { prompt: 'x' } },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'agent', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'agent', to: 'end', fromPort: 'out', toPort: 'in' },
    ]);
    const { run } = await runWorkflow(workflow, {}, core);
    expect(run.status).toBe('error');
    expect(run.error).toContain('agent exploded');
    expect(run.nodes.end!.status).toBe('skipped');
  });

  it('rejects cyclic workflows and reports structural problems', () => {
    const cycle = wf([
      START,
      { id: 'a', type: 'transform', name: 'A', position: { x: 0, y: 0 }, config: {} },
      END,
    ], [
      { id: 'e1', from: 'start', to: 'a', fromPort: 'out', toPort: 'in' },
      { id: 'e2', from: 'a', to: 'start', fromPort: 'out', toPort: 'in' },
    ]);
    expect(validateWorkflow(cycle).some((i) => i.level === 'error' && /cycle/i.test(i.message))).toBe(true);
  });
});

describe('cron scheduling', () => {
  it('parses fields and matches minutes/hours/weekdays', () => {
    expect(parseCron('*/15 9-17 * * 1-5').fields[0]!.has(30)).toBe(true);
    const date = new Date(2026, 10, 3, 9, 30); // Tuesday 09:30
    expect(date.getDay()).toBe(2);
    expect(cronMatches('*/15 9-17 * * 1-5', date)).toBe(true);
    expect(cronMatches('0 9 * * 1-5', date)).toBe(false);
    expect(cronMatches('* * * * *', date)).toBe(true);
  });
  it('returns false for invalid expressions instead of throwing', () => {
    expect(cronMatches('not a cron', new Date())).toBe(false);
  });
});
