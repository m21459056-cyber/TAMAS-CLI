import chalk from 'chalk';
import { YELLOW } from './theme.js';
export { visibleWidth } from './theme.js';

/** One entry shown by the slash-command menu (commands and skills share this shape). */
export interface CommandMenuItem {
  name: string;
  description?: string;
  usage?: string;
  group?: string;
}

export interface MenuKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/** What the line editor should do with a key while the menu is open. */
export type MenuAction = 'up' | 'down' | 'select' | 'complete' | 'close' | 'passthrough';

/**
 * Key routing for the autocomplete menu. `select` means "apply the highlighted item and submit",
 * `complete` means "apply it and keep editing", `passthrough` means readline handles the key normally.
 */
export function menuKeyAction(open: boolean, key: MenuKey | undefined): MenuAction {
  if (!open || !key) return 'passthrough';
  if (key.ctrl || key.meta) return 'passthrough';
  switch (key.name) {
    case 'up': return 'up';
    case 'down': return 'down';
    case 'return':
    case 'enter': return 'select';
    case 'tab': return 'complete';
    case 'escape': return 'close';
    default: return 'passthrough';
  }
}

/** Rank matches: name prefix first, then name substring; description/group only when no name matches. */
export function filterMenuItems(items: CommandMenuItem[], query: string): CommandMenuItem[] {
  const q = query.toLowerCase();
  if (!q) return items.slice();
  const named: Array<{ item: CommandMenuItem; rank: number; idx: number }> = [];
  items.forEach((item, idx) => {
    const name = item.name.toLowerCase();
    if (name.startsWith(q)) named.push({ item, rank: 0, idx });
    else if (name.includes(q)) named.push({ item, rank: 1, idx });
  });
  if (!named.length) {
    items.forEach((item, idx) => {
      if (`${item.description ?? ''} ${item.group ?? ''}`.toLowerCase().includes(q)) named.push({ item, rank: 2, idx });
    });
  }
  return named.sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((x) => x.item);
}

/** Truncate to a visible width, adding an ellipsis; ANSI-free input only. */
function clip(s: string, width: number): string {
  if (width <= 0) return '';
  if (s.length <= width) return s;
  if (width === 1) return '…';
  return s.slice(0, width - 1) + '…';
}

/**
 * State of the inline slash-command suggestion list rendered above the prompt.
 * Pure logic (no terminal access) so navigation, filtering and windowing are unit-testable.
 */
export class CommandMenu {
  open = false;
  query = '';
  items: CommandMenuItem[] = [];
  filtered: CommandMenuItem[] = [];
  selected = 0;
  /** Index of the first visible row inside `filtered` (windowing for long lists). */
  offset = 0;

  constructor(public maxVisible = 8) {}

  /** Feed the current input buffer. Returns true when the menu is open afterwards. */
  update(line: string, all: CommandMenuItem[]): boolean {
    if (!line.startsWith('/') || /\s/.test(line)) { this.close(); return false; }
    this.open = true;
    this.query = line.slice(1);
    this.items = all;
    this.filtered = filterMenuItems(all, this.query);
    if (this.selected >= this.filtered.length) this.selected = Math.max(0, this.filtered.length - 1);
    this.ensureVisible();
    return true;
  }

  get current(): CommandMenuItem | undefined { return this.filtered[this.selected]; }

  /** Text inserted by Tab/Enter, e.g. "/model ". Empty when there is no match. */
  completion(withSpace = true): string {
    const c = this.current;
    return c ? `/${c.name}${withSpace ? ' ' : ''}` : '';
  }

  move(delta: number): void {
    const n = this.filtered.length;
    if (!n) return;
    this.selected = (this.selected + delta + n) % n;
    this.ensureVisible();
  }

  close(): void {
    this.open = false;
    this.query = '';
    this.filtered = [];
    this.selected = 0;
    this.offset = 0;
  }

  private ensureVisible(): void {
    const n = this.filtered.length;
    const size = Math.max(1, this.maxVisible);
    if (this.selected < this.offset) this.offset = this.selected;
    else if (this.selected >= this.offset + size) this.offset = this.selected - size + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, n - size)));
  }

  /** Lines to print above the prompt (already coloured). `width` is the terminal width. */
  render(width: number): string[] {
    if (!this.open) return [];
    const w = Math.max(16, width);
    if (!this.filtered.length) return [chalk.dim(clip(`  no matching commands for /${this.query}`, w))];
    const size = Math.max(1, this.maxVisible);
    const end = Math.min(this.filtered.length, this.offset + size);
    const out: string[] = [];
    if (this.offset > 0) out.push(chalk.dim(clip(`  ↑ ${this.offset} more`, w)));
    for (let i = this.offset; i < end; i++) {
      const item = this.filtered[i]!;
      const sel = i === this.selected;
      const arrow = sel ? chalk.hex(YELLOW)('▸') : ' ';
      const name = clip(`/${item.name}`, Math.max(1, w - 5));
      const room = w - 6 - name.length;
      const desc = room > 3 ? clip(item.description ?? item.usage ?? '', room) : '';
      out.push(`  ${arrow} ${sel ? chalk.bold.hex(YELLOW)(name) : chalk.hex(YELLOW)(name)}${desc ? '  ' + chalk.dim(desc) : ''}`);
    }
    if (end < this.filtered.length) out.push(chalk.dim(clip(`  ↓ ${this.filtered.length - end} more`, w)));
    return out;
  }
}
