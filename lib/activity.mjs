// Lightweight conversation activity log written by hooks (JSONL, auto-compacted).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { withFileLock, withFileLockSync } from './lock.mjs';
import { getActivityFilePath, getHookStatePath, getInjectedStatePath, normalizeWorkspaceKey } from './paths.mjs';

const COMPACT_ABOVE = 600;
const COMPACT_TO = 400;
const COMPACT_CHECK_BYTES = 48 * 1024;
const INJECTED_CAP = 200;
const HOOK_STATE_CAP = 200;
const DRIFT_MS = 6 * 3600_000;

function writeAtomicSync(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    if (error.code !== 'EEXIST') fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function compactIfNeeded(file) {
  const { size } = fs.statSync(file);
  if (size < COMPACT_CHECK_BYTES) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (lines.length <= COMPACT_ABOVE) return;
  writeAtomicSync(file, `${lines.slice(-COMPACT_TO).join('\n')}\n`);
}

export async function appendActivity(entry = {}, opts = {}) {
  const file = getActivityFilePath(opts);
  const workspacePaths = Array.isArray(entry.workspacePaths) ? entry.workspacePaths.filter(value => typeof value === 'string' && value).slice(0, 5) : [];
  const record = {
    ts: entry.ts || new Date().toISOString(),
    event: String(entry.event || 'unknown'),
    conversationId: String(entry.conversationId || ''),
    workspacePaths,
    workspaceKey: normalizeWorkspaceKey(workspacePaths[0]),
  };
  if (entry.lastUserInput) record.lastUserInput = String(entry.lastUserInput).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (entry.terminationReason) record.terminationReason = String(entry.terminationReason);
  await withFileLock(file + '.lock', () => {
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort for existing logs */ }
    try { compactIfNeeded(file); } catch { /* compaction is best effort */ }
    activityCache = null;
  });
  return record;
}

let activityCache;
function readLines(opts) {
  try {
    const file = getActivityFilePath(opts);
    const { mtimeMs, size } = fs.statSync(file);
    if (activityCache?.file === file && activityCache.mtimeMs === mtimeMs && activityCache.size === size) return activityCache.lines;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    activityCache = { file, mtimeMs, size, lines };
    return lines;
  } catch { activityCache = null; return []; }
}

export async function readRecentActivity({ workspace, limit = 30 } = {}, opts = {}) {
  const byConversation = new Map();
  for (const entry of readLines(opts)) {
    if (!entry.conversationId) continue;
    let summary = byConversation.get(entry.conversationId);
    if (!summary) {
      summary = { conversationId: entry.conversationId, workspaceKey: entry.workspaceKey || normalizeWorkspaceKey(entry.workspacePaths?.[0]), workspacePaths: entry.workspacePaths?.slice() ?? [], lastEvent: '', lastUserInput: '', lastTs: '', startedAt: entry.ts };
      byConversation.set(entry.conversationId, summary);
    }
    if (entry.event === 'SessionStart' && entry.ts < summary.startedAt) summary.startedAt = entry.ts;
    if (entry.ts >= summary.lastTs) {
      summary.lastTs = entry.ts;
      summary.lastEvent = entry.event;
      if (entry.workspacePaths?.length) { summary.workspacePaths = entry.workspacePaths.slice(); summary.workspaceKey = entry.workspaceKey || normalizeWorkspaceKey(entry.workspacePaths[0]); }
    }
    if (entry.lastUserInput) summary.lastUserInput = entry.lastUserInput;
  }
  const workspaceKey = workspace ? normalizeWorkspaceKey(workspace) : null;
  return [...byConversation.values()]
    .filter(summary => !workspaceKey || summary.workspaceKey === workspaceKey)
    .sort((a, b) => b.lastTs.localeCompare(a.lastTs))
    .slice(0, Math.max(0, limit));
}

/** Workspace of a conversation as recorded by hooks; null when unknown. */
export async function lookupConversationWorkspace(conversationId, opts = {}) {
  if (!conversationId) return null;
  const lines = readLines(opts);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = lines[index];
    if (entry.conversationId === conversationId && entry.workspacePaths?.length) return normalizeWorkspaceKey(entry.workspacePaths[0]);
  }
  return null;
}

function readInjected(opts) {
  try {
    const data = JSON.parse(fs.readFileSync(getInjectedStatePath(opts), 'utf8'));
    return Array.isArray(data?.ids) ? data.ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

export function hasInjectedSession(conversationId, opts = {}) {
  return Boolean(conversationId) && readInjected(opts).includes(conversationId);
}

export function markInjectedSession(conversationId, opts = {}) {
  if (!conversationId) return;
  const file = getInjectedStatePath(opts);
  withFileLockSync(file + '.lock', () => {
    const ids = readInjected(opts).filter(id => id !== conversationId);
    ids.push(conversationId);
    writeAtomicSync(file, JSON.stringify({ ids: ids.slice(-INJECTED_CAP) }));
  });
}

function readHookState(opts) {
  const state = { turns: Object.create(null), bound: Object.create(null) };
  try {
    const data = JSON.parse(fs.readFileSync(getHookStatePath(opts), 'utf8'));
    for (const [id, entry] of Object.entries(data?.bound ?? {})) {
      if (!id || typeof entry?.taskKey !== 'string' || !Number.isSafeInteger(entry.turns) || entry.turns < 0) continue;
      state.bound[id] = { taskKey: entry.taskKey, turns: entry.turns,
        lastNudgeAt: Number(entry.lastNudgeAt) || 0, updatedAt: Number(entry.updatedAt) || 0 };
    }
    if (!data?.turns || typeof data.turns !== 'object' || Array.isArray(data.turns)) return state;
    for (const [id, entry] of Object.entries(data.turns)) {
      if (typeof id !== 'string' || !id || !entry || typeof entry !== 'object') continue;
      const count = Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 0;
      const nudged = entry.nudged === true;
      const updatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : '';
      const lastNudgeAt = Number.isFinite(entry.lastNudgeAt) ? entry.lastNudgeAt : (nudged ? Date.parse(updatedAt) || 0 : 0);
      const lastNudgeCount = Number.isSafeInteger(entry.lastNudgeCount) && entry.lastNudgeCount >= 0
        ? entry.lastNudgeCount : (nudged ? count : 0);
      if (count > 0 || nudged) state.turns[id] = { count, nudged, lastNudgeAt, lastNudgeCount, updatedAt };
    }
  } catch { /* missing or malformed state: start fresh */ }
  return state;
}

function mutateHookState(opts, silent, update) {
  try {
    const file = getHookStatePath(opts);
    return withFileLockSync(file + '.lock', () => {
      const state = readHookState(opts);
      const result = update(state);
      writeAtomicSync(file, JSON.stringify(state));
      return result;
    });
  } catch { return silent; }
}

export function recordBoundTurn(conversationId, taskKey, { status, boundAt, nowMs = Date.now() } = {}, opts = {}) {
  const silent = { turns: 0, shouldNudge: false };
  if (!conversationId || !taskKey) return silent;
  return mutateHookState(opts, silent, state => {
    const previous = state.bound[conversationId];
    const same = previous?.taskKey === taskKey;
    const turns = (same ? previous.turns : 0) + 1;
    const lastNudgeAt = same ? previous.lastNudgeAt : 0;
    const start = typeof boundAt === 'number' ? boundAt : Date.parse(boundAt);
    const timed = lastNudgeAt > 0 ? nowMs - lastNudgeAt >= DRIFT_MS : status !== 'done' && nowMs - start >= DRIFT_MS;
    const periodic = status === 'done' || status === 'review' ? turns % 8 === 3 : turns % 12 === 0;
    const shouldNudge = timed || periodic;
    state.bound[conversationId] = { taskKey, turns, lastNudgeAt: shouldNudge ? nowMs : lastNudgeAt, updatedAt: nowMs };
    const entries = Object.entries(state.bound);
    if (entries.length > HOOK_STATE_CAP) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      state.bound = Object.fromEntries(entries.slice(-HOOK_STATE_CAP));
    }
    return { turns, shouldNudge };
  });
}

export function recordUnboundTurn(conversationId, { threshold = 3, interval = 5, cooldownMs = 3600_000, nowMs = Date.now() } = {}, opts = {}) {
  const silent = { count: 0, shouldNudge: false };
  if (!conversationId) return silent;
  return mutateHookState(opts, silent, state => {
    const prev = state.turns[conversationId] || { count: 0, nudged: false, lastNudgeAt: 0, lastNudgeCount: 0 };
    const count = prev.count + 1;
    const first = !prev.nudged && count >= threshold;
    const periodic = prev.nudged && interval > 0 && count - prev.lastNudgeCount >= interval;
    const timed = prev.nudged && prev.lastNudgeAt > 0 && nowMs - prev.lastNudgeAt >= cooldownMs;
    const shouldNudge = first || periodic || timed;
    state.turns[conversationId] = {
      count, nudged: prev.nudged || shouldNudge,
      lastNudgeAt: shouldNudge ? nowMs : prev.lastNudgeAt,
      lastNudgeCount: shouldNudge ? count : prev.lastNudgeCount,
      updatedAt: new Date(nowMs).toISOString(),
    };
    const entries = Object.entries(state.turns);
    if (entries.length > HOOK_STATE_CAP) {
      entries.sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)));
      state.turns = Object.assign(Object.create(null), Object.fromEntries(entries.slice(0, HOOK_STATE_CAP)));
    }
    return { count, shouldNudge };
  });
}
