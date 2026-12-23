import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerConfig } from '../config/schema.js';
import type { Tool } from '../tools/types.js';
import { errMsg } from '../util/errors.js';
import { logger } from '../util/logger.js';
import { VERSION } from '../version.js';
import { truncateMiddle } from '../util/fsutil.js';

export interface McpServerStatus { name: string; state: 'connected' | 'failed' | 'disabled'; tools: string[]; error?: string }

const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_');

/** Registered name of an MCP tool: both halves are sanitised to the same charset. */
export const mcpToolName = (server: string, tool: string): string => `mcp__${safe(server)}__${safe(tool)}`;

export class McpManager {
  private clients = new Map<string, Client>();
  private status = new Map<string, McpServerStatus>();
  private tools: Tool[] = [];

  /** Connect to all configured servers in parallel; failures are recorded per server and never throw. */
  async connect(servers: Record<string, McpServerConfig>, cwd: string): Promise<void> {
    await this.close();
    await Promise.all(Object.entries(servers).map(([name, cfg]) => this.connectOne(name, cfg, cwd)));
  }

  private async connectOne(name: string, cfg: McpServerConfig, cwd: string): Promise<void> {
    if (cfg.disabled) { this.status.set(name, { name, state: 'disabled', tools: [] }); return; }
    const client = new Client({ name: 'tamas-cli', version: VERSION });
    try {
      const transport = cfg.command
        ? new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) }, cwd: cfg.cwd ?? cwd, stderr: 'ignore' })
        : new StreamableHTTPClientTransport(new URL(cfg.url!), { requestInit: { headers: cfg.headers } });
      await withTimeout(client.connect(transport), 20000, `connecting to MCP server "${name}"`);
      const listed = await withTimeout(client.listTools(), 20000, `listing tools of "${name}"`);
      const names: string[] = [];
      for (const t of listed.tools) {
        const toolName = mcpToolName(name, t.name);
        names.push(toolName);
        this.tools.push(this.wrap(name, client, toolName, t.name, t.description ?? '', (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>));
      }
      this.clients.set(name, client);
      this.status.set(name, { name, state: 'connected', tools: names });
      logger.info('mcp connected', { name, tools: names.length });
    } catch (e) {
      this.status.set(name, { name, state: 'failed', tools: [], error: errMsg(e) });
      logger.warn('mcp connect failed', { name, error: errMsg(e) });
      await client.close().catch(() => undefined);
    }
  }

  private wrap(server: string, client: Client, toolName: string, remoteName: string, description: string, schema: Record<string, unknown>): Tool {
    return {
      name: toolName,
      description: `[MCP:${server}] ${description}`.slice(0, 1000),
      kind: 'mcp',
      parameters: schema,
      parse: (raw) => (raw && typeof raw === 'object' ? raw : {}),
      label: (a) => JSON.stringify(a).slice(0, 80),
      describe: (a) => ({ tool: toolName, kind: 'mcp', title: `MCP tool (${server})`, target: remoteName, preview: JSON.stringify(a, null, 2).slice(0, 600), grantKey: `mcp:${toolName}` }),
      execute: async (a, ctx) => {
        try {
          const res = await client.callTool({ name: remoteName, arguments: a as Record<string, unknown> }, undefined, { signal: ctx.signal, timeout: 120000 });
          const parts = (res.content as Array<{ type: string; text?: string }> | undefined) ?? [];
          const text = parts.map((p) => (p.type === 'text' ? p.text ?? '' : `[${p.type} content omitted]`)).join('\n') || JSON.stringify(res.structuredContent ?? {});
          return { content: truncateMiddle(text, 30000), summary: res.isError ? 'MCP error' : 'ok', isError: !!res.isError };
        } catch (e) {
          return { content: `MCP call failed: ${errMsg(e)}`, summary: 'MCP error', isError: true };
        }
      },
    };
  }

  getTools(): Tool[] { return this.tools; }
  getStatus(): McpServerStatus[] { return [...this.status.values()]; }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => undefined)));
    this.clients.clear();
    this.status.clear();
    this.tools = [];
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`Timed out ${what}`)), ms); })]).finally(() => clearTimeout(t));
}
