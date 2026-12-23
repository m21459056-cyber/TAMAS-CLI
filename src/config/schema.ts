import { z } from 'zod';

export const PROVIDER_TYPES = ['ollama', 'openai-compatible', 'anthropic', 'gemini'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const ProviderConfigSchema = z.object({
  type: z.enum(PROVIDER_TYPES),
  baseUrl: z.string().min(1).optional(),
  apiKeyEnv: z.string().optional(),
  defaultModel: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  numCtx: z.number().int().positive().optional(),
  think: z.boolean().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  authStyle: z.enum(['x-api-key', 'bearer']).optional(),
  temperature: z.number().min(0).max(2).optional(),
  local: z.boolean().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const PERMISSION_MODES = ['ask', 'restricted', 'trusted'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const McpServerSchema = z
  .object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    disabled: z.boolean().optional(),
  })
  .refine((s) => !!s.command !== !!s.url, { message: 'MCP server needs exactly one of "command" or "url"' });
export type McpServerConfig = z.infer<typeof McpServerSchema>;

/** A shell command exposed to the agents as a tool, defined entirely by the user in config. */
export const CustomToolArgSchema = z.object({
  type: z.enum(['string', 'number', 'boolean']).default('string'),
  description: z.string().optional(),
  required: z.boolean().optional(),
});
export const CustomToolSchema = z.object({
  description: z.string().min(1),
  command: z.string().min(1),
  args: z.record(z.string(), CustomToolArgSchema).default({}),
  timeoutSeconds: z.number().int().min(1).max(900).optional(),
});
export type CustomToolConfig = z.infer<typeof CustomToolSchema>;

export const ConfigSchema = z.object({
  activeProvider: z.string().default('ollama'),
  activeModel: z.string().default(''),
  activeAgent: z.string().default('general'),
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  permissions: z
    .object({
      mode: z.enum(PERMISSION_MODES).default('ask'),
      trustedCommands: z.array(z.string()).default([]),
      trustedTools: z.array(z.string()).default([]),
      protectedPatterns: z.array(z.string()).default([]),
      extraAllowedPaths: z.array(z.string()).default([]),
    })
    .prefault({}),
  context: z
    .object({
      maxTokens: z.number().int().min(2048).default(32768),
      compactThreshold: z.number().min(0.3).max(0.95).default(0.75),
      autoRetrieve: z.boolean().default(true),
      retrieveTopK: z.number().int().min(0).max(10).default(3),
      projectFiles: z.array(z.string()).default(['TAMAS.md', 'AGENTS.md']),
    })
    .prefault({}),
  agents: z
    .record(
      z.string(),
      z.object({
        provider: z.string().optional(),
        model: z.string().optional(),
        maxSteps: z.number().int().min(1).max(200).optional(),
        systemPromptAppend: z.string().optional(),
      }),
    )
    .default({}),
  search: z
    .object({
      provider: z.enum(['none', 'tavily', 'brave', 'searxng', 'duckduckgo']).default('none'),
      baseUrl: z.string().optional(),
      apiKeyEnv: z.string().optional(),
      maxResults: z.number().int().min(1).max(20).default(5),
    })
    .prefault({}),
  web: z.object({ allowPrivateHosts: z.boolean().default(false) }).prefault({}),
  mcp: z.object({ servers: z.record(z.string(), McpServerSchema).default({}) }).prefault({}),
  /** User-defined shell tools (see docs/CUSTOM-TOOLS.md). Only honoured from trusted config. */
  tools: z.object({ custom: z.record(z.string(), CustomToolSchema).default({}) }).prefault({}),
  /** Optional USD prices per 1M tokens, keyed by "provider/model", "model" or "*". Used only for reporting. */
  pricing: z
    .record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) }))
    .default({}),
  ui: z
    .object({
      animation: z.boolean().default(true),
      showThinking: z.boolean().default(false),
      showUsage: z.boolean().default(true),
    })
    .prefault({}),
  maxSteps: z.number().int().min(1).max(200).default(40),
});
export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_RAW_CONFIG = {
  activeProvider: 'ollama',
  providers: {
    ollama: { type: 'ollama', baseUrl: 'http://localhost:11434', local: true },
    local: { type: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', local: true },
    openai: { type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-4.1' },
    anthropic: { type: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-5' },
    gemini: { type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-flash' },
  },
} as const;

/** Environment variables that are checked (in order) when a provider has no apiKeyEnv configured. */
export const FALLBACK_KEY_ENV: Record<string, string[]> = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
};
