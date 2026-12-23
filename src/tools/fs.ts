import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { defineTool, fail, ok, type ToolContext } from './types.js';
import type { ActionRequest } from '../security/permissions.js';
import { isProtectedPath, resolvePath } from '../security/paths.js';
import { atomicWriteFileSync, globToRegExp, isBinaryFileSync, walk } from '../util/fsutil.js';
import { ToolInputError } from '../util/errors.js';

const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_LINES = 2000;
const MAX_OUT = 100_000;

const rp = (ctx: ToolContext, p: string) => resolvePath(ctx.workspace, p, ctx.config.permissions.extraAllowedPaths);
/** Protected either by its visible name or by the real file it points at (symlinks). */
const prot = (ctx: ToolContext, rel: string, realRel?: string): boolean =>
  isProtectedPath(rel, ctx.config.permissions.protectedPatterns) ||
  (!!realRel && realRel !== rel && isProtectedPath(realRel, ctx.config.permissions.protectedPatterns));

function diffPreview(oldText: string, newText: string, maxLines = 14): string {
  const o = oldText.split('\n');
  const n = newText.split('\n');
  const fmt = (arr: string[], sign: string) => {
    const shown = arr.slice(0, maxLines).map((l) => `${sign} ${l}`);
    if (arr.length > maxLines) shown.push(`${sign} … (${arr.length - maxLines} more lines)`);
    return shown;
  };
  return [...fmt(o, '-'), ...fmt(n, '+')].join('\n');
}

export const readFile = defineTool({
  name: 'read_file',
  description: 'Read a text file from the workspace. Returns lines prefixed with line numbers ("N<TAB>text"; the prefix is NOT part of the file). Use start_line/end_line for large files.',
  kind: 'read',
  schema: z.object({
    path: z.string().describe('File path relative to the workspace root'),
    start_line: z.number().int().min(1).optional().describe('First line to read (1-based)'),
    end_line: z.number().int().min(1).optional().describe('Last line to read (inclusive)'),
  }),
  label: (a) => a.path,
  describe(a, ctx) {
    const r = rp(ctx, a.path);
    if (!prot(ctx, r.rel, r.realRel)) return null;
    return { tool: 'read_file', kind: 'read', title: 'Read protected file', target: r.rel, protected: true, warning: 'This file may contain secrets.' } satisfies ActionRequest;
  },
  async run(a, ctx) {
    const r = rp(ctx, a.path);
    let st;
    try { st = await fs.stat(r.abs); } catch { return fail(`File not found: ${a.path}`); }
    if (st.isDirectory()) return fail(`${a.path} is a directory. Use list_dir instead.`);
    if (st.size > MAX_READ_BYTES) return fail(`File is too large (${st.size} bytes). Use search_files or run_command (e.g. head/tail) for a slice.`);
    if (isBinaryFileSync(r.abs)) return fail(`${a.path} looks like a binary file; refusing to read it as text.`);
    const lines = (await fs.readFile(r.abs, 'utf8')).split('\n');
    const total = lines.length;
    const start = a.start_line ?? 1;
    const end = Math.min(a.end_line ?? total, start + MAX_LINES - 1, total);
    if (start > total) return fail(`start_line ${start} is beyond the end of the file (${total} lines).`);
    let out = lines.slice(start - 1, end).map((l, i) => `${start + i}\t${l}`).join('\n');
    let note = '';
    if (out.length > MAX_OUT) { out = out.slice(0, MAX_OUT); note = '\n…[output truncated by size]'; }
    if (end < total) note += `\n[showing lines ${start}-${end} of ${total}; call again with start_line=${end + 1} to continue]`;
    return ok(out + note, `${end - start + 1} lines`);
  },
});

export const writeFile = defineTool({
  name: 'write_file',
  description: 'Create a new file or completely overwrite an existing file with the given content. Prefer edit_file for small changes to existing files. Parent directories are created automatically.',
  kind: 'write',
  schema: z.object({ path: z.string().describe('File path relative to the workspace root'), content: z.string().describe('Full file content') }),
  label: (a) => a.path,
  async describe(a, ctx) {
    const r = rp(ctx, a.path);
    if (!r.inside) throw new ToolInputError('Writing outside the workspace is not allowed.');
    let existing: string | undefined;
    try {
      const st = await fs.stat(r.abs);
      if (st.isDirectory()) throw new ToolInputError(`${a.path} is a directory.`);
      existing = await fs.readFile(r.abs, 'utf8');
    } catch (e) {
      if (e instanceof ToolInputError) throw e;
      // Only a missing file means "create"; an unreadable existing file must not be previewed as new.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ToolInputError(`Cannot inspect ${a.path}: ${(e as Error).message}`);
    }
    const preview = existing === undefined
      ? `New file (${a.content.split('\n').length} lines)\n` + a.content.split('\n').slice(0, 15).map((l) => `+ ${l}`).join('\n')
      : `Overwrite (${existing.split('\n').length} → ${a.content.split('\n').length} lines)\n` + diffPreview(existing.split('\n').slice(0, 6).join('\n'), a.content.split('\n').slice(0, 6).join('\n'), 6);
    return { tool: 'write_file', kind: 'write', title: existing === undefined ? 'Create file' : 'Overwrite file', target: r.rel, preview, protected: prot(ctx, r.rel, r.realRel), grantKey: 'write' };
  },
  async run(a, ctx) {
    const r = rp(ctx, a.path);
    if (!r.inside) return fail('Writing outside the workspace is not allowed.');
    await ctx.services.history.record(r.abs, r.rel, 'write');
    atomicWriteFileSync(r.abs, a.content);
    return ok(`Wrote ${a.content.length} characters (${a.content.split('\n').length} lines) to ${r.rel}`, `wrote ${r.rel}`);
  },
});

async function planEdit(a: { path: string; old_string: string; new_string: string; replace_all?: boolean }, ctx: ToolContext) {
  const r = rp(ctx, a.path);
  if (!r.inside) throw new ToolInputError('Editing outside the workspace is not allowed.');
  let text: string;
  try { text = await fs.readFile(r.abs, 'utf8'); } catch { throw new ToolInputError(`File not found: ${a.path}. Use write_file to create it.`); }
  if (!a.old_string) throw new ToolInputError('old_string must not be empty (use write_file to create or overwrite files).');
  if (a.old_string === a.new_string) throw new ToolInputError('old_string and new_string are identical.');
  const count = text.split(a.old_string).length - 1;
  if (count === 0) throw new ToolInputError('old_string was not found. It must match the file exactly, including whitespace and indentation (without the line-number prefixes shown by read_file). Re-read the file and try again.');
  if (count > 1 && !a.replace_all) throw new ToolInputError(`old_string matches ${count} places. Add more surrounding context to make it unique, or set replace_all=true.`);
  const next = a.replace_all ? text.split(a.old_string).join(a.new_string) : text.replace(a.old_string, () => a.new_string);
  return { r, text, next, count };
}

export const editFile = defineTool({
  name: 'edit_file',
  description: 'Edit an existing file by replacing an exact string. old_string must match the file exactly and be unique unless replace_all is true.',
  kind: 'write',
  schema: z.object({
    path: z.string(),
    old_string: z.string().describe('Exact text to replace (must be unique in the file)'),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().optional().describe('Replace every occurrence'),
  }),
  label: (a) => a.path,
  async describe(a, ctx) {
    const { r, count } = await planEdit(a, ctx);
    return { tool: 'edit_file', kind: 'write', title: 'Edit file', target: r.rel, preview: `${count} replacement${count > 1 ? 's' : ''}\n` + diffPreview(a.old_string, a.new_string), protected: prot(ctx, r.rel, r.realRel), grantKey: 'write' };
  },
  async run(a, ctx) {
    const { r, next, count } = await planEdit(a, ctx);
    await ctx.services.history.record(r.abs, r.rel, 'edit');
    atomicWriteFileSync(r.abs, next);
    return ok(`Edited ${r.rel} (${count} replacement${count > 1 ? 's' : ''})`, `edited ${r.rel}`);
  },
});

export const deleteFile = defineTool({
  name: 'delete_file',
  description: 'Delete a file (or a directory when recursive=true). Always requires explicit user approval.',
  kind: 'delete',
  schema: z.object({ path: z.string(), recursive: z.boolean().optional().describe('Required to delete a directory') }),
  label: (a) => a.path,
  async describe(a, ctx) {
    const r = rp(ctx, a.path);
    if (!r.inside) throw new ToolInputError('Deleting outside the workspace is not allowed.');
    if (r.rel === '.') throw new ToolInputError('Refusing to delete the workspace root.');
    let st;
    try { st = await fs.lstat(r.abs); } catch { throw new ToolInputError(`Not found: ${a.path}`); }
    let preview = st.isDirectory() ? '' : `Delete file (${st.size} bytes). A backup is kept so /undo can restore it.`;
    if (st.isDirectory()) {
      if (!a.recursive) throw new ToolInputError(`${a.path} is a directory; pass recursive=true to delete it.`);
      const files = await walk({ root: r.abs, maxFiles: 10000, respectGitignore: false });
      preview = `Delete directory with ${files.length}${files.length >= 10000 ? '+' : ''} files. This cannot be undone.`;
    }
    return { tool: 'delete_file', kind: 'delete', title: 'Delete', target: r.rel, preview, protected: prot(ctx, r.rel, r.realRel), warning: 'Destructive operation' };
  },
  async run(a, ctx) {
    const r = rp(ctx, a.path);
    const st = await fs.lstat(r.abs);
    if (st.isDirectory()) {
      if (!a.recursive) return fail('Directory deletion requires recursive=true.');
      await fs.rm(r.abs, { recursive: true });
    } else {
      await ctx.services.history.record(r.abs, r.rel, 'delete');
      await fs.rm(r.abs);
    }
    return ok(`Deleted ${r.rel}`, `deleted ${r.rel}`);
  },
});

export const listDir = defineTool({
  name: 'list_dir',
  description: 'List files and directories (ignores node_modules, .git and other build/vendor directories). Directories end with "/".',
  kind: 'read',
  schema: z.object({ path: z.string().optional().describe('Directory (default: workspace root)'), depth: z.number().int().min(1).max(5).optional().describe('How many levels to show (default 1)') }),
  label: (a) => a.path ?? '.',
  describe(a, ctx) { rp(ctx, a.path ?? '.'); return null; },
  async run(a, ctx) {
    const r = rp(ctx, a.path ?? '.');
    let st;
    try { st = await fs.stat(r.abs); } catch { return fail(`Not found: ${a.path ?? '.'}`); }
    if (!st.isDirectory()) return fail(`${a.path} is not a directory.`);
    const depth = a.depth ?? 1;
    const entries = await walk({ root: r.abs, maxDepth: depth - 1, includeDirs: true, maxFiles: 400 });
    const lines = entries.map((e) => e.rel + (e.isDir ? '/' : ''));
    return ok(lines.length ? lines.join('\n') + (lines.length >= 400 ? '\n…[truncated at 400 entries]' : '') : '(empty directory)', `${lines.length} entries`);
  },
});

export const globFiles = defineTool({
  name: 'glob',
  description: 'Find files by glob pattern, e.g. "**/*.ts" or "src/**/test_*.py". A pattern without "/" matches file names anywhere.',
  kind: 'read',
  schema: z.object({ pattern: z.string(), path: z.string().optional().describe('Directory to search in (default: workspace root)') }),
  label: (a) => a.pattern,
  describe(a, ctx) { rp(ctx, a.path ?? '.'); return null; },
  async run(a, ctx) {
    const r = rp(ctx, a.path ?? '.');
    const pat = a.pattern.includes('/') ? a.pattern : `**/${a.pattern}`;
    const re = globToRegExp(pat);
    const files = await walk({ root: r.abs, maxFiles: 20000 });
    const hits = files.filter((f) => re.test(f.rel)).slice(0, 300).map((f) => f.rel);
    return ok(hits.length ? hits.join('\n') : 'No files matched.', `${hits.length} files`);
  },
});

export const searchFiles = defineTool({
  name: 'search_files',
  description: 'Search file contents with a regular expression (like grep -rn). Returns "path:line: text". Skips binary, ignored and protected files.',
  kind: 'read',
  schema: z.object({
    pattern: z.string().describe('JavaScript regular expression'),
    path: z.string().optional().describe('Directory or file to search (default: workspace root)'),
    glob: z.string().optional().describe('Only search files matching this glob, e.g. "**/*.ts"'),
    ignore_case: z.boolean().optional(),
    max_results: z.number().int().min(1).max(500).optional(),
  }),
  label: (a) => a.pattern,
  describe(a, ctx) { rp(ctx, a.path ?? '.'); return null; },
  async run(a, ctx) {
    let re: RegExp;
    try { re = new RegExp(a.pattern, a.ignore_case ? 'i' : ''); } catch (e) { return fail(`Invalid regular expression: ${(e as Error).message}`); }
    const r = rp(ctx, a.path ?? '.');
    const st = await fs.stat(r.abs).catch(() => undefined);
    if (!st) return fail(`Not found: ${a.path}`);
    const gre = a.glob ? globToRegExp(a.glob.includes('/') ? a.glob : `**/${a.glob}`) : undefined;
    const files = st.isFile() ? [{ abs: r.abs, rel: r.rel }] : (await walk({ root: r.abs, maxFiles: 20000, signal: ctx.signal })).map((f) => ({ abs: f.abs, rel: r.rel === '.' || st.isFile() ? f.rel : `${r.rel}/${f.rel}` }));
    const max = a.max_results ?? 100;
    const out: string[] = [];
    for (const f of files) {
      if (ctx.signal.aborted || out.length >= max) break;
      if (gre && !gre.test(f.rel)) continue;
      if (prot(ctx, f.rel)) continue;
      try {
        const s = await fs.stat(f.abs);
        if (s.size > 1_000_000 || isBinaryFileSync(f.abs)) continue;
        const lines = (await fs.readFile(f.abs, 'utf8')).split('\n');
        for (let i = 0; i < lines.length && out.length < max; i++) {
          if (re.test(lines[i]!)) out.push(`${f.rel}:${i + 1}: ${lines[i]!.trim().slice(0, 300)}`);
        }
      } catch { /* unreadable file */ }
    }
    return ok(out.length ? out.join('\n') + (out.length >= max ? `\n…[stopped at ${max} results]` : '') : 'No matches.', `${out.length} matches`);
  },
});

export const fsTools = [readFile, writeFile, editFile, deleteFile, listDir, globFiles, searchFiles];
export { dirname };
