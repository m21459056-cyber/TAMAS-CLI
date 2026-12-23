import chalk from 'chalk';
import { highlightCode } from './highlight.js';
import { GREEN, YELLOW } from './theme.js';

const code = chalk.hex(YELLOW);

function inlineText(s: string): string {
  return s
    .replace(/\*\*([^*]+?)\*\*/g, (_, x: string) => chalk.bold(x))
    .replace(/__([^_]+?)__/g, (_, x: string) => chalk.bold(x))
    .replace(/(?<![\w*])\*(?![\s*])([^*]+?)(?<![\s*])\*(?![\w*])/g, (_, x: string) => chalk.italic(x))
    .replace(/(?<![\w])_(?![\s_])([^_]+?)(?<![\s_])_(?![\w])/g, (_, x: string) => chalk.italic(x))
    .replace(/~~([^~]+?)~~/g, (_, x: string) => chalk.strikethrough(x))
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, txt: string, url: string) => `${chalk.underline(txt)} ${chalk.dim(`(${url})`)}`);
}

export function renderInline(line: string): string {
  return line.split(/(`[^`\n]+`)/).map((p, i) => (i % 2 ? code(p.slice(1, -1)) : inlineText(p))).join('');
}

/** Incremental line-oriented Markdown renderer: feed streamed deltas, complete lines are rendered as they arrive. */
export class MarkdownStream {
  private buf = '';
  private inCode = false;
  private lang = '';
  constructor(private write: (s: string) => void, private indent = '  ') {}

  push(delta: string): void {
    this.buf += delta;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this.write(this.render(line) + '\n');
    }
  }
  end(): void {
    if (this.buf) { this.write(this.render(this.buf) + '\n'); this.buf = ''; }
    if (this.inCode) { this.write(`${this.indent}${chalk.dim('└─')}\n`); this.inCode = false; }
  }
  get pending(): boolean { return this.buf.length > 0 || this.inCode; }

  private render(l: string): string {
    const ind = this.indent;
    const fence = l.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/);
    if (fence) {
      if (!this.inCode) { this.inCode = true; this.lang = fence[2] ?? ''; return `${ind}${chalk.dim('┌─')}${this.lang ? ' ' + chalk.hex(GREEN)(this.lang) : ''}`; }
      this.inCode = false;
      return `${ind}${chalk.dim('└─')}`;
    }
    if (this.inCode) return `${ind}${chalk.dim('│')} ${highlightCode(l, this.lang)}`;
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) return `${ind}${h[1]!.length === 1 ? chalk.bold.underline.hex(YELLOW)(renderInline(h[2]!)) : h[1]!.length === 2 ? chalk.bold.hex(GREEN)(renderInline(h[2]!)) : chalk.bold(renderInline(h[2]!))}`;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) return `${ind}${chalk.dim('─'.repeat(40))}`;
    const b = l.match(/^(\s*)[-*+]\s+(.*)$/);
    if (b) return `${ind}${b[1]}${chalk.hex(GREEN)('•')} ${renderInline(b[2]!)}`;
    const n = l.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (n) return `${ind}${n[1]}${chalk.hex(GREEN)(n[2] + '.')} ${renderInline(n[3]!)}`;
    const q = l.match(/^\s*>\s?(.*)$/);
    if (q) return `${ind}${chalk.dim('▎')} ${chalk.italic(renderInline(q[1]!))}`;
    if (/^\s*\|.*\|\s*$/.test(l)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) return `${ind}${chalk.dim(l.replace(/[-:]/g, '─').replace(/\|/g, '┼'))}`;
      return `${ind}${renderInline(l).replace(/\|/g, chalk.dim('│'))}`;
    }
    return `${ind}${renderInline(l)}`;
  }
}

export function renderMarkdown(text: string, indent = '  '): string {
  let out = '';
  const s = new MarkdownStream((x) => { out += x; }, indent);
  s.push(text.endsWith('\n') ? text : text + '\n');
  s.end();
  return out;
}
