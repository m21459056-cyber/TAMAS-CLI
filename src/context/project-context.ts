import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { globalContextFile } from '../config/paths.js';

const CAP = 8000;
const read = (f: string): string | undefined => { try { return existsSync(f) ? readFileSync(f, 'utf8').trim().slice(0, CAP) : undefined; } catch { return undefined; } };

/** Load TAMAS.md-style instruction files: global first, then project files. */
export function loadProjectContext(workspace: string, files: string[]): string {
  const parts: string[] = [];
  const g = read(globalContextFile());
  if (g) parts.push(`## Global instructions (TAMAS.md)\n${g}`);
  for (const f of files) {
    const t = read(join(workspace, f));
    if (t) parts.push(`## Project instructions (${f})\n${t}`);
  }
  return parts.join('\n\n');
}

/** Current git branch, read directly from .git/HEAD (no subprocess, works in any repo). */
export function gitBranch(workspace: string): string | undefined {
  try {
    const head = readFileSync(join(workspace, '.git', 'HEAD'), 'utf8').trim();
    return head.startsWith('ref:') ? head.replace(/^ref:\s*refs\/heads\//, '') : head.slice(0, 8);
  } catch { return undefined; }
}
