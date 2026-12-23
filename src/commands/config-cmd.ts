import { globalConfigFile } from '../config/paths.js';
import { getByPath, parseValue, type ConfigManager } from '../config/store.js';
import { secretsFile } from '../config/paths.js';

const SENSITIVE = /key|token|secret|password|authorization|credential/i;
/** Mask credential-like values (and every value under a "headers" object) before printing configuration. */
function mask(v: unknown, inHeaders = false): unknown {
  if (Array.isArray(v)) return v.map((x) => mask(x, inHeaders));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, mask(val, inHeaders || k === 'headers' || k === 'env')]));
  }
  return typeof v === 'string' && v && inHeaders ? '[hidden]' : v;
}
function maskKeys(v: unknown): unknown {
  return JSON.parse(JSON.stringify(mask(v), (k, val) => (SENSITIVE.test(k) && typeof val === 'string' && !/Env$/.test(k) ? '[hidden]' : val)));
}

/** Non-interactive config operations shared by `tamas config` and `/config`. Returns text to print. */
export function configCommand(cfg: ConfigManager, args: string[]): string {
  const [action = 'show', key, ...rest] = args;
  switch (action) {
    case 'show': return JSON.stringify(maskKeys(cfg.get()), null, 2);
    case 'path': return `global:  ${globalConfigFile()}\nproject: ${cfg.projectFile}\nsecrets: ${secretsFile()}`;
    case 'get': {
      if (!key) return 'Usage: config get <key>';
      const v = getByPath(cfg.get(), key);
      if (v === undefined) return `(not set) ${key}`;
      // A single string leaf (e.g. ...headers.Authorization) must be masked too, not only objects.
      const sensitive = SENSITIVE.test(key) || /(^|\.)(headers|env)(\.|$)/.test(key);
      if (typeof v === 'string') return sensitive ? '[hidden]' : v;
      return JSON.stringify(maskKeys(v), null, 2);
    }
    case 'set': {
      if (!key || rest.length === 0) return 'Usage: config set <key> <value>   (value may be JSON, e.g. permissions.trustedCommands \'["npm test"]\')';
      if (/api[_-]?key|secret|token/i.test(key) && !/Env$/.test(key)) return 'API keys are not stored in config files. Use `/provider key <id>` or set the provider\'s API key environment variable.';
      cfg.setGlobal(key, parseValue(rest.join(' ')));
      return `Set ${key} = ${JSON.stringify(parseValue(rest.join(' ')))}`;
    }
    case 'unset': {
      if (!key) return 'Usage: config unset <key>';
      cfg.unsetGlobal(key);
      return `Removed ${key} from the global config`;
    }
    case 'reset': cfg.resetGlobal(); return 'Global configuration reset to defaults (secrets are kept).';
    default: return `Unknown config action "${action}". Use: show | get | set | unset | path | reset | setup`;
  }
}
