import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { projectDirName } from '../config/paths.js';
import { analyzeProject, type ProjectInfo } from '../context/project.js';
import { atomicWriteFileSync } from '../util/fsutil.js';

export function renderTamasMd(info: ProjectInfo): string {
  const cmds = Object.entries(info.commands).map(([k, v]) => `- ${k}: \`${v}\``).join('\n');
  return `# ${info.name}

Instructions for TAMAS agents working in this repository. Edit freely; this file is loaded into every conversation.

## Overview
- Languages: ${info.languages.map((l) => l.name).join(', ') || 'n/a'}
- Manifests: ${info.manifests.join(', ') || 'none detected'}
- Files tracked (excluding ignored): ${info.fileCount}

## Commands
${cmds || '- (no build/test commands detected)'}

## Layout
${info.tree.slice(0, 40).map((x) => `- \`${x}\``).join('\n')}

## Conventions
- Make focused, minimal changes that follow the existing style.
- Run the build and tests after changing code, and report the results.
- Never commit secrets; do not read or print \`.env\` files.
`;
}

/** Create .tamas/config.json, .tamas/skills/ and TAMAS.md without overwriting existing files. Returns created paths. */
export async function initProject(workspace: string): Promise<string[]> {
  const info = await analyzeProject(workspace);
  const dir = join(workspace, projectDirName);
  mkdirSync(join(dir, 'skills'), { recursive: true });
  const created: string[] = [];
  const cfgFile = join(dir, 'config.json');
  if (!existsSync(cfgFile)) { atomicWriteFileSync(cfgFile, JSON.stringify({ activeAgent: 'general', context: { autoRetrieve: true } }, null, 2) + '\n'); created.push(cfgFile); }
  const ctxFile = join(workspace, 'TAMAS.md');
  if (!existsSync(ctxFile)) { atomicWriteFileSync(ctxFile, renderTamasMd(info)); created.push(ctxFile); }
  return created;
}
