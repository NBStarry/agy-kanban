/** Antigravity sidecar: Feishu tasks, local workspace/session bindings, and host navigation. */
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, basename, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GLOBAL_WORKSPACE, normalizeWorkspaceKey, resolveDataDir, workspaceDisplayName, PLUGIN_NAME } from '../../lib/paths.mjs';
import { findTaskSessions, readBindings, sessionBindings } from '../../lib/bindings.mjs';
import { readRecentActivity } from '../../lib/activity.mjs';
import { runKanban, KANBAN_STATUS_LABELS } from '../../lib/kanban.mjs';
import { formatDecisionBlock, readFeishuCache, safeFeishuErrorCode, safeFeishuUrl, taskForTasklist } from '../../lib/feishu.mjs';
import { createConversationTracker, runAgentapi, isConversationId } from './conversations.mjs';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY = 256 * 1024;
const STATIC = new Map([
  ...['/', '/board', '/index.html'].map((path) => [path, ['index.html', 'text/html; charset=utf-8']]),
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const CLI_ERRORS = {
  CLI_AUTH: '飞书账号授权失效或缺少任务权限，请检查 CLI 授权。',
  CLI_STORAGE: '飞书 CLI 无法读取本机凭证。',
  CLI_MISSING: '未找到 lark-cli。',
  CLI_TIMEOUT: '飞书操作超时，请先刷新确认结果，再决定是否重试。',
  CLI_FORMAT: '飞书 CLI 返回了无法识别的数据。',
  CLI_FAILED: '飞书任务操作失败，请检查账号权限或稍后重试。',
  INVALID_ACCOUNT: '所选飞书账号无效。',
  INVALID_STATUS: '无效的飞书任务状态。',
  NO_ACCOUNTS: '未检测到已配置的飞书账号。',
  ABORT_ERR: '飞书任务请求已取消。',
};

export class HttpError extends Error {
  constructor(status, message, errorCode) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

export function errorStatus(err) {
  if (err instanceof HttpError) return err.status;
  switch (err?.code) {
    case 'invalid': return 400;
    case 'not_found': case 'task_unbound': return 404;
    case 'workspace_unconfigured': case 'section_missing': case 'binding_conflict': return 409;
    case 'reminder_unconfirmed': return 502;
    case 'lock_timeout': return 503;
    default: return 500;
  }
}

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

const str = (value, max = 20000) => typeof value === 'string' ? value.slice(0, max) : '';
const workspace = (value) => value ? normalizeWorkspaceKey(value) : GLOBAL_WORKSPACE;

function requireConversationId(id) {
  if (!isConversationId(id)) throw new HttpError(400, '请明确选择要操作的会话。');
  return id;
}

function taskTarget(body) {
  const { guid, profile, tasklistGuid, workspace } = body;
  if (typeof guid !== 'string' || !guid.trim() || typeof profile !== 'string' || !profile.trim() || profile === 'all') {
    throw new HttpError(400, '必须明确指定飞书任务 GUID 和账号。');
  }
  return { guid, profile, tasklistGuid, workspace };
}

function confirm(body) {
  if (body.confirm !== true) throw new HttpError(400, '此操作需要显式确认（confirm: true）。');
}

export function buildContinuePrompt(task) {
  const url = safeFeishuUrl(task.url);
  const decision = task.latestDecision ? formatDecisionBlock(task.latestDecision) : '';
  const description = str(task.description, 2000);
  return [
    '[需求看板] 请查看并继续推进这项飞书任务：',
    task.title || task.guid,
    [task.profileLabel || task.profile, task.tasklistName, KANBAN_STATUS_LABELS[task.kanbanStatus]].filter(Boolean).join(' · '),
    url || ('任务 GUID：' + task.guid),
    decision,
    decision ? description.replace(decision, '').trim() : description,
  ].filter(Boolean).join('\n');
}

export function createKanbanServer({
  dataDir,
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  tracker,
  agentapi,
  kanbanOptions = {},
  preloadJs,
  log = (...a) => console.log('[agy-kanban]', ...a),
} = {}) {
  const resolvedDataDir = resolveSidecarDataDir(dataDir);
  const opts = { ...kanbanOptions, dataDir: resolvedDataDir };
  const signal = new AbortController();
  const kanban = (action, args) => runKanban(action, args, { ...opts, signal: signal.signal });
  const cleanToken = String(token || '').trim();
  const preload = preloadJs ?? findPreloadJs();
  const callAgentapi = agentapi || ((args, { projectId } = {}) => runAgentapi(args, {
    env: { ...process.env, ...(projectId ? { ANTIGRAVITY_PROJECT_ID: projectId } : {}) },
  }));
  const liveTracker = tracker || createConversationTracker({
    normalizeWorkspaceKey, agentapi: callAgentapi, readActivity: () => readRecentActivity({ limit: 60 }, opts),
  });

  async function sessionState(workspaceKey, sessionBinding, bindings, refresh) {
    // workspace_config without selection flags only reads project/profile metadata.
    const metadata = await kanban('workspace_config', { workspace: workspaceKey, refresh });
    const cache = readFeishuCache(opts);
    const tasklists = cache?.tasklists || [];
    const bound = sessionBindings(sessionBinding);
    if (!bound.length) return { ...metadata, tasklists, tasks: [], total: 0, fetchedAt: cache?.fetchedAt ?? null };

    let fromCache = true;
    const results = await Promise.allSettled(bound.map(async binding => {
      const { profile, taskGuid, tasklistGuid } = binding;
      const cached = !refresh && cache?.tasks.find((t) => t.profile === profile && t.guid === taskGuid
        && (!tasklistGuid || t.tasklistGuids.includes(tasklistGuid)));
      if (!cached) {
        fromCache = false;
        const { task } = await kanban('get', { profile, guid: taskGuid, tasklistGuid: tasklistGuid || undefined, workspace: workspaceKey });
        return task;
      }
      const mapping = bindings.workspaces[binding.workspaceKey];
      const list = tasklists.find((row) => row.profile === profile && row.guid === tasklistGuid)
        || (tasklistGuid && {
          guid: tasklistGuid,
          ...(mapping?.profile === profile && mapping?.tasklistGuid === tasklistGuid && {
            name: mapping.tasklistName,
            sections: Object.entries(mapping.sections || {}).map(([role, guid]) => ({ role, guid })),
          }),
        });
      return { ...taskForTasklist(cached, list), sessions: findTaskSessions(profile, taskGuid, bindings) };
    }));
    const tasks = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    if (!tasks.length) throw results[0].reason;
    // Stable sort preserves newest-first binding order within each group.
    tasks.sort((a, b) => Number(a.kanbanStatus === 'done') - Number(b.kanbanStatus === 'done'));
    return { ...metadata, tasklists, tasks, total: tasks.length, fromCache,
      fetchedAt: fromCache ? cache.fetchedAt : Date.now() };
  }

  async function buildState(q = {}) {
    const conversationId = isConversationId(q.conversationId) ? q.conversationId : '';
    const current = conversationId ? liveTracker.get?.(conversationId) : null;
    if (conversationId && !current?.known) liveTracker.fetchOne?.(conversationId);
    if (conversationId && !current?.workspaceKey) liveTracker.requestWorkspace?.(conversationId);
    const currentWorkspace = workspace(q.currentWorkspace || current?.workspaceKey);
    const workspaceKey = workspace(q.workspace || currentWorkspace);
    const scope = q.scope || (q.allWorkspaces === '1' ? 'all' : 'workspace');
    const result = scope === 'session' ? null
      : await kanban('list', { scope, workspace: workspaceKey, profile: q.profile || undefined, limit: 1000, refresh: q.refresh === true });
    const bindings = readBindings(opts);
    const sessionBinding = conversationId ? bindings.sessions[conversationId] ?? null : null;
    const data = result || await sessionState(workspaceKey, sessionBinding, bindings, q.refresh === true);
    const recentAll = liveTracker.recent?.({ limit: 30 }) || [];
    const keys = new Set([currentWorkspace, workspaceKey, ...Object.keys(bindings.workspaces), ...recentAll.map((c) => workspace(c.workspaceKey))]);
    keys.delete(GLOBAL_WORKSPACE);
    return {
      ...data,
      scope,
      sessionBinding,
      workspaceKey,
      workspaceName: workspaceDisplayName(workspaceKey),
      currentWorkspace,
      workspaces: [...keys].map((key) => ({ key, name: workspaceDisplayName(key) })),
      currentConversation: conversationId ? (current || { id: conversationId }) : null,
      recentSessions: scope === 'workspace' && workspaceKey !== GLOBAL_WORKSPACE
        ? recentAll.filter((c) => workspace(c.workspaceKey) === workspaceKey)
        : recentAll,
    };
  }

  const timing = b => ({ due: b.due, dueTimestamp: b.dueTimestamp, reminderMinutes: b.reminderMinutes });
  const confirmedTask = (action, fields) => (b) => {
    confirm(b);
    return kanban(action, { ...taskTarget(b), ...fields(b) });
  };
  const sessionAction = (unlink) => (b) => {
    confirm(b);
    return kanban('bind_session', { ...taskTarget(b), conversationId: requireConversationId(b.conversationId), unlink });
  };
  const postRoutes = new Map(Object.entries({
    '/api/feishu/refresh': (b) => buildState({ ...b, refresh: true }),
    '/api/workspace/bind': (b) => {
      confirm(b);
      const key = workspace(b.workspace ?? b.workspaceKey);
      if (key === GLOBAL_WORKSPACE) throw new HttpError(400, '请选择具体的工作区。');
      if (!str(b.profile, 128).trim() || b.profile === 'all') throw new HttpError(400, '请选择飞书账号。');
      if (!str(b.tasklistGuid, 128).trim() && (!str(b.tasklistName, 200).trim() || b.initialize !== true)) {
        throw new HttpError(400, '请选择项目清单，或明确按名称初始化。');
      }
      return kanban('workspace_config', {
        workspace: key, profile: b.profile, tasklistGuid: b.tasklistGuid,
        tasklistName: b.tasklistName, initialize: b.initialize === true,
      });
    },
    '/api/feishu/create': (b) => {
      confirm(b);
      return kanban('add', {
        workspace: b.workspace, profile: b.profile, tasklistGuid: b.tasklistGuid,
        ...timing(b), title: b.title, description: b.description, status: b.status, idempotencyKey: b.idempotencyKey,
        decided: b.decided, why: b.why, nextAction: b.nextAction,
      });
    },
    '/api/feishu/move': confirmedTask('move', (b) => {
      if (!['todo', 'doing', 'blocked', 'review'].includes(b.status)) throw new HttpError(400, '请选择未完成的目标分组。');
      return { status: b.status };
    }),
    '/api/feishu/complete': (b) => {
      confirm(b);
      if (typeof b.completed !== 'boolean') throw new HttpError(400, '缺少 completed 布尔值。');
      return kanban(b.completed ? 'complete' : 'reopen', taskTarget(b));
    },
    '/api/feishu/comment': confirmedTask('comment', (b) => ({ text: b.content ?? b.text })),
    '/api/feishu/update': confirmedTask('update', (b) => ({ ...timing(b), title: b.title, description: b.description })),
    '/api/feishu/decision': confirmedTask('decision', b => ({
      ...timing(b), decided: b.decided, why: b.why, nextAction: b.nextAction, status: b.status,
    })),
    '/api/feishu/bind-session': sessionAction(false),
    '/api/feishu/unbind-session': sessionAction(true),
    '/api/feishu/send-to-session': async (b) => {
      confirm(b);
      const conversationId = requireConversationId(b.conversationId);
      const { task } = await kanban('bind_session', { ...taskTarget(b), conversationId });
      const projectId = liveTracker.get?.(conversationId)?.projectId;
      try {
        await callAgentapi(['send-message', conversationId, buildContinuePrompt(task)], { projectId });
      } catch {
        throw new HttpError(502, '会话已绑定，但发送结果无法确认。请在 Antigravity 检查是否已送达。', 'SEND_UNCONFIRMED');
      }
      return { conversationId, sent: true, task };
    },
    '/_sidecar/send-message': (b) => {
      const args = ['send-message'];
      if (b.title) args.push('--title', str(b.title, 200));
      args.push(requireConversationId(b.conversationId), str(b.message));
      return callAgentapi(args, { projectId: str(b.projectId, 128) || undefined });
    },
    '/_sidecar/new-conversation': (b) => {
      const args = ['new-conversation'];
      if (/^[a-z_0-9.-]{2,40}$/i.test(String(b.model || ''))) args.push('--model=' + b.model);
      if (b.title) args.push('--title=' + str(b.title, 200));
      args.push(str(b.message));
      return callAgentapi(args, { projectId: str(b.projectId, 128) || undefined });
    },
    '/_sidecar/get-conversation-metadata': (b) => callAgentapi(['get-conversation-metadata', requireConversationId(b.conversationId)]),
  }));

  const getRoutes = new Map([
    ['/api/state', buildState],
    ['/api/feishu/tasks', buildState],
    ['/api/feishu/task', (q) => kanban('get', taskTarget(q))],
    ['/api/feishu/tasklists', async (q) => {
      const { tasklists, accounts } = await kanban('list', { scope: 'account', profile: q.profile, limit: 1 });
      const account = accounts.find((entry) => entry.id === q.profile);
      if (account?.ok === false) throw new HttpError(502, CLI_ERRORS[account.errorCode] || CLI_ERRORS.CLI_FAILED);
      return { tasklists };
    }],
    ['/api/health', () => ({ ok: true, tracker: liveTracker.status?.() })],
  ]);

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


  async function handle(req, res) {
    let path = '';
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      path = url.pathname;
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (STATIC.has(path)) return serveStatic(res, ...STATIC.get(path));
        if (path === '/preload.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(preload);
        }
        if (path === '/favicon.ico') return res.writeHead(204).end();
        const handler = getRoutes.get(path);
        if (handler) {
          if (!authorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
          return sendJson(res, 200, await handler(Object.fromEntries(url.searchParams)));
        }
        if (postRoutes.has(path)) return sendJson(res, 405, { error: 'Method Not Allowed' });
      } else if (req.method === 'POST') {
        if (!authorized(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
        const handler = postRoutes.get(path);
        if (handler) return sendJson(res, 200, { ok: true, ...(await handler(await readBody(req))) });
        if (getRoutes.has(path) || STATIC.has(path)) return sendJson(res, 405, { error: 'Method Not Allowed' });
      } else {
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      let status = errorStatus(err);
      let message = err?.message;
      let errorCode = err?.errorCode || err?.code;
      if (!(err instanceof HttpError) && status === 500) {
        errorCode = safeFeishuErrorCode(err);
        message = CLI_ERRORS[errorCode] || CLI_ERRORS.CLI_FAILED;
        status = errorCode === 'CLI_TIMEOUT' ? 504 : ['INVALID_ACCOUNT', 'INVALID_STATUS'].includes(errorCode) ? 400
          : ['CLI_MISSING', 'CLI_STORAGE', 'NO_ACCOUNTS'].includes(errorCode) ? 503 : 502;
        if (path.startsWith('/_sidecar/') || path.endsWith('/send-to-session')) message = '未能向 Antigravity 会话发送请求，请先确认是否已送达。';
      }
      if (status >= 500) log(req.method, path, errorCode || status);
      if (!res.headersSent && !res.destroyed) sendJson(res, status, { ok: false, error: message, errorCode });
    }
  }

  const server = createServer(handle);
  return {
    server, buildState, dataDir: resolvedDataDir,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(); });
      });
      liveTracker.start?.();
      return server.address();
    },
    async close() {
      signal.abort();
      liveTracker.stop?.();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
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
