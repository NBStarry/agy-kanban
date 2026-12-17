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
import { setTimeout as sleep } from 'node:timers/promises';
import { GLOBAL_WORKSPACE, getFeishuCachePath, normalizeWorkspaceKey, workspaceDisplayName } from './paths.mjs';
import { readBindings, saveWorkspaceBinding, updateTaskSessions } from './bindings.mjs';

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

const SECTION_ROLES = ['todo', 'doing', 'blocked', 'review'];
const SECTION_LABELS = { todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收' };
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
    sectionsPartial: raw.sectionsPartial === true,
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

function sanitizeSection(raw) {
  if (!validIdentifier(raw?.guid)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 100) : '';
  const isDefault = raw.isDefault === true || raw.is_default === true;
  const role = isDefault ? 'todo' : (SECTION_ROLES.find(k => SECTION_LABELS[k] === name || k === name.toLowerCase()) || null);
  return { guid: raw.guid, name, isDefault, role, kanbanStatus: role };
}

function sanitizeTasklist(raw) {
  if (!raw || typeof raw !== 'object' || !validIdentifier(raw.guid) || !validIdentifier(raw.profile)) return null;
  return {
    guid: raw.guid.trim(),
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : '',
    url: safeFeishuUrl(raw.url),
    sections: Array.isArray(raw.sections) ? raw.sections.map(sanitizeSection).filter(Boolean) : [],
    profile: raw.profile.trim(),
    profileLabel: typeof raw.profileLabel === 'string' && raw.profileLabel.trim()
      ? raw.profileLabel.trim().slice(0, 240)
      : raw.profile.trim(),
  };
}

function sectionRefs(refs = []) {
  const byList = new Map();
  for (const ref of Array.isArray(refs) ? refs : []) {
    const tasklistGuid = ref?.tasklistGuid ?? ref?.tasklist_guid;
    const sectionGuid = ref?.sectionGuid ?? ref?.section_guid;
    if (validIdentifier(tasklistGuid)) {
      const previous = byList.get(tasklistGuid);
      if (!previous || validIdentifier(sectionGuid)) {
        byList.set(tasklistGuid, { tasklistGuid, sectionGuid: validIdentifier(sectionGuid) ? sectionGuid : null });
      }
    }
  }
  return [...byList.values()];
}

export function taskForTasklist(task, tasklist) {
  const tasklistGuid = tasklist?.guid || task.tasklistGuid || null;
  const sectionGuid = task.tasklistSections?.find(s => s.tasklistGuid === tasklistGuid)?.sectionGuid
    || (tasklistGuid === task.tasklistGuid ? task.sectionGuid : null) || null;
  const openStatus = tasklist?.sections?.find(s => s.guid === sectionGuid)?.role
    || (!tasklist?.sections?.length && tasklistGuid === task.tasklistGuid && SECTION_ROLES.includes(task.kanbanStatus)
      ? task.kanbanStatus : 'todo');
  return { ...task, tasklistGuid, sectionGuid, tasklistName: tasklist?.name || (tasklistGuid === task.tasklistGuid ? task.tasklistName : ''),
    kanbanStatus: task.completed ? 'done' : openStatus };
}

function sanitizeCachedTask(raw, defaultContextOnly = false) {
  if (!raw || typeof raw !== 'object' || !validIdentifier(raw.guid) || !validIdentifier(raw.profile)) return null;
  const guid = raw.guid.trim();
  const profile = raw.profile.trim();
  const completed = raw.completed === true || raw.status === 'done';
  const tasklistSections = sectionRefs(raw.tasklistSections);
  const tasklistGuids = Array.isArray(raw.tasklistGuids)
    ? [...new Set(raw.tasklistGuids.filter(g => typeof g === 'string' && g.trim()).map(g => g.trim()))]
    : (typeof raw.tasklistGuid === 'string' && raw.tasklistGuid.trim() ? [raw.tasklistGuid.trim()] : []);
  const description = unescapeLiteralNewlines(redactSecrets(raw.description)).slice(0, 16000);
  const out = {
    key: `${profile}:${guid}`,
    guid,
    profile,
    profileLabel: typeof raw.profileLabel === 'string' && raw.profileLabel.trim()
      ? raw.profileLabel.trim().slice(0, 240)
      : profile,
    title: redactSecrets(raw.title).slice(0, 3000),
    description,
    latestDecision: parseDecisionFromDescription(description),
    url: safeFeishuUrl(raw.url),
    completed,
    status: completed ? 'done' : 'todo',
    due: millis(raw.due),
    allDay: raw.allDay === true,
    parentTaskGuid: typeof raw.parentTaskGuid === 'string' && raw.parentTaskGuid.trim() ? raw.parentTaskGuid.trim() : null,
    parentTitle: typeof raw.parentTitle === 'string' ? raw.parentTitle.slice(0, 3000) : '',
    subtaskCount: Number.isSafeInteger(raw.subtaskCount) && raw.subtaskCount >= 0 ? raw.subtaskCount : null,
    hasReminder: raw.hasReminder === true,
    reminderMinutes: Number.isInteger(raw.reminderMinutes) ? raw.reminderMinutes : null,
    tasklistGuids,
    tasklistSections,
    sectionGuid: validIdentifier(raw.sectionGuid) ? raw.sectionGuid : null,
    kanbanStatus: completed ? 'done' : (SECTION_ROLES.includes(raw.kanbanStatus) ? raw.kanbanStatus : 'todo'),
    myTask: raw.myTask !== false,
    localMutationAt: Number.isFinite(raw.localMutationAt) ? raw.localMutationAt : 0,
    recentComments: (Array.isArray(raw.recentComments) ? raw.recentComments : []).slice(-20).flatMap(c =>
      typeof c?.content === 'string' ? [{ id: validIdentifier(c.id) ? c.id : null, content: redactSecrets(c.content).slice(0, 5000), createdAt: typeof c.createdAt === 'string' ? c.createdAt.slice(0, 64) : '' }] : []),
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

function projectCoverage(raw) {
  const entries = Array.isArray(raw.projectCoverage) ? raw.projectCoverage : [];
  // v2 previews wrote single-list snapshots into the same cache file.
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  const legacy = raw.tasklistScope && !entries.length ? [{ profile: raw.profileScope, guid: raw.tasklistScope,
    status: raw.statusScope || 'all', fetchedAt: raw.fetchedAt, account: accounts.find(a => a?.id === raw.profileScope) }] : [];
  return [...entries, ...legacy].flatMap(row => {
    const account = sanitizeAccount(row?.account);
    return account && account.id === row.profile && row.profile !== 'all' && validIdentifier(row.guid)
      && ['all', 'todo', 'done'].includes(row.status) && Number.isFinite(row.fetchedAt) && row.fetchedAt > 0
      ? [{ profile: row.profile, guid: row.guid, status: row.status, fetchedAt: row.fetchedAt, account }] : [];
  });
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
    fetchedAt: raw.tasklistScope ? 1 : fetchedAt,
    statusScope,
    profileScope: raw.tasklistScope ? 'all' : profileScope,
    includeTasklistTasks: !raw.tasklistScope && raw.includeTasklistTasks === true,
    projectCoverage: projectCoverage(raw),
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
    includeTasklistTasks: snapshot?.includeTasklistTasks,
    tasklistScope: snapshot?.tasklistScope,
    projectCoverage: snapshot?.projectCoverage,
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
  fs.writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    throw error;
  }
  return clean;
}

async function mutateCache(opts, update) {
  const file = getFeishuCachePath(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  const deadline = Date.now() + 1200;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmdirSync(lock); continue; }
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (Date.now() >= deadline) throw failure('CLI_FAILED', '飞书任务缓存暂时不能更新。');
    await sleep(20);
  }
  try { return update(readFeishuCache(opts)); }
  finally { fs.rmdirSync(lock); }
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

  const tasklistSections = sectionRefs(item.tasklists);
  const tasklistGuids = tasklistSections.map(s => s.tasklistGuid);
  const tasklistGuid = tasklistGuids[0] || null;

  const description = unescapeLiteralNewlines(redactSecrets(item.description));
  const task = {
    key: `${profile.id}:${guid}`,
    guid,
    profile: profile.id,
    profileLabel: profile.label,
    title: redactSecrets(item.summary),
    description,
    latestDecision: parseDecisionFromDescription(description),
    url: safeFeishuUrl(item.url),
    completed,
    status: completed ? 'done' : 'todo',
    due,
    allDay,
    parentTaskGuid: item.parent_task_guid?.trim() || null,
    parentTitle: '',
    subtaskCount: item.subtask_count ?? null,
    hasReminder: Array.isArray(item.reminders) && item.reminders.length > 0,
    reminderMinutes: Number.isInteger(item.reminders?.[0]?.relative_fire_minute) ? item.reminders[0].relative_fire_minute : null,
    tasklistGuids,
    tasklistSections,
    tasklistGuid,
    myTask: item.myTask !== false,
    createdAt: millisToIso(item.created_at),
    updatedAt: millisToIso(item.updated_at),
    contextOnly,
  };
  return taskForTasklist(task, tasklistNames.get(tasklistGuid));
}

function requireProfile(profile) {
  if (!validIdentifier(profile) || profile === 'all') throw failure('INVALID_ACCOUNT');
}

function requireGuid(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value)) {
    throw failure('invalid', '必须提供有效的飞书 GUID。');
  }
  return value;
}

async function taskCommand(profile, command, flags, options) {
  requireProfile(profile);
  const stdout = await execLark(['task', ...command, '--as', 'user', '--format', 'json', '--profile', profile, ...flags], options);
  return parseUserEnvelope(stdout).data;
}

async function pagedTaskRows(profile, command, params, { runFile, signal, deadline = Date.now() + MAX_DURATION_MS }) {
  const rows = [];
  const seen = new Set();
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal?.aborted) throw aborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { rows, truncated: true };
    const query = { page_size: 100, user_id_type: 'open_id', ...params };
    if (pageToken) query.page_token = pageToken;
    const data = await taskCommand(profile, command, ['--params', JSON.stringify(query)], {
      runFile, signal, timeout: Math.min(PAGE_TIMEOUT_MS, remaining),
    });
    if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean') throw failure('CLI_FORMAT');
    rows.push(...data.items);
    if (!data.has_more) return { rows, truncated: false };
    pageToken = data.page_token;
    if (typeof pageToken !== 'string' || !pageToken || seen.has(pageToken)) throw failure('CLI_FORMAT');
    seen.add(pageToken);
  }
  return { rows, truncated: true };
}

async function loadProfileTasklists(profile, options) {
  const { rows, truncated } = await pagedTaskRows(profile.id, ['tasklists', 'list'], {}, options);
  const lists = rows.map(row => sanitizeTasklist({ ...row, profile: profile.id, profileLabel: profile.label })).filter(Boolean);
  return { lists: [...new Map(lists.map(t => [t.guid, t])).values()], truncated };
}

async function readSections(profile, tasklistGuid, options) {
  requireGuid(tasklistGuid);
  const { rows, truncated } = await pagedTaskRows(profile, ['sections', 'list'], {
    resource_type: 'tasklist', resource_id: tasklistGuid,
  }, options);
  const sections = rows.map(sanitizeSection);
  if (sections.includes(null)) throw failure('CLI_FORMAT');
  return { sections: [...new Map(sections.map(s => [s.guid, s])).values()], truncated };
}

export async function listTasklistSections({ profile, tasklistGuid, ...options } = {}) {
  const { sections, truncated } = await readSections(profile, tasklistGuid, options);
  if (truncated) throw failure('CLI_TIMEOUT', '飞书分组分页未读完，请稍后重试。');
  return sections;
}

async function loadProfileTasks(profile, { status, includeTasklistTasks, tasklistGuid, ...options }) {
  const deadline = Date.now() + MAX_DURATION_MS;
  const io = { ...options, deadline };
  const params = status === 'all' ? {} : { completed: status === 'done' };
  const raw = new Map();
  const my = new Set();
  let truncated = false;
  let sectionsPartial = false;
  let tasklists = [];
  let personalError;
  try {
    const result = await pagedTaskRows(profile.id, ['tasks', 'list'], { ...params, type: 'my_tasks' }, io);
    truncated ||= result.truncated;
    for (const row of result.rows) {
      const probe = normalizeRawTask(row, profile);
      raw.set(probe.guid, row);
      my.add(probe.guid);
    }
  } catch (error) {
    if (!includeTasklistTasks || error?.code === 'ABORT_ERR') throw error;
    personalError = error;
  }
  if (tasklistGuid) {
    tasklists = [await getTasklist(profile.id, tasklistGuid, options)];
  } else {
    try {
      const result = await loadProfileTasklists(profile, io);
      tasklists = result.lists;
      truncated ||= result.truncated;
    } catch (error) {
      if (error?.code === 'ABORT_ERR') throw error;
      sectionsPartial = true;
    }
  }

  const seenInList = new Set();
  const mergeListRows = (rows, listGuid, sectionGuid) => {
    for (const row of rows) {
      const previous = raw.get(row?.guid);
      const memberships = sectionRefs([...(previous?.tasklists || []), { tasklistGuid: listGuid, sectionGuid }]);
      const merged = { ...row, ...previous, tasklists: memberships, myTask: my.has(row?.guid),
        completed_at: row?.completed_at ?? previous?.completed_at ?? '0' };
      const task = normalizeRawTask(merged, profile);
      raw.set(task.guid, merged);
      seenInList.add(task.guid);
    }
  };
  let listReads = 0;
  // Sequential within each profile: the existing profile worker limit also bounds section calls.
  for (const list of tasklists) {
    try {
      const result = await readSections(profile.id, list.guid, io);
      list.sections = result.sections;
      sectionsPartial ||= result.truncated;
    } catch (error) {
      if (error?.code === 'ABORT_ERR') throw error;
      sectionsPartial = true;
    }
    if (!includeTasklistTasks) continue;
    try {
      const result = await pagedTaskRows(profile.id, ['tasklists', 'tasks'], { ...params, tasklist_guid: list.guid }, io);
      mergeListRows(result.rows, list.guid, null);
      truncated ||= result.truncated;
      listReads += 1;
    } catch (error) {
      if (tasklistGuid || error?.code === 'ABORT_ERR') throw error;
      truncated = true;
    }
    // The native tasklist tasks schema does not return section membership.
    for (const section of list.sections) {
      try {
        const result = await pagedTaskRows(profile.id, ['sections', 'tasks'], { ...params, section_guid: section.guid }, io);
        mergeListRows(result.rows, list.guid, section.guid);
        sectionsPartial ||= result.truncated;
      } catch (error) {
        if (error?.code === 'ABORT_ERR') throw error;
        sectionsPartial = true;
      }
    }
  }
  if (personalError && !listReads) throw personalError;
  truncated ||= Boolean(personalError && !tasklistGuid);
  const tasklistNames = new Map(tasklists.map(t => [t.guid, t]));
  const tasks = [...raw.values()]
    .filter(row => !tasklistGuid || seenInList.has(row.guid))
    .map(row => normalizeRawTask(row, profile, tasklistNames))
    .filter(task => status === 'all' || task.completed === (status === 'done'));
  return { tasks, tasklists, tasklistNames, truncated, sectionsPartial };
}

async function fetchSingleTask(guid, profile, tasklistNames, { runFile, signal, timeoutMs = GET_TASK_TIMEOUT_MS, contextOnly = true }) {
  if (!validIdentifier(guid)) throw failure('CLI_FORMAT');
  const params = { task_guid: guid, user_id_type: 'open_id' };
  const args = ['task', 'tasks', 'get', '--as', 'user', '--format', 'json', '--profile', profile.id, '--params', JSON.stringify(params)];
  const stdout = await execLark(args, { runFile, signal, timeout: Math.max(1, Math.min(GET_TASK_TIMEOUT_MS, timeoutMs)), maxBuffer: 1024 * 1024 });
  const envelope = parseUserEnvelope(stdout);
  if (envelope.data?.task?.guid !== guid) throw failure('CLI_FORMAT');
  return normalizeRawTask(envelope.data.task, profile, tasklistNames, { contextOnly });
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
      reminderMinutes: null, latestDecision: null,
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

function filterView(snapshot, { status, profile, includeTasklistTasks, tasklistGuid }) {
  const tasks = snapshot.tasks.filter(t => {
    if (profile !== 'all' && t.profile !== profile) return false;
    if (!includeTasklistTasks && t.myTask === false) return false;
    if (tasklistGuid && !t.tasklistGuids.includes(tasklistGuid)) return false;
    if (status === 'todo' && t.completed) return false;
    if (status === 'done' && !t.completed) return false;
    return true;
  });
  const context = snapshot.contextTasks.filter(t => profile === 'all' || t.profile === profile);
  const contextTasks = reachableContext(tasks, context);
  return {
    fetchedAt: snapshot.fetchedAt,
    accounts: snapshot.accounts,
    tasklists: tasklistGuid ? snapshot.tasklists.filter(list => list.profile === profile && list.guid === tasklistGuid) : snapshot.tasklists,
    tasks: tasklistGuid ? tasks.map(task => taskForTasklist(task, snapshot.tasklists.find(list => list.profile === profile && list.guid === tasklistGuid))) : tasks,
    contextTasks,
  };
}

function reachableContext(tasks, context) {
  const byKey = new Map(context.map(row => [row.key, row]));
  const seen = new Set();
  const queue = [...tasks];
  for (const row of queue) {
    if (!row.parentTaskGuid) continue;
    const key = `${row.profile}:${row.parentTaskGuid}`;
    const parent = byKey.get(key);
    if (!parent || seen.has(key)) continue;
    seen.add(key);
    queue.push(parent);
  }
  return context.filter(row => seen.has(row.key));
}

function isFresh(fetchedAt, ttlMs) {
  const age = Date.now() - fetchedAt;
  return Number.isFinite(age) && age < ttlMs && age >= -60_000;
}

function cacheCovers(cache, { status, profile, ttlMs, includeTasklistTasks }) {
  if (!cache || !isFresh(cache.fetchedAt, ttlMs)) return false;
  if (includeTasklistTasks && !cache.includeTasklistTasks) return false;
  const statusOk = cache.statusScope === 'all' || cache.statusScope === status;
  if (!statusOk) return false;
  const profileOk = cache.profileScope === 'all' || cache.profileScope === profile;
  if (!profileOk) return false;
  if (profile !== 'all' && cache.accounts.length > 0 && !cache.accounts.some(a => a.id === profile)) {
    return false;
  }
  return true;
}

function replaceRows(previous, fresh, key) {
  const rows = new Map(previous.map(row => [key(row), row]));
  for (const row of fresh) rows.set(key(row), row);
  return [...rows.values()];
}

const listKey = row => JSON.stringify([row.profile, row.guid]);

function mergeProject(existing, fresh, { status, profile, tasklistGuid }) {
  const account = fresh.accounts.find(a => a.id === profile);
  if (!account?.ok) return null;
  const authoritative = !account.truncated;
  const base = existing || { fetchedAt: 1, accounts: [], tasks: [], tasklists: [], contextTasks: [], projectCoverage: [] };
  const tasklists = replaceRows(base.tasklists, fresh.tasklists, listKey);
  const lists = new Map(tasklists.filter(list => list.profile === profile).map(list => [list.guid, list]));
  const updated = new Map(fresh.tasks.map(task => [task.key, task]));
  const refs = task => task.tasklistGuids.map(guid => task.tasklistSections?.find(ref => ref.tasklistGuid === guid)
    || { tasklistGuid: guid, sectionGuid: task.tasklistGuid === guid ? task.sectionGuid : null });
  const withRefs = (task, memberships) => {
    const tasklistGuids = memberships.map(ref => ref.tasklistGuid);
    const tasklistGuid = tasklistGuids.includes(task.tasklistGuid) ? task.tasklistGuid : tasklistGuids[0] || null;
    return taskForTasklist({ ...task, tasklistGuids, tasklistSections: memberships,
      ...(tasklistGuid !== task.tasklistGuid ? { tasklistGuid, sectionGuid: null, tasklistName: '', kanbanStatus: 'todo' } : {}) },
    lists.get(tasklistGuid));
  };
  const tasks = base.tasks.flatMap(old => {
    if (old.profile !== profile) return [old];
    const remaining = refs(old).filter(ref => ref.tasklistGuid !== tasklistGuid);
    const recent = updated.get(old.key);
    if (recent) {
      updated.delete(old.key);
      return [withRefs({ ...old, ...recent, myTask: recent.myTask || old.myTask,
        description: recent.myTask ? recent.description : old.description,
        parentTaskGuid: recent.myTask ? recent.parentTaskGuid : old.parentTaskGuid,
        parentTitle: recent.parentTitle || old.parentTitle,
      }, sectionRefs([...refs(recent).filter(ref => ref.tasklistGuid !== tasklistGuid), ...remaining,
        ...refs(recent).filter(ref => ref.tasklistGuid === tasklistGuid)]))];
    }
    if (!old.tasklistGuids.includes(tasklistGuid) || !authoritative || (status !== 'all' && old.completed !== (status === 'done'))) return [old];
    return old.myTask || remaining.length ? [withRefs(old, remaining)] : [];
  });
  tasks.push(...updated.values());
  const coverage = { profile, guid: tasklistGuid, status, fetchedAt: fresh.fetchedAt, account };
  return { ...base, tasks, tasklists,
    contextTasks: replaceRows(base.contextTasks, fresh.contextTasks, row => row.key),
    accounts: replaceRows(fresh.accounts, base.accounts, a => a.id),
    projectCoverage: [...base.projectCoverage.filter(row => listKey(row) !== listKey(coverage)),
      { ...coverage, fetchedAt: authoritative ? coverage.fetchedAt : 1 }],
  };
}

function appendProjectCache(existing, broad, { profile, status, includeTasklistTasks }) {
  const coverage = existing?.projectCoverage || [];
  if (!coverage.length) return broad;
  const projectLists = new Set(coverage.map(listKey));
  const projectTasks = existing.tasks.filter(task => task.tasklistGuids.some(guid => projectLists.has(listKey({ profile: task.profile, guid }))));
  // An authoritative my_tasks read can clear that flag, not the project's membership.
  const extras = projectTasks.map(task => !includeTasklistTasks && status === 'all' && (profile === 'all' || task.profile === profile)
    ? { ...task, myTask: false } : task);
  const extraByKey = new Map(extras.map(task => [task.key, task]));
  const tasks = broad.tasks.map(task => {
    const previous = extraByKey.get(task.key);
    if (!previous) return task;
    const tasklistSections = sectionRefs([...previous.tasklistSections.filter(ref => projectLists.has(listKey({ profile: task.profile, guid: ref.tasklistGuid }))),
      ...task.tasklistSections]);
    return { ...task, tasklistSections, tasklistGuids: [...new Set([...task.tasklistGuids, ...tasklistSections.map(ref => ref.tasklistGuid)])] };
  });
  return { ...broad, projectCoverage: coverage,
    tasks: replaceRows(extras, tasks, row => row.key),
    tasklists: replaceRows(existing.tasklists.filter(list => projectLists.has(listKey(list))), broad.tasklists, listKey),
    contextTasks: replaceRows(reachableContext(projectTasks, existing.contextTasks), broad.contextTasks, row => row.key),
  };
}

function mergeSnapshots(existing, fresh, { status, profile, includeTasklistTasks }) {
  if (existing?.includeTasklistTasks !== includeTasklistTasks) {
    return { ...fresh, statusScope: status, profileScope: profile };
  }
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
      fetchedAt: existing.profileScope === 'all' ? existing.fetchedAt : fresh.fetchedAt,
      includeTasklistTasks,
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
  { status = 'all', profile = 'all', tasklistGuid, includeTasklistTasks = Boolean(tasklistGuid), force = false, ttlMs = FEISHU_CACHE_TTL_MS, runFile = execFile, signal } = {},
  opts = {},
) {
  if (!['todo', 'done', 'all'].includes(status)) throw failure('INVALID_STATUS');
  if (profile !== 'all' && !validIdentifier(profile)) throw failure('INVALID_ACCOUNT');
  if (signal?.aborted) throw aborted();

  if (tasklistGuid != null) { requireProfile(profile); requireGuid(tasklistGuid); }
  if (tasklistGuid) includeTasklistTasks = true;
  const view = { status, profile, includeTasklistTasks, tasklistGuid, ttlMs };
  const started = Date.now();
  const existingCache = readFeishuCache(opts);
  if (!force && tasklistGuid) {
    const coverage = existingCache?.projectCoverage.find(row => row.profile === profile && row.guid === tasklistGuid
      && (row.status === 'all' || row.status === status) && isFresh(row.fetchedAt, ttlMs));
    if (coverage) {
      const accounts = replaceRows(existingCache.accounts, [coverage.account], a => a.id);
      return { ...filterView({ ...existingCache, accounts, fetchedAt: coverage.fetchedAt }, view), fromCache: true };
    }
  } else if (!force && cacheCovers(existingCache, view)) {
    return { ...filterView(existingCache, view), fromCache: true };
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
        const { tasks, tasklists, tasklistNames, truncated, sectionsPartial } = await loadProfileTasks(prof, {
          status, runFile, signal, tasklistGuid, includeTasklistTasks,
        });
        const { contextTasks, contextPartial } = await resolveProfileAncestors(tasks, prof, tasklistNames, { runFile, signal });
        outcomes.set(prof.id, { ok: true, tasks, contextTasks, tasklists, truncated, contextPartial, sectionsPartial });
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
      sectionsPartial: out.sectionsPartial,
    };
  });

  const fetchedAt = Date.now();
  const fresh = {
    fetchedAt,
    includeTasklistTasks,
    accounts,
    tasklists: allTasklists,
    tasks: allTasks,
    contextTasks: allContextTasks,
  };

  const toPersist = await mutateCache(opts, current => {
    const old = new Map(current?.tasks.map(task => [task.key, task]) || []);
    fresh.tasks = fresh.tasks.map(task => {
      const previous = old.get(task.key);
      // A refresh that overlapped an acknowledged mutation must not replay stale Feishu rows.
      return previous && previous.localMutationAt >= started ? previous
        : { ...task, recentComments: previous?.recentComments || [] };
    });
    const keys = new Set(fresh.tasks.map(task => task.key));
    for (const previous of old.values()) {
      if (previous.localMutationAt < started || keys.has(previous.key) || !outcomes.get(previous.profile)?.ok) continue;
      if (tasklistGuid && !previous.tasklistGuids.includes(tasklistGuid)) continue;
      if (!includeTasklistTasks && !previous.myTask) continue;
      fresh.tasks.push(previous);
    }
    fresh.tasks = fresh.tasks.filter(task => status === 'all' || task.completed === (status === 'done'));
    for (const account of fresh.accounts) {
      if (!account.ok || account.unselected) continue;
      const tasks = fresh.tasks.filter(task => task.profile === account.id);
      account.count = tasks.length;
      account.doneCount = tasks.filter(task => task.completed).length;
      account.todoCount = tasks.length - account.doneCount;
    }
    if (tasklistGuid) {
      const next = mergeProject(current, fresh, view);
      if (next) writeFeishuCache(next, opts);
      return next && !fresh.accounts.find(a => a.id === profile)?.truncated
        ? { ...next, accounts: fresh.accounts, fetchedAt: fresh.fetchedAt } : null;
    }
    const broad = mergeSnapshots(current, fresh, view);
    if (broad) writeFeishuCache(appendProjectCache(current, broad, view), opts);
    return broad;
  });

  return {
    ...filterView(toPersist || fresh, view),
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

function unescapeLiteralNewlines(text) {
  if (text.includes('\n') || !text.includes('\\n')) return text;
  // Preserve drive paths, including nested folders such as C:\work\new.
  return text.replace(/(?:\b|(?<=\\n))[A-Za-z]:\\[^\s，。；]*|\\n/g, part => part === '\\n' ? '\n' : part);
}

const decisionHeading = '【最新结论】';
// A plain-text paragraph can follow the three fields without a blank separator.
const decisionSection = /^(?:【最新结论】|## 最新结论（3 行）)[ \t]*\r?$(?:\r?\n(?!## |【|[ \t]*\r?$).*){0,3}/m;

export function formatDecisionBlock(decision) {
  const field = key => {
    const value = decision?.[key];
    return checkedText(typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value, key, 500);
  };
  return [decisionHeading, '定了什么：' + field('decided'), '为什么：' + field('why'),
    '下一步：' + field('nextAction')].join('\n');
}

export function upsertDecisionInDescription(description = '', decision) {
  const block = formatDecisionBlock(decision);
  const original = unescapeLiteralNewlines(redactSecrets(description));
  const match = decisionSection.exec(original);
  const rest = (match ? original.slice(match.index + match[0].length) : original).trimStart();
  const result = (match ? original.slice(0, match.index) : '') + block + (rest ? '\n\n' + rest : '');
  return checkedText(result, '飞书任务描述', 10000);
}

export function parseDecisionFromDescription(description) {
  const section = decisionSection.exec(description)?.[0];
  if (!section) return null;
  const values = section.split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean);
  const fields = ['定了什么', '为什么', '下一步'].map((label, i) => {
    const match = values[i]?.replace(/^-\s*/, '').match(/^([^:：]+)[:：](.*)$/);
    return match?.[1].trim().replace(/^下一步唯一动作$/, '下一步') === label ? redactSecrets(match[2].trim()) : '';
  });
  const [decided, why, nextAction] = fields;
  return fields.every(value => value && value.length <= 500) ? { decided, why, nextAction } : null;
}

export function taskSchedule({ due, dueTimestamp, reminderMinutes }, creating = false) {
  if (due !== undefined && dueTimestamp !== undefined) throw failure('invalid', 'due 与 dueTimestamp 只能提供一个。');
  let ms = due === undefined ? dueTimestamp : due;
  if (typeof due === 'string' && !/^\d+$/.test(due)) {
    const date = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(due);
    ms = Date.parse(due);
    if (!date || !Number.isFinite(ms) || new Date(date[1]).toISOString().slice(0, 10) !== date[1]) {
      throw failure('invalid', 'due 必须是带时区的有效 ISO 8601 时间或 Unix 毫秒时间戳。');
    }
  }
  if (ms !== undefined && !(due === null && !creating)) {
    if (!/^\d+$/.test(String(ms)) || millis(ms) === null) throw failure('invalid', '无效的截止时间（Unix 毫秒）。');
    ms = Number(ms);
  }
  let minutes = reminderMinutes === false ? null : reminderMinutes;
  if (minutes === undefined && ms !== undefined) minutes = ms === null ? null : 0;
  if (minutes != null && (!Number.isInteger(minutes) || minutes < 0 || minutes > 43200)) {
    throw failure('invalid', 'reminderMinutes 必须是 0–43200 的整数或 null/false。');
  }
  if (minutes != null && (ms === null || (creating && ms === undefined))) throw failure('invalid', '设置提醒必须有截止时间。');
  return { due: ms, reminderMinutes: minutes };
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

// ---------------------------------------------------------------- explicit-profile operations

function profileInfo(profile, opts) {
  const { label = profile } = readFeishuCache(opts)?.accounts.find(a => a.id === profile) || {};
  return { id: profile, label };
}

function writeOptions(options) {
  return { ...options, timeout: WRITE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 };
}

function checkedText(value, label, max, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || value.includes('\0')) {
    throw failure('invalid', `${label}格式无效（最多 ${max} 字符）。`);
  }
  return redactSecrets(value);
}

const userIds = new Map();

export async function getProfileUserOpenId(profileOrOptions, options = {}) {
  const { profile, runFile = execFile, signal } = typeof profileOrOptions === 'string'
    ? { ...options, profile: profileOrOptions } : profileOrOptions || {};
  requireProfile(profile);
  if (signal?.aborted) throw aborted();
  const key = runFile === execFile ? profile : null;
  const cached = userIds.get(key);
  if (cached && Date.now() - cached.at < FEISHU_CACHE_TTL_MS) return cached.id;
  // auth status is local CLI metadata, not a Task API envelope. Never select the bot identity.
  const stdout = await execLark(['auth', 'status', '--json', '--profile', profile], { runFile, signal, maxBuffer: 1024 * 1024 });
  const status = parseJson(stdout);
  if (status?.ok === false) throw cliFailure(null, stdout);
  if (!status?.identities || Array.isArray(status.identities)) throw failure('CLI_FORMAT');
  const user = status.identities.user;
  if (!/^ou_[A-Za-z0-9_-]{1,196}$/.test(user?.openId || '') || user?.status === 'not_logged_in' || user?.tokenStatus === 'expired') {
    throw failure('CLI_AUTH');
  }
  if (key) {
    if (userIds.size >= MAX_PROFILES) userIds.delete(userIds.keys().next().value);
    userIds.set(key, { id: user.openId, at: Date.now() });
  }
  return user.openId;
}

function setCachedTasklist(list, opts, merge = (_, next) => next) {
  return mutateCache(opts, current => {
    const cache = current || { fetchedAt: 1, profileScope: list.profile, accounts: [], tasks: [], contextTasks: [], tasklists: [] };
    const others = cache.tasklists.filter(t => t.profile !== list.profile || t.guid !== list.guid);
    const previous = cache.tasklists.find(t => t.profile === list.profile && t.guid === list.guid);
    const next = merge(previous, list);
    cache.tasklists = [...others, next];
    cache.tasks = cache.tasks.map(t => t.profile === list.profile && t.tasklistGuid === list.guid ? taskForTasklist(t, next) : t);
    const account = cache.accounts.find(a => a.id === list.profile);
    if (account) account.tasklistCount = cache.tasklists.filter(t => t.profile === list.profile).length;
    writeFeishuCache(cache, opts);
  });
}

async function getTasklist(profile, tasklistGuid, options) {
  const data = await taskCommand(profile, ['tasklists', 'get'], ['--params', JSON.stringify({ tasklist_guid: requireGuid(tasklistGuid) })], options);
  if (data?.tasklist?.guid !== tasklistGuid) throw failure('CLI_FORMAT');
  return sanitizeTasklist({ ...data.tasklist, profile });
}

export async function createFeishuTasklist({ profile, name, ...options } = {}, opts = {}) {
  const cleanName = checkedText(name, '任务清单名称', 100).trim();
  const data = await taskCommand(profile, ['+tasklist-create'], ['--name', cleanName], writeOptions(options));
  const raw = data?.tasklist ?? data;
  const list = sanitizeTasklist({ ...raw, guid: raw?.guid ?? data?.tasklist_guid, name: raw?.name || cleanName, profile, profileLabel: profileInfo(profile, opts).label });
  if (!list) throw failure('CLI_FORMAT');
  await setCachedTasklist(list, opts);
  return list;
}

export async function createFeishuSection({ profile, tasklistGuid, name, ...options } = {}, opts = {}) {
  const cleanName = checkedText(name, '任务分组名称', 100).trim();
  const payload = { resource_type: 'tasklist', resource_id: requireGuid(tasklistGuid), name: cleanName };
  const data = await taskCommand(profile, ['sections', 'create'], ['--data', JSON.stringify(payload)], writeOptions(options));
  const section = sanitizeSection({ ...data?.section, name: data?.section?.name || cleanName });
  if (!section) throw failure('CLI_FORMAT');
  await setCachedTasklist({ guid: tasklistGuid, profile, sections: [] }, opts, (previous, next) => ({
    ...(previous || next), sections: [...(previous?.sections || []).filter(s => s.guid !== section.guid), section],
  }));
  return section;
}

const projectWrites = new Map();

export async function ensureProjectTasklist({ workspaceKey, profile, tasklistGuid, tasklistName, projectName, ensureSections = true, bindWorkspace = true, ...options } = {}, opts = {}) {
  requireProfile(profile);
  const ws = normalizeWorkspaceKey(workspaceKey);
  if (bindWorkspace && ws === GLOBAL_WORKSPACE) throw failure('invalid', '必须选择具体工作区。');
  const name = tasklistName ?? projectName ?? workspaceDisplayName(ws);
  const key = JSON.stringify([getFeishuCachePath(opts), profile]);
  const previous = projectWrites.get(key);
  const work = (async () => {
    await previous?.catch(() => {});
    if (options.signal?.aborted) throw aborted();
    const stored = bindWorkspace && readBindings(opts).workspaces[ws];
    const guid = tasklistGuid || (stored?.profile === profile && !tasklistName && !projectName ? stored.tasklistGuid : null);
    let list;
    if (guid) {
      list = await getTasklist(profile, guid, options);
    } else {
      const cleanName = checkedText(name, '任务清单名称', 100).trim();
      const { lists, truncated } = await loadProfileTasklists(profileInfo(profile, opts), options);
      list = lists.find(t => t.name.toLowerCase() === cleanName.toLowerCase());
      if (!list && truncated) throw failure('CLI_TIMEOUT', '飞书清单分页未读完，未创建新的清单。');
      list ||= await createFeishuTasklist({ profile, name: cleanName, ...options }, opts);
    }
    let sections;
    try {
      sections = await listTasklistSections({ profile, tasklistGuid: list.guid, ...options });
    } catch (error) {
      if (ensureSections || error?.code !== 'CLI_AUTH') throw error;
      sections = [];
    }
    await setCachedTasklist({ ...list, sections }, opts);
    const mapping = { profile, tasklistGuid: list.guid, tasklistName: list.name, sections: {} };
    const todo = sections.find(s => s.name === SECTION_LABELS.todo) || sections.find(s => s.isDefault) || sections.find(s => s.role === 'todo');
    if (todo) mapping.sections.todo = todo.guid;
    for (const role of SECTION_ROLES) {
      if (mapping.sections[role]) continue;
      let section = sections.find(s => s.role === role);
      if (!section && ensureSections && role !== 'todo') {
        section = await createFeishuSection({ profile, tasklistGuid: list.guid, name: SECTION_LABELS[role], ...options }, opts);
      }
      if (section) mapping.sections[role] = section.guid;
    }
    if (bindWorkspace) await saveWorkspaceBinding(ws, mapping, opts);
    return mapping;
  })();
  projectWrites.set(key, work);
  try { return await work; }
  finally { if (projectWrites.get(key) === work) projectWrites.delete(key); }
}

function cachedLists(cache, profile) {
  return new Map((cache?.tasklists || []).filter(list => list.profile === profile).map(list => [list.guid, list]));
}

function cachedTask(cache, profile, guid) {
  return cache?.tasks.find(task => task.profile === profile && task.guid === guid);
}

function changeCachedTask(profile, guid, change, opts, { insert = false, mutation = true } = {}) {
  return mutateCache(opts, current => {
    const cache = current || (insert && { fetchedAt: 1, profileScope: profile, accounts: [], tasks: [], contextTasks: [], tasklists: [] });
    if (!cache) return null;
    const previous = cachedTask(cache, profile, guid);
    if (!previous && !insert) return null;
    const next = change(previous);
    if (!next) return null;
    const task = sanitizeCachedTask({ ...next, localMutationAt: mutation ? Date.now() : previous?.localMutationAt });
    if (!task) return null;
    cache.tasks = cache.tasks.filter(t => t.key !== task.key);
    cache.tasks.push(task);
    const account = cache.accounts.find(a => a.id === profile);
    if (account) {
      const all = cache.tasks.filter(t => t.profile === profile && (cache.statusScope === 'all' || (cache.statusScope === 'done') === t.completed));
      account.count = all.length;
      account.doneCount = all.filter(t => t.completed).length;
      account.todoCount = account.count - account.doneCount;
    }
    writeFeishuCache(cache, opts);
    return task;
  });
}

export async function getFeishuTask({ profile, guid, tasklistGuid, ...options } = {}, opts = {}) {
  requireProfile(profile);
  requireGuid(guid);
  if (tasklistGuid != null) requireGuid(tasklistGuid);
  const started = Date.now();
  const cache = readFeishuCache(opts);
  const lists = cachedLists(cache, profile);
  let task = await fetchSingleTask(guid, profileInfo(profile, opts), lists, { ...options, contextOnly: false });
  const target = tasklistGuid && task.tasklistGuids.includes(tasklistGuid) ? tasklistGuid : task.tasklistGuid;
  let list = target ? lists.get(target) || { guid: target } : undefined;
  if (target && !list?.sections?.length) {
    try {
      const sections = await listTasklistSections({ profile, tasklistGuid: target, ...options });
      list = { ...list, guid: target, sections };
    } catch (error) {
      if (error?.code === 'ABORT_ERR') throw error;
    }
  }
  if (list && !lists.get(target)?.sections.length && list.sections?.length) await setCachedTasklist(list, opts);
  const current = cachedTask(readFeishuCache(opts), profile, guid);
  task = current?.localMutationAt >= started ? current : { ...task, recentComments: current?.recentComments || [] };
  if (current) return taskForTasklist(task, list);
  // Seed an expired cache for detail-first mutations without claiming full workspace coverage.
  if (!cache || cache.fetchedAt === 1) {
    await changeCachedTask(profile, guid, previous => previous || task, opts, { insert: true, mutation: false });
  }
  return taskForTasklist(task, list);
}

export async function createFeishuTask({ profile, summary, description, tasklistGuid, sectionGuid, kanbanStatus,
  due, dueTimestamp, reminderMinutes, assignee, assigneeOpenId, idempotencyKey = randomUUID(), ...options } = {}, opts = {}) {
  requireProfile(profile);
  const cleanSummary = checkedText(summary, '飞书任务标题', 3000).trim().replace(/\s+/g, ' ');
  const cleanDescription = description == null ? '' : unescapeLiteralNewlines(checkedText(description, '飞书任务描述', 10000, { allowEmpty: true }));
  if (tasklistGuid != null) requireGuid(tasklistGuid);
  if (sectionGuid != null) {
    requireGuid(sectionGuid);
    requireGuid(tasklistGuid);
  }
  if (kanbanStatus != null && (!SECTION_ROLES.includes(kanbanStatus) || (kanbanStatus !== 'todo' && !sectionGuid))) {
    throw failure('INVALID_STATUS');
  }
  if (!validIdentifier(idempotencyKey)) throw failure('invalid', '无效的飞书幂等键。');
  const schedule = taskSchedule({ due, dueTimestamp, reminderMinutes }, true);
  const requestedAssignee = assigneeOpenId ?? assignee;
  const openId = requestedAssignee ?? await getProfileUserOpenId(profile, options);
  if (typeof openId !== 'string' || !/^ou_[A-Za-z0-9_-]{1,196}$/.test(openId)) throw failure('invalid', '负责人必须为飞书用户 open_id。');
  let data;
  if (schedule.due !== undefined) {
    // +create interprets numeric milliseconds as seconds and truncates fractional ISO seconds.
    const body = { summary: cleanSummary, client_token: idempotencyKey,
      members: [{ id: openId, role: 'assignee', type: 'user' }],
      due: { timestamp: String(schedule.due), is_all_day: false } };
    if (cleanDescription.trim()) body.description = cleanDescription;
    if (tasklistGuid) body.tasklists = [{ tasklist_guid: tasklistGuid }];
    if (schedule.reminderMinutes !== null) body.reminders = [{ relative_fire_minute: schedule.reminderMinutes }];
    data = await taskCommand(profile, ['tasks', 'create'], ['--params', '{"user_id_type":"open_id"}', '--data', JSON.stringify(body)], writeOptions(options));
  } else {
    const flags = ['--summary', cleanSummary, '--assignee', openId, '--idempotency-key', idempotencyKey];
    if (cleanDescription.trim()) flags.push('--description', cleanDescription);
    if (tasklistGuid) flags.push('--tasklist-id', tasklistGuid);
    data = await taskCommand(profile, ['+create'], flags, writeOptions(options));
  }
  const response = data?.task ?? data;
  if (!validIdentifier(response?.guid)) throw failure('CLI_FORMAT');
  const lists = cachedLists(readFeishuCache(opts), profile);
  const list = lists.get(tasklistGuid);
  const defaultSectionGuid = list?.sections.find(s => s.isDefault)?.guid;
  const task = normalizeRawTask({ summary: cleanSummary, description: cleanDescription, status: 'todo',
    due: schedule.due === undefined ? undefined : { timestamp: schedule.due },
    reminders: schedule.reminderMinutes == null ? [] : [{ relative_fire_minute: schedule.reminderMinutes }],
    tasklists: tasklistGuid ? [{ tasklistGuid, sectionGuid: defaultSectionGuid }] : [],
    ...response, myTask: requestedAssignee == null || userIds.get(profile)?.id === openId }, profileInfo(profile, opts), lists);
  const cached = await changeCachedTask(profile, task.guid, previous => ({ ...task, recentComments: previous?.recentComments }), opts, { insert: true });
  if (sectionGuid && task.tasklistSections.find(s => s.tasklistGuid === tasklistGuid)?.sectionGuid !== sectionGuid) {
    try {
      const moved = await moveFeishuTaskSection({ profile, guid: task.guid, tasklistGuid, sectionGuid, kanbanStatus, ...options }, opts);
      return { ...(cached || task), ...moved, tasklistName: list?.name || task.tasklistName };
    } catch (error) {
      const partial = failure(safeFeishuErrorCode(error), '飞书任务已创建，但移至目标分组失败。请核对后再重试。');
      partial.task = cached || task;
      throw partial;
    }
  }
  return cached || task;
}

export async function updateFeishuTask({ profile, guid, summary, description, due, dueTimestamp, reminderMinutes, currentTask, tasklistGuid, ...options } = {}, opts = {}) {
  requireProfile(profile);
  requireGuid(guid);
  if (tasklistGuid != null) requireGuid(tasklistGuid);
  const patch = {};
  if (summary !== undefined) patch.summary = checkedText(summary, '飞书任务标题', 3000).trim().replace(/\s+/g, ' ');
  if (description !== undefined) patch.description = unescapeLiteralNewlines(checkedText(description, '飞书任务描述', 10000, { allowEmpty: true }));
  const schedule = taskSchedule({ due, dueTimestamp, reminderMinutes });
  if (schedule.due !== undefined) patch.due = schedule.due === null ? null : { timestamp: String(schedule.due), is_all_day: false };
  const fields = Object.keys(patch);
  if (!fields.length && schedule.reminderMinutes === undefined) throw failure('invalid', '至少提供一个飞书任务更新字段。');
  let task = currentTask?.profile === profile && currentTask.guid === guid ? currentTask : null;
  if (!fields.length || (schedule.reminderMinutes != null && schedule.due === undefined)) {
    task ??= await getFeishuTask({ profile, guid, tasklistGuid, ...options }, opts);
    if (schedule.reminderMinutes != null && task.due == null) throw failure('invalid', '设置提醒必须有截止时间。');
  }
  const lists = cachedLists(readFeishuCache(opts), profile);
  if (fields.length) {
    const data = await taskCommand(profile, ['tasks', 'patch'], ['--params', JSON.stringify({ task_guid: guid }),
      '--data', JSON.stringify({ task: patch, update_fields: fields })], writeOptions(options));
    if (data?.task?.guid !== guid) throw failure('CLI_FORMAT');
    task = normalizeRawTask({ ...data.task, ...patch }, profileInfo(profile, opts), lists);
  }
  let reminderError;
  const minutes = schedule.reminderMinutes;
  if (minutes !== undefined) {
    try {
      const flags = minutes === null ? ['--remove'] : ['--set', minutes + 'm'];
      await taskCommand(profile, ['+reminder'], ['--task-id', guid, ...flags], writeOptions(options));
      task = { ...task, hasReminder: minutes !== null, reminderMinutes: minutes };
    } catch (error) {
      if (!fields.length) throw error;
      reminderError = failure('reminder_unconfirmed', '任务 ' + guid + ' 已更新，但提醒未确认，请核对后重试。');
    }
  }
  const updated = await changeCachedTask(profile, guid, prior => ({ ...task, myTask: prior?.myTask ?? task.myTask,
    recentComments: prior?.recentComments }), opts, { insert: true }) || task;
  await updateTaskSessions(profile, guid, { title: updated.title }, opts);
  if (reminderError) throw reminderError;
  return taskForTasklist(updated, tasklistGuid && updated.tasklistGuids.includes(tasklistGuid) ? lists.get(tasklistGuid) || { guid: tasklistGuid } : lists.get(updated.tasklistGuid));
}

export async function moveFeishuTaskSection({ profile, guid, tasklistGuid, sectionGuid, kanbanStatus, ...options } = {}, opts = {}) {
  requireProfile(profile);
  requireGuid(guid);
  requireGuid(tasklistGuid);
  requireGuid(sectionGuid);
  if (kanbanStatus != null && !SECTION_ROLES.includes(kanbanStatus)) throw failure('INVALID_STATUS');
  const data = await taskCommand(profile, ['+tasklist-task-add'], ['--tasklist-id', tasklistGuid, '--task-id', guid,
    '--section-guid', sectionGuid], writeOptions(options));
  if (data?.failed_count > 0 || data?.failed?.length > 0 || data?.failed_tasks?.length > 0
    || data?.success_count === 0 || data?.results?.some?.(result => result?.ok === false || result?.success === false)) {
    throw failure('CLI_FAILED', '飞书未确认移动任务。');
  }
  const list = cachedLists(readFeishuCache(opts), profile).get(tasklistGuid);
  const openStatus = list?.sections.find(s => s.guid === sectionGuid)?.role || kanbanStatus || 'todo';
  const membership = { tasklistGuid, sectionGuid };
  const changed = await changeCachedTask(profile, guid, previous => {
    const tasklistSections = sectionRefs([...previous.tasklistSections, membership]);
    const patched = { ...previous, tasklistSections,
      tasklistGuids: [...new Set([...previous.tasklistGuids, tasklistGuid])] };
    if (previous.tasklistGuid && previous.tasklistGuid !== tasklistGuid) return patched;
    return { ...patched, tasklistGuid, sectionGuid, tasklistName: list?.name || previous.tasklistName,
      kanbanStatus: previous.completed ? 'done' : openStatus };
  }, opts);
  const status = changed?.completed ? 'done' : openStatus;
  await updateTaskSessions(profile, guid, binding => binding.tasklistGuid === tasklistGuid ? { kanbanStatus: status } : {}, opts);
  return { profile, guid, tasklistGuid, sectionGuid, kanbanStatus: status,
    tasklistSections: changed?.tasklistSections || [membership], tasklistGuids: changed?.tasklistGuids || [tasklistGuid] };
}

export async function setFeishuTaskCompleted({ profile, guid, completed = true, tasklistGuid, ...options } = {}, opts = {}) {
  requireProfile(profile);
  requireGuid(guid);
  if (tasklistGuid != null) requireGuid(tasklistGuid);
  if (typeof completed !== 'boolean') throw failure('INVALID_STATUS');
  const status = completed ? 'done' : 'todo';
  const data = await taskCommand(profile, [completed ? '+complete' : '+reopen'], ['--task-id', guid], writeOptions(options));
  if (data?.status !== undefined && data.status !== status) throw failure('CLI_FORMAT');
  const lists = cachedLists(readFeishuCache(opts), profile);
  const changed = await changeCachedTask(profile, guid, previous => taskForTasklist({ ...previous, completed, status }, lists.get(previous.tasklistGuid)), opts);
  await updateTaskSessions(profile, guid, binding => ({ kanbanStatus: completed ? 'done' :
    (changed ? taskForTasklist(changed, lists.get(binding.tasklistGuid) || (binding.tasklistGuid ? { guid: binding.tasklistGuid } : undefined)).kanbanStatus : 'todo') }), opts);
  const kanbanStatus = changed ? taskForTasklist(changed, lists.get(tasklistGuid || changed.tasklistGuid) ||
    (tasklistGuid ? { guid: tasklistGuid } : undefined)).kanbanStatus : status;
  return { guid, profile, completed, status, kanbanStatus };
}

export async function commentFeishuTask({ profile, guid, content, ...options } = {}, opts = {}) {
  requireProfile(profile);
  requireGuid(guid);
  const cleanContent = checkedText(content, '飞书任务评论', 5000).trim();
  const data = await taskCommand(profile, ['+comment'], ['--task-id', guid, '--content', cleanContent], writeOptions(options));
  const rawId = data?.comment_id ?? data?.id ?? data?.comment?.id;
  const commentId = typeof rawId === 'number' || typeof rawId === 'string' ? String(rawId).trim() : '';
  await changeCachedTask(profile, guid, previous => ({ ...previous, recentComments: [...previous.recentComments,
    { id: commentId, content: cleanContent, createdAt: new Date().toISOString() }] }), opts);
  return { ok: true, guid, profile, ...(validIdentifier(commentId) ? { commentId } : {}) };
}
