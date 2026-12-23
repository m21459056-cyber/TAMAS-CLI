import type { ToolKind } from '../security/permissions.js';

/** Everything the agent engine needs from a user interface. */
export interface AgentUi {
  text(delta: string): void;
  endText(): void;
  thinking(delta: string): void;
  toolStart(info: { agent: string; depth: number; name: string; label: string; kind: ToolKind }): void;
  toolEnd(info: { name: string; ok: boolean; summary: string; depth: number; denied?: boolean }): void;
  notice(msg: string, level?: 'info' | 'warn' | 'error'): void;
  busy(label?: string): void;
  idle(): void;
}

export class NullUi implements AgentUi {
  public log: string[] = [];
  public out = '';
  text(d: string): void { this.out += d; }
  endText(): void { /* noop */ }
  thinking(): void { /* noop */ }
  toolStart(i: { name: string; label: string }): void { this.log.push(`start:${i.name}:${i.label}`); }
  toolEnd(i: { name: string; ok: boolean; summary: string; denied?: boolean }): void { this.log.push(`end:${i.name}:${i.denied ? 'denied' : i.ok ? 'ok' : 'error'}:${i.summary}`); }
  notice(m: string, l?: string): void { this.log.push(`notice:${l ?? 'info'}:${m}`); }
  busy(): void { /* noop */ }
  idle(): void { /* noop */ }
}
