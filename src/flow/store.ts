import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../config/paths.js';
import { atomicWriteFileSync } from '../util/fsutil.js';
import { TamasError } from '../util/errors.js';
import {
  WorkflowSchema, emptyWorkflow, validateWorkflow, type ValidationIssue, type Workflow, type WorkflowSummary,
} from './schema.js';

export interface FlowNodeRun {
  id: string;
  type: string;
  name: string;
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped';
  startedAt?: string;
  endedAt?: string;
  attempts: number;
  output?: unknown;
  error?: string;
  port?: string;
}

export interface FlowLogEntry { at: string; level: 'info' | 'warn' | 'error'; nodeId?: string; message: string }

export interface FlowRun {
  id: string;
  workflowId: string;
  workflowName: string;
  status: 'running' | 'success' | 'error' | 'cancelled';
  trigger: 'manual' | 'schedule' | 'webhook' | 'subflow' | 'api';
  startedAt: string;
  endedAt?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  nodes: Record<string, FlowNodeRun>;
  logs: FlowLogEntry[];
}

const ID_RE = /^[A-Za-z0-9_-]{3,64}$/;

const safeId = (id: string): string => {
  if (!ID_RE.test(id)) throw new TamasError(`Invalid workflow/run id "${id}"`);
  return id;
};

const runId = (): string => `run_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 7)}`;

/** Local-first persistence for workflows and their execution history (JSON files under the data dir). */
export class WorkflowStore {
  public readonly root: string;
  private readonly workflowsDir: string;
  private readonly runsDir: string;

  constructor(root?: string) {
    this.root = root ?? join(dataDir(), 'flow');
    this.workflowsDir = join(this.root, 'workflows');
    this.runsDir = join(this.root, 'runs');
    mkdirSync(this.workflowsDir, { recursive: true });
    mkdirSync(this.runsDir, { recursive: true });
  }

  private wfFile(id: string): string { return join(this.workflowsDir, `${safeId(id)}.json`); }
  private runFile(id: string): string { return join(this.runsDir, `${safeId(id)}.json`); }

  list(): WorkflowSummary[] {
    const out: WorkflowSummary[] = [];
    for (const f of readdirSync(this.workflowsDir).filter((x) => x.endsWith('.json'))) {
      try {
        const w = WorkflowSchema.parse(JSON.parse(readFileSync(join(this.workflowsDir, f), 'utf8')));
        out.push({ id: w.id, name: w.name, description: w.description, nodeCount: w.nodes.length, triggers: w.triggers, createdAt: w.createdAt, updatedAt: w.updatedAt });
      } catch { /* skip corrupt file */ }
    }
    return out.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  get(id: string): Workflow | undefined {
    const file = this.wfFile(id);
    if (!existsSync(file)) return undefined;
    try { return WorkflowSchema.parse(JSON.parse(readFileSync(file, 'utf8'))); }
    catch (e) { throw new TamasError(`Workflow "${id}" is invalid: ${(e as Error).message}`); }
  }

  /** Validate and persist; returns the validated workflow with timestamps. */
  save(input: unknown): Workflow {
    const parsed = WorkflowSchema.safeParse(input);
    if (!parsed.success) throw new TamasError(`Invalid workflow: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const w = parsed.data;
    const issues = validateWorkflow(w);
    const errors = issues.filter((i) => i.level === 'error');
    if (errors.length) throw new TamasError(`Workflow has errors: ${errors.map((e) => e.message).join('; ')}`);
    w.updatedAt = new Date().toISOString();
    w.createdAt ??= w.updatedAt;
    atomicWriteFileSync(this.wfFile(w.id), JSON.stringify(w, null, 2) + '\n');
    return w;
  }

  create(name?: string): Workflow { return this.save(emptyWorkflow(name)); }

  remove(id: string): boolean {
    const file = this.wfFile(id);
    if (!existsSync(file)) return false;
    unlinkSync(file);
    return true;
  }

  issues(id: string): ValidationIssue[] {
    const w = this.get(id);
    return w ? validateWorkflow(w) : [{ level: 'error', message: `Workflow "${id}" not found` }];
  }

  // ---- runs ----

  newRun(w: Workflow, input: unknown, trigger: FlowRun['trigger']): FlowRun {
    const nodes: Record<string, FlowNodeRun> = {};
    for (const n of w.nodes) nodes[n.id] = { id: n.id, type: n.type, name: n.name || n.id, status: 'pending', attempts: 0 };
    return {
      id: runId(), workflowId: w.id, workflowName: w.name, status: 'running', trigger,
      startedAt: new Date().toISOString(), input, nodes, logs: [],
    };
  }

  saveRun(run: FlowRun): void {
    const trimmed: FlowRun = { ...run, logs: run.logs.slice(-500) };
    atomicWriteFileSync(this.runFile(run.id), JSON.stringify(trimmed, null, 2) + '\n');
  }

  getRun(id: string): FlowRun | undefined {
    const file = this.runFile(id);
    if (!existsSync(file)) return undefined;
    try { return JSON.parse(readFileSync(file, 'utf8')) as FlowRun; } catch { return undefined; }
  }

  listRuns(workflowId?: string, limit = 30): FlowRun[] {
    const out: FlowRun[] = [];
    for (const f of readdirSync(this.runsDir).filter((x) => x.endsWith('.json'))) {
      try {
        const r = JSON.parse(readFileSync(join(this.runsDir, f), 'utf8')) as FlowRun;
        if (workflowId && r.workflowId !== workflowId) continue;
        out.push(r);
      } catch { /* skip */ }
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }
}
