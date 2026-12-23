import { closeSync, mkdirSync, openSync, readSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { promises as fs, type Dirent } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Atomic write: write to a temp file in the same directory, then rename over the target. */
export function atomicWriteFileSync(file: string, data: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { encoding: 'utf8', mode });
  if (mode !== undefined) { try { chmodSync(tmp, mode); } catch { /* unsupported on some platforms */ } }
  renameSync(tmp, file);
}

export function toPosix(p: string): string {
  return sep === '\\' ? p.replaceAll('\\', '/') : p;
}

/** Detect binary content by looking for NUL bytes in the first 8KB. */
export function isBinaryFileSync(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, 8192, 0);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Convert a glob (supports **, *, ?, {a,b}, [abc]) to a RegExp that matches POSIX-style relative paths. */
export function globToRegExp(glob: string): RegExp {
  let g = toPosix(glob.trim());
  if (g.startsWith('./')) g = g.slice(2);
  let re = '';
  let i = 0;
  let braceDepth = 0;
  while (i < g.length) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 2;
        if (g[i] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { braceDepth++; re += '(?:'; }
    else if (c === '}' && braceDepth > 0) { braceDepth--; re += ')'; }
    else if (c === ',' && braceDepth > 0) re += '|';
    else if (c === '[') {
      const end = g.indexOf(']', i + 1);
      if (end === -1) re += '\\[';
      else { re += '[' + g.slice(i + 1, end).replace(/\\/g, '\\\\') + ']'; i = end; }
    } else re += c.replace(/[.+^$|()\\]/g, '\\$&');
    i++;
  }
  return new RegExp('^' + re + '$', process.platform === 'win32' ? 'i' : '');
}

export const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv',
  '.tox', '.mypy_cache', '.pytest_cache', 'coverage', '.cache', '.gradle', '.idea', '.vs',
]);

interface IgnoreRule { re: RegExp; dirOnly: boolean }

export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    const anchored = line.startsWith('/') || line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    const body = globToRegExp(line).source.slice(1, -1);
    const re = new RegExp(anchored ? `^${body}(?:/.*)?$` : `^(?:.*/)?${body}(?:/.*)?$`);
    rules.push({ re, dirOnly });
  }
  return rules;
}

export interface WalkOptions {
  root: string;
  maxFiles?: number;
  maxDepth?: number;
  respectGitignore?: boolean;
  includeDirs?: boolean;
  signal?: AbortSignal;
}
export interface WalkEntry { abs: string; rel: string; isDir: boolean }

/** Walk a directory tree (sorted), skipping ignored dirs, symlinks and gitignored paths. */
export async function walk(opts: WalkOptions): Promise<WalkEntry[]> {
  const { root, maxFiles = 5000, maxDepth = 32, respectGitignore = true, includeDirs = false } = opts;
  let rules: IgnoreRule[] = [];
  if (respectGitignore) {
    try { rules = parseGitignore(await fs.readFile(join(root, '.gitignore'), 'utf8')); } catch { /* no .gitignore */ }
  }
  const out: WalkEntry[] = [];
  const ignored = (rel: string, isDir: boolean): boolean => rules.some((r) => (!r.dirOnly || isDir) && r.re.test(rel));

  async function visit(dir: string, relDir: string, depth: number): Promise<void> {
    if (out.length >= maxFiles || depth > maxDepth || opts.signal?.aborted) return;
    let entries: Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      const abs = join(dir, e.name);
      if (e.isSymbolicLink()) continue; // never follow symlinks while walking
      if (e.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(e.name) || ignored(rel, true)) continue;
        if (includeDirs) out.push({ abs, rel, isDir: true });
        await visit(abs, rel, depth + 1);
      } else if (e.isFile()) {
        if (ignored(rel, false)) continue;
        out.push({ abs, rel, isDir: false });
      }
    }
  }
  await visit(root, '', 0);
  return out;
}

export async function readTextIfExists(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch { return undefined; }
}

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} characters truncated]…\n${text.slice(text.length - tail)}`;
}
