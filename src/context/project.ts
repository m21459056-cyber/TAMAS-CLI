import { promises as fs, existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { walk } from '../util/fsutil.js';

const LANGS: Record<string, string> = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript', '.mjs': 'JavaScript', '.py': 'Python', '.rs': 'Rust', '.go': 'Go',
  '.java': 'Java', '.kt': 'Kotlin', '.cs': 'C#', '.cpp': 'C++', '.cc': 'C++', '.c': 'C', '.h': 'C/C++', '.rb': 'Ruby', '.php': 'PHP', '.swift': 'Swift',
  '.sh': 'Shell', '.ps1': 'PowerShell', '.html': 'HTML', '.css': 'CSS', '.scss': 'CSS', '.md': 'Markdown', '.json': 'JSON', '.yml': 'YAML', '.yaml': 'YAML', '.ino': 'Arduino',
};

export interface ProjectInfo {
  root: string;
  name: string;
  manifests: string[];
  languages: Array<{ name: string; files: number }>;
  scripts: Record<string, string>;
  commands: { install?: string; build?: string; test?: string; lint?: string; run?: string };
  tree: string[];
  readmeHead?: string;
  gitBranch?: string;
  fileCount: number;
}

export async function analyzeProject(root: string): Promise<ProjectInfo> {
  const files = await walk({ root, maxFiles: 8000 });
  const counts = new Map<string, number>();
  for (const f of files) {
    const l = LANGS[extname(f.rel).toLowerCase()];
    if (l && l !== 'JSON' && l !== 'Markdown' && l !== 'YAML') counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const languages = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, n]) => ({ name, files: n }));
  const manifestNames = ['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'Makefile', 'CMakeLists.txt', 'Gemfile', 'composer.json', 'platformio.ini', 'Dockerfile'];
  const manifests = manifestNames.filter((m) => existsSync(join(root, m)));
  let name = basename(root);
  let scripts: Record<string, string> = {};
  const commands: ProjectInfo['commands'] = {};
  if (manifests.includes('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string; scripts?: Record<string, string> };
      name = pkg.name ?? name;
      scripts = pkg.scripts ?? {};
      const pm = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : 'npm';
      commands.install = `${pm} install`;
      if (scripts.build) commands.build = `${pm} run build`;
      if (scripts.test) commands.test = pm === 'npm' ? 'npm test' : `${pm} test`;
      if (scripts.lint) commands.lint = `${pm} run lint`;
      if (scripts.start) commands.run = pm === 'npm' ? 'npm start' : `${pm} start`;
    } catch { /* malformed package.json */ }
  }
  if (manifests.includes('Cargo.toml')) Object.assign(commands, { build: 'cargo build', test: 'cargo test' });
  if (manifests.includes('go.mod')) Object.assign(commands, { build: 'go build ./...', test: 'go test ./...' });
  if (manifests.some((m) => ['pyproject.toml', 'requirements.txt', 'setup.py'].includes(m))) { commands.test ??= 'pytest'; commands.install ??= existsSync(join(root, 'requirements.txt')) ? 'pip install -r requirements.txt' : 'pip install -e .'; }
  if (manifests.includes('Makefile')) commands.build ??= 'make';
  const top = await walk({ root, maxDepth: 1, includeDirs: true, maxFiles: 120 });
  const tree = top.map((e) => e.rel + (e.isDir ? '/' : ''));
  let readmeHead: string | undefined;
  for (const r of ['README.md', 'README.txt', 'README']) {
    try { readmeHead = (await fs.readFile(join(root, r), 'utf8')).split('\n').slice(0, 30).join('\n'); break; } catch { /* next */ }
  }
  let gitBranch: string | undefined;
  try { const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim(); gitBranch = head.startsWith('ref:') ? head.replace(/^ref:\s*refs\/heads\//, '') : head.slice(0, 8); } catch { /* not a git repo */ }
  return { root, name, manifests, languages, scripts, commands, tree, readmeHead, gitBranch, fileCount: files.length };
}

export function formatProjectInfo(p: ProjectInfo): string {
  const lines = [`Project: ${p.name}`, `Root: ${p.root}`, `Files (excluding ignored): ${p.fileCount}`];
  if (p.gitBranch) lines.push(`Git branch: ${p.gitBranch}`);
  if (p.languages.length) lines.push(`Languages: ${p.languages.map((l) => `${l.name} (${l.files})`).join(', ')}`);
  if (p.manifests.length) lines.push(`Manifests: ${p.manifests.join(', ')}`);
  const cmds = Object.entries(p.commands).map(([k, v]) => `  ${k}: ${v}`);
  if (cmds.length) lines.push('Commands:', ...cmds);
  lines.push('Top-level layout:', ...p.tree.map((t) => `  ${t}`));
  if (p.readmeHead) lines.push('README (start):', ...p.readmeHead.split('\n').map((l) => `  ${l}`));
  return lines.join('\n');
}
