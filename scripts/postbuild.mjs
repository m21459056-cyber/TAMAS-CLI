import { chmodSync, cpSync, existsSync, rmSync } from 'node:fs';

const cli = new URL('../dist/cli.js', import.meta.url);
if (existsSync(cli)) { try { chmodSync(cli, 0o755); } catch { /* not supported on this platform */ } }

// Ship the GUI and Flow editors next to the compiled server (dist/web) so `tamas gui`/`flow` work
// from a global install without extra build steps.
const web = new URL('../web/', import.meta.url);
const target = new URL('../dist/web/', import.meta.url);
if (existsSync(web)) {
  rmSync(target, { recursive: true, force: true });
  cpSync(web, target, { recursive: true });
}
