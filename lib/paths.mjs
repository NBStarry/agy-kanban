// Path resolution shared by the MCP server, hooks and the sidecar.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_NAME = 'agy-kanban';
export const GLOBAL_WORKSPACE = '__global__';

// Unexpanded placeholders (e.g. a literal "${PLUGIN_DATA}") must not be used as paths.
function usable(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('${');
}

export function resolveDataDir(opts = {}) {
  if (usable(opts.dataDir)) return path.resolve(opts.dataDir.trim());
  const env = process.env;
  if (usable(env.AGY_KANBAN_DATA_DIR)) return path.resolve(env.AGY_KANBAN_DATA_DIR.trim());
  if (usable(env.PLUGIN_DATA)) {
    const resolved = path.resolve(env.PLUGIN_DATA.trim());
    if (path.basename(resolved) === PLUGIN_NAME) return resolved;
  }
  const exe = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (usable(exe) && /sidecar_data[\\/][^\\/]+[\\/][^\\/]+[\\/]data[\\/]?$/.test(exe.trim())) {
    return path.resolve(exe.trim(), '../../../..', 'plugin_data', PLUGIN_NAME);
  }
  if (usable(env.ANTIGRAVITY_APP_DATA_DIR)) {
    return path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim()), 'plugin_data', PLUGIN_NAME);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
}

export function getBrainDir(opts = {}) {
  if (usable(opts.brainDir)) return path.resolve(opts.brainDir.trim());
  const env = process.env;
  if (usable(env.AGY_KANBAN_BRAIN_DIR)) return path.resolve(env.AGY_KANBAN_BRAIN_DIR.trim());
  const exe = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (usable(exe) && /sidecar_data[\\/][^\\/]+[\\/][^\\/]+[\\/]data[\\/]?$/.test(exe.trim())) {
    return path.resolve(exe.trim(), '../../../..', 'brain');
  }
  if (usable(env.ANTIGRAVITY_APP_DATA_DIR)) {
    return path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim()), 'brain');
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

export const getStoreFilePath = (opts = {}) => path.join(resolveDataDir(opts), 'store.json');
export const getLockFilePath = (opts = {}) => path.join(resolveDataDir(opts), 'store.lock');
export const getActivityFilePath = (opts = {}) => path.join(resolveDataDir(opts), 'activity.jsonl');
export const getInjectedStatePath = (opts = {}) => path.join(resolveDataDir(opts), 'injected-sessions.json');
export const getHookStatePath = (opts = {}) => path.join(resolveDataDir(opts), 'hook-state.json');
export const getSyncStatePath = (opts = {}) => path.join(resolveDataDir(opts), 'sync-state.json');
export const getFeishuCachePath = (opts = {}) => path.join(resolveDataDir(opts), 'feishu-cache.json');

export function normalizeWorkspaceKey(rawPathOrUri) {
  if (rawPathOrUri === null || rawPathOrUri === undefined) return GLOBAL_WORKSPACE;
  let value = String(rawPathOrUri).trim();
  if (!value || value === GLOBAL_WORKSPACE) return GLOBAL_WORKSPACE;
  if (/^file:/i.test(value)) {
    try { value = fileURLToPath(value); } catch {
      value = value.replace(/^file:\/\//i, '');
      try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    }
  } else if (/%[0-9a-f]{2}/i.test(value)) {
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
  }
  if (value === '~' || value.startsWith('~/')) value = path.join(os.homedir(), value.slice(1));
  value = path.normalize(value);
  while (value.length > 1 && /[\\/]$/.test(value) && !/^[a-zA-Z]:[\\/]$/.test(value)) value = value.slice(0, -1);
  return value || GLOBAL_WORKSPACE;
}

export function workspaceDisplayName(workspaceKey) {
  if (!workspaceKey || workspaceKey === GLOBAL_WORKSPACE) return '全局 / 未绑定项目';
  return path.basename(workspaceKey) || workspaceKey;
}
