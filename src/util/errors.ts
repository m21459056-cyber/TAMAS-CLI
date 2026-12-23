export class TamasError extends Error {
  constructor(message: string, public readonly code: string = 'TAMAS_ERROR', public readonly hint?: string) {
    super(message);
    this.name = new.target.name;
  }
}
export class ConfigError extends TamasError {
  constructor(message: string, hint?: string) { super(message, 'CONFIG_ERROR', hint); }
}
export class ProviderError extends TamasError {
  constructor(message: string, public readonly status?: number, hint?: string) { super(message, 'PROVIDER_ERROR', hint); }
}
export class ToolsUnsupportedError extends ProviderError {
  constructor(message = 'The selected model does not support native tool calling') { super(message, 400); }
}
export class PermissionDeniedError extends TamasError {
  constructor(message: string, hint?: string) { super(message, 'PERMISSION_DENIED', hint); }
}
export class ToolInputError extends TamasError {
  constructor(message: string) { super(message, 'TOOL_INPUT'); }
}
export class AbortedError extends TamasError {
  constructor(message = 'Operation aborted') { super(message, 'ABORTED'); }
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
export function isAbort(e: unknown): boolean {
  return e instanceof AbortedError || (e instanceof Error && (e.name === 'AbortError' || e.name === 'AbortedError'));
}
