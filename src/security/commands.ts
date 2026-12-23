/** Static analysis of shell commands for permission decisions. This is a policy aid, not a sandbox. */

const META = /[;&|<>`$()\n\r\\%^!]/;
export const hasShellMeta = (cmd: string): boolean => META.test(cmd);

export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

const HARD_BLOCK: Array<[RegExp, string]> = [
  [/\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z]+\s+)*(?:--no-preserve-root\s+)?(?:\/|~|\$HOME|\*|\/\*|\.\.?)(?:\s|$)/, 'recursive delete of a root, home or wildcard path'],
  [/\bmkfs(\.\w+)?\b/, 'filesystem formatting'],
  [/\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|disk|mmcblk)/, 'raw disk write'],
  [/>\s*\/dev\/(?:sd|nvme|hd|disk)/, 'raw disk write'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb'],
  [/\b(?:curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i, 'piping a download into a shell'],
  [/\b(?:curl|wget|iwr|irm)\b[^\n]*\|\s*(?:iex|Invoke-Expression|pwsh|powershell)\b/i, 'piping a download into a shell'],
  [/\bchmod\s+(?:-R\s+)?[0-7]{3,4}\s+\/(?:\s|$)/, 'recursive permission change on root'],
  [/\bformat\s+[a-z]:/i, 'disk formatting'],
  [/\b(?:del|rmdir|rd)\b[^\n]*\s\/s\b[^\n]*\s[a-z]:\\(?:\s|$)/i, 'recursive delete of a drive root'],
  [/Remove-Item\b[^\n]*-Recurse[^\n]*\s[A-Za-z]:\\?(?:\s|$)/i, 'recursive delete of a drive root'],
  [/\b(?:shutdown|reboot|halt|poweroff)\b/, 'system power command'],
  [/\bsudo\b/, 'privilege escalation (sudo)'],
];

export function hardBlockReason(cmd: string): string | undefined {
  for (const [re, why] of HARD_BLOCK) if (re.test(cmd)) return why;
  return undefined;
}

const SAFE_SIMPLE = new Set(['ls', 'pwd', 'echo', 'whoami', 'date', 'which', 'where', 'dir', 'uname', 'hostname']);
const SAFE_GIT = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame']);
const VERSION_FLAGS = new Set(['--version', '-v', '-V', 'version']);

/** Commands that cannot modify state and cannot read protected files. Auto-approved in restricted mode. */
export function isSafeReadOnly(cmd: string): boolean {
  if (hasShellMeta(cmd)) return false;
  const t = tokenize(cmd);
  if (!t.length) return false;
  const [bin, sub] = t as [string, string | undefined];
  if (SAFE_SIMPLE.has(bin)) return true;
  if (bin === 'git') {
    if (!sub || !SAFE_GIT.has(sub)) return false;
    // `git branch` can mutate (-D/-m/-f): only the listing forms are read-only.
    if (sub === 'branch') {
      const rest = t.slice(2);
      if (rest.some((x) => !/^(?:--list|-l|-a|--all|-r|--remotes|-v|-vv|--verbose|--show-current|--no-color)$/.test(x))) return false;
    }
    return !t.some((a) => a === '--output' || a.startsWith('--output=') || a === '--ext-diff' || a === '-c' || a === '--exec-path');
  }
  if (['node', 'npm', 'pnpm', 'yarn', 'python', 'python3', 'tsc', 'cargo', 'go', 'java', 'git'].includes(bin) && t.length === 2 && VERSION_FLAGS.has(sub ?? '')) return true;
  return false;
}

export function matchesTrustedPrefix(cmd: string, trusted: string[]): boolean {
  if (hasShellMeta(cmd)) return false;
  const t = tokenize(cmd);
  return trusted.some((p) => {
    const pt = tokenize(p);
    return pt.length > 0 && pt.length <= t.length && pt.every((x, i) => x === t[i]);
  });
}

/** Key used for "always allow this session"; undefined when the command is compound and cannot be generalised. */
export function commandGrantKey(cmd: string): string | undefined {
  if (hasShellMeta(cmd)) return undefined;
  const t = tokenize(cmd);
  if (!t.length) return undefined;
  const second = t[1] && !t[1].startsWith('-') ? ` ${t[1]}` : '';
  return `exec:${t[0]}${second}`;
}

/** Remove credentials from the environment handed to child processes. */
export function sanitizedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/i.test(k) || k.startsWith('TAMAS_')) continue;
    out[k] = v;
  }
  return out;
}
