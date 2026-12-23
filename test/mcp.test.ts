import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { McpManager, mcpToolName } from '../src/mcp/manager.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { PermissionManager } from '../src/security/permissions.js';
import { isolate, makeConfig, makeCtx, tmp } from './helpers.js';

isolate();
const fixture = join(process.cwd(), 'test/fixtures/mcp-server.mjs');

describe('MCP integration', () => {
  it('sanitises server and tool names into registered tool names', () => {
    expect(mcpToolName('my.server', 'read file')).toBe('mcp__my_server__read_file');
    expect(mcpToolName('fx', 'echo')).toBe('mcp__fx__echo');
  });
  it('connects to a real stdio MCP server, discovers tools and invokes them', async () => {
    const mgr = new McpManager();
    await mgr.connect({ fx: { command: process.execPath, args: [fixture] } }, tmp());
    try {
      const st = mgr.getStatus();
      expect(st).toMatchObject([{ name: 'fx', state: 'connected', tools: ['mcp__fx__echo', 'mcp__fx__explode'] }]);
      const reg = new ToolRegistry();
      mgr.getTools().forEach((t) => reg.register(t));
      expect(reg.forAgent(['mcp']).map((t) => t.name)).toEqual(['mcp__fx__echo', 'mcp__fx__explode']);
      const echo = reg.get('mcp__fx__echo')!;
      expect(echo.kind).toBe('mcp');
      expect((echo.parameters as any).required).toEqual(['text']);
      const ok = await echo.execute({ text: 'hi' }, makeCtx(tmp()));
      expect(ok).toMatchObject({ content: 'echo: hi', isError: false });
      const bad = await reg.get('mcp__fx__explode')!.execute({}, makeCtx(tmp()));
      expect(bad.isError).toBe(true);
      expect(bad.content).toContain('boom');
      // permission: MCP tools prompt by default, can be trusted explicitly
      const req = echo.describe!({ text: 'hi' }, makeCtx(tmp()))!;
      const ask = new PermissionManager(() => makeConfig(), undefined);
      expect(ask.policy(req as any)).toBe('ask');
      const trusted = new PermissionManager(() => makeConfig({ permissions: { mode: 'trusted', trustedTools: ['mcp__fx'] } }), undefined);
      expect(trusted.policy(req as any)).toBe('allow');
    } finally { await mgr.close(); }
  });
  it('records failures per server without throwing', async () => {
    const mgr = new McpManager();
    await mgr.connect({ broken: { command: 'definitely-not-a-real-binary-xyz' }, off: { command: 'x', disabled: true } }, tmp());
    const st = Object.fromEntries(mgr.getStatus().map((s) => [s.name, s]));
    expect(st.broken!.state).toBe('failed');
    expect(st.broken!.error).toBeTruthy();
    expect(st.off!.state).toBe('disabled');
    expect(mgr.getTools()).toEqual([]);
    await mgr.close();
  });
});
