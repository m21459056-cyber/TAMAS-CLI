export interface CommandSpec { name: string; aliases?: string[]; usage: string; description: string; group: 'Core' | 'Models' | 'Agents' | 'Workflow' | 'Project' | 'Session' | 'Safety' }

export const COMMANDS: CommandSpec[] = [
  { name: 'help', aliases: ['?', 'h'], usage: '/help [command]', description: 'Show commands and usage', group: 'Core' },
  { name: 'status', usage: '/status', description: 'Show provider, model, agent, permissions, context and integrations', group: 'Core' },
  { name: 'usage', usage: '/usage [--json]', description: 'Show token usage, context budget and (if priced) cost for this session', group: 'Core' },
  { name: 'doctor', usage: '/doctor [--offline]', description: 'Diagnose config, credentials, provider connectivity and workspace', group: 'Core' },
  { name: 'config', usage: '/config [show|get <key>|set <key> <value>|unset <key>|path|setup]', description: 'View or change configuration (setup runs the wizard)', group: 'Core' },
  { name: 'exit', aliases: ['quit', 'q'], usage: '/exit', description: 'Save the session and leave TAMAS', group: 'Core' },
  { name: 'model', usage: '/model [name] [--save]', description: 'Show or switch the model (takes effect immediately)', group: 'Models' },
  { name: 'models', usage: '/models', description: 'List models available from the active provider', group: 'Models' },
  { name: 'provider', usage: '/provider [presets | add <preset|id> [type] [url] | key <id> | remove <id> | test [id]]', description: 'List, switch, add or test providers from a preset catalog (local ⇄ cloud, no restart)', group: 'Models' },
  { name: 'agent', usage: '/agent [name]', description: 'Show or switch the active agent', group: 'Agents' },
  { name: 'agents', usage: '/agents', description: 'List the specialist agents', group: 'Agents' },
  { name: 'plan', usage: '/plan <task>', description: 'Ask the Planning Agent for a read-only implementation plan', group: 'Workflow' },
  { name: 'execute', aliases: ['exec'], usage: '/execute [notes]', description: 'Have the Coding Agent carry out the latest plan', group: 'Workflow' },
  { name: 'diff', usage: '/diff [--stat] [path]', description: 'Show the diff of every file the agent changed in this run', group: 'Workflow' },
  { name: 'undo', usage: '/undo', description: 'Revert the most recent file change made by the agent', group: 'Workflow' },
  { name: 'rewind', usage: '/rewind [turns|all]', description: 'Revert the agent changes of the last turn(s)', group: 'Workflow' },
  { name: 'compact', usage: '/compact', description: 'Summarise older conversation to free up context', group: 'Workflow' },
  { name: 'tools', usage: '/tools [reload]', description: 'List available tools and their permission class', group: 'Project' },
  { name: 'skills', usage: '/skills [list|show <n>|run <n> [task]|new <n>|reload]', description: 'Manage and invoke skills (or type /<skill-name> [task])', group: 'Project' },
  { name: 'mcp', usage: '/mcp [list|reload]', description: 'Show MCP servers and their tools', group: 'Project' },
  { name: 'init', usage: '/init', description: 'Create .tamas/config.json and TAMAS.md for this project', group: 'Project' },
  { name: 'remember', usage: '/remember [project] <note>', description: 'Save a persistent note/preference', group: 'Project' },
  { name: 'memory', usage: '/memory', description: 'List saved notes (use /forget <n> to remove one)', group: 'Project' },
  { name: 'forget', usage: '/forget <n>', description: 'Remove a saved note', group: 'Project' },
  { name: 'permissions', aliases: ['perms'], usage: '/permissions [ask|restricted|trusted | trust <cmd> | untrust <cmd> | reset]', description: 'Show or change permission mode and trusted operations', group: 'Safety' },
  { name: 'session', aliases: ['sessions'], usage: '/session [list|new|load <id>|rename <title>|delete <id>|info]', description: 'Manage conversation sessions', group: 'Session' },
  { name: 'history', usage: '/history [n]', description: 'Show your recent prompts in this session', group: 'Session' },
  { name: 'export', usage: '/export [md|json] [path]', description: 'Export this conversation as Markdown or JSON', group: 'Session' },
  { name: 'clear', aliases: ['cls'], usage: '/clear', description: 'Clear the screen and start a fresh conversation context', group: 'Session' },
];

export function findCommand(name: string): CommandSpec | undefined {
  const n = name.toLowerCase();
  return COMMANDS.find((c) => c.name === n || c.aliases?.includes(n));
}

/** Split on whitespace, honouring single/double quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] ?? m[3] ?? '');
  return out;
}

export type ParsedInput =
  | { kind: 'empty' }
  | { kind: 'message'; text: string }
  | { kind: 'command'; name: string; args: string[]; rest: string };

export function parseInput(line: string): ParsedInput {
  const t = line.trim();
  if (!t) return { kind: 'empty' };
  if (!t.startsWith('/')) return { kind: 'message', text: t };
  // A lone slash is the command prompt (help), not a message to the model.
  if (t === '/') return { kind: 'command', name: '', args: [], rest: '' };
  // "/model x" is a command; "/etc/hosts" or "//comment" are ordinary messages.
  const m = t.match(/^\/([A-Za-z?][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return { kind: 'message', text: t };
  const rest = (m[2] ?? '').trim();
  return { kind: 'command', name: m[1]!.toLowerCase(), args: splitArgs(rest), rest };
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

export function suggestCommands(name: string, candidates: string[], max = 3): string[] {
  const n = name.toLowerCase();
  const scored = candidates.map((c) => ({ c, d: c.startsWith(n) || n.startsWith(c) ? 0 : levenshtein(n, c) })).filter((x) => x.d <= 2 || x.c.includes(n));
  return scored.sort((a, b) => a.d - b.d).slice(0, max).map((x) => x.c);
}

/** readline completer for slash commands. */
export function makeCompleter(extraNames: () => string[]): (line: string) => [string[], string] {
  return (line: string) => {
    if (!line.startsWith('/') || /\s/.test(line)) return [[], line];
    const names = [...COMMANDS.map((c) => c.name), ...extraNames()].map((n) => '/' + n);
    const hits = names.filter((n) => n.startsWith(line.toLowerCase()));
    return [hits.length ? hits : names, line];
  };
}
