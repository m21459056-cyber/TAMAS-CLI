import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PermissionDeniedError } from '../util/errors.js';
import { globToRegExp, toPosix } from '../util/fsutil.js';

export const DEFAULT_PROTECTED = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', '.npmrc', '.netrc', '.pypirc',
  'credentials.json', 'secrets.json', 'service-account*.json', '.git/**', '.ssh/**', '.aws/**', '.gnupg/**', '.tamas/secrets*', '.tamas/trusted*',
];

/** realpath of the nearest existing ancestor, with the not-yet-existing remainder appended (defeats symlink escapes on new files). */
export function realish(p: string): string {
  let cur = p;
  const rest: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...rest.reverse()); } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

export interface ResolvedPath { abs: string; rel: string; inside: boolean; /** Path of the real target relative to the workspace (follows symlinks). */ realRel: string }

export function resolvePath(workspace: string, input: string, extraAllowed: string[] = []): ResolvedPath {
  if (typeof input !== 'string' || input.length === 0) throw new PermissionDeniedError('Path must be a non-empty string');
  if (input.includes('\0')) throw new PermissionDeniedError('Path contains a NUL byte');
  const root = realish(resolve(workspace));
  const abs = resolve(workspace, input);
  const real = realish(abs);
  const inside = within(root, real);
  if (!inside) {
    const allowed = extraAllowed.some((e) => within(realish(resolve(workspace, e)), real));
    if (!allowed) {
      throw new PermissionDeniedError(
        `Path "${input}" is outside the workspace (${workspace}). Access is blocked.`,
        'Use a path inside the project, or add the directory to permissions.extraAllowedPaths.',
      );
    }
  }
  const rel = toPosix(relative(resolve(workspace), abs)) || '.';
  const realRel = inside ? (toPosix(relative(root, real)) || '.') : rel;
  return { abs, rel, inside, realRel };
}

export function isProtectedPath(rel: string, extraPatterns: string[] = []): boolean {
  const p = toPosix(rel).replace(/^\.\//, '');
  const base = basename(p);
  for (const pat of [...DEFAULT_PROTECTED, ...extraPatterns]) {
    const re = globToRegExp(pat);
    if (pat.includes('/')) {
      if (re.test(p)) return true;
      // "dir/**" also protects the directory itself and nested dirs
      if (pat.endsWith('/**') && (p === pat.slice(0, -3) || p.includes('/' + pat.slice(0, -2)) )) return true;
    } else if (re.test(base)) return true;
  }
  return false;
}
