// Single source of truth for the requirement board.
// store.json is written atomically (tmp + rename) under an in-process mutex
// plus a cross-process lockfile, because the MCP server, hooks and the
// sidecar all write it. Mutations merge server-side: callers never send
// revisions.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  GLOBAL_WORKSPACE, getLockFilePath, getStoreFilePath, normalizeWorkspaceKey, resolveDataDir, workspaceDisplayName,
} from './paths.mjs';
import {
  unwrapUserRequest, isNoisePrompt, derivePromptTitle, buildHeuristicSummary, needsTitleCleanup, cleanConversationTitle,
} from './prompt-extractor.mjs';
import { safeFeishuUrl } from './feishu.mjs';

export const STATUSES = ['inbox', 'todo', 'doing', 'blocked', 'review', 'done', 'archived'];
export const ACTIVE_STATUSES = ['inbox', 'todo', 'doing', 'blocked', 'review'];
export const PRIORITIES = ['p0', 'p1', 'p2', 'p3'];
export const AUTO_CAPTURE_MODES = ['per-conversation', 'per-prompt'];
export const SUMMARY_SOURCES = ['', 'ai', 'conversation', 'heuristic', 'manual'];
export const STALE_DAYS_DEFAULT = 3;
export const STATUS_LABELS = {
  inbox: '待整理', todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收', done: '已完成', archived: '已归档',
};

const STALE_STATUSES = new Set(['doing', 'blocked', 'review']);
const ITEM_SOURCES = ['manual', 'agent', 'dsh-import', 'auto-prompt', 'feishu'];
const PROGRESS_CAP = 50;
const SESSIONS_CAP = 20;
const PROMPTS_CAP = 30;
const DISMISSED_REFS_CAP = 500;
const PROMPT_MAX_CHARS = 8000;
const AI_SUMMARY_MAX_CHARS = 2000;
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 8_000;
const ORDER_STEP = 1024;
const DAY_MS = 86_400_000;
const DEFAULT_SETTINGS = Object.freeze({ autoCaptureEnabled: true, autoCaptureMode: 'per-conversation' });

export class KanbanError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new KanbanError('invalid', message);
const notFound = id => new KanbanError('not_found', `Requirement ${id} not found.`);

const nowIso = () => new Date().toISOString();
const emptyStore = () => ({
  version: 2,
  nextSeq: 1,
  workspaces: {},
  items: [],
  dismissedRefs: [],
  settings: { ...DEFAULT_SETTINGS },
});

function normalizeSettings(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    autoCaptureEnabled: typeof obj.autoCaptureEnabled === 'boolean' ? obj.autoCaptureEnabled : DEFAULT_SETTINGS.autoCaptureEnabled,
    autoCaptureMode: AUTO_CAPTURE_MODES.includes(obj.autoCaptureMode) ? obj.autoCaptureMode : DEFAULT_SETTINGS.autoCaptureMode,
  };
}

function normalizePromptList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || typeof entry.text !== 'string' || !entry.text.trim()) continue;
    const item = {
      id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : randomUUID().slice(0, 8),
      ts: typeof entry.ts === 'string' && entry.ts ? entry.ts : nowIso(),
      conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : '',
      text: entry.text.length > PROMPT_MAX_CHARS ? `${entry.text.slice(0, PROMPT_MAX_CHARS - 1)}…` : entry.text,
    };
    if (entry.stepIndex !== undefined && entry.stepIndex !== null && String(entry.stepIndex).trim() !== '') {
      item.stepIndex = String(entry.stepIndex).trim();
    }
    out.push(item);
  }
  return out.length > PROMPTS_CAP ? out.slice(-PROMPTS_CAP) : out;
}

function validFeishuId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && !trimmed.startsWith('-') && !/[\u0000-\u001f\u007f]/u.test(trimmed);
}

function normalizeFeishuTask(raw, fallbackTs = '') {
  if (!raw || typeof raw !== 'object') return null;
  if (!validFeishuId(raw.guid) || !validFeishuId(raw.profile)) return null;
  const guid = raw.guid.trim();
  const profile = raw.profile.trim();
  const completed = raw.completed === true || raw.status === 'done';
  const rawDue = raw.due !== undefined && raw.due !== null && raw.due !== '' ? Number(raw.due) : null;
  const due = rawDue !== null && Number.isSafeInteger(rawDue) && rawDue >= 0 && rawDue <= 8.64e15 ? rawDue : null;
  const titleSource = typeof raw.title === 'string' ? raw.title : (typeof raw.summary === 'string' ? raw.summary : '');
  return {
    guid,
    profile,
    profileLabel: typeof raw.profileLabel === 'string' && raw.profileLabel.trim()
      ? raw.profileLabel.trim().slice(0, 240)
      : profile,
    title: titleSource.trim().slice(0, 500),
    url: safeFeishuUrl(raw.url),
    completed,
    status: completed ? 'done' : 'todo',
    due,
    allDay: raw.allDay === true,
    tasklistGuid: typeof raw.tasklistGuid === 'string' && raw.tasklistGuid.trim() ? raw.tasklistGuid.trim() : null,
    tasklistName: typeof raw.tasklistName === 'string' ? raw.tasklistName.trim().slice(0, 200) : '',
    parentTaskGuid: typeof raw.parentTaskGuid === 'string' && raw.parentTaskGuid.trim() ? raw.parentTaskGuid.trim() : null,
    parentTitle: typeof raw.parentTitle === 'string' ? raw.parentTitle.trim().slice(0, 500) : '',
    subtaskCount: Number.isSafeInteger(raw.subtaskCount) && raw.subtaskCount >= 0 ? raw.subtaskCount : null,
    linkedAt: typeof raw.linkedAt === 'string' && raw.linkedAt ? raw.linkedAt : fallbackTs,
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt ? raw.lastSyncedAt : fallbackTs,
  };
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return item;
  if (typeof item.originalPrompt !== 'string') item.originalPrompt = '';
  item.prompts = normalizePromptList(item.prompts);
  if (typeof item.autoCaptured !== 'boolean') item.autoCaptured = false;
  if (typeof item.aiSummary !== 'string') item.aiSummary = '';
  if (typeof item.summarySource !== 'string' || !SUMMARY_SOURCES.includes(item.summarySource)) {
    item.summarySource = '';
  }
  item.feishuTask = item.feishuTask ? normalizeFeishuTask(item.feishuTask) : null;
  return item;
}

// ---------------------------------------------------------------- persistence

function parseStore(raw) {
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw new Error('Malformed store');
  const store = { ...emptyStore(), ...data, version: 2 };
  if (!store.workspaces || typeof store.workspaces !== 'object') store.workspaces = {};
  store.settings = normalizeSettings(data.settings);
  store.dismissedRefs = Array.isArray(data.dismissedRefs)
    ? [...new Set(data.dismissedRefs.filter(ref => typeof ref === 'string' && ref.trim()))].slice(-DISMISSED_REFS_CAP)
    : [];
  store.items = data.items.map(item => normalizeItem({ ...item }));
  const maxSeq = store.items.reduce((max, item) => Math.max(max, idNumber(item.id) || 0), 0);
  if (!Number.isSafeInteger(store.nextSeq) || store.nextSeq <= maxSeq) store.nextSeq = maxSeq + 1;
  return store;
}

function loadStoreSync(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { store: emptyStore(), corrupt: false };
    throw error;
  }
  if (!raw.trim()) return { store: emptyStore(), corrupt: false };
  try { return { store: parseStore(raw), corrupt: false }; } catch { return { store: emptyStore(), corrupt: true }; }
}

export async function readStore(opts = {}) {
  return loadStoreSync(getStoreFilePath(opts)).store;
}

async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmp, data, 'utf8');
  try { await fsp.rename(tmp, file); } catch (error) {
    await fsp.rm(tmp, { force: true });
    throw error;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function acquireLock(lockFile) {
  const started = Date.now();
  let delay = 5;
  for (;;) {
    try {
      const handle = await fsp.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }));
      await handle.close();
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    try {
      const stat = await fsp.stat(lockFile);
      if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        // Stale lock left by a crashed writer: claim it by renaming so that
        // only one recovering process removes it.
        const grave = `${lockFile}.stale-${process.pid}-${randomUUID().slice(0, 6)}`;
        try { await fsp.rename(lockFile, grave); await fsp.rm(grave, { force: true }); } catch { /* lost the race */ }
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (Date.now() - started > LOCK_TIMEOUT_MS) throw new KanbanError('lock_timeout', 'Kanban store is locked by another process.');
    await sleep(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 100);
  }
}

const queues = new Map();

/** Runs fn(store) exclusively; persists when fn returns { changed: true } (default). */
async function mutate(opts, fn) {
  const dir = resolveDataDir(opts);
  const file = getStoreFilePath(opts);
  const previous = queues.get(file) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    await fsp.mkdir(dir, { recursive: true });
    const lockFile = getLockFilePath(opts);
    await acquireLock(lockFile);
    try {
      const { store, corrupt } = loadStoreSync(file);
      if (corrupt) await fsp.copyFile(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
      const result = await fn(store);
      if (result?.changed !== false) await writeAtomic(file, `${JSON.stringify(store, null, 2)}\n`);
      return result?.value;
    } finally {
      await fsp.rm(lockFile, { force: true });
    }
  });
  queues.set(file, current);
  try { return await current; } finally { if (queues.get(file) === current) queues.delete(file); }
}

// ---------------------------------------------------------------- helpers

function idNumber(id) {
  const match = /^(?:req-?)?0*(\d+)$/i.exec(String(id ?? '').trim());
  return match ? Number(match[1]) : null;
}
const formatId = seq => `REQ-${String(seq).padStart(3, '0')}`;

function findIndex(store, id) {
  const wanted = idNumber(id);
  if (wanted === null) return -1;
  return store.items.findIndex(item => idNumber(item.id) === wanted);
}
function requireItem(store, id) {
  const index = findIndex(store, id);
  if (index < 0) throw notFound(id);
  return store.items[index];
}

const clone = value => structuredClone(value);
const str = (value, max, field) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  if (value.length > max) throw invalid(`${field} must be at most ${max} characters.`);
  return value;
};
function cleanTitle(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('title is required.');
  const title = value.trim().replace(/\s+/g, ' ');
  if (title.length > 200) throw invalid('title must be at most 200 characters.');
  return title;
}
function cleanStatus(value) {
  if (!STATUSES.includes(value)) throw invalid(`status must be one of ${STATUSES.join(', ')}.`);
  return value;
}
function cleanPriority(value) {
  const priority = String(value ?? '').toLowerCase();
  if (!PRIORITIES.includes(priority)) throw invalid(`priority must be one of ${PRIORITIES.join(', ')}.`);
  return priority;
}
function cleanList(value, field) {
  if (value === undefined || value === null) return [];
  const list = typeof value === 'string' ? value.split(/[,，\n]/) : value;
  if (!Array.isArray(list)) throw invalid(`${field} must be an array of strings.`);
  return [...new Set(list.map(entry => String(entry).trim()).filter(Boolean))].slice(0, 50);
}
function cleanCriteria(value) {
  if (value === undefined || value === null) return [];
  const list = typeof value === 'string' ? value.split('\n') : value;
  if (!Array.isArray(list)) throw invalid('acceptanceCriteria must be an array.');
  return list.map(entry => typeof entry === 'string' ? { text: entry } : entry)
    .filter(entry => entry && typeof entry.text === 'string' && entry.text.trim())
    .slice(0, 50)
    .map(entry => ({ id: entry.id || randomUUID().slice(0, 8), text: entry.text.trim().slice(0, 500), done: Boolean(entry.done) }));
}
const cleanAuthor = value => (value === 'agent' ? 'agent' : 'user');
function cleanSummarySource(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !SUMMARY_SOURCES.includes(value)) {
    throw invalid(`summarySource must be one of ${SUMMARY_SOURCES.filter(Boolean).join(', ')}.`);
  }
  return value;
}

function pickItemConversationTitle(item, explicit = '') {
  const cleanExplicit = cleanConversationTitle(explicit);
  if (cleanExplicit) return cleanExplicit;
  const sessions = [...(item.sessions ?? [])].sort(
    (a, b) => (b.role === 'primary' ? 1 : 0) - (a.role === 'primary' ? 1 : 0)
      || String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')),
  );
  for (const session of sessions) {
    const clean = cleanConversationTitle(session?.title);
    if (clean) return clean;
  }
  return '';
}

function computeAutoSummary({ prompts = [], originalPrompt = '', conversationTitle = '', description = '' }) {
  const conv = cleanConversationTitle(conversationTitle);
  const aiSummary = buildHeuristicSummary({ prompts, originalPrompt, conversationTitle: conv, description });
  if (!aiSummary) return { aiSummary: '', summarySource: '' };
  // Use 'conversation' only when the summary had to fall back to conversationTitle (e.g., bare DSH stub or no prompt text).
  const withoutConv = buildHeuristicSummary({ prompts, originalPrompt, conversationTitle: '', description });
  const usedConvFallback = Boolean(conv && aiSummary === conv && withoutConv !== conv);
  return { aiSummary, summarySource: usedConvFallback ? 'conversation' : 'heuristic' };
}

function ensureWorkspace(store, key, timestamp) {
  const existing = store.workspaces[key];
  if (existing) { existing.updatedAt = timestamp; return existing; }
  const workspace = { key, name: workspaceDisplayName(key), path: key === GLOBAL_WORKSPACE ? '' : key, updatedAt: timestamp };
  store.workspaces[key] = workspace;
  return workspace;
}

function pushProgress(item, entry, timestamp) {
  item.progress = item.progress ?? [];
  const record = { id: randomUUID().slice(0, 8), ts: timestamp, author: cleanAuthor(entry.author), text: entry.text };
  if (entry.sessionId) record.sessionId = entry.sessionId;
  if (entry.kind) record.kind = entry.kind;
  if (entry.from) { record.from = entry.from; record.to = entry.to; }
  item.progress.push(record);
  if (item.progress.length > PROGRESS_CAP) item.progress.splice(0, item.progress.length - PROGRESS_CAP);
}

function upsertSession(item, { conversationId, title, role }, timestamp) {
  if (!conversationId || typeof conversationId !== 'string') return;
  item.sessions = item.sessions ?? [];
  let session = item.sessions.find(entry => entry.conversationId === conversationId);
  if (!session) {
    session = { conversationId, role: 'related', linkedAt: timestamp, lastActiveAt: timestamp };
    item.sessions.push(session);
  }
  if (title) session.title = String(title).slice(0, 200);
  if (role === 'primary' || role === 'related') {
    if (role === 'primary') for (const other of item.sessions) if (other !== session && other.role === 'primary') other.role = 'related';
    session.role = role;
  }
  session.lastActiveAt = timestamp;
  if (item.sessions.length > SESSIONS_CAP) {
    item.sessions.sort((a, b) => (a.role === 'primary' ? 1 : 0) - (b.role === 'primary' ? 1 : 0) || a.lastActiveAt.localeCompare(b.lastActiveAt));
    item.sessions.splice(0, item.sessions.length - SESSIONS_CAP);
  }
}

function nextOrder(store, workspaceKey, status, exclude) {
  const orders = store.items.filter(item => item !== exclude && item.workspaceKey === workspaceKey && item.status === status).map(item => item.order ?? 0);
  return (orders.length ? Math.max(...orders) : 0) + ORDER_STEP;
}

/** Moves an item to a status, maintaining lifecycle timestamps. Returns true when changed. */
function applyStatus(store, item, status, timestamp) {
  const from = item.status;
  if (from === status) return false;
  item.status = status;
  if (status === 'doing' && !item.startedAt) item.startedAt = timestamp;
  if (status === 'done') item.completedAt = timestamp; else if (from === 'done' && status !== 'archived') delete item.completedAt;
  if (status === 'archived') item.archivedAt = timestamp; else delete item.archivedAt;
  if (from === 'blocked' && status !== 'blocked') item.blocker = '';
  item.order = nextOrder(store, item.workspaceKey, status, item);
  return true;
}

function touch(store, item, timestamp) {
  item.updatedAt = timestamp;
  item.lastTouchedAt = timestamp;
  ensureWorkspace(store, item.workspaceKey, timestamp);
}

function statusNote(item, from, to, { note, author, conversationId }, timestamp, defaultLabel) {
  const text = note && String(note).trim() ? String(note).trim().slice(0, 4000) : (defaultLabel ?? `${STATUS_LABELS[from] ?? from} → ${STATUS_LABELS[to]}`);
  pushProgress(item, { text, author, sessionId: conversationId, kind: 'status', from, to }, timestamp);
}

/** Shared lifecycle transition used by start/block/review/complete. */
function transition(store, id, status, args, extra) {
  const timestamp = nowIso();
  const item = requireItem(store, id);
  const from = item.status;
  extra?.(item);
  if (args.nextStep !== undefined) item.nextStep = str(args.nextStep, 2000, 'nextStep');
  const changed = applyStatus(store, item, status, timestamp);
  if (status === 'blocked') item.blocker = str(args.blocker, 2000, 'blocker');
  if (changed) statusNote(item, from, status, args, timestamp);
  else if (args.note && String(args.note).trim()) pushProgress(item, { text: String(args.note).trim().slice(0, 4000), author: args.author, sessionId: args.conversationId }, timestamp);
  upsertSession(item, { conversationId: args.conversationId, title: args.sessionTitle, role: args.role }, timestamp);
  touch(store, item, timestamp);
  return item;
}

function compareForColumn(a, b) {
  return STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status)
    || (a.order ?? 0) - (b.order ?? 0)
    || a.createdAt.localeCompare(b.createdAt);
}
const byPriority = (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || (a.order ?? 0) - (b.order ?? 0);

export function isItemStale(item, staleDays = STALE_DAYS_DEFAULT, nowMs = Date.now()) {
  if (!item || !STALE_STATUSES.has(item.status)) return false;
  const last = Date.parse(item.lastTouchedAt || item.updatedAt || item.createdAt);
  return Number.isFinite(last) && nowMs - last > staleDays * DAY_MS;
}

function countsFor(items, nowMs = Date.now()) {
  const counts = Object.fromEntries(STATUSES.map(status => [status, 0]));
  counts.active = 0;
  counts.stale = 0;
  for (const item of items) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
    if (ACTIVE_STATUSES.includes(item.status)) counts.active += 1;
    if (isItemStale(item, STALE_DAYS_DEFAULT, nowMs)) counts.stale += 1;
  }
  return counts;
}

function workspaceSummaries(store) {
  const keys = new Set([...Object.keys(store.workspaces), ...store.items.map(item => item.workspaceKey)]);
  const nowMs = Date.now();
  return [...keys].map(key => {
    const meta = store.workspaces[key] ?? { key, name: workspaceDisplayName(key), path: key === GLOBAL_WORKSPACE ? '' : key, updatedAt: '' };
    return { key, name: meta.name || workspaceDisplayName(key), path: meta.path ?? '', updatedAt: meta.updatedAt ?? '', counts: countsFor(store.items.filter(item => item.workspaceKey === key), nowMs) };
  }).sort((a, b) => (b.counts.doing > 0) - (a.counts.doing > 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

const lastProgress = item => item.progress?.length ? item.progress[item.progress.length - 1] : null;

/** Compact view used by brief/MCP outputs: never the full progress log. */
export function summarizeItem(item, nowMs = Date.now()) {
  const criteria = item.acceptanceCriteria ?? [];
  const last = lastProgress(item);
  const prompts = Array.isArray(item.prompts) ? item.prompts : [];
  const summary = {
    id: item.id, title: item.title, status: item.status, priority: item.priority,
    workspaceKey: item.workspaceKey, nextStep: item.nextStep || '', blocker: item.blocker || '',
    criteria: criteria.length ? `${criteria.filter(entry => entry.done).length}/${criteria.length}` : '',
    lastProgress: last ? { ts: last.ts, author: last.author, text: last.text.slice(0, 300) } : null,
    sessions: (item.sessions ?? []).length, tags: item.tags ?? [], updatedAt: item.updatedAt,
    stale: isItemStale(item, STALE_DAYS_DEFAULT, nowMs),
    aiSummary: item.aiSummary || '',
    summarySource: item.summarySource || '',
    feishuTask: item.feishuTask ? {
      guid: item.feishuTask.guid,
      profile: item.feishuTask.profile,
      profileLabel: item.feishuTask.profileLabel,
      title: item.feishuTask.title,
      url: item.feishuTask.url,
      completed: item.feishuTask.completed,
      status: item.feishuTask.status,
      due: item.feishuTask.due,
      allDay: item.feishuTask.allDay,
      tasklistGuid: item.feishuTask.tasklistGuid,
      tasklistName: item.feishuTask.tasklistName,
    } : null,
    originalPrompt: item.originalPrompt ? item.originalPrompt.slice(0, 500) : '',
    promptsCount: prompts.length,
  };
  if (prompts.length > 1) {
    summary.latestPrompt = prompts[prompts.length - 1].text.slice(0, 500);
  }
  return summary;
}

// ---------------------------------------------------------------- settings

export async function getSettings(opts = {}) {
  const store = await readStore(opts);
  return { ...store.settings };
}

export async function updateSettings(patch = {}, opts = {}) {
  if (!patch || typeof patch !== 'object') throw invalid('patch must be an object.');
  if (patch.autoCaptureEnabled !== undefined && typeof patch.autoCaptureEnabled !== 'boolean') {
    throw invalid('autoCaptureEnabled must be a boolean.');
  }
  if (patch.autoCaptureMode !== undefined && !AUTO_CAPTURE_MODES.includes(patch.autoCaptureMode)) {
    throw invalid(`autoCaptureMode must be one of ${AUTO_CAPTURE_MODES.join(', ')}.`);
  }
  return mutate(opts, store => {
    const current = normalizeSettings(store.settings);
    const next = {
      autoCaptureEnabled: patch.autoCaptureEnabled !== undefined ? patch.autoCaptureEnabled : current.autoCaptureEnabled,
      autoCaptureMode: patch.autoCaptureMode !== undefined ? patch.autoCaptureMode : current.autoCaptureMode,
    };
    const changed = next.autoCaptureEnabled !== current.autoCaptureEnabled || next.autoCaptureMode !== current.autoCaptureMode;
    store.settings = next;
    return { changed, value: { settings: clone(next) } };
  });
}

// ---------------------------------------------------------------- queries

export async function listWorkspaces(opts = {}) {
  return workspaceSummaries(await readStore(opts));
}

export async function listItems(filters = {}, opts = {}) {
  const store = await readStore(opts);
  const nowMs = Date.now();
  const statuses = new Set([...(filters.statuses ?? []), ...(filters.status ? [filters.status] : [])]);
  const workspaceKey = filters.workspace && !filters.allWorkspaces ? normalizeWorkspaceKey(filters.workspace) : null;
  const query = typeof filters.query === 'string' ? filters.query.trim().toLowerCase() : '';
  const tag = typeof filters.tag === 'string' ? filters.tag.trim().toLowerCase() : '';
  const priority = filters.priority ? String(filters.priority).toLowerCase() : '';
  const items = store.items.filter(item => {
    if (workspaceKey && item.workspaceKey !== workspaceKey) return false;
    if (statuses.size) { if (!statuses.has(item.status)) return false; } else if (item.status === 'archived' && !filters.includeArchived) return false;
    if (priority && item.priority !== priority) return false;
    if (tag && !(item.tags ?? []).some(entry => entry.toLowerCase() === tag)) return false;
    if (filters.sessionId && !(item.sessions ?? []).some(session => session.conversationId === filters.sessionId)) return false;
    if (filters.staleOnly && !isItemStale(item, STALE_DAYS_DEFAULT, nowMs)) return false;
    if (filters.feishuLinked === 'linked' && !item.feishuTask) return false;
    if (filters.feishuLinked === 'unlinked' && item.feishuTask) return false;
    if (query) {
      const haystack = [
        item.id, item.title, item.aiSummary, item.originalPrompt, item.description, item.nextStep, item.blocker,
        item.feishuTask?.title || '', item.feishuTask?.tasklistName || '', item.feishuTask?.guid || '',
        ...(item.tags ?? []),
        ...(item.prompts ?? []).map(entry => entry.text),
        ...(item.progress ?? []).map(entry => entry.text),
      ].join('\n').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  }).sort(compareForColumn);
  const limit = Number.isSafeInteger(filters.limit) && filters.limit > 0 ? filters.limit : items.length;
  return { items: clone(items.slice(0, limit)), total: items.length, workspaces: workspaceSummaries(store) };
}

export async function getItem(id, opts = {}) {
  const store = await readStore(opts);
  const index = findIndex(store, id);
  return index < 0 ? null : clone(store.items[index]);
}

// ---------------------------------------------------------------- mutations

function buildItem(store, input, timestamp) {
  const workspaceKey = normalizeWorkspaceKey(input.workspaceKey ?? input.workspace);
  const status = input.status === undefined ? 'todo' : cleanStatus(input.status);
  const author = cleanAuthor(input.author);
  const createdAt = input.createdAt || timestamp;
  const updatedAt = input.updatedAt || timestamp;
  const lastTouchedAt = input.lastTouchedAt || updatedAt;
  const aiSummary = input.aiSummary !== undefined
    ? str(input.aiSummary, AI_SUMMARY_MAX_CHARS, 'aiSummary').trim()
    : '';
  const summarySource = aiSummary
    ? (input.summarySource !== undefined
      ? (cleanSummarySource(input.summarySource, author === 'agent' ? 'ai' : 'manual') || 'manual')
      : (author === 'agent' ? 'ai' : 'manual'))
    : (input.summarySource !== undefined ? cleanSummarySource(input.summarySource) : '');
  const item = {
    id: formatId(store.nextSeq),
    workspaceKey,
    title: cleanTitle(input.title),
    description: str(input.description ?? input.details, 8000, 'description'),
    aiSummary,
    summarySource,
    feishuTask: input.feishuTask ? normalizeFeishuTask(input.feishuTask, timestamp) : null,
    originalPrompt: str(input.originalPrompt, PROMPT_MAX_CHARS, 'originalPrompt'),
    prompts: normalizePromptList(input.prompts),
    autoCaptured: Boolean(input.autoCaptured),
    status,
    priority: input.priority === undefined ? 'p2' : cleanPriority(input.priority),
    order: nextOrder(store, workspaceKey, status),
    tags: cleanList(input.tags, 'tags'),
    nextStep: str(input.nextStep, 2000, 'nextStep'),
    blocker: str(input.blocker, 2000, 'blocker'),
    acceptanceCriteria: cleanCriteria(input.acceptanceCriteria),
    progress: [],
    sessions: [],
    relatedFiles: cleanList(input.relatedFiles, 'relatedFiles'),
    source: ITEM_SOURCES.includes(input.source) ? input.source : (author === 'agent' ? 'agent' : 'manual'),
    createdAt,
    updatedAt,
    lastTouchedAt,
  };
  if (input.sourceRef) item.sourceRef = String(input.sourceRef);
  if (status === 'doing') item.startedAt = input.startedAt || createdAt;
  if (status === 'done') item.completedAt = input.completedAt || item.updatedAt;
  if (status === 'archived') item.archivedAt = timestamp;
  store.nextSeq += 1;
  ensureWorkspace(store, workspaceKey, updatedAt);
  if (input.note && String(input.note).trim()) pushProgress(item, { text: String(input.note).trim().slice(0, 4000), author, sessionId: input.conversationId }, timestamp);
  upsertSession(item, { conversationId: input.conversationId, title: input.sessionTitle, role: input.role ?? (status === 'doing' ? 'primary' : 'related') }, updatedAt);
  store.items.push(item);
  return item;
}

export async function addItem(input = {}, opts = {}) {
  if (!input || typeof input !== 'object') throw invalid('input must be an object.');
  return mutate(opts, store => {
    const timestamp = nowIso();
    const workspaceKey = normalizeWorkspaceKey(input.workspaceKey ?? input.workspace);
    const title = cleanTitle(input.title);
    // Idempotent for agents: an identical active title in the same workspace is reused.
    const duplicate = store.items.find(item => item.workspaceKey === workspaceKey && item.status !== 'archived' && item.status !== 'done' && item.title.toLowerCase() === title.toLowerCase());
    if (duplicate && !input.allowDuplicate) {
      if (input.conversationId) { upsertSession(duplicate, { conversationId: input.conversationId, title: input.sessionTitle }, timestamp); return { value: { item: clone(duplicate), duplicate: true } }; }
      return { changed: false, value: { item: clone(duplicate), duplicate: true } };
    }
    const item = buildItem(store, input, timestamp);
    return { value: { item: clone(item) } };
  });
}

/**
 * Batch insert used by the DSH importer (single lock + write). Inputs whose
 * `sourceRef` already exists are skipped inside the lock, so concurrent
 * imports stay idempotent.
 */
export async function addItems(inputs = [], opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    const refs = new Set(store.items.map(item => item.sourceRef).filter(Boolean));
    const items = [];
    const skippedRefs = [];
    for (const input of inputs) {
      if (input.sourceRef && refs.has(String(input.sourceRef))) { skippedRefs.push(String(input.sourceRef)); continue; }
      const item = buildItem(store, input, timestamp);
      if (item.sourceRef) refs.add(item.sourceRef);
      items.push(clone(item));
    }
    return { changed: items.length > 0, value: { items, skippedRefs } };
  });
}

const UPDATABLE = ['title', 'description', 'aiSummary', 'summarySource', 'originalPrompt', 'status', 'priority', 'tags', 'nextStep', 'blocker', 'acceptanceCriteria', 'relatedFiles', 'workspace', 'workspaceKey', 'order', 'note', 'author', 'conversationId', 'sessionTitle'];

export async function updateItem(id, patch = {}, opts = {}) {
  if (!patch || typeof patch !== 'object') throw invalid('patch must be an object.');
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    const from = item.status;
    if (patch.title !== undefined) item.title = cleanTitle(patch.title);
    if (patch.description !== undefined) item.description = str(patch.description, 8000, 'description');
    if (patch.aiSummary !== undefined) {
      const nextSummary = str(patch.aiSummary, AI_SUMMARY_MAX_CHARS, 'aiSummary').trim();
      item.aiSummary = nextSummary;
      if (!nextSummary) {
        item.summarySource = '';
      } else if (patch.summarySource !== undefined) {
        item.summarySource = cleanSummarySource(patch.summarySource, 'manual') || 'manual';
      } else {
        item.summarySource = 'manual';
      }
    } else if (patch.summarySource !== undefined) {
      item.summarySource = cleanSummarySource(patch.summarySource);
    }
    if (patch.originalPrompt !== undefined) item.originalPrompt = str(patch.originalPrompt, PROMPT_MAX_CHARS, 'originalPrompt');
    if (patch.priority !== undefined) item.priority = cleanPriority(patch.priority);
    if (patch.tags !== undefined) item.tags = cleanList(patch.tags, 'tags');
    if (patch.nextStep !== undefined) item.nextStep = str(patch.nextStep, 2000, 'nextStep');
    if (patch.acceptanceCriteria !== undefined) item.acceptanceCriteria = cleanCriteria(patch.acceptanceCriteria);
    if (patch.relatedFiles !== undefined) item.relatedFiles = cleanList(patch.relatedFiles, 'relatedFiles');
    const workspaceInput = patch.workspaceKey ?? patch.workspace;
    if (workspaceInput !== undefined) {
      const key = normalizeWorkspaceKey(workspaceInput);
      if (key !== item.workspaceKey) { item.workspaceKey = key; item.order = nextOrder(store, key, item.status, item); }
    }
    if (patch.status !== undefined && applyStatus(store, item, cleanStatus(patch.status), timestamp)) {
      statusNote(item, from, item.status, patch, timestamp);
    } else if (patch.note && String(patch.note).trim()) {
      pushProgress(item, { text: String(patch.note).trim().slice(0, 4000), author: patch.author, sessionId: patch.conversationId }, timestamp);
    }
    if (patch.blocker !== undefined) item.blocker = str(patch.blocker, 2000, 'blocker');
    if (patch.order !== undefined) {
      if (typeof patch.order !== 'number' || !Number.isFinite(patch.order)) throw invalid('order must be a number.');
      item.order = patch.order;
    }
    upsertSession(item, { conversationId: patch.conversationId, title: patch.sessionTitle }, timestamp);
    touch(store, item, timestamp);
    return { value: { item: clone(item), ignored: Object.keys(patch).filter(key => !UPDATABLE.includes(key)) } };
  });
}

export async function startItem(id, { nextStep, note, conversationId, sessionTitle, author } = {}, opts = {}) {
  return mutate(opts, store => {
    const item = transition(store, id, 'doing', { nextStep, note, conversationId, sessionTitle, author, role: 'primary' });
    const wipCount = store.items.filter(entry => entry.workspaceKey === item.workspaceKey && entry.status === 'doing').length;
    const wipWarning = wipCount > 3 ? `当前项目同时进行中的需求有 ${wipCount} 条（建议 ≤3），考虑先完成或阻塞其中一些。` : '';
    return { value: { item: clone(item), wipCount, wipWarning } };
  });
}

export async function addNote(id, { note, nextStep, status, blocker, aiSummary, summarySource, acceptanceCriteriaUpdates, addFiles, conversationId, sessionTitle, author } = {}, opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    const from = item.status;
    const text = typeof note === 'string' ? note.trim() : '';
    if (!text && nextStep === undefined && status === undefined && blocker === undefined && aiSummary === undefined && !acceptanceCriteriaUpdates?.length && !addFiles?.length) {
      throw invalid('Provide a note or at least one field to update.');
    }
    if (nextStep !== undefined) item.nextStep = str(nextStep, 2000, 'nextStep');
    if (aiSummary !== undefined) {
      const nextSummary = str(aiSummary, AI_SUMMARY_MAX_CHARS, 'aiSummary').trim();
      item.aiSummary = nextSummary;
      item.summarySource = nextSummary
        ? (cleanSummarySource(summarySource, author === 'agent' ? 'ai' : 'manual') || 'manual')
        : '';
    }
    if (Array.isArray(acceptanceCriteriaUpdates)) {
      item.acceptanceCriteria = item.acceptanceCriteria ?? [];
      for (const update of acceptanceCriteriaUpdates) {
        if (!update || typeof update !== 'object') continue;
        const index = update.id ? item.acceptanceCriteria.findIndex(entry => entry.id === update.id)
          : Number.isInteger(update.index) ? update.index
            : typeof update.text === 'string' && update.done !== undefined ? item.acceptanceCriteria.findIndex(entry => entry.text === update.text.trim()) : -1;
        const target = item.acceptanceCriteria[index];
        if (target) {
          if (update.remove) { item.acceptanceCriteria.splice(index, 1); continue; }
          if (update.done !== undefined) target.done = Boolean(update.done);
          if (typeof update.text === 'string' && update.text.trim() && update.id) target.text = update.text.trim().slice(0, 500);
        } else if (typeof update.text === 'string' && update.text.trim() && !update.remove) {
          item.acceptanceCriteria.push(...cleanCriteria([{ text: update.text, done: update.done }]));
        }
      }
    }
    if (addFiles?.length) item.relatedFiles = cleanList([...(item.relatedFiles ?? []), ...cleanList(addFiles, 'addFiles')], 'relatedFiles');
    const statusChanged = status !== undefined && applyStatus(store, item, cleanStatus(status), timestamp);
    if (blocker !== undefined) item.blocker = str(blocker, 2000, 'blocker');
    if (statusChanged) statusNote(item, from, item.status, { note: text, author, conversationId }, timestamp);
    else if (text) pushProgress(item, { text: text.slice(0, 4000), author, sessionId: conversationId }, timestamp);
    upsertSession(item, { conversationId, title: sessionTitle }, timestamp);
    touch(store, item, timestamp);
    return { value: { item: clone(item) } };
  });
}

export async function blockItem(id, { blocker, nextStep, note, conversationId, sessionTitle, author } = {}, opts = {}) {
  if (typeof blocker !== 'string' || !blocker.trim()) throw invalid('blocker is required.');
  return mutate(opts, store => ({ value: { item: clone(transition(store, id, 'blocked', { blocker: blocker.trim(), nextStep, note: note || `阻塞：${blocker.trim()}`, conversationId, sessionTitle, author })) } }));
}

export async function reviewItem(id, { note, nextStep, conversationId, sessionTitle, author } = {}, opts = {}) {
  return mutate(opts, store => ({ value: { item: clone(transition(store, id, 'review', { note, nextStep, conversationId, sessionTitle, author })) } }));
}

export async function completeItem(id, { note, checkAllCriteria, conversationId, sessionTitle, author } = {}, opts = {}) {
  return mutate(opts, store => ({
    value: {
      item: clone(transition(store, id, 'done', { note, conversationId, sessionTitle, author }, item => {
        if (checkAllCriteria) for (const entry of item.acceptanceCriteria ?? []) entry.done = true;
        item.nextStep = '';
      })),
    },
  }));
}

export async function archiveItems({ id, archiveDoneOlderThanDays, workspace } = {}, opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    let targets;
    if (id !== undefined && id !== null && id !== '') targets = [requireItem(store, id)];
    else {
      const days = Number.isFinite(archiveDoneOlderThanDays) ? Math.max(0, archiveDoneOlderThanDays) : 0;
      const cutoff = Date.now() - days * DAY_MS;
      const workspaceKey = workspace ? normalizeWorkspaceKey(workspace) : null;
      targets = store.items.filter(item => item.status === 'done' && (!workspaceKey || item.workspaceKey === workspaceKey)
        && Date.parse(item.completedAt || item.updatedAt) <= cutoff);
    }
    const archivedIds = [];
    for (const item of targets) {
      const from = item.status;
      if (applyStatus(store, item, 'archived', timestamp)) {
        statusNote(item, from, 'archived', {}, timestamp);
        touch(store, item, timestamp);
        archivedIds.push(item.id);
      }
    }
    return { changed: archivedIds.length > 0, value: { archivedIds, count: archivedIds.length } };
  });
}

export async function deleteItem(id, opts = {}) {
  return mutate(opts, store => {
    const index = findIndex(store, id);
    if (index < 0) throw notFound(id);
    const [removed] = store.items.splice(index, 1);
    if (typeof removed.sourceRef === 'string' && (removed.sourceRef.startsWith('conv:') || removed.sourceRef.startsWith('prompt:'))) {
      store.dismissedRefs = (store.dismissedRefs ?? []).filter(ref => ref !== removed.sourceRef);
      store.dismissedRefs.push(removed.sourceRef);
      if (store.dismissedRefs.length > DISMISSED_REFS_CAP) {
        store.dismissedRefs.splice(0, store.dismissedRefs.length - DISMISSED_REFS_CAP);
      }
    }
    return { value: { deletedId: removed.id } };
  });
}

// ---------------------------------------------------------------- auto-capture prompts

const normalizeForDedup = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const shortHash = text => createHash('sha256').update(normalizeForDedup(text)).digest('hex').slice(0, 12);
const capPromptText = text => (text.length > PROMPT_MAX_CHARS ? `${text.slice(0, PROMPT_MAX_CHARS - 1)}…` : text);

function parseValidIso(value) {
  if (value === undefined || value === null || value === '') return '';
  const parsed = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function maxIso(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isFinite(pa) && Number.isFinite(pb)) return pb > pa ? b : a;
  return b > a ? b : a;
}

function isWithin24Hours(isoA, isoB, nowMs = Date.now()) {
  for (const candidate of [isoA, isoB]) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed) && nowMs - parsed <= DAY_MS) return true;
  }
  return false;
}

function parseStepNum(stepIndex) {
  if (stepIndex === undefined || stepIndex === null || stepIndex === '') return null;
  const s = String(stepIndex).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function recordEvictedPrompts(item, evicted) {
  if (!evicted.length) return;
  item.sessions = item.sessions ?? [];
  for (const entry of evicted) {
    if (!entry || !entry.conversationId) continue;
    const session = item.sessions.find(s => s.conversationId === entry.conversationId);
    if (!session) continue;
    const stepNum = parseStepNum(entry.stepIndex);
    if (stepNum !== null) {
      session.evictedMaxStep = Number.isSafeInteger(session.evictedMaxStep)
        ? Math.max(session.evictedMaxStep, stepNum)
        : stepNum;
    }
    if (entry.ts) {
      session.evictedMaxTs = maxIso(session.evictedMaxTs, entry.ts);
    }
  }
}

function findMatchingPrompt(item, { conversationId, stepIndex, normalizedText, ts, isLive = true }) {
  const prompts = item.prompts ?? [];
  for (const entry of prompts) {
    const sameConv = !conversationId || !entry.conversationId || entry.conversationId === conversationId;
    if (!sameConv) continue;
    if (stepIndex !== undefined && entry.stepIndex !== undefined && entry.stepIndex === stepIndex) return entry;
    if (normalizeForDedup(entry.text) === normalizedText) return entry;
  }
  const linkedToConv = !conversationId
    || item.sourceRef === `conv:${conversationId}`
    || (item.sessions ?? []).some(s => s.conversationId === conversationId);
  if (linkedToConv && item.originalPrompt && normalizeForDedup(item.originalPrompt) === normalizedText) {
    return { synthetic: true };
  }
  // Historical replay guard: treat already-evicted prompts from a capped ring
  // buffer as duplicates so rescans never trigger cascade-eviction loops.
  if (!isLive && conversationId && linkedToConv) {
    const incomingStep = parseStepNum(stepIndex);
    const incomingTsMs = ts ? Date.parse(ts) : NaN;
    const session = (item.sessions ?? []).find(s => s.conversationId === conversationId);
    if (session) {
      if (incomingStep !== null && Number.isSafeInteger(session.evictedMaxStep) && incomingStep <= session.evictedMaxStep) {
        return { evicted: true };
      }
      if (incomingStep === null && Number.isFinite(incomingTsMs) && session.evictedMaxTs) {
        const evictedMs = Date.parse(session.evictedMaxTs);
        if (Number.isFinite(evictedMs) && incomingTsMs <= evictedMs) return { evicted: true };
      }
    }
    if (prompts.length >= PROMPTS_CAP) {
      const convPrompts = prompts.filter(entry => entry.conversationId === conversationId);
      if (convPrompts.length > 0) {
        let minStep = Infinity;
        if (incomingStep !== null) {
          for (const entry of convPrompts) {
            const n = parseStepNum(entry.stepIndex);
            if (n !== null && n < minStep) minStep = n;
          }
          if (minStep !== Infinity && incomingStep < minStep) return { evicted: true };
        }
        if ((incomingStep === null || minStep === Infinity) && Number.isFinite(incomingTsMs)) {
          let minTsMs = Infinity;
          for (const entry of convPrompts) {
            const ms = Date.parse(entry.ts || '');
            if (Number.isFinite(ms) && ms < minTsMs) minTsMs = ms;
          }
          if (minTsMs !== Infinity && incomingTsMs <= minTsMs) return { evicted: true };
        }
      }
    }
  }
  return null;
}

function findActiveConversationItem(store, convRef, conversationId) {
  if (!conversationId) return null;
  const isActive = item => item.status !== 'done' && item.status !== 'archived';
  if (convRef) {
    const byRef = store.items.find(item => isActive(item) && item.sourceRef === convRef);
    if (byRef) return byRef;
  }
  const linked = store.items.filter(item => {
    if (!isActive(item)) return false;
    const session = (item.sessions ?? []).find(s => s.conversationId === conversationId);
    if (!session) return false;
    if (typeof item.sourceRef === 'string' && item.sourceRef.startsWith('split:') && session.role !== 'primary') {
      return false;
    }
    return true;
  });
  if (!linked.length) return null;
  linked.sort((a, b) => {
    const aPrimary = (a.sessions ?? []).some(s => s.conversationId === conversationId && s.role === 'primary') ? 1 : 0;
    const bPrimary = (b.sessions ?? []).some(s => s.conversationId === conversationId && s.role === 'primary') ? 1 : 0;
    return bPrimary - aPrimary || String(b.lastTouchedAt || b.updatedAt || '').localeCompare(String(a.lastTouchedAt || a.updatedAt || ''));
  });
  return linked[0];
}

function syncSessionMeta(item, { conversationId, conversationTitle, ts, preferPrimary = false }) {
  if (!conversationId) return false;
  item.sessions = item.sessions ?? [];
  const cleanConvTitle = conversationTitle ? String(conversationTitle).slice(0, 200) : '';
  let session = item.sessions.find(entry => entry.conversationId === conversationId);
  let changed = false;
  if (!session) {
    const hasPrimary = item.sessions.some(entry => entry.role === 'primary');
    upsertSession(item, { conversationId, title: cleanConvTitle, role: preferPrimary && !hasPrimary ? 'primary' : 'related' }, ts);
    return true;
  }
  if (cleanConvTitle && session.title !== cleanConvTitle) {
    session.title = cleanConvTitle;
    changed = true;
  }
  const nextActive = maxIso(session.lastActiveAt, ts);
  if (nextActive !== session.lastActiveAt) {
    session.lastActiveAt = nextActive;
    changed = true;
  }
  return changed;
}

export async function captureUserPrompt(input = {}, opts = {}) {
  if (!input || typeof input !== 'object') return { action: 'ignored', reason: 'noise' };
  const rawClean = unwrapUserRequest(input.text);
  if (isNoisePrompt(rawClean)) return { action: 'ignored', reason: 'noise' };
  const cleanText = capPromptText(rawClean);

  if (input.mode !== undefined && input.mode !== null && input.mode !== '' && !AUTO_CAPTURE_MODES.includes(input.mode)) {
    throw invalid(`mode must be one of ${AUTO_CAPTURE_MODES.join(', ')}.`);
  }

  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const conversationTitle = typeof input.conversationTitle === 'string' ? input.conversationTitle.trim() : '';
  const stepIndex = input.stepIndex !== undefined && input.stepIndex !== null && String(input.stepIndex).trim() !== ''
    ? String(input.stepIndex).trim()
    : undefined;
  const isLive = input.isLive !== undefined ? Boolean(input.isLive) : true;
  const force = Boolean(input.force);
  const runState = typeof input.runState === 'string' ? input.runState : '';
  const hasExplicitWorkspace = input.workspaceKey !== undefined || input.workspace !== undefined;
  const workspaceKey = normalizeWorkspaceKey(input.workspaceKey ?? input.workspace);
  const normalizedText = normalizeForDedup(cleanText);
  const convRef = conversationId ? `conv:${conversationId}` : '';
  const textPromptRef = `prompt:${conversationId}:${shortHash(cleanText)}`;
  const promptRef = stepIndex !== undefined ? `prompt:${conversationId}:${stepIndex}` : textPromptRef;

  return mutate(opts, store => {
    const settings = normalizeSettings(store.settings);
    if (!force && !settings.autoCaptureEnabled) {
      return { changed: false, value: { action: 'ignored', reason: 'disabled' } };
    }
    const effectiveMode = input.mode || settings.autoCaptureMode || 'per-conversation';
    const dismissed = new Set(store.dismissedRefs ?? []);
    if (!isLive && ((convRef && dismissed.has(convRef)) || dismissed.has(promptRef) || dismissed.has(textPromptRef))) {
      return { changed: false, value: { action: 'ignored', reason: 'dismissed' } };
    }

    const now = nowIso();
    const ts = parseValidIso(input.ts) || now;
    const updatedAtRef = parseValidIso(input.updatedAt) || ts;
    const makePromptEntry = () => {
      const entry = { id: randomUUID().slice(0, 8), ts, conversationId, text: cleanText };
      if (stepIndex !== undefined) entry.stepIndex = stepIndex;
      return entry;
    };
    const initialStatus = () => (
      isLive || runState === 'RUN_STATE_RUNNING' || isWithin24Hours(ts, updatedAtRef) ? 'doing' : 'todo'
    );

    const matchCtx = { conversationId, stepIndex, normalizedText, ts, isLive };

    const backfillAutoFields = (target, fallbackText) => {
      if (!target.autoCaptured) return false;
      if (target.summarySource === 'ai' || target.summarySource === 'manual') return false;
      let dirty = false;
      const conv = pickItemConversationTitle(target, conversationTitle);
      if (!target.aiSummary) {
        const computed = computeAutoSummary({
          prompts: target.prompts,
          originalPrompt: target.originalPrompt || fallbackText,
          conversationTitle: conv,
          description: target.description,
        });
        if (computed.aiSummary) {
          target.aiSummary = computed.aiSummary;
          target.summarySource = computed.summarySource;
          dirty = true;
        }
      }
      if (needsTitleCleanup(target.title)) {
        const candidate = derivePromptTitle(target.originalPrompt || fallbackText || target.title, conv);
        const upgraded = candidate && !needsTitleCleanup(candidate) ? candidate : (conv || candidate);
        if (upgraded && upgraded !== target.title) {
          target.title = upgraded;
          dirty = true;
        }
      }
      return dirty;
    };

    if (effectiveMode === 'per-prompt') {
      const existing = store.items.find(item => (
        item.sourceRef === promptRef
        || item.sourceRef === textPromptRef
        || Boolean(findMatchingPrompt(item, matchCtx))
      ));
      if (existing) {
        let changed = false;
        const matched = findMatchingPrompt(existing, matchCtx);
        if (matched && !matched.synthetic && !matched.evicted && !matched.stepIndex && stepIndex !== undefined) {
          matched.stepIndex = stepIndex;
          changed = true;
        }
        if (syncSessionMeta(existing, { conversationId, conversationTitle, ts })) changed = true;
        if (hasExplicitWorkspace && existing.workspaceKey === GLOBAL_WORKSPACE && workspaceKey !== GLOBAL_WORKSPACE) {
          existing.workspaceKey = workspaceKey;
          existing.order = nextOrder(store, workspaceKey, existing.status, existing);
          ensureWorkspace(store, workspaceKey, maxIso(existing.updatedAt, ts));
          changed = true;
        }
        if (backfillAutoFields(existing, cleanText)) changed = true;
        return { changed, value: { action: 'duplicate', item: clone(existing) } };
      }

      const firstEntry = makePromptEntry();
      const autoSummary = computeAutoSummary({ prompts: [firstEntry], originalPrompt: cleanText, conversationTitle });
      const item = buildItem(store, {
        workspaceKey,
        title: derivePromptTitle(cleanText, conversationTitle),
        aiSummary: autoSummary.aiSummary,
        summarySource: autoSummary.summarySource,
        originalPrompt: cleanText,
        prompts: [firstEntry],
        autoCaptured: true,
        status: initialStatus(),
        priority: 'p2',
        source: 'auto-prompt',
        sourceRef: promptRef,
        conversationId,
        sessionTitle: conversationTitle,
        role: 'primary',
        createdAt: ts,
        updatedAt: ts,
        lastTouchedAt: ts,
      }, ts);
      return { changed: true, value: { action: 'created', item: clone(item) } };
    }

    // per-conversation mode
    const active = findActiveConversationItem(store, convRef, conversationId);
    if (active) {
      const matched = findMatchingPrompt(active, matchCtx);
      if (matched) {
        let changed = false;
        if (!matched.synthetic && !matched.evicted && !matched.stepIndex && stepIndex !== undefined) {
          matched.stepIndex = stepIndex;
          changed = true;
        }
        if (syncSessionMeta(active, { conversationId, conversationTitle, ts })) changed = true;
        if (hasExplicitWorkspace && active.workspaceKey === GLOBAL_WORKSPACE && workspaceKey !== GLOBAL_WORKSPACE) {
          active.workspaceKey = workspaceKey;
          active.order = nextOrder(store, workspaceKey, active.status, active);
          ensureWorkspace(store, workspaceKey, maxIso(active.updatedAt, ts));
          changed = true;
        }
        if (backfillAutoFields(active, cleanText)) changed = true;
        return { changed, value: { action: 'duplicate', item: clone(active) } };
      }

      const alreadyElsewhere = conversationId && store.items.find(item => (
        item !== active && Boolean(findMatchingPrompt(item, matchCtx))
      ));
      if (alreadyElsewhere) {
        return { changed: false, value: { action: 'duplicate', item: clone(alreadyElsewhere) } };
      }

      syncSessionMeta(active, { conversationId, conversationTitle, ts, preferPrimary: true });
      active.prompts = active.prompts ?? [];
      active.prompts.push(makePromptEntry());
      if (active.prompts.length > PROMPTS_CAP) {
        const evicted = active.prompts.splice(0, active.prompts.length - PROMPTS_CAP);
        recordEvictedPrompts(active, evicted);
      }
      if (!active.originalPrompt) active.originalPrompt = cleanText;
      if (active.summarySource !== 'ai' && active.summarySource !== 'manual') {
        const conv = pickItemConversationTitle(active, conversationTitle);
        const computed = computeAutoSummary({
          prompts: active.prompts,
          originalPrompt: active.originalPrompt,
          conversationTitle: conv,
          description: active.description,
        });
        active.aiSummary = computed.aiSummary;
        active.summarySource = computed.summarySource;
        if (active.autoCaptured && needsTitleCleanup(active.title)) {
          const candidate = derivePromptTitle(active.originalPrompt || cleanText || active.title, conv);
          const upgraded = candidate && !needsTitleCleanup(candidate) ? candidate : (conv || candidate);
          if (upgraded) active.title = upgraded;
        }
      }
      if (hasExplicitWorkspace && active.workspaceKey === GLOBAL_WORKSPACE && workspaceKey !== GLOBAL_WORKSPACE) {
        active.workspaceKey = workspaceKey;
        active.order = nextOrder(store, workspaceKey, active.status, active);
      }
      if (isLive && (active.status === 'inbox' || active.status === 'todo' || active.status === 'review')) {
        applyStatus(store, active, 'doing', ts);
      }
      active.updatedAt = maxIso(active.updatedAt, ts);
      active.lastTouchedAt = maxIso(active.lastTouchedAt, ts);
      ensureWorkspace(store, active.workspaceKey, active.updatedAt);
      return { changed: true, value: { action: 'appended', item: clone(active) } };
    }

    // No active item: check done/archived items for this conversation so historical prompts are never resurrected.
    const existingClosed = store.items.find(item => {
      if (item.status !== 'done' && item.status !== 'archived') return false;
      const related = (convRef && item.sourceRef === convRef)
        || item.sourceRef === promptRef
        || item.sourceRef === textPromptRef
        || (conversationId && (item.sessions ?? []).some(s => s.conversationId === conversationId));
      return Boolean(related && findMatchingPrompt(item, matchCtx));
    });
    if (existingClosed) {
      return { changed: false, value: { action: 'duplicate', item: clone(existingClosed) } };
    }

    const alreadyHadConvCard = Boolean(convRef && store.items.some(item => item.sourceRef === convRef));
    const firstEntry = makePromptEntry();
    const autoSummary = computeAutoSummary({ prompts: [firstEntry], originalPrompt: cleanText, conversationTitle });
    const item = buildItem(store, {
      workspaceKey,
      title: derivePromptTitle(cleanText, conversationTitle),
      aiSummary: autoSummary.aiSummary,
      summarySource: autoSummary.summarySource,
      originalPrompt: cleanText,
      prompts: [firstEntry],
      autoCaptured: true,
      status: initialStatus(),
      priority: 'p2',
      source: 'auto-prompt',
      sourceRef: alreadyHadConvCard ? promptRef : (convRef || promptRef),
      conversationId,
      sessionTitle: conversationTitle,
      role: 'primary',
      createdAt: ts,
      updatedAt: ts,
      lastTouchedAt: ts,
    }, ts);
    return { changed: true, value: { action: 'created', item: clone(item) } };
  });
}

export async function splitPromptToItem(itemId, promptId, opts = {}) {
  if (typeof promptId !== 'string' || !promptId.trim()) throw invalid('promptId is required.');
  return mutate(opts, store => {
    const timestamp = nowIso();
    const sourceItem = requireItem(store, itemId);
    const prompts = sourceItem.prompts ?? [];
    const promptIndex = prompts.findIndex(entry => entry.id === promptId.trim());
    if (promptIndex < 0) throw new KanbanError('not_found', `Prompt ${promptId} not found in ${sourceItem.id}.`);
    const prompt = prompts[promptIndex];
    const splitRef = `split:${sourceItem.id}:${prompt.id}`;

    const existing = store.items.find(entry => entry.sourceRef === splitRef);
    if (existing) {
      return { changed: false, value: { item: clone(existing), sourceItem: clone(sourceItem) } };
    }

    const linkedSession = prompt.conversationId
      ? (sourceItem.sessions ?? []).find(session => session.conversationId === prompt.conversationId)
      : null;

    const splitSummary = computeAutoSummary({ prompts: [prompt], originalPrompt: prompt.text });
    const newItem = buildItem(store, {
      workspaceKey: sourceItem.workspaceKey,
      status: 'todo',
      priority: sourceItem.priority,
      title: derivePromptTitle(prompt.text),
      aiSummary: splitSummary.aiSummary,
      summarySource: splitSummary.summarySource,
      originalPrompt: prompt.text,
      prompts: [{ ...prompt }],
      autoCaptured: true,
      source: 'auto-prompt',
      sourceRef: splitRef,
      conversationId: prompt.conversationId || undefined,
      sessionTitle: linkedSession?.title,
      role: 'related',
      createdAt: prompt.ts || timestamp,
      updatedAt: timestamp,
      lastTouchedAt: timestamp,
    }, timestamp);

    if (prompts.length > 1) {
      prompts.splice(promptIndex, 1);
      if (promptIndex === 0 && sourceItem.originalPrompt === prompt.text) {
        sourceItem.originalPrompt = prompts[0].text;
      }
      if (sourceItem.summarySource !== 'ai' && sourceItem.summarySource !== 'manual') {
        const recomputed = computeAutoSummary({
          prompts,
          originalPrompt: sourceItem.originalPrompt,
          conversationTitle: pickItemConversationTitle(sourceItem),
          description: sourceItem.description,
        });
        sourceItem.aiSummary = recomputed.aiSummary;
        sourceItem.summarySource = recomputed.summarySource;
      }
      touch(store, sourceItem, timestamp);
    }

    return { changed: true, value: { item: clone(newItem), sourceItem: clone(sourceItem) } };
  });
}

// ---------------------------------------------------------------- Feishu linkage & summary

export async function linkFeishuTask(id, taskInfo, opts = {}) {
  if (!taskInfo || typeof taskInfo !== 'object') throw invalid('taskInfo must be an object.');
  if (!validFeishuId(taskInfo.guid)) throw invalid('taskInfo.guid is required.');
  if (!validFeishuId(taskInfo.profile)) throw invalid('taskInfo.profile is required.');
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    const prev = item.feishuTask;
    const sameTask = Boolean(prev && prev.profile === taskInfo.profile.trim() && prev.guid === taskInfo.guid.trim());
    const next = normalizeFeishuTask({
      ...taskInfo,
      linkedAt: sameTask && prev.linkedAt ? prev.linkedAt : (taskInfo.linkedAt || timestamp),
      lastSyncedAt: taskInfo.lastSyncedAt || timestamp,
    }, timestamp);
    item.feishuTask = next;
    const label = next.title || next.guid;
    pushProgress(item, {
      text: `${sameTask ? '更新关联飞书任务' : '关联飞书任务'}：${label}（${next.profileLabel}）`,
      author: taskInfo.author === 'agent' ? 'agent' : 'user',
      kind: 'feishu',
    }, timestamp);
    touch(store, item, timestamp);
    return { value: { item: clone(item) } };
  });
}

export async function unlinkFeishuTask(id, opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    if (!item.feishuTask) return { changed: false, value: { item: clone(item) } };
    const prev = item.feishuTask;
    item.feishuTask = null;
    pushProgress(item, {
      text: `取消关联飞书任务：${prev.title || prev.guid}（${prev.profileLabel || prev.profile}）`,
      author: 'user',
      kind: 'feishu',
    }, timestamp);
    touch(store, item, timestamp);
    return { value: { item: clone(item) } };
  });
}

const FEISHU_SYNC_FIELDS = [
  'title', 'url', 'completed', 'status', 'due', 'allDay',
  'tasklistGuid', 'tasklistName', 'parentTaskGuid', 'parentTitle', 'subtaskCount',
];

function computeFeishuDiff(existing, incoming) {
  const normalized = normalizeFeishuTask(incoming, existing.lastSyncedAt || '');
  if (!normalized) return null;
  let dirty = false;
  for (const field of FEISHU_SYNC_FIELDS) {
    if (existing[field] !== normalized[field]) {
      dirty = true;
      break;
    }
  }
  return dirty ? normalized : null;
}

/**
 * Refreshes cached metadata of Feishu tasks linked to local cards.
 * Matches strictly by (profile, guid) and performs zero disk writes if unchanged.
 */
export async function syncLinkedFeishuStatuses(tasks, opts = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { updatedIds: [] };
  const byKey = new Map();
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || task.contextOnly) continue;
    if (!validFeishuId(task.profile) || !validFeishuId(task.guid)) continue;
    byKey.set(`${task.profile.trim()}\0${task.guid.trim()}`, task);
  }
  if (!byKey.size) return { updatedIds: [] };

  const pre = await readStore(opts);
  const hasAnyDiff = pre.items.some(item => {
    if (!item.feishuTask) return false;
    const match = byKey.get(`${item.feishuTask.profile}\0${item.feishuTask.guid}`);
    return Boolean(match && computeFeishuDiff(item.feishuTask, match));
  });
  if (!hasAnyDiff) return { updatedIds: [] };

  return mutate(opts, store => {
    const timestamp = nowIso();
    const updatedIds = [];
    for (const item of store.items) {
      if (!item.feishuTask) continue;
      const match = byKey.get(`${item.feishuTask.profile}\0${item.feishuTask.guid}`);
      if (!match) continue;
      const normalized = computeFeishuDiff(item.feishuTask, match);
      if (!normalized) continue;
      for (const field of FEISHU_SYNC_FIELDS) {
        item.feishuTask[field] = normalized[field];
      }
      item.feishuTask.lastSyncedAt = timestamp;
      item.updatedAt = timestamp;
      updatedIds.push(item.id);
    }
    return { changed: updatedIds.length > 0, value: { updatedIds } };
  });
}

/**
 * Idempotently imports a Feishu task as a local Kanban card keyed by (profile, guid).
 */
export async function importFeishuTaskAsCard(taskInfo, { workspace, status, priority } = {}, opts = {}) {
  if (!taskInfo || typeof taskInfo !== 'object') throw invalid('taskInfo must be an object.');
  if (!validFeishuId(taskInfo.guid)) throw invalid('taskInfo.guid is required.');
  if (!validFeishuId(taskInfo.profile)) throw invalid('taskInfo.profile is required.');
  const rawTitle = typeof taskInfo.title === 'string' && taskInfo.title.trim()
    ? taskInfo.title.trim()
    : (typeof taskInfo.summary === 'string' ? taskInfo.summary.trim() : '');
  if (!rawTitle) throw invalid('taskInfo.title is required.');

  const guid = taskInfo.guid.trim();
  const profile = taskInfo.profile.trim();
  const sourceRef = `feishu:${profile}:${guid}`;

  return mutate(opts, store => {
    const existing = store.items.find(item => (
      (item.feishuTask && item.feishuTask.profile === profile && item.feishuTask.guid === guid)
      || item.sourceRef === sourceRef
    ));
    if (existing) {
      return { changed: false, value: { item: clone(existing), existed: true } };
    }

    const timestamp = nowIso();
    const completed = taskInfo.completed === true || taskInfo.status === 'done';
    const targetStatus = completed ? 'done' : (status ? cleanStatus(status) : 'todo');
    const targetPriority = priority ? cleanPriority(priority) : 'p2';
    const description = typeof taskInfo.description === 'string' ? taskInfo.description.slice(0, 8000) : '';
    const cardTitle = rawTitle.replace(/\s+/g, ' ').slice(0, 200);
    const derivedSummary = buildHeuristicSummary({ description, conversationTitle: cardTitle }) || cardTitle;
    const normalizedFeishu = normalizeFeishuTask({
      ...taskInfo,
      guid,
      profile,
      title: rawTitle,
      completed,
      linkedAt: timestamp,
      lastSyncedAt: timestamp,
    }, timestamp);

    const item = buildItem(store, {
      workspaceKey: normalizeWorkspaceKey(workspace),
      title: cardTitle,
      description,
      aiSummary: derivedSummary.slice(0, AI_SUMMARY_MAX_CHARS),
      summarySource: 'heuristic',
      status: targetStatus,
      priority: targetPriority,
      source: 'feishu',
      sourceRef,
      feishuTask: normalizedFeishu,
      note: `从飞书任务导入（${normalizedFeishu.profileLabel}）`,
      author: 'user',
    }, timestamp);
    return { changed: true, value: { item: clone(item), existed: false } };
  });
}

/**
 * Sets an explicit AI/manual summary or recomputes the heuristic summary from
 * captured prompts without ever mutating originalPrompt or prompts[].
 */
export async function refreshItemSummary(id, { aiSummary, summarySource, conversationTitle } = {}, opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    if (typeof aiSummary === 'string') {
      const trimmed = str(aiSummary, AI_SUMMARY_MAX_CHARS, 'aiSummary').trim();
      const nextSource = trimmed ? (cleanSummarySource(summarySource, 'manual') || 'manual') : '';
      if (item.aiSummary === trimmed && item.summarySource === nextSource) {
        return { changed: false, value: { item: clone(item) } };
      }
      item.aiSummary = trimmed;
      item.summarySource = nextSource;
      touch(store, item, timestamp);
      return { changed: true, value: { item: clone(item) } };
    }

    const conv = pickItemConversationTitle(item, conversationTitle);
    const computed = computeAutoSummary({
      prompts: item.prompts,
      originalPrompt: item.originalPrompt,
      conversationTitle: conv,
      description: item.description,
    });
    const nextSource = summarySource !== undefined
      ? cleanSummarySource(summarySource, computed.summarySource)
      : computed.summarySource;

    let changed = false;
    if (item.aiSummary !== computed.aiSummary) {
      item.aiSummary = computed.aiSummary;
      changed = true;
    }
    if (item.summarySource !== (computed.aiSummary ? nextSource : '')) {
      item.summarySource = computed.aiSummary ? nextSource : '';
      changed = true;
    }
    if (item.autoCaptured && needsTitleCleanup(item.title)) {
      const candidate = derivePromptTitle(item.originalPrompt || item.prompts?.[0]?.text || item.title, conv);
      const upgraded = candidate && !needsTitleCleanup(candidate) ? candidate : (conv || candidate);
      if (upgraded && upgraded !== item.title) {
        item.title = upgraded;
        changed = true;
      }
    }
    if (!changed) return { changed: false, value: { item: clone(item) } };
    touch(store, item, timestamp);
    return { changed: true, value: { item: clone(item) } };
  });
}

export async function linkSession(id, { conversationId, title, role = 'related' } = {}, opts = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw invalid('conversationId is required.');
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    upsertSession(item, { conversationId: conversationId.trim(), title, role: role === 'primary' ? 'primary' : 'related' }, timestamp);
    item.updatedAt = timestamp;
    ensureWorkspace(store, item.workspaceKey, timestamp);
    return { value: { item: clone(item) } };
  });
}

export async function unlinkSession(id, conversationId, opts = {}) {
  return mutate(opts, store => {
    const item = requireItem(store, id);
    const before = (item.sessions ?? []).length;
    item.sessions = (item.sessions ?? []).filter(session => session.conversationId !== conversationId);
    if (item.sessions.length === before) return { changed: false, value: { item: clone(item) } };
    item.updatedAt = nowIso();
    return { value: { item: clone(item) } };
  });
}

const TOUCH_THROTTLE_MS = 30_000;

/** Records activity of a conversation on the items it is linked to. Cheap no-op when none. */
export async function touchSessionItems(conversationId, { title, timestamp } = {}, opts = {}) {
  if (!conversationId) return { touchedIds: [] };
  const ts = timestamp || nowIso();
  const due = store => store.items.filter(item => (item.sessions ?? []).some(session => session.conversationId === conversationId
    && (Date.parse(ts) - Date.parse(session.lastActiveAt) >= TOUCH_THROTTLE_MS || (title && session.title !== title))));
  if (!due(await readStore(opts)).length) return { touchedIds: [] };
  return mutate(opts, store => {
    const items = due(store);
    for (const item of items) {
      const session = item.sessions.find(entry => entry.conversationId === conversationId);
      session.lastActiveAt = ts;
      if (title) session.title = String(title).slice(0, 200);
    }
    return { changed: items.length > 0, value: { touchedIds: items.map(item => item.id) } };
  });
}

/**
 * Moves an item within/between columns.
 * - `beforeId`: place immediately BEFORE (above) that item.
 * - `afterId`: place immediately AFTER (below) that item.
 * - `order`: explicit numeric order (wins over neighbours).
 * - no hint: appended at the end of the target column.
 */
export async function reorderItem(id, { status, beforeId, afterId, order } = {}, opts = {}) {
  return mutate(opts, store => {
    const timestamp = nowIso();
    const item = requireItem(store, id);
    const from = item.status;
    if (status !== undefined && applyStatus(store, item, cleanStatus(status), timestamp)) statusNote(item, from, item.status, {}, timestamp);
    const column = store.items.filter(entry => entry !== item && entry.workspaceKey === item.workspaceKey && entry.status === item.status)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (typeof order === 'number' && Number.isFinite(order)) item.order = order;
    else if (beforeId || afterId) {
      const anchorIndex = column.findIndex(entry => idNumber(entry.id) === idNumber(beforeId ?? afterId));
      if (anchorIndex < 0) throw notFound(beforeId ?? afterId);
      const insertAt = beforeId ? anchorIndex : anchorIndex + 1;
      const prev = column[insertAt - 1];
      const next = column[insertAt];
      if (prev && next && next.order - prev.order < 1e-6) {
        column.splice(insertAt, 0, item);
        column.forEach((entry, index) => { entry.order = (index + 1) * ORDER_STEP; });
      } else {
        item.order = prev && next ? (prev.order + next.order) / 2 : prev ? prev.order + ORDER_STEP : next ? next.order - ORDER_STEP : ORDER_STEP;
      }
    }
    touch(store, item, timestamp);
    return { value: { item: clone(item) } };
  });
}

// ---------------------------------------------------------------- brief & export

const shortAgo = (iso, nowMs) => {
  const delta = nowMs - Date.parse(iso);
  if (!Number.isFinite(delta)) return '';
  if (delta < 60_000) return '刚刚';
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)}分钟前`;
  if (delta < DAY_MS) return `${Math.round(delta / 3_600_000)}小时前`;
  return `${Math.round(delta / DAY_MS)}天前`;
};
const clip = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text || '');

function briefLine(summary, nowMs, { showNext = true, showBlocker = false } = {}) {
  let line = `- ${summary.id} [${summary.priority.toUpperCase()}] ${clip(summary.title, 80)}`;
  if (summary.feishuTask) line += ` [飞书·${summary.feishuTask.completed ? '已完成' : '待办'}]`;
  if (showBlocker && summary.blocker) line += ` — 阻塞原因：${clip(summary.blocker, 120)}`;
  if (showNext && summary.nextStep) line += ` — 下一步：${clip(summary.nextStep, 120)}`;
  if (summary.criteria) line += `（验收 ${summary.criteria}）`;
  if (summary.aiSummary && summary.aiSummary.replace(/\s+/g, ' ').trim() !== summary.title.replace(/\s+/g, ' ').trim()) {
    line += `\n  摘要：${clip(summary.aiSummary.replace(/\s+/g, ' '), 140)}`;
  }
  if (summary.latestPrompt) line += `\n  最新原话：${clip(summary.latestPrompt.replace(/\s+/g, ' '), 120)}`;
  if (summary.lastProgress) line += `\n  最近进展（${shortAgo(summary.lastProgress.ts, nowMs)}）：${clip(summary.lastProgress.text, 120)}`;
  if (summary.stale) line += ' ⚠久未更新';
  return line;
}

export async function getBrief({ workspace, conversationId, includeDoneRecent = 3 } = {}, opts = {}) {
  const store = await readStore(opts);
  const nowMs = Date.now();
  const workspaceKey = normalizeWorkspaceKey(workspace);
  const scoped = store.items.filter(item => item.workspaceKey === workspaceKey);
  const pick = status => scoped.filter(item => item.status === status).sort(byPriority).map(item => summarizeItem(item, nowMs));
  const focus = pick('doing');
  const blocked = pick('blocked');
  const review = pick('review');
  const upNext = pick('todo').slice(0, 3);
  const recentDone = scoped.filter(item => item.status === 'done')
    .sort((a, b) => String(b.completedAt || b.updatedAt).localeCompare(String(a.completedAt || a.updatedAt)))
    .slice(0, Math.max(0, includeDoneRecent)).map(item => summarizeItem(item, nowMs));
  const sessionItems = conversationId
    ? store.items.filter(item => item.status !== 'archived' && (item.sessions ?? []).some(session => session.conversationId === conversationId)).map(item => summarizeItem(item, nowMs))
    : [];
  const staleItems = scoped.filter(item => isItemStale(item, STALE_DAYS_DEFAULT, nowMs)).map(item => summarizeItem(item, nowMs));
  const counts = countsFor(scoped, nowMs);
  const name = store.workspaces[workspaceKey]?.name || workspaceDisplayName(workspaceKey);

  const lines = [`## 需求看板 · ${name}（进行中 ${counts.doing} · 阻塞 ${counts.blocked} · 待验收 ${counts.review} · 待办 ${counts.todo} · 待整理 ${counts.inbox}）`];
  if (sessionItems.length) lines.push(`本会话关联：${sessionItems.map(item => `${item.id} ${clip(item.title, 40)}（${STATUS_LABELS[item.status]}）`).join('；')}`);
  if (focus.length) lines.push('🎯 进行中', ...focus.map(item => briefLine(item, nowMs)));
  if (blocked.length) lines.push('⛔ 阻塞', ...blocked.map(item => briefLine(item, nowMs, { showBlocker: true })));
  if (review.length) lines.push('👀 待验收', ...review.map(item => briefLine(item, nowMs)));
  if (upNext.length) lines.push('⏭ 待办（优先级前 3）', ...upNext.map(item => briefLine(item, nowMs, { showNext: true })));
  if (counts.inbox) lines.push(`📥 待整理 ${counts.inbox} 条`);
  if (recentDone.length) lines.push(`✅ 最近完成：${recentDone.map(item => `${item.id} ${clip(item.title, 40)}`).join('；')}`);
  if (staleItems.length) lines.push(`⚠ 超过 ${STALE_DAYS_DEFAULT} 天未更新：${staleItems.map(item => item.id).join('、')}`);
  if (lines.length === 1) lines.push('（暂无活跃需求）');

  return {
    workspace: { key: workspaceKey, name }, counts, focus, blocked, review, upNext, inboxCount: counts.inbox,
    recentDone, sessionItems, staleItems, markdown: lines.join('\n'),
  };
}

export async function exportMarkdown({ workspace, includeArchived = false } = {}, opts = {}) {
  const store = await readStore(opts);
  const workspaceKey = workspace ? normalizeWorkspaceKey(workspace) : null;
  const keys = workspaceSummaries(store).map(entry => entry.key).filter(key => !workspaceKey || key === workspaceKey);
  const out = [`# 需求看板导出（${new Date().toISOString().slice(0, 16).replace('T', ' ')}）`, ''];
  for (const key of keys) {
    const items = store.items.filter(item => item.workspaceKey === key && (includeArchived || item.status !== 'archived')).sort(compareForColumn);
    if (!items.length) continue;
    out.push(`## ${store.workspaces[key]?.name || workspaceDisplayName(key)}${key === GLOBAL_WORKSPACE ? '' : `  \`${key}\``}`, '');
    for (const status of STATUSES) {
      const group = items.filter(item => item.status === status);
      if (!group.length) continue;
      out.push(`### ${STATUS_LABELS[status]}（${group.length}）`, '');
      for (const item of group) {
        out.push(`- [${status === 'done' || status === 'archived' ? 'x' : ' '}] **${item.id}** [${item.priority.toUpperCase()}] ${item.title}${item.tags?.length ? `  ${item.tags.map(tag => `#${tag}`).join(' ')}` : ''}`);
        if (item.aiSummary) out.push(`  - 摘要：${item.aiSummary.replace(/\s+/g, ' ').trim()}`);
        if (item.feishuTask) {
          const ft = item.feishuTask;
          const ftLabel = ft.title || ft.guid;
          const ftRef = ft.url ? `[${ftLabel}](${ft.url})` : ftLabel;
          const meta = [ft.profileLabel || ft.profile, ft.completed ? '已完成' : '待办', ft.tasklistName].filter(Boolean).join(' · ');
          out.push(`  - 飞书任务：${ftRef}（${meta}）`);
        }
        if (item.originalPrompt) out.push(`  - 原话：${clip(item.originalPrompt.replace(/\s+/g, ' '), 200)}`);
        if (item.description) out.push(...item.description.split('\n').map(line => `  > ${line}`));
        if (item.nextStep) out.push(`  - 下一步：${item.nextStep}`);
        if (item.blocker) out.push(`  - 阻塞原因：${item.blocker}`);
        for (const entry of item.acceptanceCriteria ?? []) out.push(`  - [${entry.done ? 'x' : ' '}] ${entry.text}`);
        const last = lastProgress(item);
        if (last) out.push(`  - 最近进展（${last.ts.slice(0, 16).replace('T', ' ')}）：${last.text.split('\n')[0]}`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}
