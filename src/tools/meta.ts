import { z } from 'zod';
import { defineTool, fail, ok } from './types.js';
import { analyzeProject, formatProjectInfo } from '../context/project.js';
import { errMsg } from '../util/errors.js';

export const AGENT_NAMES = ['general', 'coding', 'research', 'debugging', 'planning'] as const;

export const projectInfo = defineTool({
  name: 'project_info',
  description: 'Summarise the project: languages, manifests, build/test commands, top-level layout, README start and git branch. Call this first when you need to understand an unfamiliar project.',
  kind: 'read',
  schema: z.object({}),
  label: () => '',
  async run(_a, ctx) {
    return ok(formatProjectInfo(await analyzeProject(ctx.workspace)), 'project summary');
  },
});

export const delegate = defineTool({
  name: 'delegate',
  description: 'Hand a self-contained sub-task to a specialist agent (coding, research, debugging, planning) and receive its final report. The specialist starts with a fresh context, so include everything it needs in "task".',
  kind: 'meta',
  schema: z.object({
    agent: z.enum(AGENT_NAMES).describe('Specialist to delegate to'),
    task: z.string().min(5).describe('Complete, self-contained task description'),
    context: z.string().optional().describe('Relevant facts, file paths or constraints'),
  }),
  label: (a) => `${a.agent}: ${a.task.slice(0, 60)}`,
  async run(a, ctx) {
    if (ctx.depth >= 1) return fail('Delegation is not available from a delegated agent; complete this task yourself.');
    try { return ok(await ctx.services.delegate(a.agent, a.task, a.context, ctx), `${a.agent} finished`); }
    catch (e) { return fail(`Delegation failed: ${errMsg(e)}`); }
  },
});

export const useSkill = defineTool({
  name: 'use_skill',
  description: 'Load the full instructions of a named skill (see the skill list in your system prompt) and follow them for the current task.',
  kind: 'meta',
  schema: z.object({ name: z.string() }),
  label: (a) => a.name,
  async run(a, ctx) {
    const s = ctx.services.skills.get(a.name);
    if (!s) return fail(`Unknown skill "${a.name}". Available: ${ctx.services.skills.list().map((x) => x.name).join(', ') || '(none)'}`);
    return ok(`# Skill: ${s.name}\n${s.dir ? `(skill directory: ${s.dir})\n` : ''}\n${s.instructions}`, `loaded ${s.name}`);
  },
});

export const remember = defineTool({
  name: 'remember',
  description: 'Persist a short note about the user\'s stable preferences or project conventions so it is available in future sessions. Only use when the user asks you to remember something or states a lasting preference.',
  kind: 'meta',
  schema: z.object({ note: z.string().min(3).max(500), scope: z.enum(['user', 'project']).optional() }),
  label: (a) => a.note.slice(0, 60),
  async run(a, ctx) {
    ctx.services.prefs.add(a.note, a.scope ?? 'user');
    return ok(`Saved ${a.scope ?? 'user'} note.`, 'saved');
  },
});

export const askUser = defineTool({
  name: 'ask_user',
  description: 'Ask the user a clarifying question and wait for the answer. Use sparingly, only when you cannot proceed sensibly otherwise.',
  kind: 'meta',
  schema: z.object({ question: z.string().min(3) }),
  label: (a) => a.question.slice(0, 70),
  async run(a, ctx) {
    if (!ctx.services.askUser) return ok('No interactive user is available. Proceed with the most reasonable assumption and state it.', 'no user');
    return ok(`User answered: ${await ctx.services.askUser(a.question)}`, 'answered');
  },
});
