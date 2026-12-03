/**
 * Live conversation tracker for the agy-kanban sidecar.
 *
 * - Polls Antigravity's ConversationService/ListConversations (Connect JSON)
 *   for title / summary / runState / updateTime.
 * - Resolves conversationId -> workspace via `agentapi get-conversation-metadata`
 *   in the background (bounded cache, bounded concurrency, never awaited by
 *   request handlers).
 * - Merges hook activity (activity.jsonl via an injected reader) so brand-new
 *   conversations know their workspace and lastUserInput immediately.
 *
 * Everything is dependency-injected so tests can run without a language server.
 */

import { execFile } from 'node:child_process';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LOOPBACK_RE = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
const RUN_STATES = new Set(['RUN_STATE_IDLE', 'RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING']);

export const isConversationId = (id) => typeof id === 'string' && ID_RE.test(id);

/** Validates ANTIGRAVITY_LS_ADDRESS (host:port, optional http://) and returns a base URL. */
export function lsBaseUrl(rawAddress) {
  let authority = String(rawAddress || '').trim();
  if (!authority) return '';
  if (/^http:\/\//i.test(authority)) authority = authority.slice(7).replace(/\/+$/, '');
  else if (authority.includes('://')) return '';
  const m = LOOPBACK_RE.exec(authority);
  if (!m) return '';
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
  return `http://${authority}`;
}

/** Calls a ConversationService method. Throws on transport / HTTP errors. */
export async function callConversationService({ baseUrl, csrfToken, method, body = {}, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
  if (!baseUrl || !csrfToken) throw new Error('ConversationService unavailable');
  if (!/^[A-Z][A-Za-z]+$/.test(method)) throw new Error('invalid method');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${baseUrl}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`ConversationService.${method} HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Runs an agentapi subcommand and parses its JSON stdout. */
export function runAgentapi(args, { exe = process.env.ANTIGRAVITY_AGENTAPI_EXE, env = process.env, timeoutMs = 8000, execFileImpl = execFile } = {}) {
  const file = exe || 'agentapi';
  const execArgs = exe ? ['agentapi', ...args] : args;
  return new Promise((resolve, reject) => {
    execFileImpl(file, execArgs, { encoding: 'utf-8', timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || err).trim().split('\n').slice(-3).join(' ');
        reject(new Error(msg || 'agentapi failed'));
        return;
      }
      const out = String(stdout || '').trim();
      if (!out) return resolve({});
      try { resolve(JSON.parse(out)); } catch { resolve({ raw: out }); }
    });
  });
}

/** Extracts workspace folder paths/URIs from agentapi conversation metadata output. */
export function extractWorkspaceUris(metadataResponse) {
  const meta = metadataResponse?.response?.conversationMetadata?.metadata
    || metadataResponse?.response?.conversation_metadata?.metadata
    || metadataResponse?.metadata
    || {};
  const uris = [];
  for (const u of meta.workspaceUris || meta.workspace_uris || []) if (typeof u === 'string' && u) uris.push(u);
  for (const w of meta.workspaces || []) {
    const u = w?.workspaceFolderAbsoluteUri || w?.workspace_folder_absolute_uri;
    if (typeof u === 'string' && u && !uris.includes(u)) uris.push(u);
  }
  return {
    uris,
    parentConversationId: meta.parentConversationId || meta.parent_conversation_id || '',
    projectId: meta.projectId || meta.project_id || '',
  };
}

/** Recursively finds the first conversation id in an agentapi response. */
export function findConversationId(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return '';
  for (const key of ['conversationId', 'conversation_id', 'cascadeId', 'cascade_id']) {
    if (isConversationId(obj[key])) return obj[key];
  }
  for (const v of Object.values(obj)) {
    const found = findConversationId(v, depth + 1);
    if (found) return found;
  }
  return '';
}

function safeIso(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function isNewerTime(nextIso, prevIso) {
  if (!nextIso) return false;
  if (!prevIso) return true;
  const nextMs = Date.parse(nextIso);
  const prevMs = Date.parse(prevIso);
  if (Number.isFinite(nextMs) && Number.isFinite(prevMs)) return nextMs > prevMs;
  return nextIso !== prevIso;
}

function normalizeConversation(c) {
  if (!c || !isConversationId(c.id)) return null;
  const runState = RUN_STATES.has(c.state?.runState) ? c.state.runState : 'RUN_STATE_IDLE';
  return {
    id: c.id,
    title: String(c.annotations?.title || '').trim(),
    summary: String(c.state?.summary || '').trim(),
    runState,
    updateTime: c.state?.updateTime || '',
    createTime: c.metadata?.createTime || '',
    projectId: c.metadata?.projectId || '',
    parentConversationId: c.metadata?.parentConversationId || '',
    archived: Boolean(c.annotations?.archived),
  };
}

/**
 * Creates a tracker.
 * @param {object} o
 * @param {string} [o.lsAddress]
 * @param {string} [o.csrfToken]
 * @param {Function} [o.fetchImpl]
 * @param {Function} [o.agentapi] (args) => Promise<object>
 * @param {Function} [o.normalizeWorkspaceKey]
 * @param {Function} [o.readActivity] async () => activity[]
 * @param {Function} [o.onChange] (reason) => void
 * @param {Function} [o.onPoll] ({ initial, changed, updateTimeAdvanced }) => void
 */
export function createConversationTracker({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
  fetchImpl = globalThis.fetch,
  agentapi = (args) => runAgentapi(args),
  normalizeWorkspaceKey = (v) => String(v || ''),
  readActivity = async () => [],
  onChange = () => {},
  onPoll = () => {},
  pollMs = 4000,
  maxPollMs = 60000,
  pageSize = 60,
  cacheSize = 500,
  concurrency = 2,
  negativeTtlMs = 120000,
  now = () => Date.now(),
} = {}) {
  const baseUrl = lsBaseUrl(lsAddress);
  const conversations = new Map(); // id -> normalized conversation
  const workspaceCache = new Map(); // id -> { workspaceKey, uris, at } | { failedAt }
  const queue = [];
  const queued = new Set();
  let inflight = 0;
  let activity = new Map(); // id -> activity entry
  let revision = 0;
  let online = false;
  let lastError = '';
  let timer = null;
  let currentDelay = pollMs;
  let stopped = true;
  let initialPollDone = false;

  const bump = (reason) => {
    revision += 1;
    try { onChange(reason); } catch { /* listener errors never break polling */ }
  };

  const cacheSet = (id, value) => {
    workspaceCache.delete(id);
    workspaceCache.set(id, value);
    while (workspaceCache.size > cacheSize) workspaceCache.delete(workspaceCache.keys().next().value);
  };

  function workspaceOf(id) {
    const a = activity.get(id);
    if (a?.workspaceKey) return a.workspaceKey;
    const c = workspaceCache.get(id);
    return c?.workspaceKey || '';
  }

  function pump() {
    while (inflight < concurrency && queue.length) {
      const id = queue.shift();
      queued.delete(id);
      inflight += 1;
      Promise.resolve()
        .then(() => agentapi(['get-conversation-metadata', id]))
        .then((resp) => {
          const { uris } = extractWorkspaceUris(resp);
          const workspaceKey = uris.length ? normalizeWorkspaceKey(uris[0]) : '';
          const prev = workspaceCache.get(id);
          cacheSet(id, { workspaceKey, uris, at: now() });
          if (!prev || prev.workspaceKey !== workspaceKey) bump('workspace');
        })
        .catch(() => cacheSet(id, { workspaceKey: '', uris: [], failedAt: now() }))
        .finally(() => { inflight -= 1; pump(); });
    }
  }

  /** Queues background workspace resolution; never blocks. */
  function requestWorkspace(id) {
    if (!isConversationId(id) || queued.has(id)) return;
    if (activity.get(id)?.workspaceKey) return;
    const c = workspaceCache.get(id);
    if (c && !c.failedAt) return;
    if (c?.failedAt && now() - c.failedAt < negativeTtlMs) return;
    queued.add(id);
    queue.push(id);
    pump();
  }

  async function refreshActivity() {
    let list = [];
    try { list = (await readActivity()) || []; } catch { list = []; }
    const next = new Map();
    for (const a of list) if (a && isConversationId(a.conversationId) && !next.has(a.conversationId)) next.set(a.conversationId, a);
    let changed = next.size !== activity.size;
    if (!changed) {
      for (const [id, a] of next) {
        const p = activity.get(id);
        if (!p || p.lastTs !== a.lastTs || p.lastEvent !== a.lastEvent) { changed = true; break; }
      }
    }
    activity = next;
    return changed;
  }

  async function poll() {
    let changed = false;
    let updateTimeAdvanced = false;
    if (baseUrl && csrfToken) {
      try {
        const resp = await callConversationService({ baseUrl, csrfToken, method: 'ListConversations', body: { pageSize }, fetchImpl });
        const list = Array.isArray(resp?.conversations) ? resp.conversations : [];
        const seen = new Set();
        for (const raw of list) {
          const c = normalizeConversation(raw);
          if (!c) continue;
          seen.add(c.id);
          const prev = conversations.get(c.id);
          if (!prev || prev.runState !== c.runState || prev.title !== c.title || prev.summary !== c.summary || prev.updateTime !== c.updateTime) changed = true;
          if (!prev || isNewerTime(c.updateTime, prev.updateTime)) updateTimeAdvanced = true;
          conversations.set(c.id, c);
          requestWorkspace(c.id);
        }
        // Keep entries beyond the page (they may be linked to items) but cap memory.
        while (conversations.size > cacheSize) conversations.delete(conversations.keys().next().value);
        if (!online) changed = true;
        online = true;
        lastError = '';
        currentDelay = pollMs;
      } catch (err) {
        if (online) changed = true;
        online = false;
        lastError = String(err?.message || err);
        currentDelay = Math.min(maxPollMs, Math.max(pollMs, currentDelay * 2));
      }
    }
    if (await refreshActivity()) {
      changed = true;
      updateTimeAdvanced = true;
    }
    if (changed) bump('sessions');
    const initial = !initialPollDone;
    initialPollDone = true;
    try { onPoll({ initial, changed, updateTimeAdvanced }); } catch { /* listener errors never break polling */ }
    return changed;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(async () => {
      try { await poll(); } finally { schedule(); }
    }, currentDelay);
    timer.unref?.();
  }

  /** Fetches a single conversation (used for the pane's own conversation). */
  async function fetchOne(id) {
    if (!isConversationId(id) || !baseUrl || !csrfToken) return null;
    try {
      const resp = await callConversationService({ baseUrl, csrfToken, method: 'GetConversation', body: { conversationId: id }, fetchImpl, timeoutMs: 2500 });
      const c = normalizeConversation(resp?.conversation || resp);
      if (c) {
        const prev = conversations.get(id);
        conversations.set(id, c);
        if (!prev || prev.runState !== c.runState || prev.title !== c.title) bump('sessions');
      }
      return c;
    } catch {
      return null;
    }
  }

  function get(id) {
    if (!isConversationId(id)) return null;
    const c = conversations.get(id);
    const a = activity.get(id);
    if (!c && !a) return null;
    return {
      id,
      title: c?.title || '',
      summary: c?.summary || '',
      displayTitle: c?.title || c?.summary || (a?.lastUserInput ? String(a.lastUserInput).slice(0, 80) : ''),
      runState: c?.runState || 'RUN_STATE_UNKNOWN',
      running: c?.runState === 'RUN_STATE_RUNNING',
      updateTime: c?.updateTime || safeIso(a?.lastTs),
      parentConversationId: c?.parentConversationId || '',
      projectId: c?.projectId || '',
      workspaceKey: workspaceOf(id),
      lastUserInput: a?.lastUserInput || '',
      lastEvent: a?.lastEvent || '',
      known: Boolean(c),
    };
  }

  /** Recent top-level conversations, optionally filtered by workspace key. */
  function recent({ workspaceKey = '', limit = 12 } = {}) {
    const ids = new Set([...conversations.keys(), ...activity.keys()]);
    const out = [];
    for (const id of ids) {
      const v = get(id);
      if (!v || v.parentConversationId) continue;
      const c = conversations.get(id);
      if (c?.archived) continue;
      if (workspaceKey && v.workspaceKey && v.workspaceKey !== workspaceKey) continue;
      if (workspaceKey && !v.workspaceKey) { requestWorkspace(id); continue; }
      out.push(v);
    }
    const ts = (v) => Date.parse(v.updateTime || '') || 0;
    out.sort((a, b) => (b.running - a.running) || (ts(b) - ts(a)));
    return out.slice(0, limit);
  }

  function describeMany(ids) {
    const out = {};
    for (const id of ids) {
      const v = get(id);
      if (v) out[id] = v;
      else requestWorkspace(id);
    }
    return out;
  }

  /** All top-level non-archived conversations formatted for transcript syncing. */
  function listConversationsForSync() {
    const ids = new Set([...conversations.keys(), ...activity.keys()]);
    const out = [];
    for (const id of ids) {
      const v = get(id);
      if (!v || v.parentConversationId) continue;
      const c = conversations.get(id);
      if (c?.archived) continue;
      out.push({
        id: v.id,
        title: v.title || '',
        summary: v.summary || '',
        runState: v.runState || 'RUN_STATE_IDLE',
        updateTime: v.updateTime || '',
        workspaceKey: v.workspaceKey || '',
      });
    }
    return out;
  }

  function projectIdForWorkspace(workspaceKey) {
    if (!workspaceKey) return '';
    let best = '';
    let bestTs = -1;
    for (const c of conversations.values()) {
      if (!c.projectId || c.parentConversationId) continue;
      if (workspaceOf(c.id) !== workspaceKey) continue;
      const t = Date.parse(c.updateTime || '') || 0;
      if (t >= bestTs) { bestTs = t; best = c.projectId; }
    }
    return best;
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      poll().finally(schedule);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    poll,
    fetchOne,
    get,
    recent,
    listConversationsForSync,
    describeMany,
    requestWorkspace,
    projectIdForWorkspace,
    runningCount() {
      let n = 0;
      for (const c of conversations.values()) if (c.runState === 'RUN_STATE_RUNNING' && !c.parentConversationId) n += 1;
      return n;
    },
    status() {
      return { online, lastError, available: Boolean(baseUrl && csrfToken), tracked: conversations.size };
    },
    get revision() { return revision; },
  };
}
