import chalk from 'chalk';
import { GREEN, YELLOW, mix, t } from './theme.js';

export const LOGO_LINES = [
  '  ████████╗ █████╗ ███╗   ███╗ █████╗ ███████╗',
  '  ╚══██╔══╝██╔══██╗████╗ ████║██╔══██╗██╔════╝',
  '     ██║   ███████║██╔████╔██║███████║███████╗',
  '     ██║   ██╔══██║██║╚██╔╝██║██╔══██║╚════██║',
  '     ██║   ██║  ██║██║ ╚═╝ ██║██║  ██║███████║',
  '     ╚═╝   ╚═╝  ╚═╝╚═╝     ╚═╝╚═╝  ╚═╝╚══════╝',
];
export const TAGLINE = 'Your AI. Your Tools. Your Control.';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Green→yellow vertical gradient. */
export function renderLogo(): string[] {
  return LOGO_LINES.map((l, i) => chalk.hex(mix(GREEN, YELLOW, i / (LOGO_LINES.length - 1)))(l));
}

export async function printLogo(out: NodeJS.WriteStream, version: string, animate: boolean): Promise<void> {
  const lines = renderLogo();
  out.write('\n');
  for (const l of lines) {
    out.write(l + '\n');
    if (animate) await sleep(60);
  }
  out.write('\n');
  const title = `  ${t.green.bold('TAMAS CLI')} ${t.dim('v' + version)}\n`;
  out.write(title);
  if (animate) {
    out.write('  ');
    for (const ch of TAGLINE) { out.write(chalk.hex(YELLOW)(ch)); await sleep(14); }
    out.write('\n');
  } else out.write(`  ${chalk.hex(YELLOW)(TAGLINE)}\n`);
}
