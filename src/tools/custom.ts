import { z } from 'zod';
import type { Config, CustomToolConfig } from '../config/schema.js';
import { runShell } from './exec.js';
import { defineTool, fail, ok, type Tool } from './types.js';
import { hardBlockReason, sanitizedEnv } from '../security/commands.js';
import { BUILTIN_TOOLS } from './registry.js';
import { PermissionDeniedError, ToolInputError } from '../util/errors.js';
import { truncateMiddle } from '../util/fsutil.js';

const NAME_RE = /^[a-z][a-z0-9_]{1,31}$/;
const MAX_RESULT = 30_000;
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Placeholder names used by a command template. */
export function placeholdersOf(command: string): string[] {
  return [...new Set([...command.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!))];
}

/**
 * Quote a value so it survives the platform shell without allowing injection.
 * POSIX single quotes make every character literal. cmd.exe has no escape for `%` (it expands even
 * inside quotes) or for a literal `"` inside a quoted string, so those values are rejected at
 * validation time on Windows; they can still be passed safely through TAMAS_TOOL_ARGS.
 */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `"${value}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** cmd.exe hazards that cannot be represented safely in an inline argument. */
const WINDOWS_UNQUOTABLE = /[%"\r\n\0]/;

function assertShellSafe(name: string, v: unknown): void {
  if (process.platform !== 'win32' || typeof v !== 'string') return;
  if (WINDOWS_UNQUOTABLE.test(v)) {
    throw new ToolInputError(
      `Argument "${name}" contains %, a double quote or a control character, which cmd.exe cannot quote safely. ` +
      'Pass this value through the TAMAS_TOOL_ARGS environment variable (JSON) instead.',
    );
  }
}

/** Substitute ${name} placeholders with shell-quoted argument values. */
export function renderCommand(template: string, args: Record<string, unknown>, platform: NodeJS.Platform = process.platform): string {
  return template.replace(PLACEHOLDER_RE, (whole, name: string) => {
    if (!(name in args)) return whole;
    const v = args[name];
    return shellQuote(typeof v === 'string' ? v : String(v), platform);
  });
}

function argSchema(def: CustomToolConfig): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, a] of Object.entries(def.args)) {
    properties[name] = { type: a.type, ...(a.description ? { description: a.description } : {}) };
    if (a.required) required.push(name);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

function validateArgs(def: CustomToolConfig, raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolInputError('Arguments must be a JSON object.');
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(def.args)) {
    const v = input[name];
    if (v === undefined || v === null) {
      if (spec.required) throw new ToolInputError(`Missing required argument "${name}".`);
      continue;
    }
    if (spec.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) throw new ToolInputError(`Argument "${name}" must be a number.`);
    if (spec.type === 'boolean' && typeof v !== 'boolean') throw new ToolInputError(`Argument "${name}" must be a boolean.`);
    if (spec.type === 'string' && typeof v !== 'string') throw new ToolInputError(`Argument "${name}" must be a string.`);
    assertShellSafe(name, v);
    out[name] = v;
  }
  const unknown = Object.keys(input).filter((k) => !(k in def.args));
  if (unknown.length) throw new ToolInputError(`Unknown argument(s): ${unknown.join(', ')}. Defined: ${Object.keys(def.args).join(', ') || '(none)'}.`);
  // A placeholder that has no value would reach the shell as a literal "${name}"; refuse instead.
  const missing = placeholdersOf(def.command).filter((n) => out[n] === undefined);
  if (missing.length) throw new ToolInputError(`Missing required argument(s) used by the command: ${missing.join(', ')}.`);
  return out;
}

/**
 * Turn `tools.custom` entries from the config into first-class tools.
 * They run through the same permission layer as run_command: they can be blocked by the safety
 * policy, are never auto-approved in `ask` mode, and are only read from trusted config.
 */
export function customTools(cfg: Config): { tools: Tool[]; errors: string[] } {
  const tools: Tool[] = [];
  const errors: string[] = [];
  for (const [name, def] of Object.entries(cfg.tools.custom)) {
    if (!NAME_RE.test(name)) { errors.push(`custom tool "${name}": name must be lowercase letters, digits or _ (2-32 chars, starting with a letter)`); continue; }
    if (BUILTIN_TOOLS.some((t) => t.name === name)) {
      errors.push(`custom tool "${name}": this name is reserved by a built-in tool`);
      continue;
    }
    const undefinedPlaceholders = placeholdersOf(def.command).filter((p) => !(p in def.args));
    if (undefinedPlaceholders.length) {
      errors.push(`custom tool "${name}": ${undefinedPlaceholders.map((p) => '${' + p + '}').join(', ')} has no matching argument definition`);
      continue;
    }
    const tool = defineTool({
      name,
      description: `[custom tool] ${def.description}${Object.keys(def.args).length ? ` Arguments: ${Object.entries(def.args).map(([n, a]) => `${n}${a.required ? '' : '?'}`).join(', ')}.` : ''}`,
      kind: 'exec',
      schema: z.object({}).passthrough(),
      label: (a) => {
        const rendered = renderCommand(def.command, a as Record<string, unknown>);
        return rendered.length > 90 ? `${rendered.slice(0, 87)}…` : rendered;
      },
      describe(a) {
        const args = (a ?? {}) as Record<string, unknown>;
        const cmd = renderCommand(def.command, args);
        const why = hardBlockReason(cmd);
        if (why) throw new PermissionDeniedError(`Custom tool command blocked by TAMAS safety policy: ${why}.`, 'Define a safer command in tools.custom.');
        return {
          tool: name, kind: 'exec', title: `Custom tool: ${name}`, target: def.command.slice(0, 160),
          preview: `$ ${cmd}${Object.keys(args).length ? `\narguments: ${JSON.stringify(args)}` : ''}`,
          command: cmd, grantKey: `exec:custom:${name}`,
        };
      },
      async run(raw, ctx) {
        const args = validateArgs(def, raw);
        const cmd = renderCommand(def.command, args);
        const why = hardBlockReason(cmd);
        if (why) return fail(`Blocked by TAMAS safety policy: ${why}`);
        const res = await runShell(cmd, ctx.workspace, (def.timeoutSeconds ?? 120) * 1000, ctx.signal, {
          ...sanitizedEnv(process.env),
          TAMAS_TOOL_NAME: name,
          TAMAS_TOOL_ARGS: JSON.stringify(args),
        });
        const text = res.output.trim();
        const body = `${text || '(no output)'}\n[${res.aborted ? 'aborted by user' : res.timedOut ? `timed out after ${def.timeoutSeconds ?? 120}s` : `exit code ${res.code}`}]`;
        const content = truncateMiddle(body, MAX_RESULT);
        return res.code === 0 && !res.timedOut && !res.aborted ? ok(content, 'exit 0') : { content, summary: `exit ${res.code ?? 'error'}`, isError: true };
      },
    });
    // The JSON schema for the model comes from the config-defined arguments, not from zod.
    tool.parameters = argSchema(def);
    tool.parse = (raw: unknown) => validateArgs(def, raw ?? {});
    tools.push(tool);
  }
  return { tools, errors };
}
