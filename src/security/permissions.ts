import type { Config } from '../config/schema.js';
import { commandGrantKey, isSafeReadOnly, matchesTrustedPrefix } from './commands.js';

export type ToolKind = 'read' | 'write' | 'delete' | 'exec' | 'network' | 'mcp' | 'meta';

export interface ActionRequest {
  tool: string;
  kind: ToolKind;
  /** Short human title, e.g. "Edit file". */
  title: string;
  target?: string;
  /** Preview shown in the prompt (diff, command, URL ...). */
  preview?: string;
  command?: string;
  protected?: boolean;
  /** Key for "always allow for this session"; omit to forbid remembering. */
  grantKey?: string;
  warning?: string;
}

export type PromptChoice = { choice: 'yes' | 'always' | 'no'; feedback?: string };
export type ApprovalPrompt = (req: ActionRequest, canRemember: boolean) => Promise<PromptChoice>;
export interface Decision { allowed: boolean; reason?: string; auto?: boolean }

export class PermissionManager {
  private grants = new Set<string>();
  constructor(private getConfig: () => Config, private prompt: ApprovalPrompt | undefined) {}

  setPrompt(p: ApprovalPrompt | undefined): void { this.prompt = p; }
  get mode(): string { return this.getConfig().permissions.mode; }
  resetGrants(): void { this.grants.clear(); }
  listGrants(): string[] { return [...this.grants]; }

  /** Decide without prompting: 'allow' | 'ask'. Exposed for tests and the /permissions command. */
  policy(req: ActionRequest): 'allow' | 'ask' {
    const p = this.getConfig().permissions;
    if (req.protected) return 'ask';
    if (req.kind === 'delete') return 'ask';
    if (req.kind === 'read' || req.kind === 'meta') return 'allow';
    if (p.mode === 'ask') return 'ask';
    switch (req.kind) {
      case 'write': return 'allow';
      case 'network': return 'allow';
      case 'exec': {
        const cmd = req.command ?? '';
        if (isSafeReadOnly(cmd)) return 'allow';
        if (p.mode === 'trusted' && (matchesTrustedPrefix(cmd, p.trustedCommands) || p.trustedTools.includes(req.tool))) return 'allow';
        return 'ask';
      }
      case 'mcp':
        return p.mode === 'trusted' && (p.trustedTools.includes(req.tool) || p.trustedTools.includes(req.tool.split('__').slice(0, 2).join('__'))) ? 'allow' : 'ask';
      default: return 'ask';
    }
  }

  async check(req: ActionRequest): Promise<Decision> {
    if (this.policy(req) === 'allow') return { allowed: true, auto: true };
    if (!req.protected && req.kind !== 'delete' && req.grantKey && this.grants.has(req.grantKey)) return { allowed: true, auto: true };
    if (!this.prompt) return { allowed: false, reason: 'Approval is required but no interactive terminal is available. Re-run interactively or adjust permissions.' };
    const canRemember = !!req.grantKey && !req.protected && req.kind !== 'delete';
    const r = await this.prompt(req, canRemember);
    if (r.choice === 'no') return { allowed: false, reason: r.feedback ? `The user denied this action: ${r.feedback}` : 'The user denied this action.' };
    if (r.choice === 'always' && canRemember) this.grants.add(req.grantKey!);
    return { allowed: true };
  }
}

export { commandGrantKey };
