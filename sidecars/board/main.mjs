/**
 * agy-kanban sidecar server.
 *
 * Serves the kanban web UI (aux pane `/` and sidebar `/board`), a JSON API
 * over the shared store in ../../lib, and a Server-Sent Events stream that
 * pushes `update` events whenever store.json / activity.jsonl or live
 * conversation states change.
 *
 * It deliberately does not use `sidecar_sdk`'s SidecarApp: that class buffers
 * every handler result and therefore cannot stream SSE. Instead this module
 * reproduces its contract (loopback bind on ANTIGRAVITY_SIDECAR_WEB_PORT,
 * `/preload.js`, X-Sidecar-Token on every non-GET request, the
 * `/_sidecar/*` agentapi routes preload.js relies on) on a plain node:http
 * server, which also keeps every handler unit-testable.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, basename, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeWorkspaceKey, resolveDataDir, getStoreFilePath, getActivityFilePath, getFeishuCachePath, getBrainDir, workspaceDisplayName, PLUGIN_NAME } from '../../lib/paths.mjs';
import * as store from '../../lib/store.mjs';
import * as feishuLib from '../../lib/feishu.mjs';
import { readRecentActivity, lookupConversationWorkspace } from '../../lib/activity.mjs';
import { scanDshBacklog, importDshItems } from '../../lib/dsh-importer.mjs';
import { syncConversationTranscripts } from '../../lib/transcript-sync.mjs';
import { createConversationTracker, runAgentapi, isConversationId, findConversationId } from './conversations.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const MAX_BODY = 256 * 1024;
const SSE_PING_MS = 20000;
const MAX_SSE_CLIENTS = 4;
const WATCH_DEBOUNCE_MS = 120;

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};
const PAGE_ROUTES = new Set(['/', '/board', '/index.html']);

const STATUS_LABELS = { inbox: '待整理', todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收', done: '已完成', archived: '已归档' };
const FEISHU_VALID_STATUSES = new Set(['todo', 'done', 'all']);
const FEISHU_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const FEISHU_ERROR_MESSAGES = {
  CLI_AUTH: '飞书账号未授权或登录已失效，请先在终端重新登录后重试。',
  CLI_STORAGE: '飞书 CLI 无法读取本机凭证存储，请检查 CLI 运行环境。',
  CLI_MISSING: '未找到本机飞书 CLI（lark-cli），无法访问飞书任务。',
  CLI_TIMEOUT: '访问飞书任务超时，请稍后重试。',
  CLI_FORMAT: '飞书 CLI 返回了无法识别的数据格式。',
  CLI_FAILED: '飞书任务操作失败，请稍后重试。',
  INVALID_ACCOUNT: '所选飞书账号无效。',
  INVALID_STATUS: '无效的飞书任务状态筛选。',
  NO_ACCOUNTS: '未检测到已配置的飞书账号，请先使用 lark-cli 登录。',
  ABORT_ERR: '飞书任务请求已取消。',
};

export class HttpError extends Error {
  constructor(status, message, errorCode) {
    super(message);
    this.status = status;
    if (errorCode) this.errorCode = errorCode;
  }
}

/** Maps HttpError / KanbanError (.code invalid|not_found|lock_timeout) to an HTTP status. */
export function errorStatus(err) {
  if (err instanceof HttpError) return err.status;
  switch (err?.code) {
    case 'invalid': return 400;
    case 'not_found': return 404;
    case 'lock_timeout': return 503;
    default: return 500;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolves the shared plugin data dir for the sidecar.
 * Prioritizes ANTIGRAVITY_EXECUTABLE_DATA_DIR over a leaked PLUGIN_DATA from
 * another plugin (e.g. agy-powertools auto-relaunch leaves its PLUGIN_DATA in
 * Antigravity's environment, while Antigravity sets ANTIGRAVITY_EXECUTABLE_DATA_DIR
 * per sidecar).
 */
export function resolveSidecarDataDir(dataDir, env = process.env) {
  const usable = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes('${');
  if (usable(dataDir)) return resolvePath(dataDir);
  if (usable(env.AGY_KANBAN_DATA_DIR)) return resolvePath(env.AGY_KANBAN_DATA_DIR);
  const exe = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (usable(exe) && /sidecar_data[\\/][^\\/]+[\\/][^\\/]+[\\/]data[\\/]?$/.test(exe)) {
    return resolvePath(exe, '../../../..', 'plugin_data', PLUGIN_NAME);
  }
  if (usable(env.PLUGIN_DATA) && basename(resolvePath(env.PLUGIN_DATA)) === PLUGIN_NAME) {
    return resolvePath(env.PLUGIN_DATA);
  }
  if (usable(env.ANTIGRAVITY_APP_DATA_DIR)) {
    return join(env.ANTIGRAVITY_APP_DATA_DIR, 'plugin_data', PLUGIN_NAME);
  }
  return resolveDataDir();
}

/** Locates sidecar_sdk's preload.js (provides window.sidecar in the iframe). */
export function findPreloadJs(env = process.env, execArgv = process.execArgv) {
  const candidates = [];
  for (const arg of execArgv || []) {
    const m = /register_loader\.js$/.exec(String(arg));
    if (!m) continue;
    let p = String(arg).replace(/^--import=/, '');
    if (p.startsWith('file://')) { try { p = fileURLToPath(p); } catch { continue; } }
    candidates.push(join(dirname(p), 'preload.js'));
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR) candidates.push(join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  candidates.push(join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  for (const p of candidates) {
    try { if (existsSync(p)) return readFileSync(p, 'utf8'); } catch { /* try next */ }
  }
  // Standalone preview: no host bridge. app.js degrades when window.sidecar is absent.
  return '/* sidecar preload unavailable: standalone mode */\n';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function statSig(path) {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return 'missing';
  }
}

function truthy(v) {
  return v === true || v === 1 || v === '1' || v === 'true' || v === 'yes';
}

function str(v, max = 20000) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function requireId(body) {
  const id = str(body.id, 64).trim();
  if (!id) throw new HttpError(400, '缺少需求 id');
  return id;
}

function cleanConversationId(v) {
  return isConversationId(v) ? v : undefined;
}

function priorityLabel(p) {
  return /^p[0-3]$/i.test(String(p || '')) ? String(p).toUpperCase() : 'P2';
}

function fallbackSafeFeishuUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && !u.username && !u.password
      && (host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com'))) {
      return u.href;
    }
  } catch { /* invalid url */ }
  return '';
}

function fetchedAtMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
    const t = Date.parse(v);
    return Number.isFinite(t) && t > 0 ? t : 0;
  }
  return 0;
}

function feishuTaskKey(profile, guid) {
  return `${String(profile || '').trim()}:${String(guid || '').trim()}`;
}

function normalizeFeishuAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id || raw.profile, 128).trim();
  if (!id) return null;
  const ok = raw.ok !== false;
  const rawCode = str(raw.errorCode, 40).trim();
  const errorCode = !ok && rawCode ? (FEISHU_ERROR_MESSAGES[rawCode] ? rawCode : 'CLI_FAILED') : undefined;
  const out = {
    id,
    label: str(raw.label || id, 160).trim() || id,
    user: str(raw.user || '', 160).trim(),
    ok,
    count: Number.isFinite(Number(raw.count)) ? Number(raw.count) : 0,
    todoCount: Number.isFinite(Number(raw.todoCount)) ? Number(raw.todoCount) : 0,
    doneCount: Number.isFinite(Number(raw.doneCount)) ? Number(raw.doneCount) : 0,
    tasklistCount: Number.isFinite(Number(raw.tasklistCount)) ? Number(raw.tasklistCount) : 0,
    truncated: Boolean(raw.truncated),
    contextPartial: Boolean(raw.contextPartial),
  };
  if (!ok) {
    out.errorCode = errorCode || 'CLI_FAILED';
    out.errorMessage = FEISHU_ERROR_MESSAGES[out.errorCode] || FEISHU_ERROR_MESSAGES.CLI_FAILED;
    if (typeof raw.authHint === 'string' && /^lark-cli\s+auth\s+login\s+--profile\s+[A-Za-z0-9._:@-]+(\s+--domain\s+[a-z,_-]+)?$/.test(raw.authHint.trim())) {
      out.authHint = raw.authHint.trim();
    } else if (out.errorCode === 'CLI_AUTH' && FEISHU_PROFILE_RE.test(id)) {
      out.authHint = `lark-cli auth login --profile ${id} --domain task`;
    }
  }
  return out;
}

function normalizeFeishuTask(raw, sanitizeUrl) {
  if (!raw || typeof raw !== 'object') return null;
  const guid = str(raw.guid, 128).trim();
  const profile = str(raw.profile, 128).trim();
  if (!guid || !profile) return null;
  const completed = Boolean(raw.completed || raw.status === 'done');
  const tasklistGuids = Array.isArray(raw.tasklistGuids)
    ? raw.tasklistGuids.map((g) => str(g, 128).trim()).filter(Boolean)
    : (raw.tasklistGuid ? [str(raw.tasklistGuid, 128).trim()] : []);
  const tasklistGuid = str(raw.tasklistGuid || tasklistGuids[0] || '', 128).trim();
  return {
    key: feishuTaskKey(profile, guid),
    guid,
    profile,
    profileLabel: str(raw.profileLabel || profile, 160).trim() || profile,
    title: str(raw.title || raw.summary || '', 500),
    description: str(raw.description || '', 20000),
    url: sanitizeUrl(raw.url || ''),
    completed,
    status: completed ? 'done' : 'todo',
    due: raw.due ?? null,
    allDay: Boolean(raw.allDay),
    parentTaskGuid: raw.parentTaskGuid ? str(raw.parentTaskGuid, 128).trim() : null,
    parentTitle: str(raw.parentTitle || '', 500),
    subtaskCount: Number.isFinite(Number(raw.subtaskCount)) && Number(raw.subtaskCount) >= 0 ? Number(raw.subtaskCount) : 0,
    hasReminder: Boolean(raw.hasReminder),
    tasklistGuids,
    tasklistGuid,
    tasklistName: str(raw.tasklistName || '', 200),
    createdAt: raw.createdAt || '',
    updatedAt: raw.updatedAt || '',
    contextOnly: Boolean(raw.contextOnly),
  };
}

function normalizeFeishuSnapshot(raw, sanitizeUrl = fallbackSafeFeishuUrl) {
  if (!raw || typeof raw !== 'object') {
    return { fetchedAt: null, fromCache: true, accounts: [], tasklists: [], tasks: [], contextTasks: [] };
  }
  const rawAccounts = Array.isArray(raw.accounts)
    ? raw.accounts
    : (Array.isArray(raw.profiles) ? raw.profiles : []);
  const accounts = rawAccounts.map(normalizeFeishuAccount).filter(Boolean);
  const tasklists = (Array.isArray(raw.tasklists) ? raw.tasklists : [])
    .filter((tl) => tl && typeof tl === 'object' && tl.guid && tl.profile)
    .map((tl) => ({
      guid: str(tl.guid, 128).trim(),
      name: str(tl.name || '', 200).trim() || '未命名清单',
      profile: str(tl.profile, 128).trim(),
      profileLabel: str(tl.profileLabel || tl.profile, 160).trim(),
    }));
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : [])
    .map((t) => normalizeFeishuTask(t, sanitizeUrl))
    .filter(Boolean);
  const contextTasks = (Array.isArray(raw.contextTasks) ? raw.contextTasks : [])
    .map((t) => {
      const n = normalizeFeishuTask(t, sanitizeUrl);
      if (n) n.contextOnly = true;
      return n;
    })
    .filter(Boolean);
  const ms = fetchedAtMs(raw.fetchedAt);
  const fetchedAt = ms > 0 ? (typeof raw.fetchedAt === 'string' ? raw.fetchedAt : ms) : null;
  return {
    fetchedAt,
    fromCache: Boolean(raw.fromCache),
    accounts,
    tasklists,
    tasks,
    contextTasks,
  };
}

/** Builds the concise context message sent to a conversation for "继续推进". */
export function buildContinuePrompt(item, { intro } = {}) {
  if (!item) return '';
  const lines = [];
  lines.push(intro || `[需求看板] 继续推进 ${item.id}「${item.title}」`);
  lines.push(`状态：${STATUS_LABELS[item.status] || item.status} · 优先级：${priorityLabel(item.priority)}`);
  if (item.aiSummary && String(item.aiSummary).trim() && String(item.aiSummary).trim() !== String(item.title || '').trim()) {
    lines.push(`AI 摘要：${String(item.aiSummary).trim().slice(0, 600)}`);
  }
  if (item.feishuTask && item.feishuTask.guid) {
    const ft = item.feishuTask;
    const url = fallbackSafeFeishuUrl(ft.url || '');
    const meta = [
      ft.profileLabel || ft.profile,
      ft.completed ? '已完成' : '待办',
      ft.tasklistName || '',
    ].filter(Boolean).join(' · ');
    lines.push(`关联飞书任务：${ft.title || ft.guid}（${meta}）${url ? ` ${url}` : ''}`);
  }
  if (item.originalPrompt) lines.push(`用户原话：${String(item.originalPrompt).slice(0, 600)}`);
  if (item.description) lines.push(`描述：${String(item.description).slice(0, 600)}`);
  if (item.nextStep) lines.push(`下一步：${item.nextStep}`);
  if (item.blocker) lines.push(`阻塞：${item.blocker}`);
  const ac = Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [];
  if (ac.length) {
    lines.push('验收标准：');
    for (const c of ac.slice(0, 12)) lines.push(`- [${c.done ? 'x' : ' '}] ${c.text}`);
  }
  const progress = Array.isArray(item.progress) ? item.progress.slice(-3) : [];
  if (progress.length) {
    lines.push('最近进展：');
    for (const p of progress) lines.push(`- ${String(p.ts || '').slice(0, 16).replace('T', ' ')} ${String(p.text || '').slice(0, 300)}`);
  }
  const files = Array.isArray(item.relatedFiles) ? item.relatedFiles.slice(0, 8) : [];
  if (files.length) lines.push(`相关文件：${files.map((f) => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean).join(', ')}`);
  lines.push(`请基于以上上下文继续推进；完成里程碑或交接前，用 kanban_note 更新 ${item.id} 的进展与下一步。`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Creates (but does not start listening) the kanban sidecar server.
 *
 * @param {object} o
 * @param {string} [o.dataDir] shared plugin data dir (defaults to resolveDataDir()).
 * @param {string} [o.token] sidecar UI token; when set, all non-GET requests require it.
 * @param {object} [o.tracker] conversation tracker (defaults to a live one).
 * @param {Function} [o.agentapi] (args, {projectId}) => Promise<object>
 * @param {boolean} [o.watch] watch the data dir for changes (default true).
 * @param {string} [o.dshDir] override for DSH import (tests).
 * @param {string} [o.brainDir] override for Antigravity brain directory (tests).
 * @param {boolean} [o.enableAutoSync] run automatic background transcript sync (default true).
 * @param {number} [o.autoSyncDebounceMs] debounce window for background transcript sync.
 * @param {object} [o.feishuClient] optional Feishu client override for offline tests.
 * @param {boolean} [o.enableFeishuAutoRefresh] auto-refresh stale/missing Feishu cache in background (default true).
 * @param {number} [o.feishuCacheTtlMs] override Feishu cache TTL in ms.
 * @param {number} [o.feishuCooldownMs] override Feishu auto-refresh retry cooldown in ms.
 */
export function createKanbanServer({
  dataDir,
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  tracker,
  agentapi,
  watch: enableWatch = true,
  dshDir,
  brainDir,
  enableAutoSync = true,
  autoSyncDebounceMs = 800,
  feishuClient,
  enableFeishuAutoRefresh = true,
  feishuCacheTtlMs,
  feishuCooldownMs,
  preloadJs,
  pollFallbackMs = 5000,
  log = (...a) => console.log('[agy-kanban]', ...a),
} = {}) {
  const resolvedDataDir = resolveSidecarDataDir(dataDir);
  const opts = { dataDir: resolvedDataDir };
  const resolvedBrainDir = brainDir ? resolvePath(brainDir) : getBrainDir(opts);
  const syncOpts = { ...opts, brainDir: resolvedBrainDir };
  const storeFile = getStoreFilePath(opts);
  const activityFile = getActivityFilePath(opts);
  const feishuCacheFile = getFeishuCachePath(opts);
  const cleanToken = String(token || '').trim();
  const preload = preloadJs ?? findPreloadJs();
  const sseClients = new Set();
  let revision = 1;
  let lastSigs = { store: statSig(storeFile), activity: statSig(activityFile), feishu: statSig(feishuCacheFile) };
  let watcher = null;
  let debounceTimer = null;
  let pollTimer = null;
  let pingTimer = null;
  let sessionsTimer = null;
  let syncTimer = null;
  let syncInFlight = null;
  let pendingAutoSync = false;
  let closed = false;
  const syncStatus = {
    lastSyncAt: null,
    syncing: false,
    lastResult: null,
  };

  // ---- Feishu client & non-blocking cache ---------------------------------
  const feishu = {
    cacheTtlMs: Number.isFinite(feishuCacheTtlMs) && feishuCacheTtlMs > 0
      ? feishuCacheTtlMs
      : (feishuClient?.FEISHU_CACHE_TTL_MS ?? feishuLib.FEISHU_CACHE_TTL_MS ?? 5 * 60 * 1000),
    safeFeishuErrorCode: feishuClient?.safeFeishuErrorCode || feishuLib.safeFeishuErrorCode,
    safeFeishuUrl: (u) => {
      const fn = feishuClient?.safeFeishuUrl || feishuLib.safeFeishuUrl;
      return fallbackSafeFeishuUrl(typeof fn === 'function' ? fn(u) : u);
    },
    readFeishuCache: feishuClient?.readFeishuCache || feishuLib.readFeishuCache,
    writeFeishuCache: feishuClient?.writeFeishuCache ?? (feishuClient ? null : feishuLib.writeFeishuCache),
    loadFeishuWorkspace: feishuClient?.loadFeishuWorkspace || feishuLib.loadFeishuWorkspace,
    suggestFeishuMatches: feishuClient?.suggestFeishuMatches || feishuLib.suggestFeishuMatches,
    formatFeishuTaskDescription: feishuClient?.formatFeishuTaskDescription || feishuLib.formatFeishuTaskDescription,
    createFeishuTask: feishuClient?.createFeishuTask || feishuLib.createFeishuTask,
    setFeishuTaskCompleted: feishuClient?.setFeishuTaskCompleted || feishuLib.setFeishuTaskCompleted,
    commentFeishuTask: feishuClient?.commentFeishuTask || feishuLib.commentFeishuTask,
  };

  let feishuSnapshot = { fetchedAt: null, fromCache: true, accounts: [], tasklists: [], tasks: [], contextTasks: [] };
  let feishuHydrated = false;
  let feishuRefreshing = false;
  let feishuInFlight = null; // { promise, forced }
  let feishuRevision = 0;
  let feishuAbort = null;
  let feishuLastError = null; // { errorCode, error } | null
  let feishuLastAttemptAt = 0;
  const FEISHU_ERROR_COOLDOWN_MS = Number.isFinite(feishuCooldownMs) && feishuCooldownMs >= 0
    ? feishuCooldownMs
    : 60_000;

  function toSafeFeishuHttpError(err, actionLabel = '飞书任务操作') {
    if (err instanceof HttpError) return err;
    if (err?.code === 'invalid' || err?.code === 'not_found' || err?.code === 'lock_timeout') return err;
    let rawCode = 'CLI_FAILED';
    try {
      rawCode = typeof feishu.safeFeishuErrorCode === 'function'
        ? String(feishu.safeFeishuErrorCode(err) || 'CLI_FAILED')
        : 'CLI_FAILED';
    } catch { rawCode = 'CLI_FAILED'; }
    const errorCode = FEISHU_ERROR_MESSAGES[rawCode] ? rawCode : 'CLI_FAILED';
    const status = (errorCode === 'INVALID_ACCOUNT' || errorCode === 'INVALID_STATUS')
      ? 400
      : errorCode === 'CLI_TIMEOUT'
        ? 504
        : (errorCode === 'CLI_MISSING' || errorCode === 'CLI_STORAGE' || errorCode === 'NO_ACCOUNTS')
          ? 503
          : 502;
    return new HttpError(status, FEISHU_ERROR_MESSAGES[errorCode] || `${actionLabel}失败，请稍后重试。`, errorCode);
  }

  async function hydrateFeishuFromDisk({ forceRead = false } = {}) {
    if (feishuHydrated && !forceRead) return Boolean(feishuSnapshot.fetchedAt);
    feishuHydrated = true;
    try {
      const raw = await Promise.resolve(feishu.readFeishuCache?.(opts));
      if (raw && typeof raw === 'object') {
        feishuSnapshot = normalizeFeishuSnapshot({ ...raw, fromCache: true }, feishu.safeFeishuUrl);
        lastSigs.feishu = statSig(feishuCacheFile);
        feishuRevision += 1;
        return Boolean(feishuSnapshot.fetchedAt);
      }
    } catch { /* never fail startup or GET on corrupt cache */ }
    return false;
  }

  function isFeishuCacheStale() {
    const ts = fetchedAtMs(feishuSnapshot.fetchedAt);
    if (!ts) return true;
    return (Date.now() - ts) >= feishu.cacheTtlMs;
  }

  function hasFailedFeishuAccount() {
    return (feishuSnapshot.accounts || []).some((a) => a && a.ok === false);
  }

  function isFeishuCooldownReady() {
    return !feishuLastAttemptAt || (Date.now() - feishuLastAttemptAt) >= FEISHU_ERROR_COOLDOWN_MS;
  }

  function hasAuthWarningReadyForRetry() {
    return hasFailedFeishuAccount() && isFeishuCooldownReady();
  }

  function maybeTriggerFeishuAutoRefresh({ allowAuthRetry = false } = {}) {
    if (closed || enableFeishuAutoRefresh === false || feishuRefreshing) return false;
    if (!isFeishuCooldownReady()) return false;
    const missing = !feishuSnapshot.fetchedAt;
    const stale = isFeishuCacheStale();
    const authRetry = allowAuthRetry && hasAuthWarningReadyForRetry();
    if (!missing && !stale && !authRetry) return false;
    refreshFeishu({ force: stale || authRetry, throwOnError: false }).catch(() => {});
    return true;
  }

  function findCachedFeishuTask(profile, guid) {
    const targetKey = feishuTaskKey(profile, guid);
    for (const t of feishuSnapshot.tasks) if (t.key === targetKey) return t;
    for (const t of feishuSnapshot.contextTasks) if (t.key === targetKey) return t;
    return null;
  }

  function dedupFeishuTasksForSync(snapshot) {
    const map = new Map();
    for (const t of snapshot.contextTasks || []) map.set(t.key, t);
    for (const t of snapshot.tasks || []) map.set(t.key, t);
    return [...map.values()];
  }

  async function persistFeishuCacheBestEffort() {
    if (!feishuSnapshot.fetchedAt || typeof feishu.writeFeishuCache !== 'function') return;
    try {
      await Promise.resolve(feishu.writeFeishuCache({
        fetchedAt: feishuSnapshot.fetchedAt,
        accounts: feishuSnapshot.accounts,
        profiles: feishuSnapshot.accounts,
        tasklists: feishuSnapshot.tasklists,
        tasks: feishuSnapshot.tasks,
        contextTasks: feishuSnapshot.contextTasks,
      }, opts));
      lastSigs.feishu = statSig(feishuCacheFile);
    } catch { /* best-effort cache persistence */ }
  }

  async function refreshFeishu({ force = false, throwOnError = false } = {}) {
    if (closed) return feishuSnapshot;
    if (feishuInFlight) {
      if (!force || feishuInFlight.forced) {
        try {
          return await feishuInFlight.promise;
        } catch (err) {
          if (throwOnError) throw toSafeFeishuHttpError(err, '刷新飞书任务');
          return feishuSnapshot;
        }
      }
      try { await feishuInFlight.promise; } catch { /* proceed with forced refresh */ }
      if (closed) return feishuSnapshot;
    }

    const ac = new AbortController();
    feishuAbort = ac;
    feishuRefreshing = true;
    feishuLastAttemptAt = Date.now();
    feishuRevision += 1;

    const promise = (async () => {
      try {
        const raw = await feishu.loadFeishuWorkspace(
          { status: 'all', profile: 'all', force: Boolean(force), ttlMs: feishu.cacheTtlMs, signal: ac.signal },
          opts,
        );
        if (closed) return feishuSnapshot;
        feishuHydrated = true;
        feishuSnapshot = normalizeFeishuSnapshot(raw, feishu.safeFeishuUrl);
        feishuLastError = null;
        lastSigs.feishu = statSig(feishuCacheFile);
        let synced = { updatedIds: [] };
        try {
          const syncList = dedupFeishuTasksForSync(feishuSnapshot);
          if (syncList.length > 0 && typeof store.syncLinkedFeishuStatuses === 'function') {
            synced = (await store.syncLinkedFeishuStatuses(syncList, opts)) || { updatedIds: [] };
          }
        } catch (syncErr) {
          log('feishu status sync failed:', syncErr?.code || 'ERR');
        }
        feishuRefreshing = false;
        feishuRevision += 1;
        broadcast('feishu-updated');
        if (Array.isArray(synced.updatedIds) && synced.updatedIds.length > 0) {
          lastSigs.store = statSig(storeFile);
          broadcast('store-updated');
        }
        return feishuSnapshot;
      } catch (err) {
        const safeErr = toSafeFeishuHttpError(err, '刷新飞书任务');
        feishuRefreshing = false;
        if (!closed && safeErr.errorCode !== 'ABORT_ERR') {
          feishuLastError = { errorCode: safeErr.errorCode || 'CLI_FAILED', error: safeErr.message };
          log('feishu refresh failed:', safeErr.errorCode || 'CLI_FAILED');
          feishuRevision += 1;
          broadcast('feishu-updated');
        }
        if (throwOnError) throw safeErr;
        return feishuSnapshot;
      } finally {
        if (feishuAbort === ac) feishuAbort = null;
        if (!closed) feishuLastAttemptAt = Date.now();
        feishuRefreshing = false;
      }
    })();

    feishuInFlight = { promise, forced: Boolean(force) };
    try {
      return await promise;
    } finally {
      if (feishuInFlight?.promise === promise) feishuInFlight = null;
    }
  }

  function buildFeishuSummary(itemsForLinkCount = []) {
    const accounts = feishuSnapshot.accounts || [];
    const tasks = feishuSnapshot.tasks || [];
    const tasklists = feishuSnapshot.tasklists || [];
    let todoCount = 0;
    let doneCount = 0;
    for (const t of tasks) {
      if (t?.contextOnly) continue;
      if (t?.completed || t?.status === 'done') doneCount += 1;
      else todoCount += 1;
    }
    const linkedCount = itemsForLinkCount.filter((it) => it?.feishuTask?.guid).length;
    const authWarningCount = accounts.filter((a) => a && a.ok === false).length;
    return {
      fetchedAt: feishuSnapshot.fetchedAt,
      fromCache: Boolean(feishuSnapshot.fromCache),
      refreshing: feishuRefreshing,
      accounts,
      tasklistCount: tasklists.length,
      todoCount,
      doneCount,
      linkedCount,
      authWarningCount,
      lastError: feishuLastError,
    };
  }

  function primarySessionIdOf(item) {
    const list = Array.isArray(item?.sessions) ? item.sessions.slice() : [];
    if (!list.length) return undefined;
    list.sort((a, b) => (b.role === 'primary') - (a.role === 'primary') || String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
    return isConversationId(list[0]?.conversationId) ? list[0].conversationId : undefined;
  }

  function buildLinkedByKey(allItems = []) {
    const map = {};
    for (const it of allItems) {
      const ft = it?.feishuTask;
      if (!ft || !ft.guid || !ft.profile) continue;
      const key = feishuTaskKey(ft.profile, ft.guid);
      if (!map[key]) map[key] = [];
      const entry = {
        id: it.id,
        title: it.title,
        status: it.status,
        workspaceKey: it.workspaceKey,
      };
      const sid = primarySessionIdOf(it);
      if (sid) entry.sessionId = sid;
      map[key].push(entry);
    }
    return map;
  }

  function buildFeishuSuggestions(itemsList = []) {
    const out = {};
    const cachedTasks = feishuSnapshot.tasks || [];
    if (!cachedTasks.length || typeof feishu.suggestFeishuMatches !== 'function') return out;
    const activeSet = new Set(store.ACTIVE_STATUSES || ['inbox', 'todo', 'doing', 'blocked', 'review']);
    for (const it of itemsList) {
      if (!it || it.feishuTask?.guid || !activeSet.has(it.status)) continue;
      try {
        const matches = feishu.suggestFeishuMatches(it, cachedTasks, { limit: 2 });
        if (Array.isArray(matches) && matches.length > 0) {
          out[it.id] = matches.slice(0, 2).map((m) => ({
            ...m,
            url: feishu.safeFeishuUrl(m.url || ''),
          }));
        }
      } catch { /* ignore matcher errors on individual items */ }
    }
    return out;
  }

  function inferConversationTitle(item) {
    const sessions = Array.isArray(item?.sessions) ? item.sessions.slice() : [];
    sessions.sort((a, b) => (b.role === 'primary') - (a.role === 'primary') || String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
    for (const s of sessions) {
      if (!s?.conversationId) continue;
      const c = liveTracker.get?.(s.conversationId);
      const t = str(c?.title || c?.summary || s.title || '', 200).trim();
      if (t) return t;
    }
    return '';
  }

  const callAgentapi = agentapi || ((args, { projectId } = {}) => {
    const env = { ...process.env };
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
    return runAgentapi(args, { env });
  });

  const liveTracker = tracker || createConversationTracker({
    normalizeWorkspaceKey,
    readActivity: () => readRecentActivity({ limit: 60 }, opts),
    agentapi: (args) => callAgentapi(args),
    onChange: () => scheduleSessionsBroadcast(),
    onPoll: ({ initial, updateTimeAdvanced }) => {
      if (enableAutoSync && (initial || updateTimeAdvanced)) {
        scheduleAutoSync(autoSyncDebounceMs);
      }
    },
  });

  // ---- Transcript sync ---------------------------------------------------
  function conversationsForSync() {
    if (typeof liveTracker.listConversationsForSync === 'function') {
      return liveTracker.listConversationsForSync();
    }
    if (typeof liveTracker.recent === 'function') {
      return liveTracker.recent({ limit: 200 }).map((c) => ({
        id: c.id,
        title: c.title || '',
        summary: c.summary || '',
        runState: c.runState || 'RUN_STATE_IDLE',
        updateTime: c.updateTime || '',
        workspaceKey: c.workspaceKey || '',
      }));
    }
    return [];
  }

  async function runTranscriptSync({ force = false, mode, maxAgeDays, refreshTracker = false, onlyIfEnabled = false } = {}) {
    if (closed) return { scanned: 0, created: 0, appended: 0, duplicates: 0, ignored: 0, skipped: 0 };

    // Single in-flight guard so background and manual syncs never overlap.
    while (syncInFlight) {
      if (onlyIfEnabled && !force) {
        pendingAutoSync = true;
        return syncInFlight;
      }
      try { await syncInFlight; } catch { /* proceed with fresh manual sync */ }
      if (closed) return { scanned: 0, created: 0, appended: 0, duplicates: 0, ignored: 0, skipped: 0 };
    }

    const exec = (async () => {
      const currentSettings = await store.getSettings(opts);
      if (onlyIfEnabled && !currentSettings?.autoCaptureEnabled) {
        return { scanned: 0, created: 0, appended: 0, duplicates: 0, ignored: 0, skipped: 0, disabled: true };
      }
      syncStatus.syncing = true;
      try {
        if (refreshTracker && typeof liveTracker.poll === 'function') {
          const st = liveTracker.status?.();
          if (!st || st.online || st.available) {
            try { await liveTracker.poll(); } catch { /* continue with cached conversations */ }
          }
        }
        const convs = conversationsForSync();
        const effectiveMode = mode || currentSettings?.autoCaptureMode;
        const syncArgs = {
          brainDir: resolvedBrainDir,
          force: Boolean(force),
        };
        if (convs.length > 0) syncArgs.conversations = convs;
        if (effectiveMode) syncArgs.mode = effectiveMode;
        if (Number.isFinite(maxAgeDays) && maxAgeDays > 0) syncArgs.maxAgeDays = maxAgeDays;

        const result = await syncConversationTranscripts(syncArgs, syncOpts);
        syncStatus.lastSyncAt = new Date().toISOString();
        syncStatus.lastResult = result;
        if ((result?.created || 0) > 0 || (result?.appended || 0) > 0) {
          lastSigs.store = statSig(storeFile);
          broadcast('store-updated');
        }
        return result;
      } catch (err) {
        log('transcript sync failed:', err?.message || err);
        throw err;
      } finally {
        syncStatus.syncing = false;
      }
    })();

    syncInFlight = exec;
    try {
      return await exec;
    } finally {
      if (syncInFlight === exec) syncInFlight = null;
      if (pendingAutoSync && !closed) {
        pendingAutoSync = false;
        scheduleAutoSync(autoSyncDebounceMs);
      }
    }
  }

  function scheduleAutoSync(delay = autoSyncDebounceMs) {
    if (!enableAutoSync || closed) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      runTranscriptSync({ onlyIfEnabled: true }).catch(() => {});
    }, Math.max(0, Number(delay) || 0));
    syncTimer.unref?.();
  }

  // ---- SSE ---------------------------------------------------------------
  function broadcast(reason) {
    revision += 1;
    const payload = `event: update\ndata: ${JSON.stringify({ revision, reason, at: Date.now() })}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  }

  function scheduleSessionsBroadcast() {
    if (sessionsTimer) return;
    sessionsTimer = setTimeout(() => { sessionsTimer = null; broadcast('sessions'); }, 250);
    sessionsTimer.unref?.();
  }

  function checkFiles() {
    const next = { store: statSig(storeFile), activity: statSig(activityFile), feishu: statSig(feishuCacheFile) };
    const reasons = [];
    if (next.store !== lastSigs.store) reasons.push('store');
    if (next.activity !== lastSigs.activity) reasons.push('activity');
    const feishuChanged = next.feishu !== lastSigs.feishu;
    lastSigs = next;
    if (feishuChanged) {
      hydrateFeishuFromDisk({ forceRead: true }).then(() => {
        if (!closed) broadcast('feishu-updated');
      }).catch(() => {});
    }
    if (reasons.length) broadcast(reasons.join(','));
    return feishuChanged ? [...reasons, 'feishu-updated'] : reasons;
  }

  function onWatchEvent(_type, filename) {
    if (filename && /\.lock$/.test(String(filename))) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; checkFiles(); }, WATCH_DEBOUNCE_MS);
    debounceTimer.unref?.();
  }

  function startWatching() {
    try { mkdirSync(resolvedDataDir, { recursive: true }); } catch { /* read-only fs: polling still works */ }
    try {
      // Watch the directory, not the file: atomic tmp+rename replaces the inode.
      watcher = watch(resolvedDataDir, { persistent: false }, onWatchEvent);
      watcher.on('error', () => { try { watcher?.close(); } catch { /* ignore */ } watcher = null; });
    } catch (err) {
      log('fs.watch unavailable, relying on polling:', err.message);
    }
    pollTimer = setInterval(() => {
      checkFiles();
      if (!watcher) { try { watcher = watch(resolvedDataDir, { persistent: false }, onWatchEvent); } catch { /* retry later */ } }
    }, pollFallbackMs);
    pollTimer.unref?.();
  }

  // ---- State ---------------------------------------------------------------
  function computeEtag(q) {
    const key = [statSig(storeFile), statSig(activityFile), statSig(feishuCacheFile), liveTracker.revision ?? 0,
      feishuRevision, feishuRefreshing ? '1' : '0',
      syncStatus.syncing ? '1' : '0', syncStatus.lastSyncAt || '',
      q.workspace || '', q.conversationId || '', q.allWorkspaces || '', q.preferCurrent || '', q.includeArchived || '', q.feishuLinked || ''].join('|');
    return createHash('sha256').update(key).digest('hex').slice(0, 24);
  }

  async function buildState(q = {}) {
    if (!feishuHydrated) await hydrateFeishuFromDisk();
    maybeTriggerFeishuAutoRefresh({ allowAuthRetry: false });
    const etag = computeEtag(q);
    if (q.etag && q.etag === etag) return { unchanged: true, etag, revision };
    const conversationId = cleanConversationId(q.conversationId) || '';
    let current = null;
    if (conversationId) {
      current = liveTracker.get(conversationId);
      if (!current?.known) liveTracker.fetchOne?.(conversationId);
      liveTracker.requestWorkspace?.(conversationId);
    }
    let workspaceKey = q.workspace ? normalizeWorkspaceKey(q.workspace) : '';
    if (!workspaceKey && current?.workspaceKey) workspaceKey = current.workspaceKey;
    if (!workspaceKey && conversationId) {
      try { workspaceKey = (await lookupConversationWorkspace(conversationId, opts)) || ''; } catch { /* ignore */ }
    }
    if (!truthy(q.allWorkspaces) && !workspaceKey && truthy(q.preferCurrent)) {
      const recentConvs = liveTracker.recent?.({ limit: 15 }) || [];
      for (const c of recentConvs) {
        const wk = c?.workspaceKey ? normalizeWorkspaceKey(c.workspaceKey) : '';
        if (wk && wk !== '__global__') { workspaceKey = wk; break; }
      }
      if (!workspaceKey) {
        try {
          const acts = await readRecentActivity({ limit: 15 }, opts);
          for (const a of acts || []) {
            const wk = a?.workspaceKey ? normalizeWorkspaceKey(a.workspaceKey) : '';
            if (wk && wk !== '__global__') { workspaceKey = wk; break; }
          }
        } catch { /* ignore */ }
      }
    }
    const all = truthy(q.allWorkspaces) || !workspaceKey;
    const includeArchived = truthy(q.includeArchived);
    const feishuLinked = (q.feishuLinked === 'linked' || q.feishuLinked === 'unlinked') ? q.feishuLinked : 'all';

    const listQuery = all
      ? { allWorkspaces: true, includeArchived, limit: 2000 }
      : { workspace: workspaceKey, includeArchived, limit: 2000 };
    if (feishuLinked !== 'all') listQuery.feishuLinked = feishuLinked;

    const [workspaces, listed, settings] = await Promise.all([
      store.listWorkspaces(opts),
      store.listItems(listQuery, opts),
      store.getSettings(opts),
    ]);
    const items = Array.isArray(listed?.items) ? listed.items : [];
    let brief = null;
    if (!all) {
      try { brief = await store.getBrief({ workspace: workspaceKey, conversationId: conversationId || undefined }, opts); } catch { brief = null; }
    }
    const recentSessions = liveTracker.recent({ workspaceKey: all ? '' : workspaceKey, limit: 10 });
    const ids = new Set();
    for (const it of items) for (const s of it.sessions || []) if (isConversationId(s?.conversationId)) ids.add(s.conversationId);
    for (const s of recentSessions) ids.add(s.id);
    if (conversationId) ids.add(conversationId);
    const conversations = liveTracker.describeMany(ids);
    const knownKeys = new Set(workspaces.map((w) => w.key));
    const enrichedItems = items.map((it) => ({ ...it, stale: safeStale(it) }));
    const feishuSummary = buildFeishuSummary(enrichedItems);
    const feishuSuggestions = buildFeishuSuggestions(enrichedItems);
    return {
      etag,
      revision,
      serverTime: new Date().toISOString(),
      scope: {
        all,
        workspaceKey: all ? '' : workspaceKey,
        workspaceName: all ? '全部项目' : workspaceDisplayName(workspaceKey),
        workspaceKnown: !all && knownKeys.has(workspaceKey),
        includeArchived,
        feishuLinked,
      },
      constants: {
        statuses: store.STATUSES,
        activeStatuses: store.ACTIVE_STATUSES,
        priorities: store.PRIORITIES,
        staleDays: store.STALE_DAYS_DEFAULT,
      },
      settings,
      syncStatus: {
        lastSyncAt: syncStatus.lastSyncAt,
        syncing: syncStatus.syncing,
        lastResult: syncStatus.lastResult,
      },
      feishuSummary,
      feishuSuggestions,
      workspaces,
      items: enrichedItems,
      brief,
      recentSessions,
      conversations,
      currentConversation: conversationId ? (current || liveTracker.get(conversationId) || { id: conversationId, known: false, workspaceKey: '' }) : null,
      runningSessions: liveTracker.runningCount?.() ?? 0,
      tracker: liveTracker.status?.() ?? { available: false },
    };
  }

  function safeStale(item) {
    try { return Boolean(store.isItemStale(item, store.STALE_DAYS_DEFAULT)); } catch { return false; }
  }

  // ---- Mutations -----------------------------------------------------------
  const author = (b) => (b.author === 'agent' ? 'agent' : 'user');
  const sessionTitleOf = (conversationId, fallback) => {
    if (fallback) return str(fallback, 200);
    const c = conversationId ? liveTracker.get(conversationId) : null;
    return c?.displayTitle || undefined;
  };

  function eventArgs(b) {
    const conversationId = cleanConversationId(b.conversationId);
    const out = { author: author(b) };
    if (conversationId) { out.conversationId = conversationId; out.sessionTitle = sessionTitleOf(conversationId, b.sessionTitle); }
    if (typeof b.note === 'string' && b.note.trim()) out.note = str(b.note);
    if (typeof b.nextStep === 'string') out.nextStep = str(b.nextStep, 2000);
    return out;
  }

  async function getItemOr404(id) {
    const item = await store.getItem(id, opts);
    if (!item) throw new HttpError(404, `需求 ${id} 不存在`);
    return item;
  }

  const postRoutes = {
    '/api/items/create': async (b) => {
      const title = str(b.title, 200).trim();
      if (!title) throw new HttpError(400, '标题不能为空');
      const conversationId = cleanConversationId(b.conversationId);
      const input = {
        title,
        aiSummary: typeof b.aiSummary === 'string' && b.aiSummary.trim() ? str(b.aiSummary, 2000).trim() : undefined,
        summarySource: ['ai', 'conversation', 'heuristic', 'manual'].includes(b.summarySource) ? b.summarySource : undefined,
        description: str(b.description),
        priority: store.PRIORITIES.includes(b.priority) ? b.priority : undefined,
        status: store.STATUSES.includes(b.status) ? b.status : undefined,
        tags: Array.isArray(b.tags) ? b.tags.map((t) => str(t, 40).trim()).filter(Boolean).slice(0, 20) : undefined,
        nextStep: str(b.nextStep, 2000) || undefined,
        acceptanceCriteria: Array.isArray(b.acceptanceCriteria) ? b.acceptanceCriteria : undefined,
        workspace: b.workspace ? normalizeWorkspaceKey(b.workspace) : undefined,
        source: 'manual',
        author: author(b),
      };
      if (conversationId) { input.conversationId = conversationId; input.sessionTitle = sessionTitleOf(conversationId, b.sessionTitle); }
      for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
      return store.addItem(input, opts);
    },
    '/api/items/update': async (b) => {
      const id = requireId(b);
      const patch = b.patch && typeof b.patch === 'object' && !Array.isArray(b.patch) ? { ...b.patch } : null;
      if (!patch) throw new HttpError(400, '缺少 patch');
      if (patch.workspace) { patch.workspaceKey = normalizeWorkspaceKey(patch.workspace); delete patch.workspace; }
      if (patch.workspaceKey) patch.workspaceKey = normalizeWorkspaceKey(patch.workspaceKey);
      delete patch.id;
      return store.updateItem(id, patch, opts);
    },
    '/api/items/start': async (b) => store.startItem(requireId(b), eventArgs(b), opts),
    '/api/items/note': async (b) => {
      const args = eventArgs(b);
      if (store.STATUSES.includes(b.status)) args.status = b.status;
      if (typeof b.blocker === 'string') args.blocker = str(b.blocker, 2000);
      if (Array.isArray(b.acceptanceCriteriaUpdates)) args.acceptanceCriteriaUpdates = b.acceptanceCriteriaUpdates;
      if (Array.isArray(b.addFiles)) args.addFiles = b.addFiles.map((f) => str(f, 1000)).filter(Boolean);
      if (!args.note && args.nextStep === undefined && !args.status && args.blocker === undefined && !args.acceptanceCriteriaUpdates && !args.addFiles) {
        throw new HttpError(400, '进展内容不能为空');
      }
      return store.addNote(requireId(b), args, opts);
    },
    '/api/items/block': async (b) => {
      const args = eventArgs(b);
      args.blocker = str(b.blocker, 2000).trim();
      if (!args.blocker) throw new HttpError(400, '请填写阻塞原因');
      return store.blockItem(requireId(b), args, opts);
    },
    '/api/items/review': async (b) => store.reviewItem(requireId(b), eventArgs(b), opts),
    '/api/items/complete': async (b) => {
      const args = eventArgs(b);
      if (b.checkAllCriteria !== undefined) args.checkAllCriteria = truthy(b.checkAllCriteria);
      return store.completeItem(requireId(b), args, opts);
    },
    '/api/items/reorder': async (b) => {
      const id = requireId(b);
      const args = {};
      if (store.STATUSES.includes(b.status)) args.status = b.status;
      if (b.beforeId) args.beforeId = str(b.beforeId, 64);
      if (b.afterId) args.afterId = str(b.afterId, 64);
      if (Number.isFinite(b.order)) args.order = b.order;
      // In "all workspaces" board view, a drop anchor may belong to a different workspace.
      if (args.beforeId || args.afterId) {
        const anchorId = args.beforeId || args.afterId;
        const [item, anchor] = await Promise.all([store.getItem(id, opts), store.getItem(anchorId, opts)]);
        if (item && anchor && anchor.workspaceKey !== item.workspaceKey) {
          delete args.beforeId;
          delete args.afterId;
        }
      }
      return store.reorderItem(id, args, opts);
    },
    '/api/items/archive': async (b) => {
      const args = {};
      if (b.id) args.id = str(b.id, 64);
      if (Number.isFinite(Number(b.archiveDoneOlderThanDays)) && b.archiveDoneOlderThanDays !== '' && b.archiveDoneOlderThanDays !== null && b.archiveDoneOlderThanDays !== undefined) {
        args.archiveDoneOlderThanDays = Number(b.archiveDoneOlderThanDays);
      }
      if (b.workspace) args.workspace = normalizeWorkspaceKey(b.workspace);
      if (!args.id && args.archiveDoneOlderThanDays === undefined) throw new HttpError(400, '缺少归档目标');
      return store.archiveItems(args, opts);
    },
    '/api/items/delete': async (b) => store.deleteItem(requireId(b), opts),
    '/api/items/link-session': async (b) => {
      const conversationId = cleanConversationId(b.conversationId);
      if (!conversationId) throw new HttpError(400, '无效的会话 ID');
      return store.linkSession(requireId(b), { conversationId, title: sessionTitleOf(conversationId, b.title), role: b.role === 'primary' ? 'primary' : 'related' }, opts);
    },
    '/api/items/unlink-session': async (b) => {
      const conversationId = cleanConversationId(b.conversationId);
      if (!conversationId) throw new HttpError(400, '无效的会话 ID');
      return store.unlinkSession(requireId(b), conversationId, opts);
    },
    // Sends the item context to an existing conversation and links it.
    '/api/items/send-to-session': async (b) => {
      const id = requireId(b);
      const conversationId = cleanConversationId(b.conversationId);
      if (!conversationId) throw new HttpError(400, '无效的会话 ID');
      const item = await getItemOr404(id);
      const message = str(b.message).trim() || buildContinuePrompt(item);
      const projectId = str(b.projectId, 128) || liveTracker.get(conversationId)?.projectId || undefined;
      await callAgentapi(['send-message', conversationId, message], { projectId });
      const linked = await store.linkSession(id, { conversationId, title: sessionTitleOf(conversationId), role: 'related' }, opts);
      return { item: linked?.item, conversationId, sent: true };
    },
    // Starts a brand-new conversation seeded with the item context and links it.
    '/api/items/new-session': async (b) => {
      const id = requireId(b);
      const item = await getItemOr404(id);
      const prompt = str(b.prompt).trim() || buildContinuePrompt(item, { intro: `[需求看板] 为 ${item.id}「${item.title}」新开会话` });
      const args = ['new-conversation'];
      if (/^[a-z_0-9.-]{2,40}$/i.test(String(b.model || ''))) args.push(`--model=${b.model}`);
      args.push(`--title=${item.id} ${item.title}`.slice(0, 120));
      args.push(prompt);
      const linkedProjectId = (item.sessions || []).map((s) => liveTracker.get?.(s.conversationId)?.projectId).find(Boolean);
      const wsProjectId = liveTracker.projectIdForWorkspace?.(item.workspaceKey);
      const projectId = str(b.projectId, 128) || linkedProjectId || wsProjectId || undefined;
      const resp = await callAgentapi(args, { projectId });
      const conversationId = findConversationId(resp);
      let linkedItem = item;
      if (conversationId) {
        const r = await store.linkSession(id, { conversationId, title: `${item.id} ${item.title}`.slice(0, 120), role: 'primary' }, opts);
        linkedItem = r?.item || item;
      }
      return { item: linkedItem, conversationId, started: true };
    },
    '/api/dsh-import': async (b) => {
      const sourceRefs = Array.isArray(b.sourceRefs) ? b.sourceRefs.map((s) => str(s, 300)).filter(Boolean) : [];
      if (!sourceRefs.length) throw new HttpError(400, '请选择要导入的条目');
      return importDshItems({ sourceRefs, includeDone: truthy(b.includeDone), ...(dshDir ? { dshDir } : {}) }, opts);
    },
    '/api/sync-transcripts': async (b) => {
      const maxAgeDays = Number.isFinite(Number(b.maxAgeDays)) && Number(b.maxAgeDays) > 0 ? Number(b.maxAgeDays) : undefined;
      const mode = typeof b.mode === 'string' && b.mode.trim() ? str(b.mode, 40).trim() : undefined;
      return runTranscriptSync({ force: truthy(b.force), mode, maxAgeDays, refreshTracker: true, onlyIfEnabled: false });
    },
    '/api/settings': async (b) => {
      const patch = {};
      if (b.autoCaptureEnabled !== undefined) patch.autoCaptureEnabled = b.autoCaptureEnabled;
      if (b.autoCaptureMode !== undefined) patch.autoCaptureMode = typeof b.autoCaptureMode === 'string' ? b.autoCaptureMode.trim() : b.autoCaptureMode;
      const updated = await store.updateSettings(patch, opts);
      const settings = updated?.settings || updated;
      let syncResult = null;
      if (truthy(b.syncNow) && settings?.autoCaptureEnabled) {
        syncResult = await runTranscriptSync({ force: truthy(b.force), mode: settings.autoCaptureMode, refreshTracker: false, onlyIfEnabled: false });
      }
      return syncResult ? { settings, syncResult } : { settings };
    },
    '/api/items/split-prompt': async (b) => {
      const id = requireId(b);
      const promptId = str(b.promptId, 128).trim();
      if (!promptId) throw new HttpError(400, '缺少 promptId');
      return store.splitPromptToItem(id, promptId, opts);
    },
    '/api/items/summarize': async (b) => {
      const id = requireId(b);
      const item = await getItemOr404(id);
      const conversationTitle = str(b.conversationTitle, 200).trim() || inferConversationTitle(item) || undefined;
      const args = {};
      if (conversationTitle) args.conversationTitle = conversationTitle;
      if (typeof b.aiSummary === 'string') {
        args.aiSummary = str(b.aiSummary, 2000);
        if (['ai', 'conversation', 'heuristic', 'manual', ''].includes(b.summarySource)) {
          args.summarySource = b.summarySource;
        }
      }
      return store.refreshItemSummary(id, args, opts);
    },
    // ---- Feishu task routes (explicit auth + confirmation on remote writes)
    '/api/feishu/refresh': async () => {
      const snap = await refreshFeishu({ force: true, throwOnError: true });
      const listed = await store.listItems({ allWorkspaces: true, includeArchived: false, limit: 5000 }, opts);
      const allItems = Array.isArray(listed?.items) ? listed.items : [];
      return {
        fetchedAt: snap.fetchedAt,
        fromCache: Boolean(snap.fromCache),
        refreshing: false,
        accounts: snap.accounts,
        tasklistCount: snap.tasklists.length,
        taskCount: snap.tasks.length,
        summary: buildFeishuSummary(allItems),
      };
    },
    '/api/feishu/link': async (b) => {
      if (!feishuHydrated) await hydrateFeishuFromDisk();
      const id = requireId(b);
      const guid = str(b.guid, 128).trim();
      const profile = str(b.profile, 128).trim();
      if (!guid || !profile) throw new HttpError(400, '缺少飞书任务 guid 或 profile');
      if (!FEISHU_PROFILE_RE.test(profile) || profile === 'all') {
        throw new HttpError(400, '无效的飞书账号（profile）', 'INVALID_ACCOUNT');
      }
      const cached = findCachedFeishuTask(profile, guid);
      let taskInfo;
      if (cached) {
        taskInfo = {
          guid: cached.guid,
          profile: cached.profile,
          profileLabel: cached.profileLabel,
          title: cached.title,
          url: feishu.safeFeishuUrl(cached.url),
          completed: Boolean(cached.completed),
          status: cached.completed ? 'done' : 'todo',
          due: cached.due ?? null,
          allDay: Boolean(cached.allDay),
          tasklistGuid: cached.tasklistGuid || '',
          tasklistName: cached.tasklistName || '',
          parentTaskGuid: cached.parentTaskGuid || null,
          parentTitle: cached.parentTitle || '',
          subtaskCount: cached.subtaskCount || 0,
        };
      } else {
        const fallbackTitle = str(b.title, 500).trim();
        if (!fallbackTitle) throw new HttpError(404, '缓存中未找到该飞书任务，请先刷新飞书任务列表');
        const acc = feishuSnapshot.accounts.find((a) => a.id === profile);
        const completed = Boolean(b.completed || b.status === 'done');
        taskInfo = {
          guid,
          profile,
          profileLabel: str(b.profileLabel || acc?.label || profile, 160).trim(),
          title: fallbackTitle,
          url: feishu.safeFeishuUrl(str(b.url, 1000)),
          completed,
          status: completed ? 'done' : 'todo',
          due: b.due ?? null,
          allDay: Boolean(b.allDay),
          tasklistGuid: str(b.tasklistGuid, 128).trim(),
          tasklistName: str(b.tasklistName, 200).trim(),
          parentTaskGuid: b.parentTaskGuid ? str(b.parentTaskGuid, 128).trim() : null,
          parentTitle: str(b.parentTitle, 500).trim(),
          subtaskCount: Number.isFinite(Number(b.subtaskCount)) && Number(b.subtaskCount) >= 0 ? Number(b.subtaskCount) : 0,
        };
      }
      const res = await store.linkFeishuTask(id, taskInfo, opts);
      feishuRevision += 1;
      return res;
    },
    '/api/feishu/unlink': async (b) => {
      const res = await store.unlinkFeishuTask(requireId(b), opts);
      feishuRevision += 1;
      return res;
    },
    '/api/feishu/import': async (b) => {
      if (!feishuHydrated) await hydrateFeishuFromDisk();
      const guid = str(b.guid, 128).trim();
      const profile = str(b.profile, 128).trim();
      if (!guid || !profile) throw new HttpError(400, '缺少飞书任务 guid 或 profile');
      if (!FEISHU_PROFILE_RE.test(profile) || profile === 'all') {
        throw new HttpError(400, '无效的飞书账号（profile）', 'INVALID_ACCOUNT');
      }
      const cached = findCachedFeishuTask(profile, guid);
      if (!cached) throw new HttpError(404, '缓存中未找到该飞书任务，请先刷新飞书任务列表');
      const importOpts = {};
      if (b.workspace) importOpts.workspace = normalizeWorkspaceKey(b.workspace);
      if (store.STATUSES.includes(b.status)) importOpts.status = b.status;
      if (store.PRIORITIES.includes(b.priority)) importOpts.priority = b.priority;
      const res = await store.importFeishuTaskAsCard(cached, importOpts, opts);
      feishuRevision += 1;
      return { item: res.item, existed: Boolean(res.existed) };
    },
    '/api/feishu/create': async (b) => {
      if (b.confirm !== true) throw new HttpError(400, '创建飞书任务需要显式确认（confirm: true）');
      const profile = typeof b.profile === 'string' ? b.profile.trim() : '';
      if (!profile || profile === 'all' || !FEISHU_PROFILE_RE.test(profile)) {
        throw new HttpError(400, '必须显式指定有效的飞书账号（profile）', 'INVALID_ACCOUNT');
      }
      if (!feishuHydrated) await hydrateFeishuFromDisk();
      const acc = feishuSnapshot.accounts.find((a) => a.id === profile);
      if (acc && acc.ok === false) {
        throw new HttpError(400, '所选飞书账号未授权或登录已失效，请先重新登录或选择其他账号。', acc.errorCode || 'CLI_AUTH');
      }
      const id = requireId(b);
      const item = await getItemOr404(id);
      const summary = str(b.summary, 300).trim();
      if (!summary) throw new HttpError(400, '飞书任务标题不能为空');
      const description = typeof b.description === 'string' && b.description.trim()
        ? str(b.description, 20000)
        : feishu.formatFeishuTaskDescription(item);
      const tasklistGuid = str(b.tasklistGuid, 128).trim() || undefined;
      const dueTimestamp = b.dueTimestamp !== undefined && b.dueTimestamp !== null && b.dueTimestamp !== ''
        ? b.dueTimestamp
        : undefined;
      let created;
      try {
        created = await feishu.createFeishuTask({ profile, summary, description, tasklistGuid, dueTimestamp });
      } catch (err) {
        throw toSafeFeishuHttpError(err, '创建飞书任务');
      }
      const createdGuid = str(created?.guid, 128).trim();
      if (!createdGuid) {
        throw new HttpError(502, FEISHU_ERROR_MESSAGES.CLI_FORMAT, 'CLI_FORMAT');
      }
      const tl = tasklistGuid
        ? feishuSnapshot.tasklists.find((t) => t.profile === profile && t.guid === tasklistGuid)
        : null;
      const nowIso = new Date().toISOString();
      const newTask = normalizeFeishuTask({
        guid: createdGuid,
        profile,
        profileLabel: acc?.label || profile,
        title: created.title || summary,
        description,
        url: created.url || '',
        completed: false,
        status: 'todo',
        due: created.due ?? null,
        allDay: Boolean(created.allDay),
        parentTaskGuid: null,
        parentTitle: '',
        subtaskCount: 0,
        hasReminder: false,
        tasklistGuids: tasklistGuid ? [tasklistGuid] : [],
        tasklistGuid: tasklistGuid || '',
        tasklistName: tl?.name || '',
        createdAt: nowIso,
        updatedAt: nowIso,
        contextOnly: false,
      }, feishu.safeFeishuUrl);
      const linked = await store.linkFeishuTask(id, newTask, opts);
      const prevIdx = feishuSnapshot.tasks.findIndex((t) => t.key === newTask.key);
      if (prevIdx >= 0) feishuSnapshot.tasks[prevIdx] = newTask;
      else feishuSnapshot.tasks.unshift(newTask);
      if (acc && prevIdx < 0) {
        acc.count += 1;
        acc.todoCount += 1;
      }
      feishuRevision += 1;
      await persistFeishuCacheBestEffort();
      broadcast('feishu-updated');
      return { item: linked?.item || (await store.getItem(id, opts)), task: newTask };
    },
    '/api/feishu/complete': async (b) => {
      if (b.confirm !== true) throw new HttpError(400, '同步飞书任务完成状态需要显式确认（confirm: true）');
      if (typeof b.completed !== 'boolean') throw new HttpError(400, '缺少 completed 布尔值');
      if (!feishuHydrated) await hydrateFeishuFromDisk();
      const id = requireId(b);
      const item = await getItemOr404(id);
      const linked = item.feishuTask;
      if (!linked || !linked.guid || !linked.profile) {
        throw new HttpError(400, '该需求尚未关联飞书任务');
      }
      if (b.profile !== undefined && String(b.profile).trim() !== '' && String(b.profile).trim() !== linked.profile) {
        throw new HttpError(400, '不允许跨飞书账号修改任务状态', 'INVALID_ACCOUNT');
      }
      let remote;
      try {
        remote = await feishu.setFeishuTaskCompleted({
          profile: linked.profile,
          guid: linked.guid,
          completed: b.completed,
        });
      } catch (err) {
        throw toSafeFeishuHttpError(err, '更新飞书任务状态');
      }
      const nowIso = new Date().toISOString();
      const key = feishuTaskKey(linked.profile, linked.guid);
      const existing = findCachedFeishuTask(linked.profile, linked.guid);
      const wasCompleted = existing ? Boolean(existing.completed) : Boolean(linked.completed);
      const updatedTask = normalizeFeishuTask({
        ...(existing || linked),
        guid: linked.guid,
        profile: linked.profile,
        completed: b.completed,
        status: b.completed ? 'done' : 'todo',
        updatedAt: nowIso,
      }, feishu.safeFeishuUrl);
      for (let i = 0; i < feishuSnapshot.tasks.length; i += 1) {
        if (feishuSnapshot.tasks[i].key === key) {
          feishuSnapshot.tasks[i] = { ...feishuSnapshot.tasks[i], completed: b.completed, status: b.completed ? 'done' : 'todo', updatedAt: nowIso };
        }
      }
      for (let i = 0; i < feishuSnapshot.contextTasks.length; i += 1) {
        if (feishuSnapshot.contextTasks[i].key === key) {
          feishuSnapshot.contextTasks[i] = { ...feishuSnapshot.contextTasks[i], completed: b.completed, status: b.completed ? 'done' : 'todo', updatedAt: nowIso };
        }
      }
      const acc = feishuSnapshot.accounts.find((a) => a.id === linked.profile);
      if (acc && existing && !existing.contextOnly && wasCompleted !== b.completed) {
        if (b.completed) {
          acc.todoCount = Math.max(0, acc.todoCount - 1);
          acc.doneCount += 1;
        } else {
          acc.doneCount = Math.max(0, acc.doneCount - 1);
          acc.todoCount += 1;
        }
      }
      await store.syncLinkedFeishuStatuses([updatedTask], opts);
      if (b.alsoCompleteCard === true && b.completed === true && item.status !== 'done') {
        await store.completeItem(id, {
          author: author(b),
          note: `已同步完成飞书任务「${linked.title || linked.guid}」`,
        }, opts);
      }
      const finalItem = await store.getItem(id, opts);
      feishuRevision += 1;
      await persistFeishuCacheBestEffort();
      broadcast('feishu-updated');
      return { item: finalItem, feishu: { guid: linked.guid, profile: linked.profile, completed: b.completed, status: b.completed ? 'done' : 'todo', ...(remote && typeof remote === 'object' ? { remoteOk: true } : {}) } };
    },
    '/api/feishu/comment': async (b) => {
      if (b.confirm !== true) throw new HttpError(400, '发送飞书任务评论需要显式确认（confirm: true）');
      const id = requireId(b);
      const content = str(b.content, 4000).trim();
      if (!content) throw new HttpError(400, '评论内容不能为空');
      const item = await getItemOr404(id);
      const linked = item.feishuTask;
      if (!linked || !linked.guid || !linked.profile) {
        throw new HttpError(400, '该需求尚未关联飞书任务');
      }
      if (b.profile !== undefined && String(b.profile).trim() !== '' && String(b.profile).trim() !== linked.profile) {
        throw new HttpError(400, '不允许跨飞书账号发送评论', 'INVALID_ACCOUNT');
      }
      let commentRes;
      try {
        commentRes = await feishu.commentFeishuTask({
          profile: linked.profile,
          guid: linked.guid,
          content,
        });
      } catch (err) {
        throw toSafeFeishuHttpError(err, '发送飞书评论');
      }
      const noteText = `[飞书评论 · ${linked.profileLabel || linked.profile}] ${content}`;
      const noted = await store.addNote(id, { author: author(b), note: noteText }, opts);
      const outComment = { guid: linked.guid, profile: linked.profile };
      if (commentRes?.commentId) outComment.commentId = String(commentRes.commentId);
      return { item: noted?.item || (await store.getItem(id, opts)), comment: outComment };
    },
    // ---- sidecar_sdk compatibility: routes window.sidecar.agent.* calls hit.
    '/_sidecar/send-message': async (b) => {
      const conversationId = cleanConversationId(b.conversationId);
      if (!conversationId) throw new HttpError(400, 'invalid conversationId');
      const args = ['send-message'];
      if (b.title) args.push('--title', str(b.title, 200));
      args.push(conversationId, str(b.message));
      return callAgentapi(args, { projectId: str(b.projectId, 128) || undefined });
    },
    '/_sidecar/new-conversation': async (b) => {
      const args = ['new-conversation'];
      if (/^[a-z_0-9.-]{2,40}$/i.test(String(b.model || ''))) args.push(`--model=${b.model}`);
      if (b.title) args.push(`--title=${str(b.title, 200)}`);
      args.push(str(b.message));
      return callAgentapi(args, { projectId: str(b.projectId, 128) || undefined });
    },
    '/_sidecar/get-conversation-metadata': async (b) => {
      const conversationId = cleanConversationId(b.conversationId);
      if (!conversationId) throw new HttpError(400, 'invalid conversationId');
      return callAgentapi(['get-conversation-metadata', conversationId]);
    },
  };

  // `/api/sync-transcripts` and `/api/feishu/refresh` broadcast themselves only when relevant data changed.
  const MUTATING = new Set(Object.keys(postRoutes).filter((p) => p.startsWith('/api/') && p !== '/api/sync-transcripts' && p !== '/api/feishu/refresh'));

  const getRoutes = {
    '/api/state': (q) => buildState(q),
    '/api/health': () => ({ ok: true, dataDir: resolvedDataDir, revision, clients: sseClients.size, tracker: liveTracker.status?.() }),
    '/api/dsh-preview': () => scanDshBacklog(dshDir ? { dshDir } : {}, opts),
    '/api/feishu/tasks': async (q) => {
      if (!feishuHydrated) await hydrateFeishuFromDisk();
      const status = typeof q.status === 'string' && q.status.trim() ? q.status.trim() : 'all';
      if (!FEISHU_VALID_STATUSES.has(status)) {
        throw new HttpError(400, FEISHU_ERROR_MESSAGES.INVALID_STATUS, 'INVALID_STATUS');
      }
      const profile = typeof q.profile === 'string' && q.profile.trim() ? q.profile.trim() : 'all';
      if (profile !== 'all' && !FEISHU_PROFILE_RE.test(profile)) {
        throw new HttpError(400, FEISHU_ERROR_MESSAGES.INVALID_ACCOUNT, 'INVALID_ACCOUNT');
      }
      const listed = await store.listItems({ allWorkspaces: true, includeArchived: false, limit: 5000 }, opts);
      const allItems = Array.isArray(listed?.items) ? listed.items : [];
      maybeTriggerFeishuAutoRefresh({ allowAuthRetry: true });
      const tasks = feishuSnapshot.tasks.filter((t) => {
        if (profile !== 'all' && t.profile !== profile) return false;
        if (status === 'todo' && t.completed) return false;
        if (status === 'done' && !t.completed) return false;
        return true;
      });
      const contextTasks = feishuSnapshot.contextTasks.filter((t) => profile === 'all' || t.profile === profile);
      return {
        fetchedAt: feishuSnapshot.fetchedAt,
        fromCache: true,
        refreshing: feishuRefreshing,
        status,
        profile,
        accounts: feishuSnapshot.accounts,
        tasklists: feishuSnapshot.tasklists,
        tasks,
        contextTasks,
        linkedByKey: buildLinkedByKey(allItems),
        summary: buildFeishuSummary(allItems),
        lastError: feishuLastError,
      };
    },
    '/api/feishu/draft': async (q) => {
      const id = str(q.id, 64).trim();
      if (!id) throw new HttpError(400, '缺少需求 id');
      const item = await getItemOr404(id);
      return {
        id: item.id,
        summary: str(item.title, 300).trim(),
        description: String(feishu.formatFeishuTaskDescription(item) || ''),
      };
    },
    '/api/export': async (q) => {
      const format = q.format === 'json' ? 'json' : 'md';
      const all = truthy(q.allWorkspaces) || !q.workspace;
      const workspace = all ? undefined : normalizeWorkspaceKey(q.workspace);
      const includeArchived = truthy(q.includeArchived);
      const stamp = new Date().toISOString().slice(0, 10);
      const base = `agy-kanban-${workspace ? basename(workspace) || 'workspace' : 'all'}-${stamp}`;
      if (format === 'json') {
        const listed = await store.listItems(all ? { allWorkspaces: true, includeArchived, limit: 5000 } : { workspace, includeArchived, limit: 5000 }, opts);
        return { __raw: true, contentType: 'application/json; charset=utf-8', filename: `${base}.json`, body: JSON.stringify({ exportedAt: new Date().toISOString(), workspace: workspace || null, items: listed.items || [] }, null, 2) };
      }
      const md = await store.exportMarkdown({ workspace, includeArchived }, opts);
      return { __raw: true, contentType: 'text/markdown; charset=utf-8', filename: `${base}.md`, body: String(md || '') };
    },
  };

  // ---- HTTP plumbing -------------------------------------------------------
  function authorized(req, url) {
    if (!cleanToken) return true;
    const h = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(h) ? h[0] : h) || url.searchParams.get('token') || '');
    return provided.length > 0 && safeEqual(provided, cleanToken);
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new HttpError(413, '请求体过大')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        try {
          const v = JSON.parse(raw);
          if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new HttpError(400, '请求格式无效'));
          resolve(v);
        } catch { reject(new HttpError(400, '请求格式无效')); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(res, file, type) {
    try {
      const body = readFileSync(join(PUBLIC_DIR, file));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    }
  }

  function openSse(req, res) {
    while (sseClients.size >= MAX_SSE_CLIENTS) {
      const oldest = sseClients.values().next().value;
      if (!oldest) break;
      sseClients.delete(oldest);
      try { oldest.end(); } catch { /* ignore */ }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ revision, at: Date.now() })}\n\n`);
    if (!res.writableEnded && !res.destroyed) sseClients.add(res);
    const drop = () => sseClients.delete(res);
    req.on('close', drop);
    res.on('close', drop);
    res.on('finish', drop);
    res.on('error', drop);
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const q = {};
    for (const [k, v] of url.searchParams) if (k.toLowerCase() !== 'token') q[k] = v;
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (PAGE_ROUTES.has(path)) return serveStatic(res, 'index.html', 'text/html; charset=utf-8');
        if (STATIC_FILES[path]) return serveStatic(res, ...STATIC_FILES[path]);
        if (path === '/favicon.ico') {
          res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
          return res.end();
        }
        if (path === '/preload.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(preload);
        }
        if (path === '/api/events') return openSse(req, res);
        const handler = getRoutes[path];
        if (!handler) {
          if (postRoutes[path]) return sendJson(res, 405, { error: 'Method Not Allowed' });
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Not found');
        }
        const result = await handler(q);
        if (result && result.__raw) {
          res.writeHead(200, {
            'Content-Type': result.contentType,
            'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${String(result.filename).replace(/[^\w.-]/g, '_')}"`,
          });
          return res.end(result.body);
        }
        return sendJson(res, 200, result);
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
      if (!authorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
      const handler = postRoutes[path];
      if (!handler) {
        if (getRoutes[path] || PAGE_ROUTES.has(path)) return sendJson(res, 405, { error: 'Method Not Allowed' });
        return sendJson(res, 404, { error: 'Not found' });
      }
      const body = await readBody(req);
      const result = await handler(body);
      if (MUTATING.has(path)) {
        lastSigs.store = statSig(storeFile);
        broadcast('store');
      }
      return sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : { result }) });
    } catch (err) {
      const safeErr = path.startsWith('/api/feishu/') && !(err instanceof HttpError) && !['invalid', 'not_found', 'lock_timeout'].includes(err?.code)
        ? toSafeFeishuHttpError(err)
        : err;
      const status = errorStatus(safeErr);
      if (status >= 500) {
        if (path.startsWith('/api/feishu/')) log(`${req.method} ${path} failed:`, safeErr?.errorCode || 'CLI_FAILED');
        else log(`${req.method} ${path} failed:`, safeErr?.message || safeErr);
      }
      if (!res.headersSent) {
        const body = { ok: false, error: String(safeErr?.message || safeErr) };
        if (safeErr?.errorCode) body.errorCode = safeErr.errorCode;
        return sendJson(res, status, body);
      }
      try { res.end(); } catch { /* ignore */ }
    }
  }

  const server = createServer((req, res) => { handle(req, res); });
  server.keepAliveTimeout = 5000;

  return {
    server,
    handle,
    buildState,
    broadcast,
    checkFiles,
    syncTranscripts: runTranscriptSync,
    refreshFeishu,
    tracker: liveTracker,
    dataDir: resolvedDataDir,
    brainDir: resolvedBrainDir,
    get clients() { return sseClients.size; },
    get revision() { return revision; },
    async listen(port = 0, host = '127.0.0.1') {
      if (enableWatch) startWatching();
      liveTracker.start?.();
      if (enableAutoSync && tracker) {
        // External tracker (e.g. tests) does not wire our internal onPoll callback.
        scheduleAutoSync(autoSyncDebounceMs);
      }
      // Hydrate local Feishu cache immediately without blocking HTTP startup;
      // refresh in background only when auto-refresh is enabled and cache is missing/stale.
      hydrateFeishuFromDisk().then(() => {
        maybeTriggerFeishuAutoRefresh({ allowAuthRetry: false });
      }).catch(() => {});
      pingTimer = setInterval(() => {
        for (const res of sseClients) { try { res.write(': ping\n\n'); } catch { sseClients.delete(res); } }
      }, SSE_PING_MS);
      pingTimer.unref?.();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(); });
      });
      return server.address();
    },
    async close() {
      closed = true;
      try { feishuAbort?.abort(); } catch { /* ignore */ }
      feishuAbort = null;
      liveTracker.stop?.();
      for (const t of [debounceTimer, sessionsTimer, syncTimer]) if (t) clearTimeout(t);
      for (const t of [pollTimer, pingTimer]) if (t) clearInterval(t);
      try { watcher?.close(); } catch { /* ignore */ }
      for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolvePath(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isDirectRun) {
  const portStr = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_KANBAN_PORT || '';
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('[agy-kanban] ANTIGRAVITY_SIDECAR_WEB_PORT is not set; for standalone preview run with AGY_KANBAN_PORT=4317 node main.mjs');
    // Stay alive without a UI so restart_policy "always" does not spin.
    setInterval(() => {}, 1 << 30);
  } else {
    const app = createKanbanServer();
    app.listen(port, '127.0.0.1').then((addr) => {
      console.log(`[agy-kanban] listening on 127.0.0.1:${addr.port}, data dir ${app.dataDir}`);
    }).catch((err) => {
      console.error('[agy-kanban] failed to start:', err);
      process.exit(1);
    });
    const shutdown = () => { app.close().finally(() => process.exit(0)); };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
}
