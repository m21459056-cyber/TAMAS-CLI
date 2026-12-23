import { z } from 'zod';
import type { Config } from '../config/schema.js';
import type { ActionRequest, ToolKind } from '../security/permissions.js';
import { ToolInputError } from '../util/errors.js';
import type { FileHistory } from './history.js';

export interface SearchResult { title: string; url: string; snippet: string }
export interface SkillInfo { name: string; description: string; instructions: string; source: string; dir?: string }

export interface Services {
  history: FileHistory;
  search: { search(q: string, max?: number, signal?: AbortSignal): Promise<SearchResult[]>; configured(): boolean; describe(): string };
  skills: { get(name: string): SkillInfo | undefined; list(): SkillInfo[] };
  prefs: { add(note: string, scope: 'user' | 'project'): void };
  delegate(agent: string, task: string, context: string | undefined, parent: ToolContext): Promise<string>;
  askUser?(question: string): Promise<string>;
}

export interface ToolContext {
  workspace: string;
  signal: AbortSignal;
  config: Config;
  agentName: string;
  depth: number;
  services: Services;
}

export interface ToolResult {
  content: string;
  /** Short one-line summary for the terminal. */
  summary?: string;
  isError?: boolean;
}

export interface Tool<A = any> {
  name: string;
  description: string;
  kind: ToolKind;
  parameters: Record<string, unknown>;
  parse(raw: unknown): A;
  /** Validate the call and build the permission request. Return null when no approval is ever needed. Throw to reject. */
  describe?(args: A, ctx: ToolContext): Promise<ActionRequest | null> | ActionRequest | null;
  /** One-line display of the invocation. */
  label(args: A): string;
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

export function defineTool<S extends z.ZodObject<any>>(def: {
  name: string;
  description: string;
  kind: ToolKind;
  schema: S;
  label: (a: z.infer<S>) => string;
  describe?: Tool<z.infer<S>>['describe'];
  run: (a: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
}): Tool<z.infer<S>> {
  const json = z.toJSONSchema(def.schema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return {
    name: def.name,
    description: def.description,
    kind: def.kind,
    parameters: json,
    parse(raw: unknown) {
      const res = def.schema.safeParse(raw ?? {});
      if (!res.success) {
        const issues = res.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
        throw new ToolInputError(`Invalid arguments for ${def.name}: ${issues}`);
      }
      return res.data;
    },
    describe: def.describe,
    label: def.label,
    execute: def.run,
  };
}

export const ok = (content: string, summary?: string): ToolResult => ({ content, summary });
export const fail = (content: string): ToolResult => ({ content, summary: content.split('\n')[0], isError: true });
