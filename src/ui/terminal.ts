import chalk from 'chalk';
import type { AgentUi } from './types.js';
import { MarkdownStream } from './markdown.js';
import { GREEN, YELLOW, t } from './theme.js';
import type { ToolKind } from '../security/permissions.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Spinner {
  private timer?: NodeJS.Timeout;
  private i = 0;
  private label = '';
  private startedAt = 0;
  constructor(private out: NodeJS.WriteStream, private enabled: boolean) {}
  get active(): boolean { return !!this.timer; }
  start(label = 'working'): void {
    if (!this.enabled) return;
    this.label = label;
    if (this.timer) { this.draw(); return; }
    this.startedAt = Date.now();
    this.timer = setInterval(() => this.draw(), 90);
    this.timer.unref();
    this.draw();
  }
  private draw(): void {
    const secs = Math.floor((Date.now() - this.startedAt) / 1000);
    this.out.write(`\r\u001b[2K  ${chalk.hex(YELLOW)(FRAMES[this.i++ % FRAMES.length]!)} ${chalk.dim(this.label + (secs >= 3 ? ` ${secs}s` : '…'))}`);
  }
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.out.write('\r\u001b[2K');
  }
}

const KIND_ICON: Record<ToolKind, string> = { read: '◇', write: '✎', delete: '✖', exec: '▶', network: '◎', mcp: '⬡', meta: '◈' };

export class TerminalUi implements AgentUi {
  private md: MarkdownStream;
  private spinner: Spinner;
  private textOpen = false;
  private thinkingOpen = false;
  constructor(private out: NodeJS.WriteStream = process.stdout) {
    this.md = new MarkdownStream((s) => this.out.write(s));
    this.spinner = new Spinner(out, !!out.isTTY);
  }

  text(delta: string): void {
    this.spinner.stop();
    if (this.thinkingOpen) { this.out.write('\n'); this.thinkingOpen = false; }
    if (!this.textOpen) { this.out.write('\n'); this.textOpen = true; }
    this.md.push(delta);
  }
  endText(): void {
    this.spinner.stop();
    if (this.thinkingOpen) { this.out.write('\n'); this.thinkingOpen = false; }
    if (this.textOpen) { this.md.end(); this.textOpen = false; }
  }
  thinking(delta: string): void {
    this.spinner.stop();
    if (!this.thinkingOpen) { this.out.write(`\n  ${t.dim('✻ thinking')}\n  `); this.thinkingOpen = true; }
    this.out.write(chalk.dim.italic(delta.replace(/\n/g, '\n  ')));
  }
  toolStart(i: { agent: string; depth: number; name: string; label: string; kind: ToolKind }): void {
    this.endText();
    const pad = '  '.repeat(i.depth + 1);
    const who = i.depth > 0 ? chalk.dim(`[${i.agent}] `) : '';
    const color = i.kind === 'delete' ? chalk.red : i.kind === 'exec' ? chalk.hex(YELLOW) : chalk.hex(GREEN);
    this.out.write(`${pad}${who}${color(KIND_ICON[i.kind])} ${chalk.bold(i.name)} ${chalk.dim(i.label)}\n`);
  }
  toolEnd(i: { name: string; ok: boolean; summary: string; depth: number; denied?: boolean }): void {
    const pad = '  '.repeat(i.depth + 1) + '  ';
    const mark = i.denied ? chalk.hex(YELLOW)('⊘') : i.ok ? chalk.hex(GREEN)('✓') : chalk.red('✗');
    this.out.write(`${pad}${chalk.dim('↳')} ${mark} ${chalk.dim(i.summary.slice(0, 140))}\n`);
    this.spinner.start('thinking');
  }
  notice(msg: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.endText();
    const wasActive = this.spinner.active;
    this.spinner.stop();
    const c = level === 'error' ? chalk.red : level === 'warn' ? chalk.hex(YELLOW) : chalk.dim;
    this.out.write(`  ${c(level === 'error' ? '✗ ' + msg : level === 'warn' ? '! ' + msg : msg)}\n`);
    if (wasActive) this.spinner.start('thinking');
  }
  busy(label = 'working'): void { this.spinner.start(label); }
  idle(): void { this.spinner.stop(); }
}
