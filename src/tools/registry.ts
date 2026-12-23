import type { Tool } from './types.js';
import { fsTools } from './fs.js';
import { runCommand } from './exec.js';
import { webFetch, webSearch } from './web.js';
import { askUser, delegate, projectInfo, remember, useSkill } from './meta.js';

export const BUILTIN_TOOLS: Tool[] = [...fsTools, runCommand, webSearch, webFetch, projectInfo, delegate, useSkill, remember, askUser];

export class ToolRegistry {
  private tools = new Map<string, Tool>();
  constructor(initial: Tool[] = BUILTIN_TOOLS) { for (const t of initial) this.tools.set(t.name, t); }
  register(t: Tool): void { this.tools.set(t.name, t); }
  unregisterWhere(pred: (t: Tool) => boolean): void { for (const [k, t] of this.tools) if (pred(t)) this.tools.delete(k); }
  get(name: string): Tool | undefined { return this.tools.get(name); }
  all(): Tool[] { return [...this.tools.values()]; }
  /** Tools for an agent: names in `allow`, "mcp" for all MCP tools, "*" for everything. */
  forAgent(allow: string[]): Tool[] {
    return this.all().filter((t) => allow.includes('*') || allow.includes(t.name) || (allow.includes('mcp') && t.name.startsWith('mcp__')));
  }
}
