import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBindingsFilePath, getLockFilePath, normalizeWorkspaceKey, resolveDataDir } from './paths.mjs';

const statuses = new Set(['todo', 'doing', 'blocked', 'review', 'done']);
const initialBindings = () => ({
  version: 1,
  profileRules: [
    { prefix: '/Users/hanzebei/Documents/4Paradigm/具身智能团队', profile: 'jushen-team' },
    { prefix: '/Users/hanzebei/Documents/AI_Projects', profile: 'cli_aa8b0bc29a781cd4' },
  ],
  workspaces: Object.create(null),
  sessions: Object.create(null),
});

export function readBindings(opts = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(getBindingsFilePath(opts), 'utf8'));
    if (data?.version !== 1 || !Array.isArray(data.profileRules) || !isRecord(data.workspaces) || !isRecord(data.sessions)) {
      throw Object.assign(new Error('bindings.json 格式无效，未覆盖原文件。'), { code: 'bindings_invalid' });
    }
    data.workspaces = Object.assign(Object.create(null), data.workspaces);
    data.sessions = Object.assign(Object.create(null), data.sessions);
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return initialBindings();
    throw error;
  }
}

const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const validProfile = value => typeof value === 'string' && /^(?!all$)[A-Za-z0-9_.:-]{1,128}$/.test(value);

export function resolveWorkspaceProfile(workspaceKey, bindings) {
  const ws = normalizeWorkspaceKey(workspaceKey);
  const explicit = Object.hasOwn(bindings.workspaces, ws) ? bindings.workspaces[ws] : null;
  if (explicit) return validProfile(explicit.profile) ? explicit.profile : null;
  let longest = -1;
  let profile = null;
  for (const rule of bindings.profileRules) {
    if (typeof rule?.prefix !== 'string' || !path.isAbsolute(rule.prefix) || !validProfile(rule.profile)) continue;
    const prefix = normalizeWorkspaceKey(rule.prefix);
    if (prefix.length > longest && (ws === prefix || ws.startsWith(prefix === path.sep ? path.sep : prefix + path.sep))) {
      longest = prefix.length;
      profile = rule.profile;
    }
  }
  return profile;
}

/** Same cross-process lock and atomic replacement as the legacy store; never opens store.json. */
export async function mutateBindings(mutator, opts = {}) {
  fs.mkdirSync(resolveDataDir(opts), { recursive: true });
  const lock = getLockFilePath(opts);
  const deadline = Date.now() + 1200;
  for (;;) {
    try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: 'wx', mode: 0o600 }); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) {
        const stale = lock + '.stale-' + randomUUID();
        fs.renameSync(lock, stale);
        fs.rmSync(stale, { force: true });
        continue;
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (Date.now() >= deadline) throw Object.assign(new Error('看板绑定正在被另一进程更新。'), { code: 'lock_timeout' });
    await sleep(15 + Math.random() * 20);
  }
  const file = getBindingsFilePath(opts);
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const data = readBindings(opts);
    const before = JSON.stringify(data);
    const result = mutator(data);
    if (result && typeof result.then === 'function') throw new TypeError('Bindings mutator must be synchronous.');
    const after = JSON.stringify(data);
    if (before !== after) {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    return result;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } finally { fs.rmSync(lock, { force: true }); }
  }
}

export function saveWorkspaceBinding(workspaceKey, mapping, opts) {
  const ws = normalizeWorkspaceKey(workspaceKey);
  if (!validProfile(mapping?.profile)) throw new TypeError('需指定一个飞书 profile。');
  return mutateBindings(data => {
    const sections = Object.fromEntries(['todo', 'doing', 'blocked', 'review'].flatMap(role => (
      typeof mapping.sections?.[role] === 'string' && mapping.sections[role] ? [[role, mapping.sections[role]]] : []
    )));
    return (data.workspaces[ws] = {
      profile: mapping.profile,
      tasklistGuid: mapping.tasklistGuid || null,
      tasklistName: mapping.tasklistName || '',
      sections,
      updatedAt: new Date().toISOString(),
    });
  }, opts);
}

export function sessionBindings(record) {
  if (Array.isArray(record?.tasks)) return record.tasks;
  return record?.taskGuid ? [record] : [];
}

function saveSession(data, conversationId, tasks) {
  if (!tasks.length) { delete data.sessions[conversationId]; return null; }
  const record = { ...tasks[0], tasks };
  data.sessions[conversationId] = record;
  return record;
}

export function bindSession(conversationId, binding, opts) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw new TypeError('需指定 conversationId。');
  return mutateBindings(data => {
    if (!binding) { delete data.sessions[conversationId]; return null; }
    if (!validProfile(binding.profile) || typeof binding.taskGuid !== 'string' || !binding.taskGuid) {
      throw new TypeError('会话绑定需要飞书 profile 和任务 GUID。');
    }
    const now = new Date().toISOString();
    const tasks = sessionBindings(data.sessions[conversationId]);
    const previous = tasks.find(t => t.profile === binding.profile && t.taskGuid === binding.taskGuid);
    const primary = {
      profile: binding.profile,
      taskGuid: binding.taskGuid,
      tasklistGuid: binding.tasklistGuid || null,
      title: typeof binding.title === 'string' ? binding.title.slice(0, 3000) : '',
      kanbanStatus: statuses.has(binding.kanbanStatus) ? binding.kanbanStatus : 'todo',
      workspaceKey: normalizeWorkspaceKey(binding.workspaceKey),
      boundAt: previous?.boundAt || now,
      lastActiveAt: now,
      lastNotifiedKey: previous?.lastNotifiedKey || '',
    };
    const retained = tasks.filter(t => t !== previous && t.kanbanStatus !== 'done').slice(0, 19);
    return saveSession(data, conversationId, [primary, ...retained]);
  }, opts);
}

export function unbindSessionTask(conversationId, { profile, taskGuid }, opts) {
  return mutateBindings(data => {
    const tasks = sessionBindings(data.sessions[conversationId]);
    const remaining = tasks.filter(t => t.profile !== profile || t.taskGuid !== taskGuid);
    if (remaining.length === tasks.length) {
      throw Object.assign(new Error('会话未关联该任务，请刷新后重试。'), { code: 'binding_conflict' });
    }
    return saveSession(data, conversationId, remaining);
  }, opts);
}

export function findTaskSessions(profile, taskGuid, bindings) {
  return Object.entries(bindings.sessions).flatMap(([conversationId, record]) => {
    const binding = sessionBindings(record).find(t => t.profile === profile && t.taskGuid === taskGuid);
    return binding ? [{ ...binding, conversationId }] : [];
  });
}

export function updateTaskSessions(profile, taskGuid, patchOrFn, opts) {
  return mutateBindings(data => {
    for (const [conversationId, record] of Object.entries(data.sessions)) {
      const tasks = sessionBindings(record);
      const binding = tasks.find(t => t.profile === profile && t.taskGuid === taskGuid);
      if (!binding) continue;
      const patch = typeof patchOrFn === 'function' ? patchOrFn({ ...binding }, conversationId) : patchOrFn;
      const oldStatus = binding.kanbanStatus;
      for (const key of ['tasklistGuid', 'title', 'kanbanStatus', 'lastActiveAt', 'lastNotifiedKey']) {
        if (patch?.[key] !== undefined) binding[key] = patch[key];
      }
      if (binding.kanbanStatus !== oldStatus) binding.lastNotifiedKey = '';
      saveSession(data, conversationId, tasks);
    }
    return findTaskSessions(profile, taskGuid, data);
  }, opts);
}
