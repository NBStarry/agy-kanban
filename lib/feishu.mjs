// Multi-profile Feishu Task client via lark-cli (execFile only, zero shell).
// Strict security guardrails:
// - Never propagates raw CLI stderr, stdout, tokens, credentials, or secrets.
// - Checks `envelope?.ok === true && envelope?.identity === 'user'` (never `code === 0`).
// - Sanitizes all URLs to https: on feishu.cn / larksuite.com without credentials.
// - Never switches or falls back across tenants/profiles on writes.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GLOBAL_WORKSPACE, getFeishuCachePath, workspaceDisplayName } from './paths.mjs';

export const FEISHU_CACHE_TTL_MS = 5 * 60 * 1000;

const CLI_CANDIDATES = [
  '/opt/homebrew/lib/node_modules/@larksuite/cli/bin/lark-cli',
  '/opt/homebrew/bin/lark-cli',
];

const SAFE_DOMAINS = ['feishu.cn', 'larksuite.com'];
const SAFE_ERROR_CODES = new Set([
  'CLI_AUTH',
  'CLI_STORAGE',
  'CLI_MISSING',
  'CLI_TIMEOUT',
  'CLI_FORMAT',
  'CLI_FAILED',
  'INVALID_ACCOUNT',
  'INVALID_STATUS',
  'NO_ACCOUNTS',
  'ABORT_ERR',
]);

const ERROR_MESSAGES = Object.freeze({
  CLI_AUTH: '飞书账号未授权或登录已失效，请先完成任务权限授权。',
  CLI_STORAGE: '飞书 CLI 无法读取本机凭证存储，请检查钥匙串或 CLI 运行环境。',
  CLI_MISSING: '找不到本机 lark-cli，无法访问飞书任务。',
  CLI_TIMEOUT: '飞书 CLI 请求超时，请稍后重试。',
  CLI_FORMAT: '飞书 CLI 返回了无法识别的数据格式，未将其视为空列表。',
  CLI_FAILED: '飞书 CLI 执行失败，请检查本机 CLI 状态。',
  INVALID_ACCOUNT: '无效的飞书账号 profile。',
  INVALID_STATUS: '无效的飞书任务状态筛选。',
  NO_ACCOUNTS: '没有发现已配置的飞书账号 profile。',
  ABORT_ERR: '飞书任务操作已取消。',
});

const STATUS_LABELS = Object.freeze({
  inbox: '待整理',
  todo: '待办',
  doing: '进行中',
  blocked: '阻塞',
  review: '待验收',
  done: '已完成',
  archived: '已归档',
});

const MAX_PAGES = 20;
const MAX_DURATION_MS = 60_000;
const PAGE_TIMEOUT_MS = 15_000;
const GET_TASK_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 20_000;
const ANCESTOR_MAX_REQUESTS = 15;
const ANCESTOR_MAX_DEPTH = 8;
const ANCESTOR_BUDGET_MS = 15_000;
const PROFILE_CONCURRENCY = 2;
const MAX_PROFILES = 50;

const CJK_STOPWORDS = new Set([
  '帮我', '我们', '可以', '一下', '这个', '那个', '完成', '任务', '问题', '需要', '进行', '目前',
  '已经', '一个', '一些', '什么', '怎么', '如何', '现在', '之后', '然后', '还是', '或者', '以及',
  '因为', '所以', '如果', '但是', '不过', '应该', '继续', '确认', '你好', '您好', '请问', '麻烦',
  '没有', '不是', '就是', '还有', '同时', '关于', '通过', '根据', '按照', '所有', '全部', '其他',
  '另外', '顺便', '指挥', '会话', '这里', '那里', '大家', '自己', '直接', '今天', '明天', '昨天',
  '看下', '看看', '处理', '修改', '支持', '功能', '相关', '东西', '里面', '时候', '地方',
  '开始', '结束', '情况', '信息', '内容', '方式', '部分', '使用', '实现', '开发', '工作', '项目',
  '仓库', '配置', '是否', '增加', '显示', '当前', '方案', '测试', '同步', '跑通', '状态', '代码',
  '插件', '卡片', '验收', '更新', '部署', '复核', '检查', '查看', '提交', '合并', '分支', '版本',
  '环境', '日志', '报错', '排查', '优化', '调试', '接口', '页面', '数据', '记录', '文档', '逻辑',
  '规则', '目录', '路径', '文件', '列表', '详情', '按钮', '界面', '样式', '布局', '提示', '错误',
  '失败', '成功', '正常', '异常', '运行', '启动', '重启', '读取', '写入', '拉取', '推送', '创建',
  '新建', '删除', '添加', '新增', '补充', '调整', '改进', '重构', '清理', '整理', '总结', '摘要', '原话',
]);

const CJK_PARTICLE_RE = /[的了和与在是把被给让对向从中里上下不要能可有也都就很再并或为等及之将着过]/g;

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'been', 'will', 'into', 'your', 'our',
  'are', 'was', 'were', 'has', 'had', 'not', 'but', 'can', 'could', 'should', 'would', 'about', 'after',
  'before', 'when', 'where', 'what', 'which', 'how', 'why', 'all', 'any', 'some', 'more', 'most', 'only',
  'todo', 'done', 'task', 'tasks', 'file', 'files', 'code', 'test', 'tests', 'fix', 'add', 'update',
  'session', 'conv', 'http', 'https', 'www', 'com', 'cn', 'org', 'net', 'users', 'tmp', 'json', 'mjs',
  'js', 'ts', 'md', 'txt', 'true', 'false', 'null', 'undefined', 'req', 'use', 'run', 'get', 'set',
  'new', 'old', 'make', 'check', 'please', 'help', 'client', 'guid', 'detail', 'applink', 'feishu', 'larksuite',
  'pr', 'review', 'bot', 'plugin', 'plugins', 'core', 'demo', 'web', 'api', 'ui', 'ux', 'bug', 'docs', 'doc',
  'dev', 'ops', 'app', 'cli', 'log', 'logs', 'git', 'ci', 'cd', 'id', 'url', 'dir', 'env', 'cfg', 'config',
  'data', 'sync', 'list', 'view', 'tab', 'card', 'item', 'items', 'main', 'init', 'build', 'start', 'stop',
  'open', 'close', 'read', 'write', 'load', 'save', 'auto', 'mock', 'unit', 'e2e', 'qa', 'v1', 'v2',
  'project', 'projects', 'agy',
]);

const INLINE_SESSION_ID_RE = /\bsession-[0-9a-f]{8,}(?:-[0-9a-f]+)*\b/gi;
const CJK_STOPWORD_RE = new RegExp([...CJK_STOPWORDS].sort((a, b) => b.length - a.length).join('|'), 'g');

/** Resolves the preferred local lark-cli binary path without invoking a shell. */
export function resolveCliPath() {
  for (const candidate of CLI_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* try next candidate */ }
  }
  return 'lark-cli';
}

function failure(code, message = ERROR_MESSAGES[code] || ERROR_MESSAGES.CLI_FAILED) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function aborted() {
  const error = failure('ABORT_ERR', ERROR_MESSAGES.ABORT_ERR);
  error.name = 'AbortError';
  return error;
}

function parseJson(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function validIdentifier(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 200
    && !value.startsWith('-')
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function millis(value) {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 && num <= 8.64e15 ? num : null;
}

function millisToIso(value) {
  const ms = millis(value);
  if (ms === null || ms === 0) return '';
  return new Date(ms).toISOString();
}

/** Maps any thrown error to one of the documented safe Feishu error codes. */
export function safeFeishuErrorCode(error) {
  return SAFE_ERROR_CODES.has(error?.code) ? error.code : 'CLI_FAILED';
}

/** Sanitizes a URL strictly to https: on feishu.cn or larksuite.com with no credentials. */
export function safeFeishuUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'https:'
      && !parsed.username
      && !parsed.password
      && SAFE_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))
    ) {
      return parsed.href;
    }
  } catch { /* invalid URL returns empty string */ }
  return '';
}

function cliFailure(error, stderr, stdout = '') {
  // Never propagate raw stderr, stdout, API hints, tokens, credentials, or config paths.
  const envelope = parseJson(stderr) ?? parseJson(stdout);
  const detail = envelope?.error;
  if (detail?.type === 'internal' && detail?.subtype === 'storage') {
    return failure('CLI_STORAGE');
  }
  if (
    detail?.type === 'authorization'
    || detail?.type === 'authentication'
    || detail?.subtype === 'missing_scope'
    || detail?.subtype === 'token_expired'
    || detail?.subtype === 'not_logged_in'
    || detail?.subtype === 'unauthorized'
    || detail?.subtype === 'unauthenticated'
  ) {
    return failure('CLI_AUTH');
  }
  if (error?.code === 10 || detail?.risk === 'high-risk-write') {
    return failure('CLI_FAILED', '飞书 CLI 需要高风险操作确认，未执行写入。');
  }
  if (error?.code === 'ENOENT') return failure('CLI_MISSING');
  if (error?.killed || error?.code === 'ETIMEDOUT') return failure('CLI_TIMEOUT');
  return failure('CLI_FAILED');
}

function execLark(args, { runFile = execFile, signal, timeout = PAGE_TIMEOUT_MS, maxBuffer = 8 * 1024 * 1024 } = {}) {
  if (signal?.aborted) return Promise.reject(aborted());
  const bin = resolveCliPath();
  return new Promise((resolve, reject) => {
    runFile(
      bin,
      args,
      {
        signal,
        timeout: Math.max(1, timeout),
        maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      },
      (error, stdout, stderr) => {
        if (signal?.aborted || error?.name === 'AbortError') reject(aborted());
        else if (error) reject(cliFailure(error, stderr, stdout));
        else resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
  });
}

function parseUserEnvelope(stdout) {
  const envelope = parseJson(stdout);
  if (envelope?.ok === false) throw cliFailure(null, stdout);
  if (envelope?.ok !== true || envelope?.identity !== 'user') throw failure('CLI_FORMAT');
  return envelope;
}

// ---------------------------------------------------------------- sanitization & cache

function sanitizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || !validIdentifier(raw.id)) return null;
  const user = typeof raw.user === 'string' ? raw.user.trim().slice(0, 200) : '';
  const brand = typeof raw.brand === 'string' ? raw.brand.trim().slice(0, 50) : '';
  const label = typeof raw.label === 'string' && raw.label.trim()
    ? raw.label.trim().slice(0, 240)
    : (user ? `${user} · ${raw.id}` : raw.id);
  const ok = raw.ok !== false;
  const entry = {
    id: raw.id,
    label,
    user,
    brand,
    active: raw.active === true,
    effective: raw.effective === true,
    ok,
    count: Number.isSafeInteger(raw.count) && raw.count >= 0 ? raw.count : 0,
    todoCount: Number.isSafeInteger(raw.todoCount) && raw.todoCount >= 0 ? raw.todoCount : 0,
    doneCount: Number.isSafeInteger(raw.doneCount) && raw.doneCount >= 0 ? raw.doneCount : 0,
    tasklistCount: Number.isSafeInteger(raw.tasklistCount) && raw.tasklistCount >= 0 ? raw.tasklistCount : 0,
    truncated: raw.truncated === true,
    contextPartial: raw.contextPartial === true,
  };
  if (raw.unselected === true) entry.unselected = true;
  if (!ok) {
    const code = SAFE_ERROR_CODES.has(raw.errorCode) ? raw.errorCode : 'CLI_FAILED';
    entry.errorCode = code;
    entry.errorMessage = ERROR_MESSAGES[code] || ERROR_MESSAGES.CLI_FAILED;
    if (code === 'CLI_AUTH') {
      entry.authHint = `lark-cli auth login --profile ${raw.id} --domain task`;
    }
  }
  return entry;
}

function sanitizeTasklist(raw) {
  if (!raw || typeof raw !== 'object' || !validIdentifier(raw.guid) || !validIdentifier(raw.profile)) return null;
  return {
    guid: raw.guid.trim(),
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : '',
    profile: raw.profile.trim(),
    profileLabel: typeof raw.profileLabel === 'string' && raw.profileLabel.trim()
      ? raw.profileLabel.trim().slice(0, 240)
      : raw.profile.trim(),
  };
}

function sanitizeCachedTask(raw, defaultContextOnly = false) {
  if (!raw || typeof raw !== 'object' || !validIdentifier(raw.guid) || !validIdentifier(raw.profile)) return null;
  const guid = raw.guid.trim();
  const profile = raw.profile.trim();
  const completed = raw.completed === true || raw.status === 'done';
  const tasklistGuids = Array.isArray(raw.tasklistGuids)
    ? [...new Set(raw.tasklistGuids.filter(g => typeof g === 'string' && g.trim()).map(g => g.trim()))]
    : (typeof raw.tasklistGuid === 'string' && raw.tasklistGuid.trim() ? [raw.tasklistGuid.trim()] : []);
  const out = {
    key: `${profile}:${guid}`,
    guid,
    profile,
    profileLabel: typeof raw.profileLabel === 'string' && raw.profileLabel.trim()
      ? raw.profileLabel.trim().slice(0, 240)
      : profile,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 3000) : '',
    description: typeof raw.description === 'string' ? raw.description.slice(0, 16000) : '',
    url: safeFeishuUrl(raw.url),
    completed,
    status: completed ? 'done' : 'todo',
    due: millis(raw.due),
    allDay: raw.allDay === true,
    parentTaskGuid: typeof raw.parentTaskGuid === 'string' && raw.parentTaskGuid.trim() ? raw.parentTaskGuid.trim() : null,
    parentTitle: typeof raw.parentTitle === 'string' ? raw.parentTitle.slice(0, 3000) : '',
    subtaskCount: Number.isSafeInteger(raw.subtaskCount) && raw.subtaskCount >= 0 ? raw.subtaskCount : null,
    hasReminder: raw.hasReminder === true,
    tasklistGuids,
    tasklistGuid: typeof raw.tasklistGuid === 'string' && raw.tasklistGuid.trim()
      ? raw.tasklistGuid.trim()
      : (tasklistGuids[0] || null),
    tasklistName: typeof raw.tasklistName === 'string' ? raw.tasklistName.slice(0, 200) : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt.slice(0, 64) : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 64) : '',
    contextOnly: raw.contextOnly === true || defaultContextOnly,
  };
  if (out.contextOnly && typeof raw.contextReason === 'string' && raw.contextReason) {
    out.contextReason = raw.contextReason.slice(0, 64);
  }
  return out;
}

function sanitizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fetchedAt = typeof raw.fetchedAt === 'number' && Number.isFinite(raw.fetchedAt) && raw.fetchedAt > 0
    ? raw.fetchedAt
    : null;
  if (fetchedAt === null) return null;
  const rawProfiles = Array.isArray(raw.accounts) ? raw.accounts : (Array.isArray(raw.profiles) ? raw.profiles : []);
  const accounts = rawProfiles.map(sanitizeAccount).filter(Boolean);
  const tasklists = (Array.isArray(raw.tasklists) ? raw.tasklists : []).map(sanitizeTasklist).filter(Boolean);
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).map(t => sanitizeCachedTask(t, false)).filter(Boolean);
  const contextTasks = (Array.isArray(raw.contextTasks) ? raw.contextTasks : []).map(t => sanitizeCachedTask(t, true)).filter(Boolean);
  const statusScope = ['all', 'todo', 'done'].includes(raw.statusScope) ? raw.statusScope : 'all';
  const profileScope = raw.profileScope === 'all' || validIdentifier(raw.profileScope) ? raw.profileScope : 'all';
  return {
    fetchedAt,
    statusScope,
    profileScope,
    profiles: accounts.map(a => ({ ...a })),
    accounts,
    tasklists,
    tasks,
    contextTasks,
  };
}

/** Reads and sanitizes the local Feishu task cache. Never throws. */
export function readFeishuCache(opts = {}) {
  try {
    const file = getFeishuCachePath(opts);
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return sanitizeSnapshot(parsed);
  } catch {
    return null;
  }
}

/** Atomically persists only public Feishu task metadata (zero tokens/secrets). */
export function writeFeishuCache(snapshot, opts = {}) {
  const clean = sanitizeSnapshot({
    fetchedAt: typeof snapshot?.fetchedAt === 'number' ? snapshot.fetchedAt : Date.now(),
    statusScope: snapshot?.statusScope,
    profileScope: snapshot?.profileScope,
    accounts: snapshot?.accounts ?? snapshot?.profiles ?? [],
    profiles: snapshot?.profiles ?? snapshot?.accounts ?? [],
    tasklists: snapshot?.tasklists ?? [],
    tasks: snapshot?.tasks ?? [],
    contextTasks: snapshot?.contextTasks ?? [],
  });
  if (!clean) throw failure('CLI_FORMAT', '无效的飞书缓存快照。');
  const file = getFeishuCachePath(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    throw error;
  }
  return clean;
}

// ---------------------------------------------------------------- CLI reads

/** Discovers configured Feishu profiles (public metadata only). */
export async function listFeishuProfiles({ runFile = execFile, signal } = {}) {
  const output = await execLark(['profile', 'list'], { runFile, signal, timeout: PAGE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const rows = parseJson(output);
  if (!Array.isArray(rows) || rows.length > MAX_PROFILES) throw failure('CLI_FORMAT');
  const profiles = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !validIdentifier(row.name)) throw failure('CLI_FORMAT');
    const user = typeof row.user === 'string' ? row.user.trim().slice(0, 200) : '';
    const brand = typeof row.brand === 'string' ? row.brand.trim().slice(0, 50) : '';
    profiles.set(row.name, {
      id: row.name,
      label: user ? `${user} · ${row.name}` : row.name,
      user,
      brand,
      active: row.active === true,
      effective: row.effective === true,
    });
  }
  if (!profiles.size) throw failure('NO_ACCOUNTS');
  return [...profiles.values()];
}

function normalizeRawTask(item, profile, tasklistNames = new Map(), { contextOnly = false } = {}) {
  if (
    !item
    || typeof item !== 'object'
    || typeof item.guid !== 'string'
    || !item.guid.trim()
    || typeof item.summary !== 'string'
  ) {
    throw failure('CLI_FORMAT');
  }
  const guid = item.guid.trim();
  let completed;
  if (item.status === 'done' || item.status === 'todo') {
    completed = item.status === 'done';
  } else if (millis(item.completed_at) !== null) {
    completed = Number(item.completed_at) > 0;
  } else {
    throw failure('CLI_FORMAT');
  }

  let due = null;
  let allDay = false;
  if (item.due != null) {
    if (typeof item.due !== 'object' || Array.isArray(item.due)) throw failure('CLI_FORMAT');
    due = millis(item.due.timestamp);
    if (due === null || (item.due.is_all_day !== undefined && typeof item.due.is_all_day !== 'boolean')) {
      throw failure('CLI_FORMAT');
    }
    allDay = item.due.is_all_day === true;
  }

  if (item.parent_task_guid != null && typeof item.parent_task_guid !== 'string') {
    throw failure('CLI_FORMAT');
  }
  if (item.subtask_count != null && (!Number.isSafeInteger(item.subtask_count) || item.subtask_count < 0)) {
    throw failure('CLI_FORMAT');
  }

  const tasklistGuids = [];
  if (Array.isArray(item.tasklists)) {
    const seen = new Set();
    for (const ref of item.tasklists) {
      const g = typeof ref?.tasklist_guid === 'string' ? ref.tasklist_guid.trim() : '';
      if (g && !seen.has(g)) {
        seen.add(g);
        tasklistGuids.push(g);
      }
    }
  }
  const tasklistGuid = tasklistGuids[0] || null;
  let tasklistName = '';
  for (const g of tasklistGuids) {
    const name = tasklistNames.get(g);
    if (name) { tasklistName = name; break; }
  }

  return {
    key: `${profile.id}:${guid}`,
    guid,
    profile: profile.id,
    profileLabel: profile.label,
    title: item.summary,
    description: typeof item.description === 'string' ? item.description : '',
    url: safeFeishuUrl(item.url),
    completed,
    status: completed ? 'done' : 'todo',
    due,
    allDay,
    parentTaskGuid: item.parent_task_guid?.trim() || null,
    parentTitle: '',
    subtaskCount: item.subtask_count ?? null,
    hasReminder: Array.isArray(item.reminders) && item.reminders.length > 0,
    tasklistGuids,
    tasklistGuid,
    tasklistName,
    createdAt: millisToIso(item.created_at),
    updatedAt: millisToIso(item.updated_at),
    contextOnly,
  };
}

async function loadProfileTasklists(profile, { runFile, signal }) {
  const started = Date.now();
  const listMap = new Map();
  const seenTokens = new Set();
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal?.aborted) throw aborted();
    const remaining = MAX_DURATION_MS - (Date.now() - started);
    if (remaining <= 0) break;
    const params = { page_size: 50, user_id_type: 'open_id' };
    if (pageToken) params.page_token = pageToken;
    const args = ['task', 'tasklists', 'list', '--as', 'user', '--format', 'json', '--profile', profile.id, '--params', JSON.stringify(params)];
    const stdout = await execLark(args, { runFile, signal, timeout: Math.min(PAGE_TIMEOUT_MS, remaining), maxBuffer: 4 * 1024 * 1024 });
    const envelope = parseUserEnvelope(stdout);
    if (!Array.isArray(envelope.data?.items) || typeof envelope.data.has_more !== 'boolean') {
      throw failure('CLI_FORMAT');
    }
    for (const row of envelope.data.items) {
      if (!row || typeof row !== 'object' || typeof row.guid !== 'string' || !row.guid.trim()) continue;
      const guid = row.guid.trim();
      const name = typeof row.name === 'string' ? row.name.trim().slice(0, 200) : '';
      listMap.set(guid, { guid, name, profile: profile.id, profileLabel: profile.label });
    }
    if (!envelope.data.has_more) break;
    const nextToken = envelope.data.page_token;
    if (typeof nextToken !== 'string' || !nextToken || seenTokens.has(nextToken)) throw failure('CLI_FORMAT');
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  return [...listMap.values()];
}

async function loadProfileRawTasks(profile, { status, runFile, signal }) {
  const started = Date.now();
  const rawItems = new Map();
  const seenTokens = new Set();
  let pageToken;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal?.aborted) throw aborted();
    const remaining = MAX_DURATION_MS - (Date.now() - started);
    if (remaining <= 0) throw failure('CLI_TIMEOUT');
    const params = { type: 'my_tasks', page_size: 100, user_id_type: 'open_id' };
    if (status !== 'all') params.completed = status === 'done';
    if (pageToken) params.page_token = pageToken;
    const args = ['task', 'tasks', 'list', '--as', 'user', '--format', 'json', '--profile', profile.id, '--params', JSON.stringify(params)];
    const stdout = await execLark(args, { runFile, signal, timeout: Math.min(PAGE_TIMEOUT_MS, remaining), maxBuffer: 8 * 1024 * 1024 });
    const envelope = parseUserEnvelope(stdout);
    if (!Array.isArray(envelope.data?.items) || typeof envelope.data.has_more !== 'boolean') {
      throw failure('CLI_FORMAT');
    }
    for (const item of envelope.data.items) {
      // Validate shape eagerly before caching.
      const probe = normalizeRawTask(item, profile);
      if (status === 'all' || probe.completed === (status === 'done')) {
        rawItems.set(probe.guid, item);
      }
    }
    if (!envelope.data.has_more) break;
    const nextToken = envelope.data.page_token;
    if (typeof nextToken !== 'string' || !nextToken || seenTokens.has(nextToken)) throw failure('CLI_FORMAT');
    seenTokens.add(nextToken);
    pageToken = nextToken;
    if (page === MAX_PAGES - 1) truncated = true;
  }
  return { rawItems: [...rawItems.values()], truncated };
}

async function fetchSingleTask(guid, profile, tasklistNames, { runFile, signal, timeoutMs }) {
  if (!validIdentifier(guid)) throw failure('CLI_FORMAT');
  const params = { task_guid: guid, user_id_type: 'open_id' };
  const args = ['task', 'tasks', 'get', '--as', 'user', '--format', 'json', '--profile', profile.id, '--params', JSON.stringify(params)];
  const stdout = await execLark(args, { runFile, signal, timeout: Math.max(1, Math.min(GET_TASK_TIMEOUT_MS, timeoutMs)), maxBuffer: 1024 * 1024 });
  const envelope = parseUserEnvelope(stdout);
  if (envelope.data?.task?.guid !== guid) throw failure('CLI_FORMAT');
  return normalizeRawTask(envelope.data.task, profile, tasklistNames, { contextOnly: true });
}

async function resolveProfileAncestors(tasks, profile, tasklistNames, { runFile, signal }) {
  const known = new Map(tasks.map(t => [t.guid, t]));
  const context = new Map();
  const queue = tasks
    .filter(t => t.parentTaskGuid)
    .map(t => ({ guid: t.parentTaskGuid, depth: 1 }));
  const started = Date.now();
  let requests = 0;
  let contextPartial = false;

  const placeholder = (guid, reason) => {
    contextPartial = true;
    const entry = {
      key: `${profile.id}:${guid}`,
      guid,
      profile: profile.id,
      profileLabel: profile.label,
      title: '',
      description: '',
      url: '',
      completed: false,
      status: 'todo',
      due: null,
      allDay: false,
      parentTaskGuid: null,
      parentTitle: '',
      subtaskCount: null,
      hasReminder: false,
      tasklistGuids: [],
      tasklistGuid: null,
      tasklistName: '',
      createdAt: '',
      updatedAt: '',
      contextOnly: true,
      contextReason: reason,
    };
    known.set(guid, entry);
    context.set(guid, entry);
  };

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (signal?.aborted) throw aborted();
    const { guid, depth } = queue[cursor];
    if (known.has(guid)) continue;
    const remaining = ANCESTOR_BUDGET_MS - (Date.now() - started);
    if (depth > ANCESTOR_MAX_DEPTH) { placeholder(guid, 'DEPTH_LIMIT'); continue; }
    if (requests >= ANCESTOR_MAX_REQUESTS) { placeholder(guid, 'REQUEST_LIMIT'); continue; }
    if (remaining <= 0) { placeholder(guid, 'TIME_LIMIT'); continue; }
    requests += 1;
    try {
      const parent = await fetchSingleTask(guid, profile, tasklistNames, {
        runFile,
        signal,
        timeoutMs: Math.min(GET_TASK_TIMEOUT_MS, remaining),
      });
      known.set(guid, parent);
      context.set(guid, parent);
      if (parent.parentTaskGuid && !known.has(parent.parentTaskGuid)) {
        queue.push({ guid: parent.parentTaskGuid, depth: depth + 1 });
      }
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORT_ERR') throw aborted();
      placeholder(guid, safeFeishuErrorCode(error));
    }
  }

  for (const task of tasks) {
    if (task.parentTaskGuid) {
      const parent = known.get(task.parentTaskGuid);
      if (parent?.title) task.parentTitle = parent.title;
    }
  }
  for (const ctx of context.values()) {
    if (ctx.parentTaskGuid) {
      const parent = known.get(ctx.parentTaskGuid);
      if (parent?.title) ctx.parentTitle = parent.title;
    }
  }

  return { contextTasks: [...context.values()], contextPartial };
}

function filterView(snapshot, { status, profile }) {
  const tasks = snapshot.tasks.filter(t => {
    if (profile !== 'all' && t.profile !== profile) return false;
    if (status === 'todo' && t.completed) return false;
    if (status === 'done' && !t.completed) return false;
    return true;
  });
  const contextTasks = snapshot.contextTasks.filter(t => profile === 'all' || t.profile === profile);
  return {
    fetchedAt: snapshot.fetchedAt,
    accounts: snapshot.accounts,
    tasklists: snapshot.tasklists,
    tasks,
    contextTasks,
  };
}

function cacheCovers(cache, { status, profile, ttlMs }) {
  if (!cache || typeof cache.fetchedAt !== 'number') return false;
  const age = Date.now() - cache.fetchedAt;
  if (age >= ttlMs || age < -60_000) return false;
  const statusOk = cache.statusScope === 'all' || cache.statusScope === status;
  if (!statusOk) return false;
  const profileOk = cache.profileScope === 'all' || cache.profileScope === profile;
  if (!profileOk) return false;
  if (profile !== 'all' && cache.accounts.length > 0 && !cache.accounts.some(a => a.id === profile)) {
    return false;
  }
  return true;
}

function mergeSnapshots(existing, fresh, { status, profile }) {
  if (status === 'all' && profile === 'all') {
    return { ...fresh, statusScope: 'all', profileScope: 'all' };
  }
  if (status === 'all' && profile !== 'all' && existing && existing.statusScope === 'all') {
    const keepOther = entry => entry.profile !== profile;
    const freshAccountById = new Map(fresh.accounts.map(a => [a.id, a]));
    const mergedAccounts = fresh.accounts.map(a => {
      if (a.id === profile) return a;
      const prev = existing.accounts.find(e => e.id === a.id);
      return prev || a;
    });
    for (const prev of existing.accounts) {
      if (!freshAccountById.has(prev.id)) mergedAccounts.push(prev);
    }
    return {
      fetchedAt: fresh.fetchedAt,
      statusScope: 'all',
      profileScope: existing.profileScope === 'all' ? 'all' : profile,
      accounts: mergedAccounts,
      tasklists: [...existing.tasklists.filter(keepOther), ...fresh.tasklists.filter(e => e.profile === profile)],
      tasks: [...existing.tasks.filter(keepOther), ...fresh.tasks.filter(e => e.profile === profile)],
      contextTasks: [...existing.contextTasks.filter(keepOther), ...fresh.contextTasks.filter(e => e.profile === profile)],
    };
  }
  // Do not downgrade an existing fresh full snapshot with a narrower status filter.
  if (existing && existing.statusScope === 'all' && Date.now() - existing.fetchedAt < FEISHU_CACHE_TTL_MS) {
    return null;
  }
  return { ...fresh, statusScope: status, profileScope: profile };
}

/**
 * Loads Feishu tasks, tasklists, parent ancestors, and per-profile auth status
 * across configured profiles (concurrency 2), backed by feishu-cache.json.
 */
export async function loadFeishuWorkspace(
  { status = 'all', profile = 'all', force = false, ttlMs = FEISHU_CACHE_TTL_MS, runFile = execFile, signal } = {},
  opts = {},
) {
  if (!['todo', 'done', 'all'].includes(status)) throw failure('INVALID_STATUS');
  if (profile !== 'all' && !validIdentifier(profile)) throw failure('INVALID_ACCOUNT');
  if (signal?.aborted) throw aborted();

  const existingCache = readFeishuCache(opts);
  if (!force && cacheCovers(existingCache, { status, profile, ttlMs })) {
    return { ...filterView(existingCache, { status, profile }), fromCache: true };
  }

  const profiles = await listFeishuProfiles({ runFile, signal });
  if (profile !== 'all' && !profiles.some(p => p.id === profile)) {
    throw failure('INVALID_ACCOUNT', '所选飞书账号不在当前 CLI profile 列表中。');
  }

  const selected = profiles.filter(p => profile === 'all' || p.id === profile);
  const outcomes = new Map();
  let cursor = 0;

  async function worker() {
    while (cursor < selected.length) {
      const prof = selected[cursor];
      cursor += 1;
      if (signal?.aborted) throw aborted();
      try {
        const { rawItems, truncated } = await loadProfileRawTasks(prof, { status, runFile, signal });
        let tasklists = [];
        try {
          tasklists = await loadProfileTasklists(prof, { runFile, signal });
        } catch (listError) {
          if (signal?.aborted || listError?.code === 'ABORT_ERR') throw aborted();
          // Graceful degradation if user has task:task:read without task:tasklist:read.
          tasklists = [];
        }
        const tasklistNames = new Map(tasklists.map(tl => [tl.guid, tl.name]));
        const tasks = rawItems.map(raw => normalizeRawTask(raw, prof, tasklistNames, { contextOnly: false }));
        const { contextTasks, contextPartial } = await resolveProfileAncestors(tasks, prof, tasklistNames, { runFile, signal });
        outcomes.set(prof.id, { ok: true, tasks, contextTasks, tasklists, truncated, contextPartial });
      } catch (error) {
        if (signal?.aborted || error?.code === 'ABORT_ERR') throw aborted();
        const code = safeFeishuErrorCode(error);
        outcomes.set(prof.id, { ok: false, errorCode: code });
      }
    }
  }

  const workerCount = Math.min(PROFILE_CONCURRENCY, selected.length);
  const settled = await Promise.allSettled(Array.from({ length: workerCount }, worker));
  if (signal?.aborted || settled.some(r => r.status === 'rejected')) throw aborted();

  const allTasks = [];
  const allContextTasks = [];
  const allTasklists = [];
  const accounts = profiles.map(prof => {
    const out = outcomes.get(prof.id);
    if (!out) {
      const prev = existingCache?.accounts?.find(a => a.id === prof.id);
      if (prev) return { ...prev, unselected: true };
      return {
        id: prof.id,
        label: prof.label,
        user: prof.user,
        brand: prof.brand,
        active: prof.active,
        effective: prof.effective,
        ok: true,
        unselected: true,
        count: 0,
        todoCount: 0,
        doneCount: 0,
        tasklistCount: 0,
        truncated: false,
        contextPartial: false,
      };
    }
    if (!out.ok) {
      const entry = {
        id: prof.id,
        label: prof.label,
        user: prof.user,
        brand: prof.brand,
        active: prof.active,
        effective: prof.effective,
        ok: false,
        count: 0,
        todoCount: 0,
        doneCount: 0,
        tasklistCount: 0,
        truncated: false,
        contextPartial: false,
        errorCode: out.errorCode,
        errorMessage: ERROR_MESSAGES[out.errorCode] || ERROR_MESSAGES.CLI_FAILED,
      };
      if (out.errorCode === 'CLI_AUTH') {
        entry.authHint = `lark-cli auth login --profile ${prof.id} --domain task`;
      }
      return entry;
    }
    for (const t of out.tasks) allTasks.push(t);
    for (const c of out.contextTasks) allContextTasks.push(c);
    for (const tl of out.tasklists) allTasklists.push(tl);
    const doneCount = out.tasks.filter(t => t.completed).length;
    const todoCount = out.tasks.length - doneCount;
    return {
      id: prof.id,
      label: prof.label,
      user: prof.user,
      brand: prof.brand,
      active: prof.active,
      effective: prof.effective,
      ok: true,
      count: out.tasks.length,
      todoCount,
      doneCount,
      tasklistCount: out.tasklists.length,
      truncated: out.truncated,
      contextPartial: out.contextPartial,
    };
  });

  const fetchedAt = Date.now();
  const fresh = {
    fetchedAt,
    accounts,
    tasklists: allTasklists,
    tasks: allTasks,
    contextTasks: allContextTasks,
  };

  const toPersist = mergeSnapshots(existingCache, fresh, { status, profile });
  if (toPersist) {
    writeFeishuCache(toPersist, opts);
  }

  return {
    ...filterView(toPersist || fresh, { status, profile }),
    fromCache: false,
  };
}

// ---------------------------------------------------------------- matcher

function extractTokens(text) {
  const ascii = new Map(); // lower -> original display casing
  const cjk = new Set();
  if (typeof text !== 'string' || !text.trim()) return { ascii, cjk };
  const cleaned = text.replace(INLINE_SESSION_ID_RE, ' ');
  for (const match of cleaned.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]{1,}/g)) {
    const raw = match[0];
    // Split compound identifiers like "feishu-task_panel" while keeping full form too when short.
    const parts = raw.split(/[_-]+/).filter(p => p.length >= 2);
    for (const part of parts) {
      if (/^\d+$/.test(part)) continue;
      const lower = part.toLowerCase();
      if (ASCII_STOPWORDS.has(lower)) continue;
      if (!ascii.has(lower)) ascii.set(lower, part);
    }
  }
  // Split on CJK stopwords and single-char Chinese particles before emitting
  // 2-grams so adjacent stopwords/particles never fuse into spurious bigrams
  // (e.g. "完成一下" -> "成一", "数据的显示" -> "据的"/"的显").
  const cjkCleaned = cleaned.replace(CJK_STOPWORD_RE, ' ').replace(CJK_PARTICLE_RE, ' ');
  for (const match of cjkCleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (!CJK_STOPWORDS.has(gram)) cjk.add(gram);
    }
  }
  return { ascii, cjk };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsGuid(haystack, guid) {
  if (!haystack || !guid || guid.length < 6) return false;
  const lower = haystack.toLowerCase();
  const g = guid.toLowerCase();
  if (lower.includes(`client/todo/task?guid=${g}`) || lower.includes(`guid=${g}`)) return true;
  const re = new RegExp(`(?:^|[^a-z0-9-])${escapeRegExp(g)}(?:$|[^a-z0-9-])`, 'i');
  return re.test(haystack);
}

/**
 * Pure deterministic matcher recommending likely Feishu tasks for a Kanban card.
 * Read-only; returns at most `limit` candidates with confidence score >= 28.
 */
export function suggestFeishuMatches(item, feishuTasks, { limit = 2 } = {}) {
  if (!item || typeof item !== 'object' || !Array.isArray(feishuTasks) || !feishuTasks.length || limit <= 0) {
    return [];
  }
  const promptTexts = Array.isArray(item.prompts)
    ? item.prompts.map(p => (typeof p === 'string' ? p : (p?.text || ''))).filter(Boolean)
    : [];
  const guidHaystack = [
    item.title || '',
    item.originalPrompt || '',
    item.description || '',
    ...promptTexts,
  ].join('\n');

  const wsName = item.workspaceKey && item.workspaceKey !== GLOBAL_WORKSPACE
    ? workspaceDisplayName(item.workspaceKey)
    : '';
  const coreItemText = [item.title || '', item.aiSummary || '', wsName, ...(item.tags ?? [])].join(' ');
  const extItemText = [item.originalPrompt || '', ...promptTexts.slice(-3), (item.description || '').slice(0, 600)].join(' ');
  const coreTok = extractTokens(coreItemText);
  const extTok = extractTokens(extItemText);
  const allItemAscii = new Map([...extTok.ascii, ...coreTok.ascii]);
  const allItemCjk = new Set([...extTok.cjk, ...coreTok.cjk]);

  const candidates = [];

  for (const task of feishuTasks) {
    if (!task || task.contextOnly || !task.guid || !task.profile) continue;
    const base = {
      guid: task.guid,
      profile: task.profile,
      profileLabel: task.profileLabel || task.profile,
      title: task.title || '',
      url: safeFeishuUrl(task.url),
      completed: Boolean(task.completed),
      tasklistName: task.tasklistName || '',
      parentTitle: task.parentTitle || '',
      due: task.due ?? null,
    };

    // Tier 1: exact GUID or Feishu task applink reference
    if (containsGuid(guidHaystack, task.guid)) {
      candidates.push({ ...base, score: 100, reason: '原话/描述包含任务 GUID', _updatedAt: task.updatedAt || '' });
      continue;
    }

    if (!task.title) continue;
    const titleTok = extractTokens(task.title);
    const metaTok = extractTokens(`${task.tasklistName || ''} ${task.parentTitle || ''}`);

    let points = 0;
    const matchedLabels = [];
    const seenLabel = new Set();
    const recordLabel = label => {
      const k = label.toLowerCase();
      if (!seenLabel.has(k) && matchedLabels.length < 4) {
        seenLabel.add(k);
        matchedLabels.push(label);
      }
    };

    let titleAsciiHits = 0;
    let coreTitleAsciiHits = 0;
    let specificCoreAsciiHits = 0;
    let titleCjkHits = 0;

    for (const [lower, display] of titleTok.ascii) {
      const inCore = coreTok.ascii.has(lower);
      const inExt = !inCore && allItemAscii.has(lower);
      if (!inCore && !inExt) continue;
      titleAsciiHits += 1;
      const isSpecific = lower.length >= 4 || /[0-9]/.test(lower);
      if (inCore) {
        coreTitleAsciiHits += 1;
        if (isSpecific) specificCoreAsciiHits += 1;
      }
      const weight = inCore ? (isSpecific ? 30 : 24) : (isSpecific ? 18 : 12);
      points += weight;
      recordLabel(display);
    }

    for (const gram of titleTok.cjk) {
      const inCore = coreTok.cjk.has(gram);
      const inExt = !inCore && allItemCjk.has(gram);
      if (!inCore && !inExt) continue;
      titleCjkHits += 1;
      points += inCore ? 15 : 9;
      recordLabel(gram);
    }

    const totalTitleTokens = titleTok.ascii.size + titleTok.cjk.size;
    const totalTitleHits = titleAsciiHits + titleCjkHits;
    if (totalTitleHits === 0) continue;

    // Require high-precision title signal: no single CJK 2-gram matches, and a
    // single ASCII hit must be a specific identifier (>=4 chars or contains a digit)
    // matched in core card fields on a concise task title.
    const hitDensity = totalTitleHits / Math.max(1, totalTitleTokens);
    if (titleAsciiHits === 0 && titleCjkHits < 2) continue;
    if (totalTitleHits === 1) {
      if (specificCoreAsciiHits === 0 || task.title.length > 60 || hitDensity < 0.25) continue;
    }

    // Supporting tasklist/parent meta bonus (capped so workspace/tasklist echo never dominates).
    let rawMetaPoints = 0;
    for (const [lower, display] of metaTok.ascii) {
      if (titleTok.ascii.has(lower)) continue;
      if (coreTok.ascii.has(lower)) {
        rawMetaPoints += 8;
        recordLabel(display);
      } else if (allItemAscii.has(lower)) {
        rawMetaPoints += 4;
      }
    }
    for (const gram of metaTok.cjk) {
      if (titleTok.cjk.has(gram)) continue;
      if (coreTok.cjk.has(gram)) rawMetaPoints += 6;
      else if (allItemCjk.has(gram)) rawMetaPoints += 3;
    }
    points += Math.min(12, rawMetaPoints);

    // Coverage bonus when multiple tokens cover a significant fraction of the task title.
    if (totalTitleHits >= 2) {
      points += Math.round(hitDensity * 22);
    }

    // Dampen ultra-long task titles (>60 chars) and sparse hits on verbose titles.
    if (task.title.length > 60) {
      points *= Math.max(0.42, 60 / task.title.length);
    }
    if (totalTitleTokens >= 6 && hitDensity < 0.25) {
      points *= 0.7;
    }

    // Penalize already-completed tasks on Tier-2 fuzzy matches so stale completed
    // tasks only surface when the match is genuinely strong.
    if (task.completed) {
      if (points < 48) continue;
      points *= 0.75;
    }

    if (points < 28) continue;

    const score = Math.min(95, Math.max(28, Math.round(points)));
    const reason = matchedLabels.length
      ? `关键词匹配：${matchedLabels.slice(0, 3).join('、')}`
      : '标题与清单语义重合';
    candidates.push({ ...base, score, reason, _updatedAt: task.updatedAt || '' });
  }

  candidates.sort((a, b) => (
    b.score - a.score
    || (a.completed ? 1 : 0) - (b.completed ? 1 : 0)
    || String(b._updatedAt).localeCompare(String(a._updatedAt))
  ));

  return candidates.slice(0, limit).map(({ _updatedAt, ...rest }) => rest);
}

// ---------------------------------------------------------------- template formatter

function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[已脱敏]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/gi, 'Bearer [已脱敏]')
    .replace(/\b(api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*([:=])\s*(['"]?)[^\s'"]{8,}\3/gi, '$1$2[已脱敏]');
}

function safeRelatedFileLabel(filePath, workspaceKey) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const trimmed = filePath.trim();
  if (workspaceKey && workspaceKey !== GLOBAL_WORKSPACE && trimmed.startsWith(`${workspaceKey}${path.sep}`)) {
    return trimmed.slice(workspaceKey.length + 1);
  }
  return path.basename(trimmed) || '';
}

/**
 * Formats a clean Markdown Feishu task description using the standard task template.
 */
export function formatFeishuTaskDescription(item = {}) {
  const original = redactSecrets(String(item.originalPrompt || '').trim());
  const aiSummary = redactSecrets(String(item.aiSummary || '').trim());
  const desc = redactSecrets(String(item.description || '').trim());
  const title = redactSecrets(String(item.title || '').trim());

  const reqLines = [];
  if (original) {
    reqLines.push(original);
  } else if (aiSummary) {
    reqLines.push(aiSummary);
  } else if (desc) {
    reqLines.push(desc);
  } else if (title) {
    reqLines.push(title);
  } else {
    reqLines.push('（待补充用户原始要求）');
  }

  const prompts = Array.isArray(item.prompts) ? item.prompts : [];
  const normOrig = original.replace(/\s+/g, ' ').trim();
  const followUps = [];
  for (const p of prompts) {
    const raw = redactSecrets(String(typeof p === 'string' ? p : (p?.text || '')).trim());
    if (!raw) continue;
    if (normOrig && raw.replace(/\s+/g, ' ').trim() === normOrig) continue;
    followUps.push(raw);
  }
  if (followUps.length > 0) {
    const shown = followUps.slice(-5);
    reqLines.push('', '补充澄清：');
    for (const f of shown) {
      reqLines.push(`- ${f.replace(/\r\n?/g, '\n').replace(/\n+/g, ' / ')}`);
    }
  }
  if (original && desc && desc !== original) {
    reqLines.push('', `背景说明：${desc}`);
  }

  const criteria = Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [];
  const criteriaLines = criteria.length
    ? criteria.map(c => `- [${c.done ? 'x' : ' '}] ${redactSecrets(String(c.text || '').trim())}`)
    : ['- [ ] 待补充可观察的验收条件（技术验证 / 实际运行 / 用户确认）'];

  const progressLines = [];
  const statusLabel = STATUS_LABELS[item.status] || item.status || '待办';
  progressLines.push(`- 当前状态：${statusLabel}`);
  if (item.nextStep && String(item.nextStep).trim()) {
    progressLines.push(`- 下一步：${redactSecrets(String(item.nextStep).trim())}`);
  }
  if (item.blocker && String(item.blocker).trim()) {
    progressLines.push(`- 阻塞原因：${redactSecrets(String(item.blocker).trim())}`);
  }
  const lastProg = Array.isArray(item.progress) && item.progress.length
    ? item.progress[item.progress.length - 1]
    : null;
  if (lastProg?.text) {
    const firstLine = redactSecrets(String(lastProg.text).split('\n')[0].trim());
    if (firstLine) progressLines.push(`- 最近进展：${firstLine}`);
  }

  const projectName = workspaceDisplayName(item.workspaceKey);
  const localId = item.id ? String(item.id).trim() : '（未分配）';
  const evidenceLines = [
    `- 项目：${projectName}`,
    `- 本地记录：看板卡片 ${localId}（需要本地项目访问权限）`,
  ];
  const files = Array.isArray(item.relatedFiles)
    ? [...new Set(item.relatedFiles.map(f => safeRelatedFileLabel(f, item.workspaceKey)).filter(Boolean))].slice(0, 8)
    : [];
  if (files.length) {
    evidenceLines.push(`- 相关文件：${files.join('、')}（需要本地项目访问权限）`);
  }
  evidenceLines.push('- 验收结论：待验收通过后确认完成。');

  return [
    '## 用户要求',
    '',
    ...reqLines,
    '',
    '## 验收条件',
    '',
    ...criteriaLines,
    '',
    '## 当前推进',
    '',
    ...progressLines,
    '',
    '## 成果与证据入口',
    '',
    ...evidenceLines,
  ].join('\n');
}

// ---------------------------------------------------------------- explicit-profile writes

/**
 * Creates a Feishu task in an EXPLICIT profile (never falls back across profiles).
 * Verified flags via `lark-cli task +create --help` (v1.0.95):
 *   --as user --format json --profile <id> --summary <text>
 *   [--description <text>] [--tasklist-id <guid>] [--due <ms>]
 */
export async function createFeishuTask({
  profile,
  summary,
  description,
  tasklistGuid,
  dueTimestamp,
  runFile = execFile,
  signal,
} = {}) {
  if (!validIdentifier(profile)) {
    throw failure('INVALID_ACCOUNT', '创建飞书任务必须显式指定有效的账号 profile。');
  }
  if (typeof summary !== 'string' || !summary.trim()) {
    throw failure('invalid', '飞书任务标题 summary 不能为空。');
  }
  const cleanSummary = summary.trim().replace(/\s+/g, ' ');
  if (cleanSummary.length > 3000) {
    throw failure('invalid', '飞书任务标题不能超过 3000 字符。');
  }

  const args = [
    'task', '+create',
    '--as', 'user',
    '--format', 'json',
    '--profile', profile,
    '--summary', cleanSummary,
  ];

  if (description !== undefined && description !== null && String(description).trim() !== '') {
    if (typeof description !== 'string') throw failure('invalid', 'description 必须为字符串。');
    args.push('--description', description);
  }

  let cleanTasklistGuid = null;
  if (tasklistGuid !== undefined && tasklistGuid !== null && String(tasklistGuid).trim() !== '') {
    const candidate = String(tasklistGuid).trim();
    if (!validIdentifier(candidate)) throw failure('invalid', '无效的任务清单 tasklistGuid。');
    cleanTasklistGuid = candidate;
    args.push('--tasklist-id', cleanTasklistGuid);
  }

  let parsedDue = null;
  if (dueTimestamp !== undefined && dueTimestamp !== null && dueTimestamp !== '') {
    const ms = millis(dueTimestamp);
    if (ms === null) throw failure('invalid', 'dueTimestamp 必须为有效的毫秒时间戳。');
    parsedDue = ms;
    args.push('--due', String(ms));
  }

  const stdout = await execLark(args, { runFile, signal, timeout: WRITE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 });
  const envelope = parseUserEnvelope(stdout);
  const guid = typeof envelope.data?.guid === 'string' && envelope.data.guid.trim()
    ? envelope.data.guid.trim()
    : (typeof envelope.data?.task?.guid === 'string' && envelope.data.task.guid.trim()
      ? envelope.data.task.guid.trim()
      : '');
  if (!guid) throw failure('CLI_FORMAT');
  const url = safeFeishuUrl(envelope.data?.url || envelope.data?.task?.url || '');

  return {
    guid,
    profile,
    title: cleanSummary,
    url,
    completed: false,
    tasklistGuid: cleanTasklistGuid,
    due: parsedDue,
  };
}

/**
 * Completes or reopens a Feishu task in an EXPLICIT profile (never switches profiles).
 * Verified flags via `lark-cli task +complete --help` and `task +reopen --help` (v1.0.95):
 *   --as user --format json --profile <id> --task-id <guid>
 */
export async function setFeishuTaskCompleted({
  profile,
  guid,
  completed = true,
  runFile = execFile,
  signal,
} = {}) {
  if (!validIdentifier(profile)) {
    throw failure('INVALID_ACCOUNT', '更新飞书任务状态必须显式指定有效的账号 profile。');
  }
  const cleanGuid = typeof guid === 'string' ? guid.trim() : '';
  if (!validIdentifier(cleanGuid)) {
    throw failure('invalid', '必须提供有效的飞书任务 guid。');
  }
  const targetCompleted = Boolean(completed);
  const subcommand = targetCompleted ? '+complete' : '+reopen';
  const args = [
    'task', subcommand,
    '--as', 'user',
    '--format', 'json',
    '--profile', profile,
    '--task-id', cleanGuid,
  ];
  const stdout = await execLark(args, { runFile, signal, timeout: WRITE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  parseUserEnvelope(stdout);
  return {
    guid: cleanGuid,
    profile,
    completed: targetCompleted,
    status: targetCompleted ? 'done' : 'todo',
  };
}

/**
 * Adds a comment to a Feishu task in an EXPLICIT profile (never switches profiles).
 * Verified flags via `lark-cli task +comment --help` (v1.0.95):
 *   --as user --format json --profile <id> --task-id <guid> --content <text>
 */
export async function commentFeishuTask({
  profile,
  guid,
  content,
  runFile = execFile,
  signal,
} = {}) {
  if (!validIdentifier(profile)) {
    throw failure('INVALID_ACCOUNT', '发送飞书任务评论必须显式指定有效的账号 profile。');
  }
  const cleanGuid = typeof guid === 'string' ? guid.trim() : '';
  if (!validIdentifier(cleanGuid)) {
    throw failure('invalid', '必须提供有效的飞书任务 guid。');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw failure('invalid', '评论内容 content 不能为空。');
  }
  const cleanContent = content.trim();
  const args = [
    'task', '+comment',
    '--as', 'user',
    '--format', 'json',
    '--profile', profile,
    '--task-id', cleanGuid,
    '--content', cleanContent,
  ];
  const stdout = await execLark(args, { runFile, signal, timeout: WRITE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const envelope = parseUserEnvelope(stdout);
  const rawId = envelope.data?.comment_id ?? envelope.data?.id ?? envelope.data?.comment?.id;
  const commentId = rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
    ? String(rawId).trim()
    : undefined;
  return commentId
    ? { ok: true, guid: cleanGuid, profile, commentId }
    : { ok: true, guid: cleanGuid, profile };
}
