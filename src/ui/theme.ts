import chalk from 'chalk';

export const GREEN = '#22c55e';
export const YELLOW = '#facc15';
export const t = {
  green: chalk.hex(GREEN),
  yellow: chalk.hex(YELLOW),
  dim: chalk.dim,
  bold: chalk.bold,
  red: chalk.red,
  cyan: chalk.cyan,
  gray: chalk.gray,
  brand: (s: string): string => chalk.hex(GREEN).bold(s),
  accent: (s: string): string => chalk.hex(YELLOW)(s),
};

export function mix(a: string, b: string, f: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return '#' + pa.map((x, i) => Math.round(x + (pb[i]! - x) * f).toString(16).padStart(2, '0')).join('');
}

export const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
/** Visible width of a string, ignoring ANSI SGR sequences. */
export const visibleWidth = (s: string): number => stripAnsi(s).length;

/** Truncate to `width` visible columns, keeping ANSI SGR sequences and closing the style. */
export function clipAnsi(s: string, width: number): string {
  let out = '';
  let vis = 0;
  for (const part of s.split(/(\u001b\[[0-9;]*m)/)) {
    if (!part) continue;
    if (/^\u001b\[[0-9;]*m$/.test(part)) { out += part; continue; }
    for (const ch of part) {
      if (vis >= width) return out + '\u001b[0m';
      out += ch;
      vis++;
    }
  }
  return out;
}
