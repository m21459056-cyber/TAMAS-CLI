import { homedir } from 'node:os';
import { join } from 'node:path';

const win = process.platform === 'win32';

export function configDir(): string {
  if (process.env.TAMAS_CONFIG_DIR) return process.env.TAMAS_CONFIG_DIR;
  if (win) return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'tamas');
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'tamas');
}
export function dataDir(): string {
  if (process.env.TAMAS_DATA_DIR) return process.env.TAMAS_DATA_DIR;
  if (win) return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'tamas');
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'tamas');
}
export function stateDir(): string {
  if (process.env.TAMAS_STATE_DIR) return process.env.TAMAS_STATE_DIR;
  if (win) return join(dataDir(), 'logs');
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'tamas');
}
export const globalConfigFile = (): string => join(configDir(), 'config.json');
export const secretsFile = (): string => join(configDir(), 'secrets.json');
export const preferencesFile = (): string => join(configDir(), 'preferences.json');
export const globalSkillsDir = (): string => join(configDir(), 'skills');
export const globalContextFile = (): string => join(configDir(), 'TAMAS.md');
export const sessionsDir = (): string => join(dataDir(), 'sessions');
export const backupsDir = (): string => join(dataDir(), 'backups');
export const trustFile = (): string => join(dataDir(), 'trusted-workspaces.json');
export const historyFile = (): string => join(dataDir(), 'input-history.json');
export const logFile = (): string => join(stateDir(), 'tamas.log');
export const projectDirName = '.tamas';
