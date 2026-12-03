/*
 * agy-kanban frontend: calm, focused aux-pane companion (`/`) and full-page board (`/board`).
 *
 * Zero dependencies. Every piece of user/agent/Feishu text is rendered through
 * text nodes (see `h()`), never innerHTML, so dynamic data cannot inject markup.
 * Uses visibility-aware ETag polling + BroadcastChannel (zero EventSource sockets)
 * and integrates with window.sidecar (preload.js) when hosted inside Antigravity.
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ env
  const SC = window.sidecar || null;
  const params = new URLSearchParams(location.search);
  const PATH = location.pathname.replace(/\/+$/, '') || '/';
  const MODE = (PATH === '/board' || params.get('view') === 'board') && params.get('view') !== 'aux' ? 'board' : 'aux';
  const CONV = (SC && SC.conversationId) || params.get('conversationId') || '';
  const URL_TOKEN = params.get('token') || '';
  const HAS_HOST = Boolean(SC && window.parent && window.parent !== window);

  const STATUS_LABELS = {
    inbox: '待整理',
    todo: '待办',
    doing: '进行中',
    blocked: '阻塞',
    review: '待验收',
    done: '已完成',
    archived: '已归档',
  };
  const ACTIVE_STATUSES = ['inbox', 'todo', 'doing', 'blocked', 'review'];
  const DOING_STATUSES = ['blocked', 'doing', 'review'];
  const TODO_STATUSES = ['todo', 'inbox'];
  const PRIORITIES = ['p0', 'p1', 'p2', 'p3'];
  const STATUS_RANK = { blocked: 0, doing: 1, review: 2, todo: 3, inbox: 4, done: 5, archived: 6 };
  const ICON_SEARCH = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>';

  // ------------------------------------------------------------------ prefs
  const PREF_KEY = `agy-kanban:prefs:${MODE}`;
  const PREF_VERSION = 2;
  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch { return {}; }
  }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* storage unavailable */ }
  }
  const rawPrefs = loadPrefs();
  const needsPrefMigration = !rawPrefs || !(Number(rawPrefs.prefVersion) >= PREF_VERSION);
  const prefs = Object.assign({
    prefVersion: PREF_VERSION,
    viewTab: 'kanban',
    scopeMode: 'current',
    pickedWorkspace: '',
    doneCollapsed: false,
    auxDoingCollapsed: false,
    auxTodoCollapsed: false,
    auxDoneOpen: false,
    showArchived: false,
  }, rawPrefs);
  if (needsPrefMigration) {
    prefs.prefVersion = PREF_VERSION;
    prefs.scopeMode = 'current';
    prefs.pickedWorkspace = '';
    savePrefs();
  }
  if (params.get('tab') === 'feishu') prefs.viewTab = 'feishu';
  else if (params.get('tab') === 'kanban') prefs.viewTab = 'kanban';
  if (prefs.viewTab !== 'feishu') prefs.viewTab = 'kanban';

  // ------------------------------------------------------------------ state
  const S = {
    data: null,
    etag: '',
    lastQuery: '',
    hostUris: [],
    filter: { query: '', feishu: 'all' },
    drawerId: null,
    sync: 'connecting',
    drag: null,
    renderDeferred: false,
    manualSyncing: false,
    overflowMenuOpen: false,
    savingSettings: false,
    expandedPrompts: new Set(),
    expandedAllPrompts: new Set(),
    expandedTexts: new Set(),
    feishu: {
      data: null,
      loading: false,
      refreshing: false,
      loadedOnce: false,
      lastFetchError: '',
      filter: { profile: 'all', status: 'todo', tasklist: 'all', query: '' },
      expandedNodes: new Set(),
      collapsedCtxNodes: new Set(),
      expandedDescs: new Set(),
    },
  };

  // ------------------------------------------------------------------ dom utils
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked') el.checked = Boolean(v);
        else if (k === 'html') el.innerHTML = v; // static trusted markup only (ICON_*)
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, children);
    return el;
  }
  function append(el, children) {
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else if (c instanceof Node) el.appendChild(c);
      else el.appendChild(document.createTextNode(String(c)));
    }
  }
  const $ = (sel, root = document) => root.querySelector(sel);
  function clear(el) { while (el && el.firstChild) el.removeChild(el.firstChild); return el; }
  function isTyping(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }
  function within(container, el) { return Boolean(container && el && container.contains(el)); }

  // ------------------------------------------------------------------ format & safety
  function parseEpochMs(v) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    if (typeof v === 'string' && v.trim()) {
      const trimmed = v.trim();
      if (/^\d{10,16}$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) ? (trimmed.length <= 10 ? n * 1000 : n) : NaN;
      }
      return Date.parse(trimmed);
    }
    return NaN;
  }
  function relTime(iso) {
    const t = parseEpochMs(iso);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return '刚刚';
    if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`;
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function absTime(iso) {
    const t = parseEpochMs(iso);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function formatDue(due, allDay, completed) {
    const ms = parseEpochMs(due);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const sameYear = d.getFullYear() === now.getFullYear();
    const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const datePart = sameYear
      ? `${d.getMonth() + 1}/${d.getDate()}`
      : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    const timePart = allDay ? '' : ` ${p(d.getHours())}:${p(d.getMinutes())}`;
    const endOfDueDay = allDay
      ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime()
      : ms;
    const isOverdue = !completed && endOfDueDay < Date.now();
    if (isOverdue) return { label: `逾期 ${datePart}`, cls: 'overdue', title: `截止时间：${datePart}${timePart}` };
    if (!completed && sameDay) return { label: allDay ? '今天' : `今天 ${p(d.getHours())}:${p(d.getMinutes())}`, cls: 'today', title: `截止时间：${datePart}${timePart}` };
    return { label: `${datePart}${allDay ? '' : timePart}`, cls: '', title: `截止时间：${datePart}${timePart}` };
  }
  function safeFeishuUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      const host = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && !u.username && !u.password
        && (host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larksuite.com' || host.endsWith('.larksuite.com'))) {
        return u.href;
      }
    } catch { /* invalid or unsafe url */ }
    return '';
  }
  async function copyText(text, okMsg = '已复制到剪贴板') {
    const val = String(text || '');
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      toast(okMsg, { type: 'ok' });
    } catch {
      const ta = h('textarea', { value: val, style: 'position:fixed;opacity:0;pointer-events:none;left:-9999px' });
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMsg, { type: 'ok' }); } catch { toast('复制失败，请手动复制', { type: 'error' }); }
      ta.remove();
    }
  }
  function normalizeCompare(s) {
    return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }
  function cardSummaryText(item) {
    let summary = String((item && item.aiSummary) || '').trim();
    if (!summary) return '';
    const title = String((item && item.title) || '').trim();
    const nt = normalizeCompare(title);
    const ns = normalizeCompare(summary);
    if (!ns) return '';
    if (!nt) return summary;
    if (ns === nt || (nt.includes(ns) && ns.length >= Math.min(nt.length, 6))) return '';

    const latestIdx = summary.search(/[；;]\s*最新关注[：:]/);
    if (latestIdx > 0) {
      const opening = summary.slice(0, latestIdx).trim();
      const no = normalizeCompare(opening);
      if (no && (no === nt || nt.includes(no) || (nt.length >= 16 && no.startsWith(nt.slice(0, Math.min(nt.length, 28)))))) {
        summary = summary.slice(latestIdx).replace(/^[；;\s]+/, '').trim();
      }
    } else if (title.length >= 2 && summary.toLowerCase().startsWith(title.toLowerCase())) {
      const rest = summary.slice(title.length);
      if (!rest || /^[\s。！？.!?;；:：,，\-—·•]/.test(rest)) {
        summary = rest.replace(/^[\s。！？.!?;；:：,，\-—·•]+/, '').trim();
      }
    } else {
      const sepMatch = summary.match(/^([^；;。\n]+)[；;。\n]+\s*([\s\S]+)$/);
      if (sepMatch) {
        const headNorm = normalizeCompare(sepMatch[1]);
        if (headNorm && (headNorm === nt || (nt.length >= 16 && headNorm.startsWith(nt.slice(0, Math.min(nt.length, 28)))))) {
          summary = sepMatch[2].trim();
        }
      }
    }

    const remNorm = normalizeCompare(summary);
    if (!remNorm || remNorm === nt || (nt.includes(remNorm) && remNorm.length >= Math.min(nt.length, 6))) return '';
    return summary;
  }
  function hasDistinctSummary(item) {
    return Boolean(cardSummaryText(item));
  }
  function shortenProfileId(id) {
    const s = String(id || '').trim();
    if (/^cli_[a-z0-9]{9,}$/i.test(s)) return `${s.slice(0, 8)}…`;
    if (s.length > 20) return `${s.slice(0, 18)}…`;
    return s;
  }
  function buildProfileShortLabels(accounts) {
    const map = new Map();
    const list = Array.isArray(accounts) ? accounts : [];
    const userNames = list.map((a) => {
      if (a && a.user) return String(a.user).trim();
      const lbl = String((a && a.label) || '');
      const idx = lbl.indexOf(' · ');
      return idx > 0 ? lbl.slice(0, idx).trim() : '';
    }).filter(Boolean);
    const sameUser = list.length > 1 && userNames.length === list.length && new Set(userNames).size === 1;
    for (const a of list) {
      if (!a || !a.id) continue;
      const full = String(a.label || a.id);
      if (sameUser) {
        map.set(a.id, shortenProfileId(a.id));
      } else if (full.includes(' · ')) {
        const idx = full.indexOf(' · ');
        const u = full.slice(0, idx).trim();
        const rest = full.slice(idx + 3).trim();
        map.set(a.id, `${u} · ${shortenProfileId(rest)}`);
      } else {
        map.set(a.id, shortenProfileId(full));
      }
    }
    return map;
  }
  function summarySourceMeta(src) {
    if (src === 'ai') return { label: 'AI', cls: 'is-ai', title: '由 AI 总结生成' };
    if (src === 'manual') return { label: '人工', cls: 'is-manual', title: '由你手动编辑' };
    return null;
  }
  const prioLabel = (p) => (PRIORITIES.includes(p) ? p.toUpperCase() : 'P2');
  const short = (s, n) => { const t = String(s || ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

  function positionPopover(anchor, pop, { maxWidth = 296 } = {}) {
    if (!anchor || !pop || pop.hidden) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popW = Math.min(maxWidth, Math.max(200, vw - 24));
    let left = rect.right - popW;
    if (left < 12) left = Math.max(12, rect.left);
    if (left + popW > vw - 12) left = Math.max(12, vw - popW - 12);
    const top = Math.min(vh - 120, Math.max(8, rect.bottom + 6));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.right = 'auto';
    pop.style.top = `${Math.round(top)}px`;
    pop.style.width = `${Math.round(popW)}px`;
    pop.style.maxHeight = `${Math.max(180, Math.round(vh - top - 12))}px`;
  }

  // ------------------------------------------------------------------ api
  const GET_TIMEOUT_MS = 15000;
  const POST_TIMEOUT_MS = 45000;
  async function request(path, { method = 'GET', body, timeoutMs } = {}) {
    const f = SC && typeof SC.fetch === 'function' ? SC.fetch.bind(SC) : window.fetch.bind(window);
    const init = { method };
    if (method !== 'GET') {
      init.headers = { 'Content-Type': 'application/json' };
      if (!SC && URL_TOKEN) init.headers['X-Sidecar-Token'] = URL_TOKEN;
      init.body = JSON.stringify(body || {});
    }
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : (method === 'GET' ? GET_TIMEOUT_MS : POST_TIMEOUT_MS);
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let timedOut = false;
    if (ac) {
      init.signal = ac.signal;
      timer = setTimeout(() => { timedOut = true; ac.abort(); }, effectiveTimeout);
    }
    try {
      return await f(path, init);
    } catch (err) {
      if (timedOut || (err && err.name === 'AbortError')) {
        const timeoutErr = new Error('请求超时，请点击重试');
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function api(path, opts) {
    const res = await request(path, opts);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok || (data && data.ok === false)) {
      const msg = (data && data.error) || `请求失败 (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data || {};
  }
  async function apiText(path) {
    const res = await request(path);
    if (!res.ok) throw new Error(`请求失败 (${res.status})`);
    return res.text();
  }
  async function act(path, body, okMsg, toastOpts) {
    try {
      const r = await api(path, { method: 'POST', body });
      if (okMsg) toast(okMsg, Object.assign({ type: 'ok' }, toastOpts || {}));
      broadcastSync(String(path || '').startsWith('/api/feishu/') ? 'feishu' : 'store');
      scheduleRefresh(0);
      return r;
    } catch (err) {
      toast(err.message || '操作失败', { type: 'error' });
      scheduleRefresh(0);
      throw err;
    }
  }

  // ------------------------------------------------------------------ host bridge
  function openConversation(id) {
    if (!id) return;
    if (SC && SC.ui && typeof SC.ui.toggleConversation === 'function') SC.ui.toggleConversation(id);
    else toast('请在 Antigravity 中打开以跳转会话');
  }
  function fileUri(path, item) {
    const p = String(path || '').trim();
    if (!p) return '';
    if (/^file:\/\//i.test(p)) return p;
    let abs = p;
    if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) {
      const ws = workspaceOf(item && item.workspaceKey);
      const base = (ws && ws.path) || (item && item.workspaceKey !== '__global__' ? item.workspaceKey : '');
      if (!base) return '';
      abs = `${base.replace(/\/+$/, '')}/${p.replace(/^\.\//, '')}`;
    }
    return `file://${encodeURI(abs.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
  }
  function openFile(path, item) {
    const uri = fileUri(path, item);
    if (!uri) { toast('无法解析文件路径'); return; }
    if (SC && SC.ui && typeof SC.ui.toggleAuxPane === 'function') SC.ui.toggleAuxPane({ tabType: 'fileView', uri });
    else toast('请在 Antigravity 中打开以查看文件');
  }

  // ------------------------------------------------------------------ data helpers
  const items = () => (S.data && S.data.items) || [];
  const workspaces = () => (S.data && S.data.workspaces) || [];
  const getItem = (id) => items().find((i) => i.id === id) || null;
  function workspaceOf(key) { return workspaces().find((w) => w.key === key) || null; }
  function workspaceName(key) {
    if (!key || key === '__global__') return '全局';
    const w = workspaceOf(key);
    return (w && w.name) || key.split('/').filter(Boolean).pop() || key;
  }
  function convInfo(id) { return (S.data && S.data.conversations && S.data.conversations[id]) || null; }
  function sessionTitle(s) {
    const c = convInfo(s.conversationId);
    return (c && (c.displayTitle || c.title || c.summary)) || s.title || `会话 ${String(s.conversationId).slice(0, 8)}`;
  }
  function isRunning(id) { const c = convInfo(id); return Boolean(c && c.runState === 'RUN_STATE_RUNNING'); }
  function latestSession(item) {
    const list = (item.sessions || []).slice();
    if (!list.length) return null;
    list.sort((a, b) => (b.role === 'primary') - (a.role === 'primary') || String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
    return list[0];
  }
  function lastProgress(item) { const p = item.progress || []; return p.length ? p[p.length - 1] : null; }
  function currentSettings() {
    const raw = S.data && S.data.settings;
    return {
      autoCaptureEnabled: raw && typeof raw.autoCaptureEnabled === 'boolean' ? raw.autoCaptureEnabled : true,
      autoCaptureMode: raw && raw.autoCaptureMode === 'per-prompt' ? 'per-prompt' : 'per-conversation',
    };
  }
  function currentSyncStatus() {
    return (S.data && S.data.syncStatus) || { lastSyncAt: null, syncing: false, lastResult: null };
  }
  function itemPrompts(item) {
    const list = Array.isArray(item && item.prompts)
      ? item.prompts.filter((p) => p && typeof p.text === 'string' && p.text.trim())
      : [];
    if (list.length) return list;
    if (item && typeof item.originalPrompt === 'string' && item.originalPrompt.trim()) {
      const linked = latestSession(item);
      return [{
        id: '',
        ts: item.createdAt || item.updatedAt || '',
        conversationId: (linked && linked.conversationId) || '',
        text: item.originalPrompt.trim(),
        synthetic: true,
      }];
    }
    return [];
  }
  function criteriaStats(item) {
    const ac = item.acceptanceCriteria || [];
    return { done: ac.filter((c) => c.done).length, total: ac.length };
  }
  function scopeWorkspaceForCreate() {
    const sc = S.data && S.data.scope;
    if (sc && !sc.all && sc.workspaceKey) return sc.workspaceKey;
    if (S.hostUris[0]) return S.hostUris[0];
    const cur = S.data && S.data.currentConversation;
    if (cur && cur.workspaceKey) return cur.workspaceKey;
    return '';
  }
  function currentHostWorkspaceKey() {
    if (S.hostUris[0]) return S.hostUris[0].replace(/^file:\/\//i, '');
    const cur = S.data && S.data.currentConversation;
    if (cur && cur.workspaceKey) return cur.workspaceKey;
    const sc = S.data && S.data.scope;
    if (prefs.scopeMode === 'current' && sc && !sc.all && sc.workspaceKey) return sc.workspaceKey;
    return '';
  }
  function scopeRequest() {
    if (prefs.scopeMode === 'all') return { all: true };
    if (prefs.scopeMode === 'pick' && prefs.pickedWorkspace) return { workspace: prefs.pickedWorkspace };
    if (S.hostUris[0]) return { workspace: S.hostUris[0] };
    return {};
  }
  function matchesFilters(item) {
    const f = S.filter;
    const isLinked = Boolean(item.feishuTask && item.feishuTask.guid);
    if (f.feishu === 'linked' && !isLinked) return false;
    if (f.feishu === 'unlinked' && isLinked) return false;
    if (f.query) {
      const q = f.query.toLowerCase();
      const promptTexts = (item.prompts || []).map((p) => (p && p.text) || '');
      const ft = item.feishuTask;
      const hay = [
        item.id, item.title, item.aiSummary, item.originalPrompt, ...promptTexts,
        item.description, item.nextStep, item.blocker, ...(item.tags || []),
        ft && ft.title, ft && ft.tasklistName, ft && ft.profileLabel, ft && ft.guid,
      ].join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }
  function currentFeishuSummary() {
    if (S.data && S.data.feishuSummary) return S.data.feishuSummary;
    if (S.feishu.data && S.feishu.data.summary) return S.feishu.data.summary;
    return { fetchedAt: null, refreshing: false, accounts: [], tasklistCount: 0, todoCount: 0, doneCount: 0, linkedCount: 0, authWarningCount: 0 };
  }
  function suggestionsForItem(item) {
    if (!item || (item.feishuTask && item.feishuTask.guid)) return [];
    const map = S.data && S.data.feishuSuggestions;
    const list = map && map[item.id];
    return Array.isArray(list) ? list : [];
  }
  function isCurrentConvItem(item) {
    return Boolean(CONV && item && Array.isArray(item.sessions) && item.sessions.some((s) => s && s.conversationId === CONV));
  }
  function hasActiveOverflowFilters() {
    return S.filter.feishu !== 'all' || Boolean(prefs.showArchived);
  }

  // ------------------------------------------------------------------ refresh / sync (ETag poll + BroadcastChannel, zero EventSource)
  const POLL_INTERVAL_MS = 2000;
  let refreshing = false;
  let refreshQueued = false;
  let refreshTimer = null;
  function buildQuery() {
    const q = new URLSearchParams();
    const sc = scopeRequest();
    if (sc.all) q.set('allWorkspaces', '1');
    else if (sc.workspace) q.set('workspace', sc.workspace);
    else if (prefs.scopeMode === 'current') q.set('preferCurrent', '1');
    if (CONV) q.set('conversationId', CONV);
    if (prefs.showArchived) q.set('includeArchived', '1');
    return q;
  }
  function scheduleRefresh(delay = 150) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, delay);
  }
  async function refresh(force = false) {
    if (refreshing) { refreshQueued = true; return; }
    refreshing = true;
    try {
      const prevData = S.data;
      const prevSummary = prevData && prevData.feishuSummary;
      const q = buildQuery();
      const key = q.toString();
      if (!force && S.etag && S.lastQuery === key) q.set('etag', S.etag);
      const r = await api(`/api/state?${q.toString()}`);
      S.etag = r.etag || '';
      if (!r.unchanged) {
        S.data = r;
        S.lastQuery = key;
        render();
        const nextSummary = r && r.feishuSummary;
        const feishuAdvanced = Boolean(
          nextSummary && (
            !prevSummary
            || prevSummary.fetchedAt !== nextSummary.fetchedAt
            || Boolean(prevSummary.refreshing) !== Boolean(nextSummary.refreshing)
          ),
        );
        if (prevData && !feishuManualRefreshing && (prefs.viewTab === 'feishu' || D.el || (feishuAdvanced && S.feishu.loadedOnce))) {
          scheduleFeishuFetch(80);
        }
      }
      setSync('live');
    } catch (err) {
      setSync('offline');
      if (!S.data) showFatal(err);
    } finally {
      refreshing = false;
      if (refreshQueued) { refreshQueued = false; scheduleRefresh(50); }
    }
  }

  let pollTimer = null;
  let syncChannel = null;
  function setSync(state) {
    S.sync = state;
    const dot = $('#sync-dot');
    if (!dot) return;
    dot.dataset.state = state;
    dot.title = { live: '已连接同步', polling: '轮询同步中', offline: '连接断开，正在重试', connecting: '正在连接…' }[state] || '';
  }
  function isPageVisible() {
    if (typeof document.visibilityState === 'string') return document.visibilityState === 'visible';
    return !document.hidden;
  }
  function startPolling() {
    if (pollTimer || !isPageVisible()) return;
    pollTimer = setInterval(() => {
      if (!isPageVisible()) { stopPolling(); return; }
      refresh();
    }, POLL_INTERVAL_MS);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  function broadcastSync(scope = 'store') {
    if (!syncChannel) return;
    try { syncChannel.postMessage({ type: 'sync', scope, at: Date.now() }); } catch { /* ignore */ }
  }
  function connectSync() {
    if (typeof BroadcastChannel === 'function') {
      try {
        syncChannel = new BroadcastChannel('agy-kanban-sync');
        syncChannel.onmessage = (ev) => {
          const msg = ev && ev.data;
          if (!msg || msg.type !== 'sync') return;
          scheduleRefresh(30);
          if (msg.scope === 'feishu' || prefs.viewTab === 'feishu' || D.el) {
            scheduleFeishuFetch(60);
          }
        };
      } catch {
        syncChannel = null;
      }
    }
    if (isPageVisible()) startPolling();
  }

  // ------------------------------------------------------------------ theme
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:var(--background)';
    document.body.appendChild(probe);
    const hostBg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    let dark;
    const mRgb = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(rgb || '');
    const mSrgb = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(rgb || '');
    if (hostBg && (mRgb || mSrgb)) {
      const chans = mRgb
        ? [Number(mRgb[1]) / 255, Number(mRgb[2]) / 255, Number(mRgb[3]) / 255]
        : [Number(mSrgb[1]), Number(mSrgb[2]), Number(mSrgb[3])];
      const [r, g, b] = chans.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.4;
    } else {
      dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }

  // ------------------------------------------------------------------ toast
  function toast(message, { type = '', action, ms = 2600 } = {}) {
    const root = $('#toast-root');
    if (!root) return;
    const el = h('div', { class: `toast ${type}`, role: 'status' }, h('span', null, message));
    if (action) el.appendChild(h('button', { type: 'button', onclick: () => { el.remove(); action.fn(); } }, action.label));
    root.appendChild(el);
    while (root.children.length > 3) root.firstChild.remove();
    setTimeout(() => el.remove(), action ? ms + 2000 : ms);
  }

  // ------------------------------------------------------------------ shared helpers
  function prioBadge(p) { return h('span', { class: `prio ${PRIORITIES.includes(p) ? p : 'p2'}`, title: `优先级 ${prioLabel(p)}` }, prioLabel(p)); }
  function runDot(id) {
    const c = convInfo(id);
    const st = c && c.runState;
    return h('span', { class: `run-dot ${st === 'RUN_STATE_RUNNING' ? 'running' : st === 'RUN_STATE_CANCELLING' ? 'cancelling' : ''}`, title: st === 'RUN_STATE_RUNNING' ? '运行中' : '空闲' });
  }
  function expandableText(text, key, limit, onToggle, moreLabel = '展开') {
    const full = String(text || '');
    if (full.length <= limit) return [full];
    const open = S.expandedTexts.has(key);
    const toggle = h('button', {
      type: 'button',
      class: 'inline-more-btn',
      'aria-expanded': String(open),
      onclick: (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (open) S.expandedTexts.delete(key);
        else S.expandedTexts.add(key);
        if (onToggle) onToggle();
        else renderMain();
      },
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      },
    }, open ? '收起' : moreLabel);
    return open ? [full, ' ', toggle] : [full.slice(0, limit), ' ', toggle];
  }

  function confirmInline(btn, label, onConfirm) {
    const wrap = h('span', { class: 'confirm-inline' });
    const yes = h('button', { type: 'button', class: 'btn sm danger solid', onclick: (e) => { e.stopPropagation(); cleanup(); onConfirm(); } }, label);
    const no = h('button', { type: 'button', class: 'btn sm ghost', onclick: (e) => { e.stopPropagation(); cleanup(); } }, '取消');
    append(wrap, [yes, no]);
    btn.replaceWith(wrap);
    yes.focus();
    const timer = setTimeout(cleanup, 5000);
    function cleanup() { clearTimeout(timer); if (wrap.isConnected) wrap.replaceWith(btn); }
  }

  function inlineForm({ fields, confirmLabel, onSubmit, onCancel }) {
    const form = h('form', { class: 'inline-form', onclick: (e) => e.stopPropagation() });
    const inputs = fields.map((f) => {
      const el = f.multiline
        ? h('textarea', { class: 'textarea', rows: f.rows || 2, placeholder: f.placeholder || '', value: f.value || '' })
        : h('input', { class: 'input sm', type: 'text', placeholder: f.placeholder || '', value: f.value || '' });
      el.dataset.key = f.key;
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (!f.multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel && onCancel(); }
      });
      return el;
    });
    append(form, inputs);
    const submit = h('button', { type: 'submit', class: 'btn sm primary' }, confirmLabel);
    append(form, h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn sm ghost', onclick: () => onCancel && onCancel() }, '取消'), submit));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const values = Object.fromEntries(inputs.map((i) => [i.dataset.key, i.value.trim()]));
      submit.disabled = true;
      try { await onSubmit(values); } catch { submit.disabled = false; }
    });
    setTimeout(() => inputs[0] && inputs[0].focus(), 0);
    return form;
  }

  // ------------------------------------------------------------------ actions
  async function startItem(item) {
    await act('/api/items/start', { id: item.id, conversationId: CONV || undefined }, `已开始「${short(item.title, 22)}」`);
  }
  async function completeItem(item) {
    const prevStatus = item.status;
    await act('/api/items/complete', { id: item.id, conversationId: CONV || undefined }, `已完成「${short(item.title, 22)}」`, {
      ms: 4200,
      action: {
        label: '撤销',
        fn: () => act('/api/items/update', { id: item.id, patch: { status: prevStatus } }, '已撤销完成'),
      },
    });
  }
  async function reviewItem(item) {
    await act('/api/items/review', { id: item.id, conversationId: CONV || undefined }, '已标记待验收');
  }

  function buildItemPrompt(item, intro) {
    const lines = [intro || `[需求看板] 继续推进 ${item.id}「${item.title}」`];
    lines.push(`状态：${STATUS_LABELS[item.status] || item.status} · 优先级：${prioLabel(item.priority)}`);
    if (hasDistinctSummary(item)) {
      lines.push(`需求总结：${String(item.aiSummary).trim().slice(0, 600)}`);
    }
    if (item.feishuTask && item.feishuTask.guid) {
      const ft = item.feishuTask;
      const url = safeFeishuUrl(ft.url);
      lines.push(`关联飞书任务：${ft.title || ft.guid}（${ft.profileLabel || ft.profile} · ${ft.completed ? '已完成' : '待办'}${ft.tasklistName ? ` · ${ft.tasklistName}` : ''}）${url ? ` ${url}` : ''}`);
    }
    if (item.originalPrompt) lines.push(`用户原话：${String(item.originalPrompt).slice(0, 600)}`);
    if (item.description) lines.push(`描述：${String(item.description).slice(0, 600)}`);
    if (item.nextStep) lines.push(`下一步：${item.nextStep}`);
    if (item.blocker) lines.push(`阻塞：${item.blocker}`);
    const ac = item.acceptanceCriteria || [];
    if (ac.length) {
      lines.push('验收标准：');
      for (const c of ac.slice(0, 12)) lines.push(`- [${c.done ? 'x' : ' '}] ${c.text}`);
    }
    const progress = (item.progress || []).slice(-3);
    if (progress.length) {
      lines.push('最近进展：');
      for (const p of progress) lines.push(`- ${String(p.ts || '').slice(0, 16).replace('T', ' ')} ${String(p.text || '').slice(0, 300)}`);
    }
    const files = (item.relatedFiles || []).slice(0, 8);
    if (files.length) lines.push(`相关文件：${files.map((f) => (typeof f === 'string' ? f : (f && f.path) || '')).filter(Boolean).join(', ')}`);
    lines.push(`请基于以上上下文继续推进；完成里程碑或交接前，用 kanban_note 更新 ${item.id} 的进展与下一步。`);
    return lines.join('\n');
  }
  function findConvId(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 6) return '';
    for (const k of ['conversationId', 'conversation_id', 'cascadeId', 'cascade_id']) {
      if (typeof obj[k] === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(obj[k])) return obj[k];
    }
    for (const v of Object.values(obj)) { const f = findConvId(v, depth + 1); if (f) return f; }
    return '';
  }
  async function sendItemToSession(item, targetConvId, okMsg) {
    if (SC && SC.agent && typeof SC.agent.sendMessage === 'function') {
      try {
        await SC.agent.sendMessage(buildItemPrompt(item), targetConvId);
        await api('/api/items/link-session', { method: 'POST', body: { id: item.id, conversationId: targetConvId, role: 'related' } }).catch(() => {});
        toast(okMsg || '已发送到会话', { type: 'ok' });
        broadcastSync('store');
        scheduleRefresh(0);
        return true;
      } catch (err) {
        toast(err.message || '发送失败', { type: 'error' });
        throw err;
      }
    }
    await act('/api/items/send-to-session', { id: item.id, conversationId: targetConvId }, okMsg || '已发送到会话');
    return true;
  }
  async function startSessionForItem(item) {
    if (CONV && SC && SC.agent && typeof SC.agent.startConversation === 'function') {
      try {
        const title = `${item.id} ${item.title}`.slice(0, 120);
        const resp = await SC.agent.startConversation(buildItemPrompt(item, `[需求看板] 为 ${item.id}「${item.title}」新开会话`), title);
        const cid = findConvId(resp);
        if (cid) await api('/api/items/link-session', { method: 'POST', body: { id: item.id, conversationId: cid, title, role: 'primary' } }).catch(() => {});
        toast('已为该需求新开会话', { type: 'ok' });
        broadcastSync('store');
        scheduleRefresh(0);
        if (cid) openConversation(cid);
        return cid;
      } catch (err) {
        toast(err.message || '新开会话失败', { type: 'error' });
        throw err;
      }
    }
    const r = await act('/api/items/new-session', { id: item.id }, '已为该需求新开会话');
    if (r && r.conversationId) openConversation(r.conversationId);
    return (r && r.conversationId) || '';
  }
  async function continueItem(item) {
    try {
      if (CONV) {
        await sendItemToSession(item, CONV, '已发送需求上下文到当前会话');
        return;
      }
      const linked = latestSession(item);
      if (linked) {
        await sendItemToSession(item, linked.conversationId, '已发送到关联会话');
        openConversation(linked.conversationId);
        return;
      }
      await startSessionForItem(item);
    } catch { /* toast already shown */ }
  }

  async function triggerManualSync({ force = false } = {}) {
    if (S.manualSyncing) return;
    S.manualSyncing = true;
    updateTopbarControls();
    try {
      const effectiveForce = Boolean(force) || !currentSettings().autoCaptureEnabled;
      const r = await api('/api/sync-transcripts', { method: 'POST', body: { force: effectiveForce } });
      const created = Number(r && r.created) || 0;
      const appended = Number(r && r.appended) || 0;
      if (created > 0 || appended > 0) {
        const parts = [];
        if (created > 0) parts.push(`新增 ${created} 条需求`);
        if (appended > 0) parts.push(`追加 ${appended} 条原话`);
        toast(`已同步：${parts.join('，')}`, { type: 'ok' });
      } else {
        toast('已是最新，暂无新的对话原话', { type: 'ok' });
      }
      broadcastSync('store');
      await refresh(true);
    } catch (err) {
      toast(err.message || '同步失败', { type: 'error' });
    } finally {
      S.manualSyncing = false;
      updateTopbarControls();
    }
  }

  async function saveCaptureSettings(patch, { syncNow = false, okMsg = '' } = {}) {
    if (S.savingSettings) return;
    S.savingSettings = true;
    try {
      const body = { ...patch };
      if (syncNow) body.syncNow = true;
      const r = await api('/api/settings', { method: 'POST', body });
      if (S.data && r && r.settings) S.data.settings = r.settings;
      if (okMsg) toast(okMsg, { type: 'ok' });
      broadcastSync('store');
      updateTopbarControls();
      scheduleRefresh(0);
    } catch (err) {
      toast(err.message || '保存设置失败', { type: 'error' });
      scheduleRefresh(0);
    } finally {
      S.savingSettings = false;
      updateTopbarControls();
    }
  }

  async function splitPrompt(item, prompt, btn) {
    if (!item || !prompt || !prompt.id) return;
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/items/split-prompt', { method: 'POST', body: { id: item.id, promptId: prompt.id } });
      const created = r && r.item;
      broadcastSync('store');
      await refresh(true);
      if (created && created.id) {
        toast(`已拆出独立需求 ${created.id}`, {
          type: 'ok',
          ms: 4200,
          action: {
            label: '打开查看',
            fn: () => {
              if (getItem(created.id)) openDrawer(created.id);
              else refresh(true).then(() => openDrawer(created.id));
            },
          },
        });
      } else {
        toast('已拆成独立需求', { type: 'ok' });
      }
    } catch (err) {
      toast(err.message || '拆分失败', { type: 'error' });
      if (btn) btn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ Feishu API helpers
  const FEISHU_REFRESH_POLL_MS = 1500;
  const FEISHU_REFRESH_POLL_MAX = 40;
  let feishuFetchTimer = null;
  let feishuFetching = false;
  let feishuFetchQueued = false;
  let feishuRefreshPollTimer = null;
  let feishuRefreshPollCount = 0;

  function stopFeishuRefreshPoll() {
    if (feishuRefreshPollTimer) { clearTimeout(feishuRefreshPollTimer); feishuRefreshPollTimer = null; }
    feishuRefreshPollCount = 0;
  }
  function syncFeishuRefreshPoll(isRefreshing) {
    if (!isRefreshing || !isPageVisible() || (prefs.viewTab !== 'feishu' && !D.el)) {
      stopFeishuRefreshPoll();
      return;
    }
    if (feishuRefreshPollTimer) return;
    if (feishuRefreshPollCount >= FEISHU_REFRESH_POLL_MAX) {
      stopFeishuRefreshPoll();
      return;
    }
    feishuRefreshPollTimer = setTimeout(() => {
      feishuRefreshPollTimer = null;
      if (!isPageVisible() || (prefs.viewTab !== 'feishu' && !D.el)) {
        feishuRefreshPollCount = 0;
        return;
      }
      feishuRefreshPollCount += 1;
      fetchFeishuTasks({ quiet: true });
    }, FEISHU_REFRESH_POLL_MS);
  }
  function updateDrawerFeishuAfterFetch() {
    if (!D.el || !D.itemId) return;
    const it = getItem(D.itemId);
    if (!it) return;
    if (isFeishuDrawerBusy()) {
      if (D.parts && typeof D.parts.refreshFeishuPicker === 'function') {
        D.parts.refreshFeishuPicker();
      }
      return;
    }
    renderDrawerFeishu(it);
  }
  function scheduleFeishuFetch(delay = 140) {
    if (feishuFetchTimer) clearTimeout(feishuFetchTimer);
    feishuFetchTimer = setTimeout(() => { feishuFetchTimer = null; fetchFeishuTasks({ quiet: true }); }, delay);
  }
  async function fetchFeishuTasks({ quiet = false } = {}) {
    if (feishuFetching) { feishuFetchQueued = true; return S.feishu.data; }
    feishuFetching = true;
    if (!quiet) {
      S.feishu.lastFetchError = '';
      if (!S.feishu.data || !((S.feishu.data.tasks || []).length)) {
        S.feishu.loading = true;
        if (prefs.viewTab === 'feishu') renderFeishuTab();
      }
    }
    try {
      const data = await api('/api/feishu/tasks?status=all&profile=all');
      S.feishu.data = data;
      S.feishu.loadedOnce = true;
      S.feishu.loading = false;
      S.feishu.lastFetchError = '';
      const serverRefreshing = Boolean(data && data.refreshing);
      if (!feishuManualRefreshing) S.feishu.refreshing = serverRefreshing;
      syncFeishuRefreshPoll(serverRefreshing);
      renderViewTabs();
      updateFeishuRefreshButtons();
      if (prefs.viewTab === 'feishu') renderFeishuTab();
      updateDrawerFeishuAfterFetch();
      return data;
    } catch (err) {
      S.feishu.loading = false;
      if (!feishuManualRefreshing) S.feishu.refreshing = false;
      S.feishu.lastFetchError = (err && err.message) || '加载飞书任务失败';
      stopFeishuRefreshPoll();
      if (!quiet) toast(S.feishu.lastFetchError, { type: 'error' });
      if (prefs.viewTab === 'feishu') renderFeishuTab();
      updateDrawerFeishuAfterFetch();
      return null;
    } finally {
      feishuFetching = false;
      if (feishuFetchQueued) { feishuFetchQueued = false; scheduleFeishuFetch(80); }
    }
  }
  let feishuManualRefreshing = false;
  async function triggerFeishuRefresh() {
    if (feishuManualRefreshing) return;
    feishuManualRefreshing = true;
    S.feishu.refreshing = true;
    S.feishu.lastFetchError = '';
    updateFeishuRefreshButtons();
    if (prefs.viewTab === 'feishu') renderFeishuTab();
    try {
      const r = await api('/api/feishu/refresh', { method: 'POST', body: {} });
      const sum = (r && r.summary) || {};
      const todo = Number(sum.todoCount) || 0;
      const done = Number(sum.doneCount) || 0;
      toast(`已刷新飞书任务（待办 ${todo} · 已完成 ${done}）`, { type: 'ok' });
      broadcastSync('feishu');
      await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
    } catch (err) {
      toast(err.message || '刷新飞书任务失败', { type: 'error' });
      const fetched = await fetchFeishuTasks({ quiet: true });
      if (fetched && !((fetched.tasks || []).length) && !fetched.lastError) {
        S.feishu.lastFetchError = (err && err.message) || '刷新飞书任务失败';
      }
    } finally {
      feishuManualRefreshing = false;
      S.feishu.refreshing = Boolean(S.feishu.data && S.feishu.data.refreshing);
      updateFeishuRefreshButtons();
      renderViewTabs();
      if (prefs.viewTab === 'feishu') renderFeishuTab();
      updateDrawerFeishuAfterFetch();
    }
  }
  function updateFeishuRefreshButtons() {
    const sum = currentFeishuSummary();
    const busy = Boolean(feishuManualRefreshing || S.feishu.refreshing || sum.refreshing);
    if (els.fsRefreshBtn) {
      els.fsRefreshBtn.classList.toggle('is-syncing', busy);
      els.fsRefreshBtn.disabled = Boolean(feishuManualRefreshing);
    }
    if (S.overflowMenuOpen) renderOverflowPopover();
  }
  async function linkFeishu(itemId, { guid, profile }) {
    const r = await act('/api/feishu/link', { id: itemId, guid, profile }, '已关联飞书任务');
    await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
    return r;
  }
  async function unlinkFeishu(itemId) {
    const r = await act('/api/feishu/unlink', { id: itemId }, '已断开飞书关联');
    await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
    return r;
  }
  async function importFeishuTask(task, btn) {
    if (btn) btn.disabled = true;
    try {
      const ws = scopeWorkspaceForCreate();
      const r = await api('/api/feishu/import', {
        method: 'POST',
        body: { guid: task.guid, profile: task.profile, workspace: ws || undefined },
      });
      broadcastSync('feishu');
      await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
      const created = r && r.item;
      if (created && created.id) {
        toast(r.existed ? `已存在关联卡片 ${created.id}` : `已加入看板 ${created.id}`, {
          type: 'ok',
          ms: 4200,
          action: { label: '查看', fn: () => openCardFromFeishu(created) },
        });
      }
      return r;
    } catch (err) {
      toast(err.message || '加入看板失败', { type: 'error' });
      if (btn) btn.disabled = false;
      throw err;
    }
  }
  async function openCardFromFeishu(cardRef) {
    if (!cardRef || !cardRef.id) return;
    if (getItem(cardRef.id)) { openDrawer(cardRef.id); return; }
    prefs.scopeMode = 'all';
    savePrefs();
    await refresh(true);
    if (getItem(cardRef.id)) openDrawer(cardRef.id);
    else toast(`未找到需求 ${cardRef.id}（可能已归档或删除）`);
  }
  async function startConversationForFeishuTask(task, btn) {
    if (!HAS_HOST || !SC || !SC.agent || typeof SC.agent.startConversation !== 'function') {
      toast('请在 Antigravity 中打开以新开会话');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const title = String(task.title || '飞书任务').slice(0, 120);
      const url = safeFeishuUrl(task.url);
      const lines = [`[飞书任务] ${task.title || task.guid}`];
      const meta = [task.profileLabel || task.profile, task.tasklistName ? `清单：${task.tasklistName}` : '', task.completed ? '已完成' : '待办'].filter(Boolean);
      if (meta.length) lines.push(`来源：${meta.join(' · ')}`);
      if (url) lines.push(`链接：${url}`);
      if (task.parentTitle) lines.push(`所属父任务：${task.parentTitle}`);
      if (task.description && String(task.description).trim()) {
        lines.push('', '任务描述：', String(task.description).trim().slice(0, 3000));
      }
      lines.push('', `请先阅读以上飞书任务要求并协助推进（飞书 guid: ${task.guid}，profile: ${task.profile}）。`);
      const resp = await SC.agent.startConversation(lines.join('\n'), title);
      const cid = findConvId(resp);
      toast('已为该飞书任务新开会话', { type: 'ok' });
      if (cid) openConversation(cid);
    } catch (err) {
      toast(err.message || '新开会话失败', { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function refreshSummaryHeuristic(item, btn) {
    if (!item) return;
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/items/summarize', { method: 'POST', body: { id: item.id } });
      if (D.parts && D.parts.aiSummary && r && r.item) {
        delete D.parts.aiSummary.dataset.dirty;
        D.parts.aiSummary.value = r.item.aiSummary || '';
        autoGrow(D.parts.aiSummary);
      }
      toast('摘要已刷新', { type: 'ok' });
      broadcastSync('store');
      await refresh(true);
    } catch (err) {
      toast(err.message || '刷新摘要失败', { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function refineSummaryWithAi(item, btn) {
    if (!HAS_HOST || !SC || !SC.agent || typeof SC.agent.sendMessage !== 'function') {
      toast('请在 Antigravity 中打开以请求 AI 精炼');
      return;
    }
    const targetConv = CONV || (latestSession(item) && latestSession(item).conversationId);
    if (!targetConv) {
      toast('当前没有可发送的会话，请先关联或打开一个会话');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const ps = itemPrompts(item);
      const promptLines = [
        `[需求看板] 请帮我为需求 ${item.id}「${item.title}」精炼一段简洁、完整、易扫读的中文总结（aiSummary，1-3 句话概括核心目标与关键范围，不要截断），并直接调用 kanban_update({ id: "${item.id}", aiSummary: "..." }) 写回看板。`,
      ];
      if (ps.length) {
        promptLines.push('用户原话参考：');
        for (const p of ps.slice(0, 6)) promptLines.push(`- ${String(p.text || '').slice(0, 500)}`);
      }
      await SC.agent.sendMessage(promptLines.join('\n'), targetConv);
      toast('已请求当前会话 AI 精炼摘要', { type: 'ok' });
    } catch (err) {
      toast(err.message || '发送失败', { type: 'error' });
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ topbar & overflow menu
  const els = {};

  function closeOverflowMenu() {
    if (!S.overflowMenuOpen) return;
    S.overflowMenuOpen = false;
    updateTopbarControls();
  }

  function renderOverflowPopover() {
    if (!els.overflowPop) return;
    clear(els.overflowPop);
    const cfg = currentSettings();
    const st = currentSyncStatus();
    const fsSum = currentFeishuSummary();
    const syncBusy = Boolean(S.manualSyncing || st.syncing);
    const fsBusy = Boolean(feishuManualRefreshing || S.feishu.refreshing || fsSum.refreshing);

    const syncSub = syncBusy ? '同步中…' : (st.lastSyncAt ? relTime(st.lastSyncAt) : '未同步');
    const fsSub = fsBusy ? '刷新中…' : (fsSum.fetchedAt ? relTime(fsSum.fetchedAt) : '未刷新');

    const autoCb = h('input', { type: 'checkbox', class: 'toggle-sw', checked: cfg.autoCaptureEnabled, disabled: S.savingSettings });
    autoCb.addEventListener('change', () => {
      const next = autoCb.checked;
      saveCaptureSettings(
        { autoCaptureEnabled: next },
        { syncNow: next, okMsg: next ? '已开启自动提取原话' : '已关闭自动提取原话' },
      );
    });

    const modeSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '自动提取模式' },
      [['per-conversation', '按会话聚合'], ['per-prompt', '每条原话建卡']].map(([val, label]) => h('button', {
        type: 'button',
        role: 'radio',
        'aria-pressed': String(cfg.autoCaptureMode === val),
        'aria-checked': String(cfg.autoCaptureMode === val),
        disabled: S.savingSettings,
        onclick: () => {
          if (cfg.autoCaptureMode === val) return;
          saveCaptureSettings(
            { autoCaptureMode: val },
            { okMsg: val === 'per-prompt' ? '已切换：每条原话建卡' : '已切换：按会话聚合' },
          );
        },
      }, label)));

    const feishuFilterSeg = h('div', { class: 'seg', role: 'group', 'aria-label': '飞书关联筛选' },
      [['all', '全部需求'], ['linked', '已关联飞书'], ['unlinked', '未关联飞书']].map(([val, label]) => h('button', {
        type: 'button',
        'aria-pressed': String(S.filter.feishu === val),
        onclick: () => {
          S.filter.feishu = val;
          updateTopbarControls();
          renderMain();
        },
      }, label)));

    const archCb = h('input', { type: 'checkbox', class: 'toggle-sw', checked: Boolean(prefs.showArchived) });
    archCb.addEventListener('change', () => {
      prefs.showArchived = archCb.checked;
      savePrefs();
      updateTopbarControls();
      refresh(true);
    });

    append(els.overflowPop, [
      h('div', { class: 'op-label' }, '同步与采集'),
      h('div', { class: 'op-sync-row' },
        h('button', {
          type: 'button',
          class: `op-item sync-btn ${syncBusy ? 'is-syncing' : ''}`,
          disabled: Boolean(S.manualSyncing),
          onclick: () => { closeOverflowMenu(); triggerManualSync({ force: false }); },
        }, h('span', { class: 'op-item-main' }, h('span', { class: 'sync-icon', 'aria-hidden': 'true' }, '↻'), '同步对话原话'),
        h('span', { class: 'op-item-sub' }, syncSub)),
        h('button', {
          type: 'button',
          class: 'op-rescan',
          title: '全量重扫历史会话原话',
          disabled: Boolean(S.manualSyncing),
          onclick: () => { closeOverflowMenu(); triggerManualSync({ force: true }); },
        }, '重扫')),
      h('label', { class: 'op-switch-row' }, h('span', null, '自动提取原话'), autoCb),
      h('div', { class: `op-seg-wrap ${cfg.autoCaptureEnabled ? '' : 'dim'}` }, modeSeg),
      h('button', {
        type: 'button',
        class: `op-item sync-btn ${fsBusy ? 'is-syncing' : ''}`,
        disabled: Boolean(feishuManualRefreshing),
        onclick: () => { closeOverflowMenu(); triggerFeishuRefresh(); },
      }, h('span', { class: 'op-item-main' }, h('span', { class: 'sync-icon', 'aria-hidden': 'true' }, '↻'), '刷新飞书任务'),
      h('span', { class: 'op-item-sub' }, fsSub)),

      h('div', { class: 'op-divider' }),
      h('div', { class: 'op-label' }, '筛选与显示'),
      h('div', { class: 'op-seg-wrap' }, feishuFilterSeg),
      h('label', { class: 'op-switch-row' }, h('span', null, '显示归档'), archCb),

      h('div', { class: 'op-divider' }),
      h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeOverflowMenu(); openDshImport(); },
      }, h('span', { class: 'op-item-main' }, '导入 DSH 历史看板')),
      h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeOverflowMenu(); openExport(); },
      }, h('span', { class: 'op-item-main' }, '导出 Markdown')),
    ]);
  }

  function renderViewTabs() {
    const mount = $('#view-tabs');
    if (!mount) return;
    const sum = currentFeishuSummary();
    const isKanban = prefs.viewTab !== 'feishu';
    const kanbanLabel = MODE === 'board' ? '看板' : '需求';
    const feishuLabel = MODE === 'board' ? '飞书任务' : '飞书';
    if (!els.tabKanbanBtn || !els.tabFeishuBtn) {
      clear(mount);
      els.tabKanbanBtn = h('button', {
        type: 'button',
        role: 'tab',
        'aria-pressed': String(isKanban),
        onclick: () => setViewTab('kanban'),
      }, kanbanLabel);
      els.tabFeishuCount = h('span', { class: 'tab-badge', hidden: true });
      els.tabFeishuWarn = h('span', { class: 'tab-warn-dot', hidden: true, title: '存在未授权的飞书账号' });
      els.tabFeishuBtn = h('button', {
        type: 'button',
        role: 'tab',
        'aria-pressed': String(!isKanban),
        onclick: () => setViewTab('feishu'),
      }, feishuLabel, els.tabFeishuCount, els.tabFeishuWarn);
      mount.appendChild(h('div', { class: 'seg', role: 'tablist', 'aria-label': '主视图切换' }, els.tabKanbanBtn, els.tabFeishuBtn));
    }
    els.tabKanbanBtn.setAttribute('aria-pressed', String(isKanban));
    els.tabFeishuBtn.setAttribute('aria-pressed', String(!isKanban));
    const hasCount = Boolean(sum.fetchedAt) || (sum.todoCount > 0 || sum.doneCount > 0);
    els.tabFeishuCount.hidden = !hasCount;
    if (hasCount) {
      els.tabFeishuCount.textContent = String(sum.todoCount || 0);
      els.tabFeishuCount.title = `飞书待办 ${sum.todoCount || 0} · 已完成 ${sum.doneCount || 0}`;
    }
    const warnCount = Number(sum.authWarningCount) || 0;
    els.tabFeishuWarn.hidden = warnCount <= 0;
    if (warnCount > 0) els.tabFeishuWarn.title = `${warnCount} 个飞书账号需要重新授权`;
  }

  function setViewTab(tab) {
    const next = tab === 'feishu' ? 'feishu' : 'kanban';
    const changed = prefs.viewTab !== next;
    prefs.viewTab = next;
    savePrefs();
    const app = $('#app');
    if (app) app.dataset.tab = next;
    closeOverflowMenu();
    renderViewTabs();
    updateTopbarControls();
    if (els.boardWrap) els.boardWrap.hidden = next !== 'kanban';
    if (els.aux) els.aux.hidden = next !== 'kanban';
    if (els.feishuWrap) els.feishuWrap.hidden = next !== 'feishu';
    if (next === 'feishu') {
      renderFeishuTab();
      if (!S.feishu.loadedOnce || changed || S.feishu.lastFetchError) {
        fetchFeishuTasks({ quiet: Boolean(S.feishu.data && (S.feishu.data.tasks || []).length) });
      }
    } else {
      if (!D.el) stopFeishuRefreshPoll();
      if (S.data) renderMain();
    }
  }

  function updateTopbarControls() {
    if (els.moreDot) els.moreDot.hidden = !hasActiveOverflowFilters();
    if (els.moreBtn) els.moreBtn.setAttribute('aria-expanded', String(S.overflowMenuOpen));
    if (els.overflowPop) {
      els.overflowPop.hidden = !S.overflowMenuOpen;
      if (S.overflowMenuOpen) {
        renderOverflowPopover();
        requestAnimationFrame(() => positionPopover(els.moreBtn, els.overflowPop, { maxWidth: 296 }));
      }
    }
    renderViewTabs();
  }

  // ------------------------------------------------------------------ skeleton
  function buildSkeleton() {
    const app = $('#app');
    app.dataset.mode = MODE;
    app.dataset.tab = prefs.viewTab;
    document.title = MODE === 'board' ? '需求看板' : '需求看板';
    renderViewTabs();

    // Shared kanban search input (placed in Row 1 on /board, Row 2 on /).
    els.search = h('input', {
      class: 'input sm',
      type: 'search',
      placeholder: '搜索…',
      'aria-label': '搜索需求',
    });
    els.search.addEventListener('input', () => {
      S.filter.query = els.search.value.trim();
      renderMain();
    });
    const searchBox = h('div', { class: 'search' },
      h('span', { html: ICON_SEARCH }),
      els.search,
      h('span', { class: 'kbd-hint' }, '/'));

    // Topbar right actions: compact and calm.
    const actions = clear($('#topbar-actions'));
    els.moreDot = h('span', { class: 'more-dot', hidden: true });
    els.moreBtn = h('button', {
      type: 'button',
      class: MODE === 'board' ? 'btn ghost icon more-btn' : 'btn ghost sm icon more-btn',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-label': '更多操作',
      title: '同步、筛选与工具',
      onclick: (e) => {
        e.stopPropagation();
        S.overflowMenuOpen = !S.overflowMenuOpen;
        updateTopbarControls();
      },
    }, '⋯', els.moreDot);

    els.overflowPop = h('div', {
      class: 'overflow-popover',
      role: 'menu',
      'aria-label': '更多操作',
      hidden: true,
      onclick: (e) => e.stopPropagation(),
    });
    document.body.appendChild(els.overflowPop);

    if (MODE === 'board') {
      append(actions, [
        searchBox,
        h('button', { type: 'button', class: 'btn primary', title: '新建需求 (N)', onclick: () => openCreate() }, '+ 新建'),
        els.moreBtn,
      ]);
    } else {
      append(actions, [
        h('button', { type: 'button', class: 'btn ghost sm icon', title: '新建需求 (N)', 'aria-label': '新建需求', onclick: () => openCreate() }, '+'),
        els.moreBtn,
      ]);
      // Aux Row 2: workspace dropdown + search input.
      const sub = clear($('#topbar-sub'));
      els.wsSelect = h('select', { class: 'select sm ws-select', 'aria-label': '项目范围' });
      els.wsSelect.addEventListener('change', () => {
        const val = els.wsSelect.value;
        if (val === '__all__') {
          prefs.scopeMode = 'all';
        } else if (val === '__current__') {
          prefs.scopeMode = 'current';
        } else if (val) {
          prefs.scopeMode = 'pick';
          prefs.pickedWorkspace = val;
        }
        savePrefs();
        els.wsSelect.blur();
        refresh(true);
      });
      append(sub, [els.wsSelect, searchBox]);
    }

    updateTopbarControls();

    // Main content.
    const main = clear($('#main'));
    if (MODE === 'board') {
      els.boardWrap = h('div', { class: 'board-wrap', hidden: prefs.viewTab !== 'kanban' });
      els.boardFilterBanner = h('div', { hidden: true });
      els.boardEmpty = h('div', { hidden: true });
      els.board = h('div', { class: 'board' });
      append(els.boardWrap, [els.boardFilterBanner, els.boardEmpty, els.board]);
      main.appendChild(els.boardWrap);
    } else {
      els.aux = h('div', { class: 'aux', hidden: prefs.viewTab !== 'kanban' });
      els.qaInput = h('input', {
        class: 'input',
        type: 'text',
        placeholder: '记一条需求，回车保存…',
        'aria-label': '记一条需求',
        maxlength: '200',
      });
      els.qaInput.addEventListener('keydown', async (e) => {
        if (e.key === 'Escape') { els.qaInput.blur(); return; }
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        const title = els.qaInput.value.trim();
        if (!title) return;
        els.qaInput.disabled = true;
        try {
          const r = await act('/api/items/create', {
            title,
            priority: 'p2',
            workspace: scopeWorkspaceForCreate() || undefined,
            conversationId: CONV || undefined,
          });
          els.qaInput.value = '';
          if (r && r.duplicate) toast(`已存在同名需求 ${r.item.id}`, { action: { label: '查看', fn: () => openDrawer(r.item.id) } });
          else if (r && r.item) toast(`已添加「${short(r.item.title, 20)}」`, { type: 'ok', action: { label: '详情', fn: () => openDrawer(r.item.id) } });
        } catch { /* toast shown */ } finally {
          els.qaInput.disabled = false;
          els.qaInput.focus();
        }
      });
      els.quickAdd = h('div', { class: 'quick-add' }, h('span', { class: 'plus', 'aria-hidden': 'true' }, '+'), els.qaInput);
      els.auxFilterBanner = h('div', { hidden: true });
      els.auxBody = h('div', { class: 'aux-sections' });
      append(els.aux, [els.quickAdd, els.auxFilterBanner, els.auxBody]);
      main.appendChild(els.aux);
    }

    // Dedicated Feishu Tasks view (shared by aux & board).
    els.fsAuthBanners = h('div', { class: 'fs-auth-banners' });
    els.fsProfilePills = h('div', { class: 'pills', role: 'group', 'aria-label': '飞书账号筛选' });
    els.fsStatusSeg = h('div', { class: 'seg', role: 'group', 'aria-label': '飞书任务状态' });
    els.fsTasklistSelect = h('select', { class: 'select sm fs-tl-select', 'aria-label': '飞书清单筛选' });
    els.fsTasklistSelect.addEventListener('change', () => {
      S.feishu.filter.tasklist = els.fsTasklistSelect.value || 'all';
      renderFeishuTree();
    });
    els.fsSearch = h('input', { class: 'input sm', type: 'search', placeholder: '搜索飞书任务…', 'aria-label': '搜索飞书任务' });
    els.fsSearch.addEventListener('input', () => {
      S.feishu.filter.query = els.fsSearch.value.trim();
      renderFeishuTree();
    });
    els.fsRefreshBtn = h('button', {
      type: 'button',
      class: 'btn sm ghost icon sync-btn',
      title: '刷新飞书任务',
      'aria-label': '刷新飞书任务',
      onclick: () => triggerFeishuRefresh(),
    }, h('span', { class: 'sync-icon', 'aria-hidden': 'true' }, '↻'));
    els.fsStatusLine = h('div', { class: 'fs-status-line' });
    els.fsTree = h('div', { class: 'fs-tree' });
    const fsView = h('div', { class: 'feishu-view' },
      els.fsAuthBanners,
      h('div', { class: 'fs-toolbar' },
        els.fsProfilePills,
        h('div', { class: 'fs-controls' },
          els.fsStatusSeg,
          els.fsTasklistSelect,
          h('div', { class: 'search' }, h('span', { html: ICON_SEARCH }), els.fsSearch, h('span', { class: 'kbd-hint' }, '/')),
          els.fsRefreshBtn)),
      els.fsStatusLine,
      els.fsTree);
    els.feishuWrap = h('div', { class: 'feishu-wrap', hidden: prefs.viewTab !== 'feishu' }, fsView);
    main.appendChild(els.feishuWrap);
  }

  function showFatal(err) {
    const main = $('#main');
    clear(main);
    main.appendChild(h('div', { class: 'loading' },
      h('span', null, `无法连接看板服务：${err && err.message ? err.message : err}`),
      h('button', { type: 'button', class: 'btn sm', onclick: () => location.reload() }, '重试')));
  }

  // ------------------------------------------------------------------ render
  function render() {
    if (!S.data) return;
    $('#app').removeAttribute('aria-busy');
    if (S.drag) { S.renderDeferred = true; return; }
    updateTopbarControls();
    renderScope();
    renderMain();
    refreshDrawer();
  }

  function renderScope() {
    const sc = S.data.scope || {};
    const ws = workspaces();
    const totalActive = ws.reduce((n, w) => n + ((w.counts && w.counts.active) || 0), 0);

    if (MODE === 'aux') {
      const sel = els.wsSelect;
      if (!sel || document.activeElement === sel) return;
      clear(sel);
      const hostWs = currentHostWorkspaceKey();
      const hostEntry = hostWs ? workspaceOf(hostWs) : null;
      const isHostSelected = Boolean(hostWs && !sc.all && sc.workspaceKey === hostWs);

      sel.appendChild(h('option', { value: '__all__', selected: Boolean(sc.all) }, `全部项目 (${totalActive})`));
      if (hostWs) {
        const hostName = (hostEntry && hostEntry.name) || workspaceName(hostWs);
        const hostActive = (hostEntry && hostEntry.counts && hostEntry.counts.active) || 0;
        sel.appendChild(h('option', {
          value: '__current__',
          selected: isHostSelected,
        }, `当前: ${hostName}${hostActive ? ` (${hostActive})` : ''}`));
      }
      if (!sc.all && sc.workspaceKey && sc.workspaceKey !== hostWs && !ws.some((w) => w.key === sc.workspaceKey)) {
        sel.appendChild(h('option', { value: sc.workspaceKey, selected: true }, sc.workspaceName || workspaceName(sc.workspaceKey)));
      }
      for (const w of ws) {
        if (hostWs && w.key === hostWs) continue;
        const active = (w.counts && w.counts.active) || 0;
        const selected = !sc.all && sc.workspaceKey === w.key;
        sel.appendChild(h('option', { value: w.key, selected }, `${w.name || workspaceName(w.key)}${active ? ` (${active})` : ''}`));
      }
      sel.title = sc.all
        ? '全部项目'
        : isHostSelected
          ? `当前项目：${(hostEntry && hostEntry.name) || workspaceName(hostWs)} (${hostWs})`
          : (sc.workspaceKey || '');
      return;
    }

    // Board: slim optional workspace pill strip when >1 workspace exists (or current workspace differs from others).
    const sub = $('#topbar-sub');
    if (!sub) return;
    clear(sub);
    const activeWs = ws.filter((w) => ((w.counts && w.counts.active) || 0) > 0 || (!sc.all && sc.workspaceKey === w.key));
    const displayWs = (activeWs.length > 1 ? activeWs : (ws.length > 1 ? ws : activeWs)).slice();
    if (!sc.all && sc.workspaceKey && !displayWs.some((w) => w.key === sc.workspaceKey)) {
      displayWs.unshift({ key: sc.workspaceKey, name: sc.workspaceName || workspaceName(sc.workspaceKey), counts: { active: 0 } });
    }
    if (displayWs.length <= 1 && (sc.all || ws.length <= 1)) return;

    const hostWs = currentHostWorkspaceKey();
    const strip = h('div', { class: 'ws-strip', role: 'group', 'aria-label': '项目切换' });
    const mkPill = (label, key, count) => {
      const pressed = key === '__all__'
        ? (prefs.scopeMode === 'all' || (prefs.scopeMode !== 'pick' && sc.all))
        : (!sc.all && sc.workspaceKey === key);
      return h('button', {
        type: 'button',
        class: 'pill',
        'aria-pressed': String(Boolean(pressed)),
        title: key === '__all__' ? '全部项目' : key,
        onclick: () => {
          if (key === '__all__') {
            prefs.scopeMode = 'all';
          } else if (hostWs && key === hostWs) {
            prefs.scopeMode = 'current';
            prefs.pickedWorkspace = '';
          } else {
            prefs.scopeMode = 'pick';
            prefs.pickedWorkspace = key;
          }
          savePrefs();
          refresh(true);
        },
      }, label, count > 0 ? h('span', { class: 'count' }, String(count)) : null);
    };
    strip.appendChild(mkPill('全部项目', '__all__', totalActive));
    for (const w of displayWs) {
      const active = (w.counts && w.counts.active) || 0;
      strip.appendChild(mkPill(w.name || workspaceName(w.key), w.key, active));
    }
    sub.appendChild(strip);
  }

  function renderFilterBanner(mount) {
    if (!mount) return;
    clear(mount);
    const chips = [];
    if (S.filter.feishu === 'linked') chips.push('已关联飞书');
    else if (S.filter.feishu === 'unlinked') chips.push('未关联飞书');
    if (prefs.showArchived) chips.push('含已归档');
    if (!chips.length) { mount.hidden = true; return; }
    mount.hidden = false;
    mount.appendChild(h('div', { class: 'filter-banner' },
      h('span', null, `当前显示：${chips.join(' · ')}`),
      h('span', { class: 'spacer' }),
      h('button', {
        type: 'button',
        class: 'btn xs ghost',
        onclick: () => {
          const needRefresh = Boolean(prefs.showArchived);
          S.filter.feishu = 'all';
          prefs.showArchived = false;
          savePrefs();
          updateTopbarControls();
          if (needRefresh) refresh(true);
          else renderMain();
        },
      }, '重置')));
  }

  function renderMain() {
    if (!S.data) return;
    if (els.boardWrap) els.boardWrap.hidden = prefs.viewTab !== 'kanban';
    if (els.aux) els.aux.hidden = prefs.viewTab !== 'kanban';
    if (els.feishuWrap) els.feishuWrap.hidden = prefs.viewTab !== 'feishu';
    if (prefs.viewTab === 'feishu') {
      renderFeishuTab();
      return;
    }
    if (MODE === 'board') {
      renderFilterBanner(els.boardFilterBanner);
      renderBoard();
      return;
    }
    renderFilterBanner(els.auxFilterBanner);
    renderAux();
  }

  // ------------------------------------------------------------------ card (3-part calm anatomy)
  function card(item, { draggable = false } = {}) {
    const isCurConv = isCurrentConvItem(item);
    const el = h('article', {
      class: `card st-card-${item.status} ${isCurConv ? 'is-current-conv' : ''} ${S.drawerId === item.id ? 'selected' : ''}`,
      tabindex: '0',
      dataset: { id: item.id },
      title: `${item.id} · ${item.title}`,
      'aria-label': `${item.id} ${item.title}`,
    });
    el.addEventListener('click', () => openDrawer(item.id));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === el) openDrawer(item.id); });

    const rerenderView = () => {
      if (MODE === 'board') renderBoard();
      else renderAux();
    };

    const showWs = prefs.scopeMode === 'all' || (S.data && S.data.scope && S.data.scope.all);
    const running = (item.sessions || []).some((s) => isRunning(s.conversationId));
    const ft = item.feishuTask && item.feishuTask.guid ? item.feishuTask : null;

    // Part 1: Quiet Meta Row (11.5px muted — only meaningful signals)
    let feishuPill = null;
    if (ft) {
      const isDone = Boolean(ft.completed || ft.status === 'done');
      const localDone = item.status === 'done' || item.status === 'archived';
      const mismatch = isDone !== localDone;
      const url = safeFeishuUrl(ft.url);
      const pillLabel = isDone ? (url ? '飞书 · 已完成 ↗' : '飞书 · 已完成') : (url ? '飞书 · 待办 ↗' : '飞书 · 待办');
      const pillTitle = [
        ft.title || '',
        ft.tasklistName ? `清单：${ft.tasklistName}` : '',
        mismatch ? (isDone ? '飞书已完成但本地未完成' : '本地已完成但飞书仍待办') : '',
      ].filter(Boolean).join(' · ');
      const dot = mismatch ? h('span', { class: 'fs-mismatch-dot', title: isDone ? '飞书已完成，本地未完成' : '本地已完成，飞书待办' }) : null;
      feishuPill = url
        ? h('a', {
          class: `fs-card-pill ${isDone ? 'done' : 'todo'}`,
          href: url,
          target: '_blank',
          rel: 'noopener noreferrer',
          title: pillTitle || '在飞书中打开任务',
          onclick: (e) => e.stopPropagation(),
        }, pillLabel, dot)
        : h('span', { class: `fs-card-pill ${isDone ? 'done' : 'todo'}`, title: pillTitle }, pillLabel, dot);
    }

    const metaRow = h('div', { class: 'card-meta' },
      isCurConv ? h('span', { class: 'cur-conv-chip', title: '与当前会话关联' }, '当前会话') : null,
      (item.priority === 'p0' || item.priority === 'p1') ? prioBadge(item.priority) : null,
      item.status === 'blocked' ? h('span', { class: 'status-chip st-blocked' }, '阻塞') : null,
      item.status === 'review' ? h('span', { class: 'status-chip st-review' }, '待验收') : null,
      item.status === 'archived' ? h('span', { class: 'status-chip st-archived' }, '已归档') : null,
      running ? h('span', { class: 'run-chip', title: '关联会话正在运行' }, h('span', { class: 'run-dot running' }), '运行中') : null,
      item.stale ? h('span', { class: 'stale-chip', title: '超过 3 天未更新' }, '久未更新') : null,
      feishuPill,
      showWs ? h('span', { class: 'card-ws', title: item.workspaceKey }, workspaceName(item.workspaceKey)) : null,
      h('span', { class: 'spacer' }),
      item.updatedAt ? h('span', { class: 'card-time', title: absTime(item.updatedAt) }, relTime(item.updatedAt)) : null);

    // Part 2: Crisp Content (100% unclipped, zero redundancy, zero empty placeholders)
    const titleEl = h('div', { class: 'card-title' }, item.title);

    const cardSum = cardSummaryText(item);
    const summaryEl = cardSum
      ? h('div', { class: 'ai-summary' },
        h('div', { class: 'ai-sum-text' }, expandableText(cardSum, `sum:${item.id}`, 220, rerenderView, '展开全文')))
      : null;

    let calloutEl = null;
    if (item.status === 'blocked' && item.blocker && String(item.blocker).trim()) {
      calloutEl = h('div', { class: 'card-callout block' },
        h('span', { class: 'callout-text' }, h('b', null, '阻塞：'), expandableText(String(item.blocker).trim(), `blk:${item.id}`, 160, rerenderView)));
    } else if (item.nextStep && String(item.nextStep).trim() && item.status !== 'done' && item.status !== 'archived') {
      calloutEl = h('div', { class: 'card-callout' },
        h('span', { class: 'callout-text' }, h('b', null, '下一步：'), expandableText(String(item.nextStep).trim(), `next:${item.id}`, 160, rerenderView)));
    }

    let suggestEl = null;
    const suggs = suggestionsForItem(item);
    if (suggs.length) {
      const s = suggs[0];
      const linkBtn = h('button', {
        type: 'button',
        class: 'btn xs',
        title: s.reason ? `匹配依据：${s.reason}` : '关联该飞书任务',
        onclick: async (e) => {
          e.stopPropagation();
          linkBtn.disabled = true;
          try { await linkFeishu(item.id, { guid: s.guid, profile: s.profile }); } catch { linkBtn.disabled = false; }
        },
      }, '关联');
      suggestEl = h('div', { class: 'fs-suggest-row', onclick: (e) => e.stopPropagation() },
        h('span', { class: 'fs-suggest-text' }, '关联飞书：', expandableText(s.title || '', `sugg:${item.id}:${s.guid}`, 90, rerenderView)),
        linkBtn);
    }

    // Part 3: Minimal Action Footer (left: prompts toggle; right: <= 2 quiet actions)
    const ps = itemPrompts(item);
    const promptsExpanded = ps.length > 0 && S.expandedPrompts.has(item.id);
    const promptBtn = ps.length > 0
      ? h('button', {
        type: 'button',
        class: 'prompt-fold-btn',
        'aria-expanded': String(promptsExpanded),
        title: promptsExpanded ? '收起原话' : `展开查看全部 ${ps.length} 条原话`,
        onclick: (e) => {
          e.stopPropagation();
          e.preventDefault();
          if (promptsExpanded) S.expandedPrompts.delete(item.id);
          else S.expandedPrompts.add(item.id);
          rerenderView();
        },
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); },
      }, `${promptsExpanded ? '▾' : '▸'} 原话 (${ps.length})`)
      : null;

    const linked = latestSession(item);
    const rightActs = [];
    if (TODO_STATUSES.includes(item.status)) {
      rightActs.push(h('button', {
        type: 'button',
        class: 'btn xs ghost',
        onclick: (e) => { e.stopPropagation(); startItem(item); },
      }, '开始'));
      if (linked && linked.conversationId !== CONV) {
        rightActs.push(h('button', {
          type: 'button',
          class: 'btn xs ghost',
          title: `跳转到会话：${sessionTitle(linked)}`,
          onclick: (e) => { e.stopPropagation(); openConversation(linked.conversationId); },
        }, '跳转会话'));
      }
    } else if (DOING_STATUSES.includes(item.status)) {
      if (MODE === 'aux' && CONV) {
        rightActs.push(h('button', {
          type: 'button',
          class: 'btn xs ghost',
          title: '发送需求上下文到当前会话继续推进',
          onclick: (e) => { e.stopPropagation(); sendItemToSession(item, CONV, '已发送到当前会话').catch(() => {}); },
        }, '继续'));
        if (linked && linked.conversationId !== CONV) {
          rightActs.push(h('button', {
            type: 'button',
            class: 'btn xs ghost',
            title: `跳转到会话：${sessionTitle(linked)}`,
            onclick: (e) => { e.stopPropagation(); openConversation(linked.conversationId); },
          }, '跳转'));
        }
      } else if (linked) {
        rightActs.push(h('button', {
          type: 'button',
          class: 'btn xs ghost',
          title: `跳转到会话：${sessionTitle(linked)}`,
          onclick: (e) => { e.stopPropagation(); openConversation(linked.conversationId); },
        }, '跳转会话'));
      }
      rightActs.push(h('button', {
        type: 'button',
        class: 'check-btn',
        title: '标记已完成',
        'aria-label': '标记已完成',
        onclick: (e) => { e.stopPropagation(); completeItem(item); },
      }, '✓'));
    } else if (linked) {
      rightActs.push(h('button', {
        type: 'button',
        class: 'btn xs ghost',
        title: `跳转到会话：${sessionTitle(linked)}`,
        onclick: (e) => { e.stopPropagation(); openConversation(linked.conversationId); },
      }, '跳转会话'));
    }

    const footEl = (promptBtn || rightActs.length)
      ? h('div', { class: 'card-foot' },
        promptBtn,
        h('span', { class: 'spacer' }),
        rightActs.length ? h('div', { class: 'card-actions' }, rightActs) : null)
      : null;

    // Expanded inline verbatim prompts
    let promptListEl = null;
    if (promptsExpanded) {
      const showAll = ps.length <= 5 || S.expandedAllPrompts.has(item.id);
      promptListEl = h('div', {
        class: 'prompt-inline-list',
        onclick: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        ondragstart: (e) => { e.preventDefault(); e.stopPropagation(); },
      });
      const renderEntry = (p, idx) => {
        const isLatest = ps.length > 1 && idx === ps.length - 1;
        const canSplit = Boolean(p.id) && !p.synthetic;
        const timeLabel = p.ts ? relTime(p.ts) : '';
        const splitBtn = canSplit
          ? h('button', {
            type: 'button',
            class: 'btn xs ghost pe-split',
            title: '将这条原话拆成一张独立需求卡片',
            onclick: (e) => { e.stopPropagation(); splitPrompt(item, p, splitBtn); },
          }, '↗ 拆卡')
          : null;
        return h('div', { class: `prompt-quote ${isLatest ? 'latest' : ''}` },
          h('div', { class: 'pe-meta' },
            h('span', { class: 'pe-idx' }, idx === 0 ? '初始原话' : `追问 #${idx + 1}`),
            isLatest ? h('span', { class: 'pe-latest-tag' }, '最新') : null,
            timeLabel ? h('span', { title: absTime(p.ts) }, timeLabel) : null,
            h('span', { class: 'spacer' }),
            splitBtn),
          h('div', { class: 'pq-text' }, p.text));
      };
      if (showAll) {
        for (let i = 0; i < ps.length; i += 1) promptListEl.appendChild(renderEntry(ps[i], i));
        if (ps.length > 5) {
          promptListEl.appendChild(h('button', {
            type: 'button',
            class: 'prompt-expand-all',
            onclick: (e) => { e.stopPropagation(); S.expandedAllPrompts.delete(item.id); rerenderView(); },
          }, '仅看初始与最近 3 条'));
        }
      } else {
        promptListEl.appendChild(renderEntry(ps[0], 0));
        promptListEl.appendChild(h('button', {
          type: 'button',
          class: 'prompt-expand-all',
          onclick: (e) => { e.stopPropagation(); S.expandedAllPrompts.add(item.id); rerenderView(); },
        }, `展开全部 ${ps.length} 条原话（另有 ${ps.length - 4} 条）`));
        for (let i = ps.length - 3; i < ps.length; i += 1) promptListEl.appendChild(renderEntry(ps[i], i));
      }
    }

    append(el, [metaRow, titleEl, summaryEl, calloutEl, suggestEl, footEl, promptListEl]);

    if (draggable) {
      el.draggable = true;
      el.addEventListener('dragstart', (e) => {
        if (e.target && e.target.closest && e.target.closest('.prompt-inline-list, button, a')) {
          e.preventDefault();
          return;
        }
        onDragStart(e, item);
      });
      el.addEventListener('dragend', onDragEnd);
    }
    return el;
  }

  // ------------------------------------------------------------------ aux pane (unified single focused flow)
  function sortDoingGroup(list) {
    return list.slice().sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status])
      || (PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority))
      || ((a.order || 0) - (b.order || 0)));
  }
  function sortTodoGroup(list) {
    return list.slice().sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status])
      || (PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority))
      || ((a.order || 0) - (b.order || 0)));
  }
  function sortDoneGroup(list) {
    return list.slice().sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status])
      || String(b.completedAt || b.updatedAt || '').localeCompare(String(a.completedAt || a.updatedAt || '')));
  }

  function renderAux(container = els.auxBody) {
    if (!container) return;
    clear(container);
    const allItems = items();
    if (!allItems.length) {
      container.appendChild(h('div', { class: 'list-empty list-empty-rich' },
        h('div', { class: 'ler-title' }, '还没有需求'),
        h('div', { class: 'ler-desc' }, '可以直接在上方输入记录，或从现有对话同步原话。'),
        h('div', { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn sm primary', onclick: () => triggerManualSync({ force: false }) }, '↻ 同步对话原话'),
          h('button', { type: 'button', class: 'btn sm', onclick: () => openCreate() }, '+ 新建需求'))));
      return;
    }

    const visible = allItems.filter(matchesFilters);
    const inProjectScope = !(S.data && S.data.scope && S.data.scope.all);
    const curConvGroup = CONV
      ? sortDoingGroup(visible.filter((i) => ACTIVE_STATUSES.includes(i.status) && isCurrentConvItem(i)))
      : [];
    const curConvIds = new Set(curConvGroup.map((i) => i.id));
    const doingGroup = sortDoingGroup(visible.filter((i) => DOING_STATUSES.includes(i.status) && !curConvIds.has(i.id)));
    const todoGroup = sortTodoGroup(visible.filter((i) => TODO_STATUSES.includes(i.status) && !curConvIds.has(i.id)));
    const doneGroup = sortDoneGroup(visible.filter((i) => i.status === 'done' || (prefs.showArchived && i.status === 'archived')));

    if (!curConvGroup.length && !doingGroup.length && !todoGroup.length && !doneGroup.length) {
      container.appendChild(h('div', { class: 'list-empty list-empty-rich' },
        h('div', { class: 'ler-title' }, '没有符合筛选条件的需求'),
        h('div', { class: 'empty-actions' },
          h('button', {
            type: 'button',
            class: 'btn sm',
            onclick: () => {
              S.filter.query = '';
              S.filter.feishu = 'all';
              if (els.search) els.search.value = '';
              updateTopbarControls();
              renderMain();
            },
          }, '清除筛选'))));
      return;
    }

    // 0. 当前会话 (N) — always visible at top when opened alongside a conversation
    if (curConvGroup.length) {
      const sec = h('section', { class: 'aux-section', 'aria-label': '当前会话' },
        h('div', { class: 'section-head' },
          h('span', { class: 'section-title' }, h('span', { class: 'section-dot current' }), '当前会话', h('span', { class: 'section-count' }, `(${curConvGroup.length})`))),
        h('div', { class: 'list' }, curConvGroup.slice(0, 50).map((it) => card(it))));
      container.appendChild(sec);
    }

    const doingTitle = CONV && inProjectScope ? '本项目进行中' : '进行中';
    const todoTitle = CONV && inProjectScope ? '本项目待办' : '待办';

    // 1. ▾/▸ (本项目)进行中 (N) — expanded by default, collapsible + auto-expands when searching
    if (doingGroup.length) {
      const open = Boolean(!prefs.auxDoingCollapsed || S.filter.query);
      const head = h('div', { class: 'section-head' },
        h('button', {
          type: 'button',
          class: 'collapse-btn',
          'aria-expanded': String(open),
          onclick: () => {
            prefs.auxDoingCollapsed = open;
            savePrefs();
            renderAux(container);
          },
        },
        h('span', { class: 'chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { class: 'section-dot doing' }),
        doingTitle,
        h('span', { class: 'section-count' }, `(${doingGroup.length})`)));
      const sec = h('section', { class: 'aux-section', 'aria-label': doingTitle }, head);
      if (open) {
        sec.appendChild(h('div', { class: 'list' }, doingGroup.slice(0, 100).map((it) => card(it))));
      }
      container.appendChild(sec);
    }

    // 2. ▾/▸ (本项目)待办 (N) — expanded by default, collapsible + auto-expands when searching
    if (todoGroup.length) {
      const open = Boolean(!prefs.auxTodoCollapsed || S.filter.query);
      const head = h('div', { class: 'section-head' },
        h('button', {
          type: 'button',
          class: 'collapse-btn',
          'aria-expanded': String(open),
          onclick: () => {
            prefs.auxTodoCollapsed = open;
            savePrefs();
            renderAux(container);
          },
        },
        h('span', { class: 'chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { class: 'section-dot todo' }),
        todoTitle,
        h('span', { class: 'section-count' }, `(${todoGroup.length})`)));
      const sec = h('section', { class: 'aux-section', 'aria-label': todoTitle }, head);
      if (open) {
        sec.appendChild(h('div', { class: 'list' }, todoGroup.slice(0, 100).map((it) => card(it))));
      }
      container.appendChild(sec);
    }

    // 3. ▸ 已完成 (N) — collapsed by default, auto-expands when searching
    if (doneGroup.length) {
      const open = Boolean(prefs.auxDoneOpen || S.filter.query);
      const doneOnlyCount = doneGroup.filter((i) => i.status === 'done').length;
      const head = h('div', { class: 'section-head' },
        h('button', {
          type: 'button',
          class: 'collapse-btn',
          'aria-expanded': String(open),
          onclick: () => {
            prefs.auxDoneOpen = !open;
            savePrefs();
            renderAux(container);
          },
        },
        h('span', { class: 'chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { class: 'section-dot done' }),
        '已完成',
        h('span', { class: 'section-count' }, `(${doneGroup.length})`)),
        h('span', { class: 'spacer' }));
      if (open && doneOnlyCount > 0) {
        const archBtn = h('button', { type: 'button', class: 'btn xs ghost', title: '归档已完成需求' }, '归档已完成');
        archBtn.addEventListener('click', () => confirmInline(archBtn, `归档 ${doneOnlyCount} 项`, () => {
          const sc = S.data.scope || {};
          act('/api/items/archive', { archiveDoneOlderThanDays: 0, workspace: sc.all ? undefined : sc.workspaceKey }, '已归档已完成需求');
        }));
        head.appendChild(archBtn);
      }
      const sec = h('section', { class: 'aux-section', 'aria-label': '已完成' }, head);
      if (open) {
        sec.appendChild(h('div', { class: 'list' }, doneGroup.slice(0, 100).map((it) => card(it))));
      }
      container.appendChild(sec);
    }
  }

  // ------------------------------------------------------------------ board view (3 spacious columns)
  const BOARD_COLUMNS = [
    {
      id: 'todo',
      label: '待办',
      dropStatus: 'todo',
      dotCls: 'col-todo',
      match: (i) => TODO_STATUSES.includes(i.status),
      sort: (a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || ((a.order || 0) - (b.order || 0)),
    },
    {
      id: 'doing',
      label: '进行中',
      dropStatus: 'doing',
      dotCls: 'col-doing',
      match: (i) => DOING_STATUSES.includes(i.status),
      sort: (a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || ((a.order || 0) - (b.order || 0)),
    },
    {
      id: 'done',
      label: '已完成',
      dropStatus: 'done',
      dotCls: 'col-done',
      match: (i) => i.status === 'done' || (prefs.showArchived && i.status === 'archived'),
      sort: (a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || ((a.order || 0) - (b.order || 0)),
    },
  ];

  function renderBoard() {
    if (!els.board) return;
    const colScroll = {};
    for (const body of els.board.querySelectorAll('.col-body')) colScroll[body.dataset.col] = body.scrollTop;
    clear(els.board);
    const allItems = items();
    if (!allItems.length) {
      els.board.hidden = true;
      els.boardEmpty.hidden = false;
      clear(els.boardEmpty);
      els.boardEmpty.appendChild(h('div', { class: 'board-empty-hero' },
        h('div', { class: 'beh-icon', 'aria-hidden': 'true' }, '✓'),
        h('div', { class: 'beh-title' }, '当前范围还没有需求'),
        h('div', { class: 'beh-desc' }, '可一键同步现有 Antigravity 对话中的用户原话，或手动新建一条需求。'),
        h('div', { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn primary', onclick: () => triggerManualSync({ force: false }) }, '↻ 同步对话原话'),
          h('button', { type: 'button', class: 'btn', onclick: () => openCreate() }, '+ 新建需求'))));
      return;
    }

    const filtered = allItems.filter(matchesFilters);
    if (!filtered.length && (S.filter.query || S.filter.feishu !== 'all')) {
      els.board.hidden = true;
      els.boardEmpty.hidden = false;
      clear(els.boardEmpty);
      els.boardEmpty.appendChild(h('div', { class: 'board-empty-hero' },
        h('div', { class: 'beh-title' }, '没有符合筛选条件的需求'),
        h('div', { class: 'beh-desc' }, '试试修改搜索词或清除筛选条件。'),
        h('div', { class: 'empty-actions' },
          h('button', {
            type: 'button',
            class: 'btn',
            onclick: () => {
              S.filter.query = '';
              S.filter.feishu = 'all';
              if (els.search) els.search.value = '';
              updateTopbarControls();
              renderMain();
            },
          }, '清除筛选'))));
      return;
    }

    els.boardEmpty.hidden = true;
    els.board.hidden = false;

    for (const def of BOARD_COLUMNS) {
      const colItems = filtered.filter(def.match).sort(def.sort);
      const isDoneCol = def.id === 'done';
      const collapsed = isDoneCol && prefs.doneCollapsed;
      const col = h('section', {
        class: `column ${collapsed ? 'collapsed' : ''}`,
        dataset: { col: def.id, status: def.dropStatus },
        'aria-label': def.label,
      });

      const head = h('div', { class: 'col-head' });
      if (isDoneCol) {
        head.appendChild(h('button', {
          type: 'button',
          class: 'col-toggle',
          'aria-expanded': String(!collapsed),
          title: collapsed ? '展开已完成列' : '收起已完成列',
          onclick: () => { prefs.doneCollapsed = !prefs.doneCollapsed; savePrefs(); renderBoard(); },
        },
        h('span', { class: 'chev', 'aria-hidden': 'true' }, collapsed ? '▸' : '▾'),
        h('span', { class: `col-dot ${def.dotCls}` }),
        h('span', { class: 'col-name' }, def.label),
        h('span', { class: 'col-count' }, String(colItems.length))));
        head.appendChild(h('span', { class: 'spacer' }));
        const doneOnlyCount = colItems.filter((i) => i.status === 'done').length;
        if (!collapsed && doneOnlyCount > 0) {
          const arch = h('button', { type: 'button', class: 'btn xs ghost', title: '归档全部已完成需求' }, '归档已完成');
          arch.addEventListener('click', () => confirmInline(arch, `归档 ${doneOnlyCount} 项`, () => {
            const sc = S.data.scope || {};
            act('/api/items/archive', { archiveDoneOlderThanDays: 0, workspace: sc.all ? undefined : sc.workspaceKey }, '已归档已完成需求');
          }));
          head.appendChild(arch);
        }
      } else {
        append(head, [
          h('span', { class: `col-dot ${def.dotCls}` }),
          h('span', { class: 'col-name' }, def.label),
          h('span', { class: 'col-count' }, String(colItems.length)),
          h('span', { class: 'spacer' }),
          h('button', {
            type: 'button',
            class: 'btn xs ghost icon',
            title: `在「${def.label}」新建需求`,
            'aria-label': `在${def.label}新建需求`,
            onclick: () => openCreate({ status: def.dropStatus }),
          }, '+'),
        ]);
      }
      col.appendChild(head);

      if (!collapsed) {
        const body = h('div', { class: 'col-body', dataset: { col: def.id, status: def.dropStatus } });
        if (!colItems.length) {
          body.appendChild(h('div', { class: 'col-empty' }, '拖拽卡片到这里'));
        } else {
          for (const item of colItems) body.appendChild(card(item, { draggable: item.status !== 'archived' }));
        }
        col.appendChild(body);
        col.addEventListener('dragover', (e) => onDragOver(e, col, body, def.dropStatus));
        col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) clearDropMarkers(); });
        col.addEventListener('drop', (e) => onDrop(e, def.dropStatus));
        if (colScroll[def.id]) body.scrollTop = colScroll[def.id];
      } else {
        col.addEventListener('dragover', (e) => {
          if (!S.drag) return;
          e.preventDefault();
          col.classList.add('drop-target');
          S.drag.target = { status: def.dropStatus };
        });
        col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) clearDropMarkers(); });
        col.addEventListener('drop', (e) => onDrop(e, def.dropStatus));
      }
      els.board.appendChild(col);
    }

    els.board.style.gridTemplateColumns = prefs.doneCollapsed
      ? 'minmax(280px, 1fr) minmax(280px, 1fr) 168px'
      : 'repeat(3, minmax(280px, 1fr))';
  }

  // ------------------------------------------------------------------ drag & drop (3-column)
  let dropLine = null;
  function clearDropMarkers() {
    if (dropLine) { dropLine.remove(); dropLine = null; }
    if (els.board) {
      for (const c of els.board.querySelectorAll('.column.drop-target')) c.classList.remove('drop-target');
    }
    if (S.drag) S.drag.target = null;
  }
  function onDragStart(e, item) {
    S.drag = { id: item.id, from: item.status, target: null };
    try { e.dataTransfer.setData('text/plain', item.id); e.dataTransfer.effectAllowed = 'move'; } catch { /* ignore */ }
    const el = e.currentTarget;
    requestAnimationFrame(() => el.classList.add('dragging'));
  }
  function onDragEnd(e) {
    e.currentTarget.classList.remove('dragging');
    clearDropMarkers();
    S.drag = null;
    if (S.renderDeferred) { S.renderDeferred = false; render(); }
  }
  function onDragOver(e, col, body, status) {
    if (!S.drag) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    for (const c of els.board.querySelectorAll('.column.drop-target')) if (c !== col) c.classList.remove('drop-target');
    col.classList.add('drop-target');
    const cards = [...body.querySelectorAll('.card')].filter((c) => c.dataset.id !== S.drag.id);
    let before = null;
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = c; break; }
    }
    if (!dropLine) dropLine = h('div', { class: 'drop-line' });
    const empty = body.querySelector('.col-empty');
    if (before) body.insertBefore(dropLine, before);
    else if (empty) body.insertBefore(dropLine, empty);
    else body.appendChild(dropLine);
    const after = before ? before.previousElementSibling : cards[cards.length - 1];
    S.drag.target = {
      status,
      beforeId: before ? before.dataset.id : undefined,
      afterId: !before && after && after.classList && after.classList.contains('card') ? after.dataset.id : undefined,
    };
  }
  async function onDrop(e, status) {
    e.preventDefault();
    const drag = S.drag;
    const target = drag && drag.target ? drag.target : { status };
    clearDropMarkers();
    if (!drag) return;
    const item = getItem(drag.id);
    if (!item) return;
    if (target.beforeId === item.id || target.afterId === item.id) return;

    const list = items();
    const sameStatusItems = list
      .filter((i) => i.status === target.status && i.id !== item.id)
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    let newOrder;
    const beforeIdx = target.beforeId ? sameStatusItems.findIndex((i) => i.id === target.beforeId) : -1;
    if (beforeIdx >= 0) {
      const below = sameStatusItems[beforeIdx];
      const above = sameStatusItems[beforeIdx - 1];
      newOrder = above ? ((above.order || 0) + (below.order || 0)) / 2 : (below ? (below.order || 0) - 1 : 0);
    } else {
      const last = sameStatusItems[sameStatusItems.length - 1];
      newOrder = last ? (last.order || 0) + 1 : 1;
    }

    const prevStatus = item.status;
    item.status = target.status;
    item.order = newOrder;
    S.data.items = list.slice().sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || ((a.order || 0) - (b.order || 0)));
    S.drag = null;
    S.renderDeferred = false;
    render();

    const body = { id: item.id };
    if (target.status !== prevStatus) body.status = target.status;
    const sameWsBefore = beforeIdx >= 0
      ? sameStatusItems.slice(beforeIdx).find((i) => i.workspaceKey === item.workspaceKey)
      : null;
    const afterIdx = !sameWsBefore && target.afterId ? sameStatusItems.findIndex((i) => i.id === target.afterId) : -1;
    const sameWsAfter = afterIdx >= 0
      ? sameStatusItems.slice(0, afterIdx + 1).reverse().find((i) => i.workspaceKey === item.workspaceKey)
      : null;
    if (sameWsBefore) body.beforeId = sameWsBefore.id;
    else if (sameWsAfter) body.afterId = sameWsAfter.id;

    try {
      await act('/api/items/reorder', body, prevStatus !== target.status ? `已移至「${STATUS_LABELS[target.status]}」` : '');
    } catch { refresh(true); }
  }

  // ------------------------------------------------------------------ Feishu Tasks tab
  function feishuTaskKeyOf(t) {
    return (t && t.key) || `${(t && t.profile) || ''}:${(t && t.guid) || ''}`;
  }

  function taskMatchesTasklist(task, selected) {
    if (!selected || selected === 'all') return true;
    const guids = Array.isArray(task.tasklistGuids) && task.tasklistGuids.length
      ? task.tasklistGuids
      : (task.tasklistGuid ? [task.tasklistGuid] : []);
    if (selected === '__none__') return guids.length === 0 && !task.tasklistName;
    const sep = selected.indexOf(':');
    if (sep > 0) {
      const p = selected.slice(0, sep);
      const g = selected.slice(sep + 1);
      return task.profile === p && (guids.includes(g) || task.tasklistGuid === g);
    }
    return guids.includes(selected) || task.tasklistGuid === selected;
  }

  /**
   * Builds a safe same-profile Parent -> Subtask forest.
   * - Includes `contextOnly` ancestor headers only when they lead to a visible task.
   * - Never links tasks across different profiles.
   * - Breaks cycles safely without dropping any task.
   */
  function buildFeishuTree(filteredTasks, allTasks, contextTasks) {
    const lookup = new Map();
    for (const t of contextTasks || []) {
      const k = feishuTaskKeyOf(t);
      if (t && t.profile && t.guid && !lookup.has(k)) lookup.set(k, { ...t, key: k, contextOnly: true });
    }
    for (const t of allTasks || []) {
      const k = feishuTaskKeyOf(t);
      if (t && t.profile && t.guid) lookup.set(k, { ...t, key: k });
    }

    const nodes = new Map();
    for (const t of filteredTasks || []) {
      const k = feishuTaskKeyOf(t);
      if (!t || !t.profile || !t.guid) continue;
      nodes.set(k, { task: { ...t, key: k, contextOnly: false }, key: k, children: [] });
    }

    for (const entry of [...nodes.values()]) {
      const seen = new Set([entry.key]);
      let cur = entry.task;
      let hops = 0;
      while (cur && cur.parentTaskGuid && hops < 16) {
        hops += 1;
        const pKey = `${cur.profile}:${cur.parentTaskGuid}`;
        if (seen.has(pKey)) break;
        seen.add(pKey);
        if (nodes.has(pKey)) {
          cur = nodes.get(pKey).task;
          continue;
        }
        const ancestor = lookup.get(pKey);
        if (!ancestor || ancestor.profile !== cur.profile) break;
        nodes.set(pKey, { task: { ...ancestor, key: pKey, contextOnly: true }, key: pKey, children: [] });
        cur = ancestor;
      }
    }

    const parentOf = new Map();
    const wouldCycle = (parentKey, childKey) => {
      let cur = parentKey;
      const seen = new Set();
      while (cur) {
        if (cur === childKey) return true;
        if (seen.has(cur)) return true;
        seen.add(cur);
        cur = parentOf.get(cur) || null;
      }
      return false;
    };

    for (const node of nodes.values()) {
      const pg = node.task.parentTaskGuid;
      if (!pg) continue;
      const pKey = `${node.task.profile}:${pg}`;
      if (pKey === node.key) continue;
      const parentNode = nodes.get(pKey);
      if (!parentNode || parentNode.task.profile !== node.task.profile) continue;
      if (wouldCycle(pKey, node.key)) continue;
      parentOf.set(node.key, pKey);
      parentNode.children.push(node);
    }

    const sortNodes = (arr) => {
      arr.sort((a, b) => {
        const ad = Boolean(a.task.completed);
        const bd = Boolean(b.task.completed);
        if (ad !== bd) return ad - bd;
        const aDue = parseEpochMs(a.task.due);
        const bDue = parseEpochMs(b.task.due);
        const aHas = Number.isFinite(aDue);
        const bHas = Number.isFinite(bDue);
        if (aHas && bHas && aDue !== bDue) return aDue - bDue;
        if (aHas !== bHas) return aHas ? -1 : 1;
        const aUp = parseEpochMs(a.task.updatedAt) || 0;
        const bUp = parseEpochMs(b.task.updatedAt) || 0;
        if (aUp !== bUp) return bUp - aUp;
        return String(a.task.title || '').localeCompare(String(b.task.title || ''));
      });
      for (const n of arr) if (n.children.length) sortNodes(n.children);
    };

    const roots = [];
    for (const node of nodes.values()) {
      if (!parentOf.has(node.key)) roots.push(node);
    }
    sortNodes(roots);
    return { roots, allNodes: nodes };
  }

  function renderFeishuAuthBanners(accounts, lastError, hasTasks = false) {
    clear(els.fsAuthBanners);
    if (S.feishu.lastFetchError && !S.feishu.loading && hasTasks) {
      els.fsAuthBanners.appendChild(h('div', { class: 'fs-auth-banner', role: 'alert' },
        h('span', { class: 'fs-auth-icon', 'aria-hidden': 'true' }, '⚠'),
        h('div', { class: 'fs-auth-body' },
          h('div', { class: 'fs-auth-title' }, '获取最新飞书任务失败'),
          h('div', null, S.feishu.lastFetchError),
          h('div', { class: 'fs-auth-cmd-row' },
            h('button', { type: 'button', class: 'btn sm primary', onclick: () => fetchFeishuTasks({ quiet: false }) }, '重试'),
            h('button', { type: 'button', class: 'btn sm', onclick: () => triggerFeishuRefresh() }, '↻ 刷新飞书')))));
    }
    const failed = (accounts || []).filter((a) => a && a.ok === false);
    for (const acc of failed) {
      const hint = String(acc.authHint || '').trim();
      const title = `飞书账号「${acc.label || acc.id}」需要重新授权`;
      els.fsAuthBanners.appendChild(h('div', { class: 'fs-auth-banner', role: 'alert' },
        h('span', { class: 'fs-auth-icon', 'aria-hidden': 'true' }, '⚠'),
        h('div', { class: 'fs-auth-body' },
          h('div', { class: 'fs-auth-title' }, title),
          h('div', null, acc.errorMessage || '请在终端重新登录后点击刷新。'),
          hint ? h('div', { class: 'fs-auth-cmd-row' },
            h('code', { class: 'fs-auth-cmd' }, hint),
            h('button', {
              type: 'button',
              class: 'btn xs',
              onclick: () => copyText(hint, '已复制登录命令'),
            }, '复制命令')) : null)));
    }
    if (!failed.length && lastError && (!accounts || !accounts.length)) {
      els.fsAuthBanners.appendChild(h('div', { class: 'fs-auth-banner', role: 'alert' },
        h('span', { class: 'fs-auth-icon', 'aria-hidden': 'true' }, '⚠'),
        h('div', { class: 'fs-auth-body' },
          h('div', { class: 'fs-auth-title' }, '暂时无法读取飞书任务'),
          h('div', null, lastError.error || '请检查本机 lark-cli 授权状态后重试。'))));
    }
  }

  function renderFeishuTab() {
    if (!els.feishuWrap) return;
    const data = S.feishu.data;
    const sum = currentFeishuSummary();
    const accounts = (data && data.accounts) || sum.accounts || [];
    const tasklists = (data && data.tasklists) || [];
    const allTasks = (data && data.tasks) || [];
    const lastError = (data && data.lastError) || sum.lastError || null;
    const f = S.feishu.filter;
    if (f.status !== 'todo' && f.status !== 'done') f.status = 'todo';

    renderFeishuAuthBanners(accounts, lastError, allTasks.length > 0);

    if (f.profile !== 'all' && accounts.length && !accounts.some((a) => a.id === f.profile)) {
      f.profile = 'all';
    }
    const shortLabels = buildProfileShortLabels(accounts);
    const countForProfile = (pid) => allTasks.filter((t) => {
      if (t.contextOnly) return false;
      if (pid !== 'all' && t.profile !== pid) return false;
      if (f.status === 'todo' && t.completed) return false;
      if (f.status === 'done' && !t.completed) return false;
      return true;
    }).length;

    clear(els.fsProfilePills);
    if (accounts.length > 1) {
      const addProfPill = (id, label, fullTitle, count, warn) => {
        els.fsProfilePills.appendChild(h('button', {
          type: 'button',
          class: 'pill',
          'aria-pressed': String(f.profile === id),
          title: warn ? `${fullTitle}（需要重新授权）` : fullTitle,
          onclick: () => {
            f.profile = id;
            f.tasklist = 'all';
            renderFeishuTab();
          },
        },
        warn ? h('span', { class: 'fs-prof-warn', 'aria-hidden': 'true' }, '⚠') : null,
        label,
        h('span', { class: 'count' }, String(count))));
      };
      addProfPill('all', '全部', '全部飞书账号', countForProfile('all'), false);
      for (const acc of accounts) {
        const full = acc.label || acc.id;
        addProfPill(acc.id, shortLabels.get(acc.id) || full, full, countForProfile(acc.id), acc.ok === false);
      }
    }

    // Status segmented control: 待办 | 已完成
    clear(els.fsStatusSeg);
    for (const [st, label] of [['todo', '待办'], ['done', '已完成']]) {
      els.fsStatusSeg.appendChild(h('button', {
        type: 'button',
        'aria-pressed': String(f.status === st),
        onclick: () => {
          f.status = st;
          renderFeishuTab();
        },
      }, label));
    }

    // Tasklist select
    if (els.fsTasklistSelect && document.activeElement !== els.fsTasklistSelect) {
      const scopedLists = tasklists.filter((tl) => f.profile === 'all' || tl.profile === f.profile);
      const nameFreq = new Map();
      for (const tl of scopedLists) nameFreq.set(tl.name, (nameFreq.get(tl.name) || 0) + 1);
      clear(els.fsTasklistSelect);
      const validValues = new Set(['all', '__none__']);
      els.fsTasklistSelect.appendChild(h('option', { value: 'all' }, '全部清单'));
      for (const tl of scopedLists) {
        const val = `${tl.profile}:${tl.guid}`;
        validValues.add(val);
        const dup = f.profile === 'all' && (nameFreq.get(tl.name) || 0) > 1;
        const shortProf = shortLabels.get(tl.profile) || tl.profile;
        els.fsTasklistSelect.appendChild(h('option', { value: val }, dup ? `${tl.name} · ${shortProf}` : tl.name));
      }
      els.fsTasklistSelect.appendChild(h('option', { value: '__none__' }, '未入清单'));
      if (!validValues.has(f.tasklist)) f.tasklist = 'all';
      els.fsTasklistSelect.value = f.tasklist;
    }

    updateFeishuRefreshButtons();
    renderFeishuTree();
  }

  function renderFeishuTree() {
    if (!els.fsTree) return;
    const data = S.feishu.data;
    const sum = currentFeishuSummary();
    const accounts = (data && data.accounts) || sum.accounts || [];
    const allTasks = (data && data.tasks) || [];
    const contextTasks = (data && data.contextTasks) || [];
    const linkedByKey = (data && data.linkedByKey) || {};
    const f = S.feishu.filter;
    const isBusy = Boolean(feishuManualRefreshing || S.feishu.refreshing || (data && data.refreshing) || sum.refreshing);
    const fetchedAt = (data && data.fetchedAt) || sum.fetchedAt;
    const shortLabels = buildProfileShortLabels(accounts);

    const filtered = allTasks.filter((t) => {
      if (t.contextOnly) return false;
      if (f.profile !== 'all' && t.profile !== f.profile) return false;
      if (f.status === 'todo' && t.completed) return false;
      if (f.status === 'done' && !t.completed) return false;
      if (!taskMatchesTasklist(t, f.tasklist)) return false;
      if (f.query) {
        const q = f.query.toLowerCase();
        const hay = [t.title, t.description, t.tasklistName, t.parentTitle, t.profileLabel, t.profile, t.guid].join('\n').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    clear(els.fsStatusLine);
    const fetchErr = S.feishu.lastFetchError && !S.feishu.loading ? S.feishu.lastFetchError : '';
    const anyTrunc = accounts.some((a) => a && a.truncated);
    append(els.fsStatusLine, [
      h('span', null, fetchedAt ? `更新于 ${relTime(fetchedAt)}` : (fetchErr ? '加载失败' : (isBusy ? '正在同步飞书任务…' : '尚未加载'))),
      isBusy && fetchedAt && !fetchErr ? h('span', null, '· 刷新中…') : null,
      anyTrunc ? h('span', { title: '部分账号任务过多，已按上限分页截断' }, '· 已达分页上限') : null,
      h('span', { class: 'spacer' }),
      h('span', null, `${filtered.length} 条`),
    ]);

    clear(els.fsTree);
    els.fsTree.classList.remove('is-empty');

    if (fetchErr && !allTasks.length) {
      els.fsTree.classList.add('is-empty');
      els.fsTree.appendChild(h('div', { class: 'list-empty list-empty-rich', role: 'alert' },
        h('div', { class: 'ler-title' }, '加载飞书任务失败'),
        h('div', { class: 'ler-desc' }, fetchErr),
        h('div', { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn sm primary', onclick: () => fetchFeishuTasks({ quiet: false }) }, '重试'),
          h('button', { type: 'button', class: 'btn sm', onclick: () => triggerFeishuRefresh() }, '↻ 刷新飞书'))));
      return;
    }

    if ((S.feishu.loading || (isBusy && !fetchedAt)) && !allTasks.length) {
      els.fsTree.classList.add('is-empty');
      els.fsTree.appendChild(h('div', { class: 'loading', style: 'min-height:180px' },
        h('span', { class: 'spinner', 'aria-hidden': 'true' }),
        h('span', null, '正在加载飞书任务…')));
      return;
    }

    if (!filtered.length) {
      els.fsTree.classList.add('is-empty');
      const hasAny = allTasks.length > 0;
      const allFailed = accounts.length > 0 && accounts.every((a) => a.ok === false);
      const otherStatus = f.status === 'todo' ? 'done' : 'todo';
      const otherCount = allTasks.filter((t) => !t.contextOnly && (otherStatus === 'done' ? t.completed : !t.completed)).length;
      els.fsTree.appendChild(h('div', { class: 'list-empty list-empty-rich' },
        h('div', { class: 'ler-title' }, allFailed ? '所有飞书账号均需重新授权' : hasAny ? '没有匹配的飞书任务' : '暂无飞书任务'),
        h('div', { class: 'ler-desc' }, allFailed
          ? '请按上方提示在终端登录后点击刷新。'
          : hasAny
            ? '试试切换清单、状态或清空搜索词。'
            : '点击刷新从已登录的 lark-cli 账号拉取飞书任务。'),
        h('div', { class: 'empty-actions' },
          (f.profile !== 'all' || f.tasklist !== 'all' || f.query)
            ? h('button', {
              type: 'button',
              class: 'btn sm',
              onclick: () => {
                f.profile = 'all'; f.tasklist = 'all'; f.query = '';
                if (els.fsSearch) els.fsSearch.value = '';
                renderFeishuTab();
              },
            }, '清除筛选')
            : null,
          hasAny && otherCount > 0
            ? h('button', {
              type: 'button',
              class: 'btn sm',
              onclick: () => { f.status = otherStatus; renderFeishuTab(); },
            }, otherStatus === 'done' ? `查看已完成 (${otherCount})` : `查看待办 (${otherCount})`)
            : null,
          h('button', { type: 'button', class: 'btn sm primary', onclick: () => triggerFeishuRefresh() }, '↻ 刷新飞书'))));
      return;
    }

    const showProfileBadge = f.profile === 'all' && accounts.length > 1;
    const isSearching = Boolean(f.query);
    const { roots, allNodes } = buildFeishuTree(filtered, allTasks, contextTasks);
    const rendered = new Set();
    const targetWsName = (() => {
      const ws = scopeWorkspaceForCreate();
      return ws ? workspaceName(ws) : '全局';
    })();

    const toggleExpand = (key, isCtx) => {
      if (isCtx) {
        if (S.feishu.collapsedCtxNodes.has(key)) S.feishu.collapsedCtxNodes.delete(key);
        else S.feishu.collapsedCtxNodes.add(key);
      } else if (S.feishu.expandedNodes.has(key)) {
        S.feishu.expandedNodes.delete(key);
      } else {
        S.feishu.expandedNodes.add(key);
      }
      renderFeishuTree();
    };

    const markSubtree = (node) => {
      if (rendered.has(node.key)) return;
      rendered.add(node.key);
      for (const ch of node.children) markSubtree(ch);
    };

    const renderNode = (node, depth) => {
      if (rendered.has(node.key)) return null;
      rendered.add(node.key);
      const t = node.task;
      const hasChildren = node.children.length > 0;
      // Parents start collapsed by default; searching or contextOnly ancestors auto-expand!
      const expanded = hasChildren && (
        isSearching
        || (t.contextOnly ? !S.feishu.collapsedCtxNodes.has(node.key) : S.feishu.expandedNodes.has(node.key))
      );
      const isDone = Boolean(t.completed);
      const due = formatDue(t.due, t.allDay, isDone);
      const url = safeFeishuUrl(t.url);
      const linkedCards = Array.isArray(linkedByKey[node.key]) ? linkedByKey[node.key] : [];
      const hasDesc = Boolean(t.description && String(t.description).trim());
      const descOpen = hasDesc && S.feishu.expandedDescs.has(node.key);
      const subCount = Math.max(node.children.length, Number(t.subtaskCount) || 0);
      const profShort = shortLabels.get(t.profile) || shortenProfileId(t.profile);
      const profFull = t.profileLabel || t.profile;

      const chev = hasChildren
        ? h('button', {
          type: 'button',
          class: 'fs-chev',
          'aria-expanded': String(expanded),
          title: expanded ? '收起子任务' : `展开 ${node.children.length} 个子任务`,
          onclick: () => toggleExpand(node.key, Boolean(t.contextOnly)),
        }, expanded ? '▾' : '▸')
        : h('span', { class: 'fs-chev-spacer', 'aria-hidden': 'true' });

      // Right-aligned primary action
      const rightEl = h('div', { class: 'fs-row-right' });
      if (linkedCards.length) {
        const c = linkedCards[0];
        rightEl.appendChild(h('button', {
          type: 'button',
          class: 'fs-card-chip',
          title: `打开本地需求 ${c.id}：${c.title}`,
          onclick: () => openCardFromFeishu(c),
        }, `${STATUS_LABELS[c.status] || c.status} · 跳转`));
        if (c.sessionId) {
          rightEl.appendChild(h('button', {
            type: 'button',
            class: 'btn xs ghost',
            title: '跳转到该需求的关联会话',
            onclick: () => openConversation(c.sessionId),
          }, '会话'));
        }
      } else if (!t.contextOnly) {
        const importBtn = h('button', {
          type: 'button',
          class: 'btn sm',
          title: `加入看板（目标项目：${targetWsName}）`,
          onclick: () => importFeishuTask(t, importBtn).catch(() => {}),
        }, '+ 加入看板');
        rightEl.appendChild(importBtn);
        if (HAS_HOST) {
          const convBtn = h('button', {
            type: 'button',
            class: 'btn sm ghost',
            title: '基于此飞书任务新开一个会话',
            onclick: () => startConversationForFeishuTask(t, convBtn),
          }, '新开会话');
          rightEl.appendChild(convBtn);
        }
      }

      // Compact metadata row (only show non-empty meaningful chips)
      const metaItems = [
        t.contextOnly ? h('span', { class: 'fs-meta-chip' }, isDone ? '父任务 · 已完成' : '父任务') : null,
        t.tasklistName ? h('span', { class: 'fs-meta-chip' }, t.tasklistName) : null,
        due ? h('span', { class: `fs-meta-chip ${due.cls}`, title: due.title }, due.label) : null,
        showProfileBadge ? h('span', { class: 'fs-meta-chip', title: profFull }, profShort) : null,
        subCount > 0
          ? (hasChildren
            ? h('button', {
              type: 'button',
              class: 'fs-meta-chip fs-sub-btn',
              'aria-expanded': String(expanded),
              onclick: () => toggleExpand(node.key, Boolean(t.contextOnly)),
            }, `${subCount} 子任务`)
            : h('span', { class: 'fs-meta-chip' }, `${subCount} 子任务`))
          : null,
        hasDesc
          ? h('button', {
            type: 'button',
            class: 'fs-meta-chip fs-sub-btn',
            'aria-expanded': String(descOpen),
            onclick: () => {
              if (descOpen) S.feishu.expandedDescs.delete(node.key);
              else S.feishu.expandedDescs.add(node.key);
              renderFeishuTree();
            },
          }, descOpen ? '收起描述' : '描述')
          : null,
      ].filter(Boolean);

      const row = h('div', { class: `fs-row ${isDone ? 'done' : ''} ${t.contextOnly ? 'context-only' : ''}` },
        chev,
        h('span', {
          class: `fs-check-dot ${t.contextOnly ? 'ctx' : (isDone ? 'done' : '')}`,
          'aria-hidden': 'true',
          title: t.contextOnly ? '父任务' : (isDone ? '已完成' : '待办'),
        }, t.contextOnly ? '↑' : (isDone ? '✓' : '')),
        h('div', { class: 'fs-row-main' },
          h('div', { class: 'fs-title-row' },
            h('span', { class: 'fs-title' }, t.title || '(无标题飞书任务)'),
            url ? h('a', {
              class: 'fs-ext-link',
              href: url,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: '在飞书中打开任务',
              'aria-label': '在飞书中打开任务',
            }, '↗') : null),
          metaItems.length ? h('div', { class: 'fs-row-meta' }, metaItems) : null,
          descOpen ? h('div', { class: 'fs-desc' }, t.description) : null),
        rightEl.childNodes.length ? rightEl : null);

      const wrap = h('div', { class: 'fs-node', dataset: { key: node.key } }, row);
      if (hasChildren && expanded) {
        const capDepth = MODE === 'aux' ? 3 : 5;
        const kidsEl = h('div', { class: `fs-children ${depth >= capDepth ? 'depth-cap' : ''}` });
        for (const child of node.children) {
          const childEl = renderNode(child, depth + 1);
          if (childEl) kidsEl.appendChild(childEl);
        }
        if (kidsEl.childNodes.length) wrap.appendChild(kidsEl);
      } else if (hasChildren) {
        for (const child of node.children) markSubtree(child);
      }
      return wrap;
    };

    for (const root of roots) {
      const el = renderNode(root, 0);
      if (el) els.fsTree.appendChild(el);
    }
    for (const node of allNodes.values()) {
      if (!rendered.has(node.key)) {
        const el = renderNode(node, 0);
        if (el) els.fsTree.appendChild(el);
      }
    }
  }

  // ------------------------------------------------------------------ detail drawer (calm progressive disclosure)
  const D = {
    el: null,
    overlay: null,
    parts: null,
    itemId: null,
    moreOpen: false,
    drawerMenuOpen: false,
    drawerMenuPop: null,
    autosaveTimers: new Map(),
    feishu: null,
  };

  function resetDrawerFeishuState() {
    D.feishu = {
      pickerOpen: false,
      pickerQuery: '',
      pickerLimit: 40,
      createOpen: false,
      draftLoading: false,
      draftLoaded: false,
      createProfile: '',
      createTasklist: '',
      createTitle: '',
      createDesc: '',
      createDescDirty: false,
      createTitleDirty: false,
      confirmAction: null, // 'complete' | 'comment' | null
      alsoCompleteCard: false,
      commentText: '',
      commentDirty: false,
    };
  }

  function closeDrawerMenu() {
    if (!D.drawerMenuOpen) return;
    D.drawerMenuOpen = false;
    if (D.drawerMenuPop) D.drawerMenuPop.hidden = true;
    if (D.parts && D.parts.moreBtn) D.parts.moreBtn.setAttribute('aria-expanded', 'false');
  }

  function isFeishuDrawerBusy() {
    if (!D.parts || !D.parts.feishuBox) return false;
    return within(D.parts.feishuBox, document.activeElement) && isTyping(document.activeElement);
  }

  function scheduleAutosave(field, getValue, el) {
    clearTimeout(D.autosaveTimers.get(field));
    D.autosaveTimers.set(field, setTimeout(() => {
      D.autosaveTimers.delete(field);
      if (D.el && D.itemId && el && el.dataset.dirty) saveField(field, getValue(), el);
    }, 800));
  }

  function flushDrawerDirty() {
    for (const t of D.autosaveTimers.values()) clearTimeout(t);
    D.autosaveTimers.clear();
    if (!D.parts || !D.itemId) return;
    const P = D.parts;
    const checks = [
      ['title', P.title, () => P.title.value.trim()],
      ['aiSummary', P.aiSummary, () => P.aiSummary.value],
      ['tags', P.tags, () => parseTags(P.tags.value)],
      ['nextStep', P.nextStep, () => P.nextStep.value],
      ['blocker', P.blocker, () => P.blocker.value],
      ['description', P.description, () => P.description.value],
    ];
    for (const [field, el, getVal] of checks) {
      if (el && el.dataset.dirty) saveField(field, getVal(), el);
    }
  }

  function openDrawer(id, { focus } = {}) {
    const item = getItem(id);
    if (!item) { toast('需求不存在或不在当前范围'); return; }
    closeModal();
    closeOverflowMenu();
    if (D.itemId !== id) buildDrawer(item);
    S.drawerId = id;
    refreshDrawer();
    if (!S.feishu.loadedOnce || S.feishu.lastFetchError) fetchFeishuTasks({ quiet: true });
    for (const c of document.querySelectorAll('.card.selected')) c.classList.remove('selected');
    for (const c of document.querySelectorAll(`.card[data-id="${CSS.escape(id)}"]`)) c.classList.add('selected');
    if (focus && D.parts[focus]) setTimeout(() => D.parts[focus].focus(), 50);
  }

  function closeDrawer() {
    if (!D.el) return;
    closeDrawerMenu();
    flushDrawerDirty();
    if (D.drawerMenuPop) { D.drawerMenuPop.remove(); D.drawerMenuPop = null; }
    D.el.remove();
    D.overlay.remove();
    D.el = D.overlay = D.parts = D.itemId = D.feishu = null;
    D.moreOpen = false;
    S.drawerId = null;
    if (prefs.viewTab !== 'feishu') stopFeishuRefreshPoll();
    for (const c of document.querySelectorAll('.card.selected')) c.classList.remove('selected');
  }

  function renderDrawerMenuPopover(item) {
    if (!D.drawerMenuPop || !item) return;
    clear(D.drawerMenuPop);
    const prioRow = h('div', { class: 'op-prio-row', role: 'group', 'aria-label': '优先级' },
      PRIORITIES.map((p) => h('button', {
        type: 'button',
        'aria-pressed': String(item.priority === p),
        onclick: () => {
          saveField('priority', p);
          closeDrawerMenu();
        },
      }, p.toUpperCase())));

    const reviewBtn = item.status === 'review'
      ? h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeDrawerMenu(); startItem(item); },
      }, '退回进行中')
      : h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeDrawerMenu(); reviewItem(item); },
      }, '标记待验收');

    const archBtn = item.status === 'archived'
      ? h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeDrawerMenu(); act('/api/items/update', { id: item.id, patch: { status: 'todo' } }, '已恢复到待办'); },
      }, '恢复到待办')
      : h('button', {
        type: 'button',
        class: 'op-item',
        onclick: () => { closeDrawerMenu(); act('/api/items/archive', { id: item.id }, '已归档'); },
      }, '归档此需求');

    const delBtn = h('button', { type: 'button', class: 'op-item danger' }, '删除需求');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmInline(delBtn, '确认删除', async () => {
        try {
          closeDrawerMenu();
          await act('/api/items/delete', { id: item.id }, '需求已删除');
          closeDrawer();
        } catch { /* toast shown */ }
      });
    });

    append(D.drawerMenuPop, [
      h('div', { class: 'op-label' }, '优先级'),
      prioRow,
      h('div', { class: 'op-divider' }),
      reviewBtn,
      archBtn,
      h('div', { class: 'op-divider' }),
      delBtn,
    ]);
  }

  function buildDrawer(item) {
    closeDrawer();
    resetDrawerFeishuState();
    D.moreOpen = false;
    const root = $('#drawer-root');
    D.overlay = h('div', { class: 'overlay', onclick: closeDrawer });
    const P = {};
    D.parts = P;
    D.itemId = item.id;

    // Header
    P.rid = h('span', { class: 'rid' });
    P.workspace = h('select', { class: 'ws-inline-select', 'aria-label': '所属项目' });
    P.workspace.addEventListener('change', () => saveField('workspaceKey', P.workspace.value, P.workspace));
    P.prioBadgeSlot = h('span', { style: 'display:inline-flex;align-items:center' });
    P.saved = h('span', { class: 'saved-flash' }, '已保存');
    P.moreBtn = h('button', {
      type: 'button',
      class: 'btn sm ghost icon more-btn',
      title: '优先级、归档与删除',
      'aria-label': '更多需求操作',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      onclick: (e) => {
        e.stopPropagation();
        D.drawerMenuOpen = !D.drawerMenuOpen;
        if (D.drawerMenuOpen) {
          const cur = getItem(D.itemId);
          if (cur) renderDrawerMenuPopover(cur);
          D.drawerMenuPop.hidden = false;
          P.moreBtn.setAttribute('aria-expanded', 'true');
          requestAnimationFrame(() => positionPopover(P.moreBtn, D.drawerMenuPop, { maxWidth: 240 }));
        } else {
          closeDrawerMenu();
        }
      },
    }, '⋯');

    D.drawerMenuPop = h('div', {
      class: 'drawer-more-pop',
      role: 'menu',
      'aria-label': '需求操作',
      hidden: true,
      onclick: (e) => e.stopPropagation(),
    });
    document.body.appendChild(D.drawerMenuPop);

    P.title = h('textarea', { class: 'title-input', rows: '1', maxlength: '200', 'aria-label': '标题' });
    P.title.addEventListener('input', () => { autoGrow(P.title); P.title.dataset.dirty = '1'; scheduleAutosave('title', () => P.title.value.trim(), P.title); });
    P.title.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); P.title.blur(); } });
    P.title.addEventListener('blur', () => { clearTimeout(D.autosaveTimers.get('title')); saveField('title', P.title.value.trim(), P.title); });

    P.statusBar = h('div', { class: 'seg drawer-status-bar', role: 'group', 'aria-label': '需求状态' });
    P.primaryAct = h('div', { class: 'drawer-primary-act' });
    P.actionForm = h('div');

    const head = h('div', { class: 'drawer-head' },
      h('div', { class: 'dh-top' },
        P.rid,
        h('span', { class: 'dh-sep', 'aria-hidden': 'true' }, '·'),
        P.workspace,
        P.prioBadgeSlot,
        h('span', { class: 'spacer' }),
        P.saved,
        P.moreBtn,
        h('button', { type: 'button', class: 'btn sm ghost icon', title: '关闭 (Esc)', 'aria-label': '关闭', onclick: closeDrawer }, '✕')),
      P.title,
      h('div', { class: 'dh-controls' }, P.statusBar, P.primaryAct),
      P.actionForm);

    // Body helpers
    const mkArea = (field, placeholder, rows = 2, grow = false) => {
      const ta = h('textarea', { class: 'textarea', rows: String(rows), placeholder, 'aria-label': placeholder });
      ta.addEventListener('input', () => {
        if (grow) autoGrow(ta);
        ta.dataset.dirty = '1';
        scheduleAutosave(field, () => ta.value, ta);
      });
      ta.addEventListener('blur', () => { clearTimeout(D.autosaveTimers.get(field)); saveField(field, ta.value, ta); });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ta.blur(); } });
      return ta;
    };

    // 2. 需求总结
    P.aiSummary = mkArea('aiSummary', '简明概括需求目标与范围（自动保存）', 3, true);
    P.aiSummarySource = h('span', { class: 'ai-sum-pill', hidden: true });
    P.aiSummaryRefreshBtn = h('button', {
      type: 'button',
      class: 'btn xs ghost',
      title: '根据会话标题与用户原话重新生成摘要',
      onclick: () => { const cur = getItem(D.itemId); if (cur) refreshSummaryHeuristic(cur, P.aiSummaryRefreshBtn); },
    }, '刷新摘要');
    P.aiSummaryRefineBtn = h('button', {
      type: 'button',
      class: 'btn xs ghost',
      title: '请当前或关联会话的 AI 精炼摘要',
      hidden: !HAS_HOST,
      onclick: () => { const cur = getItem(D.itemId); if (cur) refineSummaryWithAi(cur, P.aiSummaryRefineBtn); },
    }, '✨ AI 精炼');
    const summarySection = h('div', { class: 'drawer-section ai-sum-field' },
      h('div', { class: 'field-label-row' },
        h('span', null, '需求总结'),
        P.aiSummarySource,
        h('span', { class: 'spacer' }),
        P.aiSummaryRefreshBtn,
        P.aiSummaryRefineBtn),
      P.aiSummary);

    // 3. 下一步 + 条件阻塞原因
    P.nextStep = mkArea('nextStep', '下一步要做什么…', 1, true);
    P.blocker = mkArea('blocker', '填写阻塞原因…', 1, true);
    P.blockerField = h('div', { class: 'drawer-section blocker-field', hidden: true },
      h('div', { class: 'field-label-row' }, h('span', { style: 'color:var(--kb-error)' }, '阻塞原因')),
      P.blocker);
    const nextSection = h('div', { class: 'drawer-section next-field' },
      h('div', { class: 'field-label-row' }, h('span', null, '下一步')),
      P.nextStep);

    // 4. 飞书任务
    P.feishuBox = h('div', { class: 'fs-drawer-card' });
    const feishuSection = h('div', { class: 'drawer-section' },
      h('div', { class: 'block-title' }, '飞书任务'),
      P.feishuBox);

    // 5. 原话记录 (N)
    P.promptsCount = h('span', { class: 'count' });
    P.promptsList = h('div', { class: 'prompt-list' });
    P.promptsBlock = h('div', { class: 'drawer-section', hidden: true },
      h('div', { class: 'block-title' }, '原话记录', P.promptsCount),
      P.promptsList);

    // 6. 折叠更多 (验收清单 · 进展记录 · 关联会话与文件 · 描述/标签)
    P.description = mkArea('description', '补充背景、约束或详细说明…', 3, true);
    P.tags = h('input', { class: 'input sm', type: 'text', placeholder: '用逗号分隔，如 ui, bug', 'aria-label': '标签' });
    P.tags.addEventListener('input', () => { P.tags.dataset.dirty = '1'; scheduleAutosave('tags', () => parseTags(P.tags.value), P.tags); });
    P.tags.addEventListener('blur', () => { clearTimeout(D.autosaveTimers.get('tags')); saveField('tags', parseTags(P.tags.value), P.tags); });
    P.tags.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); P.tags.blur(); } });

    P.acCount = h('span', { class: 'count' });
    P.acList = h('div');
    P.acInput = h('input', { class: 'input sm', type: 'text', placeholder: '添加验收项，回车保存', maxlength: '500' });
    P.acInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const text = P.acInput.value.trim();
      const it = getItem(D.itemId);
      if (!text || !it) return;
      const next = [...(it.acceptanceCriteria || []), { id: `ac${Date.now().toString(36)}`, text, done: false }];
      P.acInput.value = '';
      saveField('acceptanceCriteria', next);
    });

    P.tlCount = h('span', { class: 'count' });
    P.timeline = h('div', { class: 'timeline' });
    P.noteText = h('textarea', { class: 'textarea', rows: '2', placeholder: '记录一条进展…（⌘/Ctrl+Enter 提交）' });
    P.noteNext = h('input', { class: 'input sm', type: 'text', placeholder: '顺便更新下一步（可选）' });
    const noteSubmit = h('button', { type: 'submit', class: 'btn sm primary' }, '记录进展');
    P.noteForm = h('form', { class: 'drawer-section' }, P.noteText, h('div', { class: 'add-row' }, P.noteNext, noteSubmit));
    P.noteText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); P.noteForm.requestSubmit(); } });
    P.noteForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const note = P.noteText.value.trim();
      const nextStep = P.noteNext.value.trim();
      if (!note && !nextStep) { P.noteText.focus(); return; }
      noteSubmit.disabled = true;
      try {
        const body = { id: D.itemId, conversationId: CONV || undefined };
        if (note) body.note = note;
        if (nextStep) body.nextStep = nextStep;
        await act('/api/items/note', body, '进展已记录');
        P.noteText.value = '';
        P.noteNext.value = '';
      } catch { /* toast shown */ } finally { noteSubmit.disabled = false; }
    });

    P.sessList = h('div');
    P.sessButtons = h('div', { class: 'btn-row' });
    P.fileList = h('div');
    P.fileInput = h('input', { class: 'input sm', type: 'text', placeholder: '添加相关文件路径，回车保存' });
    P.fileInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const path = P.fileInput.value.trim();
      const it = getItem(D.itemId);
      if (!path || !it) return;
      const files = [...new Set([...(it.relatedFiles || []), path])];
      P.fileInput.value = '';
      saveField('relatedFiles', files);
    });

    P.moreChev = h('span', { class: 'chev', 'aria-hidden': 'true' }, '▸');
    P.moreLabel = h('span', null, '验收清单 · 进展记录 · 关联会话与文件');
    P.moreToggle = h('button', {
      type: 'button',
      class: 'drawer-more-toggle',
      'aria-expanded': 'false',
      onclick: () => {
        D.moreOpen = !D.moreOpen;
        syncDrawerMore();
      },
    }, P.moreChev, P.moreLabel);

    P.moreBody = h('div', { class: 'drawer-more-body', hidden: true },
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '验收清单', P.acCount), P.acList, P.acInput),
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '进展记录', P.tlCount), P.noteForm, P.timeline),
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '关联会话'), P.sessList, P.sessButtons),
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '相关文件'), P.fileList, P.fileInput),
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '补充描述'), P.description),
      h('div', { class: 'drawer-section' }, h('div', { class: 'block-title' }, '标签'), P.tags));

    const moreSection = h('div', { class: 'drawer-more-wrap' }, P.moreToggle, P.moreBody);

    const bodyEl = h('div', { class: 'drawer-body' },
      summarySection,
      nextSection,
      P.blockerField,
      feishuSection,
      P.promptsBlock,
      moreSection);

    D.el = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': `需求 ${item.id}` }, head, bodyEl);
    root.appendChild(D.overlay);
    root.appendChild(D.el);
  }

  function syncDrawerMore() {
    if (!D.parts) return;
    D.parts.moreBody.hidden = !D.moreOpen;
    D.parts.moreChev.textContent = D.moreOpen ? '▾' : '▸';
    D.parts.moreToggle.setAttribute('aria-expanded', String(D.moreOpen));
    if (D.moreOpen && D.parts.description) autoGrow(D.parts.description);
  }

  function autoGrow(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(34, ta.scrollHeight)}px`;
  }
  function parseTags(v) { return [...new Set(String(v || '').split(/[,，\s]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean))].slice(0, 20); }

  function setFieldValue(el, value) {
    if (!el || el === document.activeElement || el.dataset.dirty) return;
    if (el.value !== value) el.value = value;
  }

  async function saveField(field, value, el) {
    const item = getItem(D.itemId);
    if (!item) return;
    const current = field === 'tags' ? (item.tags || []).join(', ') : item[field];
    const compare = field === 'tags' ? value.join(', ') : value;
    if (el) delete el.dataset.dirty;
    if (Array.isArray(value) && field !== 'tags') { /* criteria/files: always save */ } else if ((current ?? '') === compare) return;
    if (field === 'title' && !value) { toast('标题不能为空', { type: 'error' }); refreshDrawer(); return; }
    item[field] = value;
    try {
      await api('/api/items/update', { method: 'POST', body: { id: item.id, patch: { [field]: value } } });
      flashSaved();
      broadcastSync('store');
      scheduleRefresh(0);
    } catch (err) {
      toast(err.message || '保存失败', { type: 'error' });
      refresh(true);
    }
  }

  function flashSaved() {
    if (!D.parts) return;
    D.parts.saved.classList.add('on');
    clearTimeout(flashSaved.t);
    flashSaved.t = setTimeout(() => D.parts && D.parts.saved.classList.remove('on'), 1400);
  }

  function refreshDrawer() {
    if (!D.el || !D.itemId) return;
    const item = getItem(D.itemId);
    const P = D.parts;
    if (!item) {
      clear(P.statusBar);
      clear(P.primaryAct);
      P.primaryAct.appendChild(h('span', { class: 'muted' }, '该需求已删除或不在当前范围'));
      return;
    }

    P.rid.textContent = item.id;
    clear(P.prioBadgeSlot);
    if (item.priority === 'p0' || item.priority === 'p1') P.prioBadgeSlot.appendChild(prioBadge(item.priority));

    if (P.workspace !== document.activeElement) {
      clear(P.workspace);
      const keys = new Set(workspaces().map((w) => w.key));
      keys.add(item.workspaceKey);
      keys.add('__global__');
      for (const k of keys) P.workspace.appendChild(h('option', { value: k, selected: k === item.workspaceKey }, workspaceName(k)));
    }

    setFieldValue(P.title, item.title || '');
    autoGrow(P.title);

    renderDrawerHeaderControls(item);

    setFieldValue(P.aiSummary, item.aiSummary || '');
    autoGrow(P.aiSummary);
    const sm = item.aiSummary && String(item.aiSummary).trim() ? summarySourceMeta(item.summarySource) : null;
    if (sm) {
      P.aiSummarySource.hidden = false;
      P.aiSummarySource.className = `ai-sum-pill ${sm.cls}`;
      P.aiSummarySource.textContent = sm.label;
      P.aiSummarySource.title = sm.title;
    } else {
      P.aiSummarySource.hidden = true;
    }
    if (P.aiSummaryRefineBtn) {
      const canRefine = HAS_HOST && Boolean(CONV || latestSession(item));
      P.aiSummaryRefineBtn.hidden = !canRefine;
    }

    setFieldValue(P.nextStep, item.nextStep || '');
    autoGrow(P.nextStep);
    setFieldValue(P.blocker, item.blocker || '');
    autoGrow(P.blocker);
    P.blockerField.hidden = !(item.status === 'blocked' || (item.blocker && String(item.blocker).trim()));

    setFieldValue(P.description, item.description || '');
    if (D.moreOpen) autoGrow(P.description);
    setFieldValue(P.tags, (item.tags || []).join(', '));

    if (!isFeishuDrawerBusy()) renderDrawerFeishu(item);
    else if (typeof P.refreshFeishuPicker === 'function') P.refreshFeishuPicker();

    renderDrawerPrompts(item);
    renderCriteria(item);
    renderDrawerSessions(item);
    renderFiles(item);
    renderTimeline(item);

    // Dynamic progressive-disclosure summary label
    const ac = criteriaStats(item);
    const progCount = (item.progress || []).length;
    const sessCount = (item.sessions || []).length;
    const fileCount = (item.relatedFiles || []).length;
    const descHas = Boolean(item.description && String(item.description).trim());
    const tagCount = (item.tags || []).length;
    const summaryBits = [];
    if (ac.total) summaryBits.push(`验收 ${ac.done}/${ac.total}`);
    if (progCount) summaryBits.push(`进展 ${progCount}`);
    if (sessCount) summaryBits.push(`会话 ${sessCount}`);
    if (fileCount) summaryBits.push(`文件 ${fileCount}`);
    if (descHas) summaryBits.push('描述');
    if (tagCount) summaryBits.push(`标签 ${tagCount}`);
    P.moreLabel.textContent = summaryBits.length
      ? `更多 · ${summaryBits.join(' · ')}`
      : '验收清单 · 进展记录 · 关联会话与文件';
    syncDrawerMore();
  }

  function renderDrawerHeaderControls(item) {
    const P = D.parts;
    clear(P.statusBar);
    const opts = [
      ['todo', '待办', TODO_STATUSES.includes(item.status)],
      ['doing', '进行中', item.status === 'doing'],
      ['blocked', '阻塞', item.status === 'blocked'],
      ['done', '已完成', item.status === 'done'],
    ];
    if (item.status === 'review') opts.splice(3, 0, ['review', '待验收', true]);
    if (item.status === 'archived') opts.push(['archived', '已归档', true]);

    for (const [st, label, active] of opts) {
      P.statusBar.appendChild(h('button', {
        type: 'button',
        dataset: { st },
        'aria-pressed': String(active),
        onclick: () => {
          if (active) return;
          clear(P.actionForm);
          if (st === 'todo') saveField('status', 'todo');
          else if (st === 'doing') startItem(item);
          else if (st === 'done') completeItem(item);
          else if (st === 'blocked') {
            if (item.blocker && String(item.blocker).trim()) {
              act('/api/items/block', { id: item.id, blocker: item.blocker, conversationId: CONV || undefined }, '已标记阻塞');
            } else {
              P.actionForm.appendChild(inlineForm({
                fields: [{ key: 'blocker', placeholder: '被什么卡住了？' }],
                confirmLabel: '标记阻塞',
                onCancel: () => clear(P.actionForm),
                onSubmit: async (v) => {
                  if (!v.blocker) { toast('请填写阻塞原因', { type: 'error' }); throw new Error('empty'); }
                  await act('/api/items/block', { id: item.id, blocker: v.blocker, conversationId: CONV || undefined }, '已标记阻塞');
                  clear(P.actionForm);
                },
              }));
            }
          }
        },
      }, label));
    }

    clear(P.primaryAct);
    const linked = latestSession(item);
    if (CONV) {
      P.primaryAct.appendChild(h('button', {
        type: 'button',
        class: 'btn sm primary',
        title: '把需求上下文发送到当前会话',
        onclick: () => continueItem(item),
      }, '继续推进'));
      if (linked && linked.conversationId !== CONV) {
        P.primaryAct.appendChild(h('button', {
          type: 'button',
          class: 'btn sm ghost',
          title: `跳转到会话：${sessionTitle(linked)}`,
          onclick: () => openConversation(linked.conversationId),
        }, '跳转会话'));
      }
    } else if (linked) {
      P.primaryAct.appendChild(h('button', {
        type: 'button',
        class: 'btn sm primary',
        title: `跳转到会话：${sessionTitle(linked)}`,
        onclick: () => openConversation(linked.conversationId),
      }, '跳转会话'));
    } else {
      P.primaryAct.appendChild(h('button', {
        type: 'button',
        class: 'btn sm primary',
        title: '为该需求新开一个 Antigravity 会话',
        onclick: () => startSessionForItem(item).catch(() => {}),
      }, '新开会话'));
    }
  }

  function defaultFeishuCommentText(item) {
    const parts = [];
    const last = lastProgress(item);
    if (last && last.text && !String(last.text).startsWith('[飞书评论')) {
      parts.push(`进展：${String(last.text).trim()}`);
    }
    if (item.nextStep && String(item.nextStep).trim()) {
      parts.push(`下一步：${String(item.nextStep).trim()}`);
    }
    if (item.status === 'blocked' && item.blocker && String(item.blocker).trim()) {
      parts.push(`阻塞：${String(item.blocker).trim()}`);
    }
    return parts.join('\n') || `[${item.id}] 当前状态：${STATUS_LABELS[item.status] || item.status}`;
  }

  function renderDrawerFeishu(item) {
    const P = D.parts;
    if (!P || !P.feishuBox) return;
    if (!D.feishu) resetDrawerFeishuState();
    const st = D.feishu;
    P.refreshFeishuPicker = null;
    const box = clear(P.feishuBox);
    const ft = item && item.feishuTask && item.feishuTask.guid ? item.feishuTask : null;

    if (ft) {
      const isDone = Boolean(ft.completed || ft.status === 'done');
      const localDone = item.status === 'done' || item.status === 'archived';
      const mismatch = isDone !== localDone;
      const due = formatDue(ft.due, ft.allDay, isDone);
      const url = safeFeishuUrl(ft.url);
      const targetCompleted = !isDone;
      const profileDisplay = ft.profileLabel && !ft.profileLabel.includes(ft.profile)
        ? `${ft.profileLabel} (${ft.profile})`
        : (ft.profileLabel || ft.profile);

      append(box, [
        h('div', { class: 'fs-drawer-title' }, ft.title || ft.guid),
        h('div', { class: 'fs-drawer-meta' },
          h('span', { class: `fs-pill ${isDone ? 'done' : 'todo'}` }, isDone ? '飞书 · 已完成' : '飞书 · 待办'),
          h('span', { class: 'fs-meta-chip', title: `飞书账号：${profileDisplay}` }, shortenProfileId(ft.profile)),
          ft.tasklistName ? h('span', { class: 'fs-meta-chip' }, ft.tasklistName) : null,
          due ? h('span', { class: `fs-meta-chip ${due.cls}`, title: due.title }, due.label) : null,
          mismatch ? h('span', { class: 'fs-mismatch', title: isDone ? '飞书已完成，本地尚未完成' : '本地已完成，飞书仍待办' }, '状态不一致') : null),
        ft.parentTitle ? h('div', { class: 'note' }, `父任务：${ft.parentTitle}`) : null,
      ]);

      const actRow = h('div', { class: 'btn-row' });
      if (url) {
        actRow.appendChild(h('a', {
          class: 'btn sm',
          href: url,
          target: '_blank',
          rel: 'noopener noreferrer',
          style: 'text-decoration:none',
        }, '↗ 打开'));
      }
      actRow.appendChild(h('button', {
        type: 'button',
        class: `btn sm ${st.confirmAction === 'complete' ? 'primary' : ''}`,
        onclick: () => {
          if (st.confirmAction === 'complete') st.confirmAction = null;
          else {
            st.confirmAction = 'complete';
            st.alsoCompleteCard = targetCompleted && item.status !== 'done';
          }
          renderDrawerFeishu(item);
        },
      }, '同步完成'));
      actRow.appendChild(h('button', {
        type: 'button',
        class: `btn sm ${st.confirmAction === 'comment' ? 'primary' : ''}`,
        onclick: () => {
          if (st.confirmAction === 'comment') st.confirmAction = null;
          else {
            st.confirmAction = 'comment';
            if (!st.commentDirty) st.commentText = defaultFeishuCommentText(item);
          }
          renderDrawerFeishu(item);
        },
      }, '发评论'));
      const unlinkBtn = h('button', { type: 'button', class: 'btn sm ghost danger' }, '解绑');
      unlinkBtn.addEventListener('click', () => confirmInline(unlinkBtn, '确认解绑', () => {
        st.confirmAction = null;
        unlinkFeishu(item.id).catch(() => {});
      }));
      actRow.appendChild(unlinkBtn);
      box.appendChild(actRow);

      if (st.confirmAction === 'complete') {
        const alsoCb = targetCompleted && item.status !== 'done'
          ? h('input', {
            type: 'checkbox',
            checked: st.alsoCompleteCard,
            onchange: (e) => { st.alsoCompleteCard = Boolean(e.target.checked); },
          })
          : null;
        const confirmBtn = h('button', {
          type: 'button',
          class: 'btn sm primary',
          onclick: async () => {
            confirmBtn.disabled = true;
            try {
              await api('/api/feishu/complete', {
                method: 'POST',
                body: {
                  id: item.id,
                  completed: targetCompleted,
                  confirm: true,
                  alsoCompleteCard: Boolean(alsoCb && st.alsoCompleteCard),
                },
              });
              st.confirmAction = null;
              toast(targetCompleted ? '已同步标记飞书任务为已完成' : '已同步重开飞书任务', { type: 'ok' });
              broadcastSync('feishu');
              await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
            } catch (err) {
              toast(err.message || '同步飞书状态失败', { type: 'error' });
              confirmBtn.disabled = false;
            }
          },
        }, targetCompleted ? '确认标记已完成' : '确认重开为待办');
        box.appendChild(h('div', { class: 'fs-confirm-box' },
          h('div', { class: 'fs-confirm-target' }, '目标账号：', h('b', null, profileDisplay)),
          h('div', { class: 'fs-confirm-target' }, '目标任务：', h('b', null, ft.title || ft.guid)),
          h('div', { class: 'fs-confirm-target' }, targetCompleted ? '将在飞书把该任务标记为「已完成」（严格使用原关联账号）。' : '将在飞书把该任务重新打开为「待办」（严格使用原关联账号）。'),
          alsoCb ? h('label', { class: 'switch' }, alsoCb, '同时将本地需求标记为「已完成」') : null,
          h('div', { class: 'fs-confirm-actions' },
            h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { st.confirmAction = null; renderDrawerFeishu(item); } }, '取消'),
            confirmBtn)));
      } else if (st.confirmAction === 'comment') {
        const ta = h('textarea', {
          class: 'textarea',
          rows: '3',
          placeholder: '输入要发送到飞书任务评论区的进展内容…',
          value: st.commentText || '',
        });
        ta.addEventListener('input', () => { st.commentText = ta.value; st.commentDirty = true; });
        const sendBtn = h('button', {
          type: 'button',
          class: 'btn sm primary',
          onclick: async () => {
            const content = ta.value.trim();
            if (!content) { toast('请填写评论内容', { type: 'error' }); ta.focus(); return; }
            sendBtn.disabled = true;
            try {
              await api('/api/feishu/comment', {
                method: 'POST',
                body: { id: item.id, content, confirm: true },
              });
              st.confirmAction = null;
              st.commentText = '';
              st.commentDirty = false;
              toast('已发送到飞书任务评论', { type: 'ok' });
              broadcastSync('feishu');
              await refresh(true);
            } catch (err) {
              toast(err.message || '发送飞书评论失败', { type: 'error' });
              sendBtn.disabled = false;
            }
          },
        }, '确认发送评论');
        box.appendChild(h('div', { class: 'fs-confirm-box' },
          h('div', { class: 'fs-confirm-target' }, '目标账号：', h('b', null, profileDisplay)),
          h('div', { class: 'fs-confirm-target' }, '目标任务：', h('b', null, ft.title || ft.guid)),
          ta,
          h('div', { class: 'fs-confirm-actions' },
            h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { st.confirmAction = null; renderDrawerFeishu(item); } }, '取消'),
            sendBtn)));
      }
      return;
    }

    // ---- Unlinked state ----
    const suggs = suggestionsForItem(item);
    const fsData = S.feishu.data;
    const sum = currentFeishuSummary();
    const accounts = (fsData && fsData.accounts) || sum.accounts || [];
    const tasklists = (fsData && fsData.tasklists) || [];

    if (suggs.length) {
      const sList = h('div', { class: 'fs-sugg-list' });
      for (const s of suggs) {
        const due = formatDue(s.due, false, s.completed);
        const btn = h('button', {
          type: 'button',
          class: 'btn xs primary',
          onclick: async () => {
            btn.disabled = true;
            try { await linkFeishu(item.id, { guid: s.guid, profile: s.profile }); } catch { btn.disabled = false; }
          },
        }, '关联');
        sList.appendChild(h('div', { class: 'fs-sugg-card' },
          h('div', { class: 'fs-sugg-main' },
            h('div', { class: 'fs-sugg-title' }, s.title),
            h('div', { class: 'fs-sugg-sub' },
              s.completed ? h('span', { class: 'fs-pill done fs-sugg-done-tag' }, '已完成') : null,
              h('span', null, shortenProfileId(s.profile)),
              s.tasklistName ? h('span', null, `· ${s.tasklistName}`) : null,
              due ? h('span', null, `· ${due.label}`) : null)),
          btn));
      }
      append(box, [h('div', { class: 'note' }, '推荐关联的飞书任务：'), sList]);
    }

    const headBtns = h('div', { class: 'btn-row' },
      h('button', {
        type: 'button',
        class: `btn sm ${st.pickerOpen ? 'primary' : ''}`,
        onclick: () => {
          st.pickerOpen = !st.pickerOpen;
          if (st.pickerOpen && (!S.feishu.loadedOnce || S.feishu.lastFetchError)) fetchFeishuTasks({ quiet: true });
          renderDrawerFeishu(item);
        },
      }, st.pickerOpen ? '收起任务列表' : '关联已有任务'),
      h('button', {
        type: 'button',
        class: `btn sm ${st.createOpen ? 'primary' : ''}`,
        onclick: async () => {
          st.createOpen = !st.createOpen;
          if (st.createOpen) {
            if (!S.feishu.loadedOnce || S.feishu.lastFetchError) fetchFeishuTasks({ quiet: true });
            if (!st.draftLoaded && !st.draftLoading) {
              st.draftLoading = true;
              renderDrawerFeishu(item);
              try {
                const draft = await api(`/api/feishu/draft?id=${encodeURIComponent(item.id)}`);
                if (D.itemId === item.id && D.feishu) {
                  if (!D.feishu.createTitleDirty) D.feishu.createTitle = (draft && draft.summary) || item.title || '';
                  if (!D.feishu.createDescDirty) D.feishu.createDesc = (draft && draft.description) || '';
                  D.feishu.draftLoaded = true;
                }
              } catch {
                if (D.itemId === item.id && D.feishu && !D.feishu.createTitleDirty) {
                  D.feishu.createTitle = item.title || '';
                }
              } finally {
                if (D.feishu) D.feishu.draftLoading = false;
              }
            }
          }
          if (D.itemId === item.id) renderDrawerFeishu(item);
        },
      }, st.createOpen ? '收起新建表单' : '新建飞书任务'),
      h('button', {
        type: 'button',
        class: 'btn sm ghost icon',
        title: '刷新飞书任务缓存',
        'aria-label': '刷新飞书任务',
        onclick: () => triggerFeishuRefresh(),
      }, '↻'));
    box.appendChild(headBtns);

    // Live searchable grouped picker (exposes P.refreshFeishuPicker so searchInput never resets)
    if (st.pickerOpen) {
      const picker = h('div', { class: 'fs-picker' });
      const searchInput = h('input', {
        class: 'input sm',
        type: 'search',
        placeholder: '搜索飞书任务标题、清单或父任务…',
        value: st.pickerQuery || '',
      });
      const listContainer = h('div', { class: 'fs-picker-list' });
      const renderPickerRows = () => {
        if (!listContainer.isConnected) return;
        clear(listContainer);
        const currentTasks = (S.feishu.data && S.feishu.data.tasks) || [];
        const currentRefreshing = Boolean(feishuManualRefreshing || S.feishu.refreshing || (S.feishu.data && S.feishu.data.refreshing));
        if (S.feishu.lastFetchError && !S.feishu.loading && !currentTasks.length) {
          listContainer.appendChild(h('div', { class: 'sess-empty' },
            `加载失败：${S.feishu.lastFetchError} `,
            h('button', {
              type: 'button',
              class: 'btn xs',
              style: 'margin-left:6px',
              onclick: () => fetchFeishuTasks({ quiet: false }),
            }, '重试')));
          return;
        }
        if ((!S.feishu.loadedOnce || (currentRefreshing && !(S.feishu.data && S.feishu.data.fetchedAt))) && !currentTasks.length) {
          listContainer.appendChild(h('div', { class: 'sess-empty' }, '正在读取飞书任务缓存…'));
          return;
        }
        const q = String(st.pickerQuery || '').trim().toLowerCase();
        const matches = currentTasks.filter((t) => {
          if (t.contextOnly) return false;
          if (!q) return true;
          const hay = [t.title, t.tasklistName, t.parentTitle, t.profileLabel, t.profile, t.guid].join('\n').toLowerCase();
          return hay.includes(q);
        }).sort((a, b) => Number(Boolean(a.completed)) - Number(Boolean(b.completed)));
        if (!matches.length) {
          listContainer.appendChild(h('div', { class: 'sess-empty' }, currentTasks.length ? '没有匹配的飞书任务' : '缓存中暂无飞书任务，请点刷新'));
          return;
        }
        const shown = matches.slice(0, st.pickerLimit || 40);
        const groups = new Map();
        for (const t of shown) {
          const gKey = `${shortenProfileId(t.profile)} · ${t.tasklistName || '未入清单'}`;
          if (!groups.has(gKey)) groups.set(gKey, []);
          groups.get(gKey).push(t);
        }
        for (const [gName, arr] of groups) {
          listContainer.appendChild(h('div', { class: 'fs-picker-group' }, gName));
          for (const t of arr) {
            const due = formatDue(t.due, t.allDay, t.completed);
            const pickBtn = h('button', {
              type: 'button',
              class: 'btn xs',
              onclick: async () => {
                pickBtn.disabled = true;
                try {
                  st.pickerOpen = false;
                  await linkFeishu(item.id, { guid: t.guid, profile: t.profile });
                } catch { pickBtn.disabled = false; }
              },
            }, '关联');
            listContainer.appendChild(h('div', { class: 'fs-picker-row' },
              h('div', { class: 'fs-picker-main' },
                h('div', { class: `fs-picker-title ${t.completed ? 'done' : ''}` }, t.title || '(无标题)'),
                h('div', { class: 'fs-picker-sub' },
                  h('span', null, t.completed ? '已完成' : '待办'),
                  t.parentTitle ? h('span', null, `· ${t.parentTitle}`) : null,
                  due ? h('span', null, `· ${due.label}`) : null)),
              pickBtn));
          }
        }
        if (matches.length > shown.length) {
          listContainer.appendChild(h('button', {
            type: 'button',
            class: 'btn xs ghost',
            style: 'margin:6px auto',
            onclick: () => { st.pickerLimit = (st.pickerLimit || 40) + 50; renderPickerRows(); },
          }, `显示更多（还有 ${matches.length - shown.length} 条）`));
        }
      };
      P.refreshFeishuPicker = renderPickerRows;
      searchInput.addEventListener('input', () => {
        st.pickerQuery = searchInput.value;
        st.pickerLimit = 40;
        renderPickerRows();
      });
      append(picker, [searchInput, listContainer]);
      box.appendChild(picker);
      renderPickerRows();
    }

    // Explicit-confirm Create-and-Link form
    if (st.createOpen) {
      const okAccounts = accounts.filter((a) => a && a.ok !== false);
      const badAccounts = accounts.filter((a) => a && a.ok === false);
      if (st.createProfile && !okAccounts.some((a) => a.id === st.createProfile)) st.createProfile = '';
      if (!st.createProfile && okAccounts.length === 1) st.createProfile = okAccounts[0].id;

      const profSel = h('select', { class: 'select sm', 'aria-label': '目标飞书账号' });
      profSel.appendChild(h('option', { value: '' }, okAccounts.length ? '请选择目标飞书账号（必选）…' : '暂无可用已授权账号'));
      for (const acc of accounts) {
        const disabled = acc.ok === false;
        const label = disabled
          ? `${acc.label || acc.id}（未授权，需重新登录）`
          : `${acc.label || acc.id}${acc.id && acc.label && !acc.label.includes(acc.id) ? ` (${acc.id})` : ''}`;
        profSel.appendChild(h('option', { value: acc.id, disabled, selected: !disabled && st.createProfile === acc.id }, label));
      }

      const tlSel = h('select', { class: 'select sm', 'aria-label': '目标飞书清单' });
      const populateTasklists = () => {
        clear(tlSel);
        tlSel.appendChild(h('option', { value: '' }, st.createProfile ? '不加入清单' : '请先选择飞书账号'));
        tlSel.disabled = !st.createProfile;
        const scoped = tasklists.filter((t) => t.profile === st.createProfile);
        let found = false;
        for (const tl of scoped) {
          if (tl.guid === st.createTasklist) found = true;
          tlSel.appendChild(h('option', { value: tl.guid, selected: tl.guid === st.createTasklist }, tl.name));
        }
        if (!found) st.createTasklist = '';
      };
      populateTasklists();

      const titleInput = h('input', {
        class: 'input sm',
        type: 'text',
        maxlength: '300',
        placeholder: '飞书任务标题（必填）',
        value: st.createTitleDirty ? st.createTitle : (st.createTitle || item.title || ''),
      });
      const descInput = h('textarea', {
        class: 'textarea',
        rows: '5',
        placeholder: st.draftLoading ? '正在生成任务模板…' : '任务描述（Markdown 模板）',
        value: st.createDesc || '',
      });
      const targetHint = h('div', { class: 'fs-confirm-target' });
      const submitBtn = h('button', { type: 'submit', class: 'btn sm primary' }, '确认创建到飞书');

      const syncCreateBtn = () => {
        const acc = okAccounts.find((a) => a.id === st.createProfile);
        const ready = Boolean(acc && titleInput.value.trim());
        submitBtn.disabled = !ready;
        targetHint.textContent = acc
          ? `确认后将在账号「${acc.label || acc.id}」创建飞书任务并关联到 ${item.id}。`
          : '请先明确选择一个已授权的目标飞书账号（绝不跨租户回退）。';
      };

      profSel.addEventListener('change', () => {
        st.createProfile = profSel.value;
        st.createTasklist = '';
        populateTasklists();
        syncCreateBtn();
      });
      tlSel.addEventListener('change', () => { st.createTasklist = tlSel.value; });
      titleInput.addEventListener('input', () => { st.createTitle = titleInput.value; st.createTitleDirty = true; syncCreateBtn(); });
      descInput.addEventListener('input', () => { st.createDesc = descInput.value; st.createDescDirty = true; });
      syncCreateBtn();

      const form = h('form', { class: 'fs-create-form' },
        h('div', { class: 'field-grid' },
          h('div', { class: 'field' }, h('label', null, '目标飞书账号'), profSel),
          h('div', { class: 'field' }, h('label', null, '目标清单（可选）'), tlSel)),
        badAccounts.length ? h('div', { class: 'note' },
          `⚠ 未授权账号已禁用：${badAccounts.map((a) => a.label || a.id).join('、')}`) : null,
        h('div', { class: 'field' }, h('label', null, '飞书任务标题'), titleInput),
        h('div', { class: 'field' }, h('label', null, '任务描述'), descInput),
        targetHint,
        h('div', { class: 'fs-confirm-actions' },
          h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { st.createOpen = false; renderDrawerFeishu(item); } }, '取消'),
          submitBtn));

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const profile = st.createProfile;
        const summary = titleInput.value.trim();
        if (!profile || !summary) return;
        submitBtn.disabled = true;
        try {
          await api('/api/feishu/create', {
            method: 'POST',
            body: {
              id: item.id,
              profile,
              summary,
              description: descInput.value,
              tasklistGuid: st.createTasklist || undefined,
              confirm: true,
            },
          });
          resetDrawerFeishuState();
          toast('已创建飞书任务并关联', { type: 'ok' });
          broadcastSync('feishu');
          await Promise.all([refresh(true), fetchFeishuTasks({ quiet: true })]);
        } catch (err) {
          toast(err.message || '创建飞书任务失败', { type: 'error' });
          syncCreateBtn();
        }
      });
      box.appendChild(form);
    }
  }

  function renderDrawerPrompts(item) {
    const P = D.parts;
    const ps = itemPrompts(item);
    P.promptsBlock.hidden = ps.length === 0;
    if (!ps.length) { clear(P.promptsList); return; }
    P.promptsCount.textContent = `(${ps.length})`;
    clear(P.promptsList);
    for (let idx = 0; idx < ps.length; idx += 1) {
      const p = ps[idx];
      const isLatest = ps.length > 1 && idx === ps.length - 1;
      const canSplit = Boolean(p.id) && !p.synthetic;
      const timeLabel = p.ts ? [absTime(p.ts), relTime(p.ts)].filter(Boolean).join(' · ') : '';
      const splitBtn = canSplit
        ? h('button', {
          type: 'button',
          class: 'btn xs ghost pe-split',
          title: '将这条原话拆成一张独立需求卡片',
          onclick: (e) => { e.stopPropagation(); splitPrompt(item, p, splitBtn); },
        }, '↗ 拆成独立需求')
        : null;
      P.promptsList.appendChild(h('div', { class: `prompt-entry ${isLatest ? 'latest' : ''}` },
        h('div', { class: 'pe-meta' },
          h('span', { class: 'pe-idx' }, idx === 0 ? '初始原话' : `追问 #${idx + 1}`),
          isLatest ? h('span', { class: 'pe-latest-tag' }, '最新') : null,
          timeLabel ? h('span', { title: p.ts }, timeLabel) : null,
          p.conversationId ? h('button', {
            type: 'button',
            class: 'tl-session',
            title: '跳转到该会话',
            onclick: () => openConversation(p.conversationId),
          }, short(sessionTitle({ conversationId: p.conversationId }), 24)) : null,
          h('span', { class: 'spacer' }),
          splitBtn),
        h('div', { class: 'pe-text' }, p.text)));
    }
  }

  function renderCriteria(item) {
    const P = D.parts;
    const ac = item.acceptanceCriteria || [];
    const st = criteriaStats(item);
    P.acCount.textContent = st.total ? `${st.done}/${st.total}` : '';
    clear(P.acList);
    for (const c of ac) {
      const cb = h('input', { type: 'checkbox', checked: c.done, 'aria-label': c.text });
      cb.addEventListener('change', () => {
        const next = ac.map((x) => (x.id === c.id ? { ...x, done: cb.checked } : x));
        saveField('acceptanceCriteria', next);
      });
      const del = h('button', { type: 'button', class: 'btn xs ghost icon', title: '删除', 'aria-label': '删除验收项' }, '✕');
      del.addEventListener('click', () => saveField('acceptanceCriteria', ac.filter((x) => x.id !== c.id)));
      P.acList.appendChild(h('label', { class: `ac-row ${c.done ? 'done' : ''}` }, cb, h('span', { class: 'ac-text' }, c.text), del));
    }
  }

  function renderDrawerSessions(item) {
    const P = D.parts;
    clear(P.sessList);
    const sessions = (item.sessions || []).slice().sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
    if (!sessions.length) P.sessList.appendChild(h('div', { class: 'note' }, '还没有关联会话。'));
    for (const s of sessions) {
      const c = convInfo(s.conversationId);
      const isCur = s.conversationId === CONV;
      const unlink = h('button', { type: 'button', class: 'btn xs ghost', title: '取消关联' }, '取消关联');
      unlink.addEventListener('click', () => confirmInline(unlink, '确认取消', () => act('/api/items/unlink-session', { id: item.id, conversationId: s.conversationId }, '已取消关联')));
      P.sessList.appendChild(h('div', { class: 'link-row' },
        runDot(s.conversationId),
        h('div', { class: 'lr-main' },
          h('span', { class: 'lr-title', title: s.conversationId }, sessionTitle(s), ' ', s.role === 'primary' ? h('span', { class: 'role-tag' }, '主会话') : null, isCur ? h('span', { class: 'role-tag' }, '当前') : null),
          h('span', { class: 'lr-sub' }, [c && c.running ? '运行中' : '空闲', s.lastActiveAt ? `活跃于 ${relTime(s.lastActiveAt)}` : ''].filter(Boolean).join(' · '))),
        h('div', { class: 'lr-actions' },
          !isCur ? h('button', { type: 'button', class: 'btn xs ghost', onclick: () => openConversation(s.conversationId) }, '跳转') : null,
          !isCur ? h('button', { type: 'button', class: 'btn xs ghost', title: '发送需求上下文到该会话', onclick: () => sendItemToSession(item, s.conversationId, '已发送').then(() => openConversation(s.conversationId)).catch(() => {}) }, '发送') : null,
          unlink)));
    }
    clear(P.sessButtons);
    const linkedCur = CONV && sessions.some((s) => s.conversationId === CONV);
    if (CONV && !linkedCur) P.sessButtons.appendChild(h('button', { type: 'button', class: 'btn sm', onclick: () => act('/api/items/link-session', { id: item.id, conversationId: CONV, role: 'related' }, '已关联当前会话') }, '关联当前会话'));
    if (CONV) P.sessButtons.appendChild(h('button', { type: 'button', class: 'btn sm', onclick: () => sendItemToSession(item, CONV, '已发送到当前会话').catch(() => {}) }, '发送到当前会话'));
    P.sessButtons.appendChild(h('button', { type: 'button', class: 'btn sm', onclick: () => startSessionForItem(item).catch(() => {}) }, '新开会话'));
  }

  function renderFiles(item) {
    const P = D.parts;
    clear(P.fileList);
    const files = item.relatedFiles || [];
    for (const f of files) {
      const path = typeof f === 'string' ? f : (f && f.path) || '';
      if (!path) continue;
      const rm = h('button', { type: 'button', class: 'btn xs ghost icon', title: '移除', 'aria-label': '移除文件' }, '✕');
      rm.addEventListener('click', () => saveField('relatedFiles', files.filter((x) => x !== f)));
      P.fileList.appendChild(h('div', { class: 'link-row' },
        h('div', { class: 'lr-main' }, h('span', { class: 'lr-title file-path', title: path }, path.split('/').pop() || path), h('span', { class: 'lr-sub file-path' }, path)),
        h('div', { class: 'lr-actions' }, h('button', { type: 'button', class: 'btn xs ghost', onclick: () => openFile(path, item) }, '打开'), rm)));
    }
  }

  function renderTimeline(item) {
    const P = D.parts;
    const progress = (item.progress || []).slice().reverse();
    P.tlCount.textContent = progress.length ? String(progress.length) : '';
    clear(P.timeline);
    if (!progress.length) { P.timeline.appendChild(h('div', { class: 'note' }, '暂无进展记录。')); return; }
    const limit = P.timeline.dataset.all ? progress.length : 20;
    for (const p of progress.slice(0, limit)) {
      const isStatus = p.kind === 'status';
      const who = p.author === 'agent' ? 'agent' : 'user';
      const sid = p.sessionId;
      P.timeline.appendChild(h('div', { class: `tl-item ${isStatus ? 'status' : who}` },
        h('span', { class: 'tl-dot' }),
        h('div', { class: 'tl-main' },
          h('div', { class: 'tl-meta' },
            h('span', { class: `who ${who}` }, who === 'agent' ? 'Agent' : '用户'),
            isStatus && p.from && p.to ? h('span', { class: 'chip' }, `${STATUS_LABELS[p.from] || p.from} → ${STATUS_LABELS[p.to] || p.to}`) : null,
            h('span', { title: p.ts }, absTime(p.ts)),
            sid ? h('button', { type: 'button', class: 'tl-session', title: '跳转到该会话', onclick: () => openConversation(sid) }, short(sessionTitle({ conversationId: sid }), 24)) : null),
          !isStatus || (p.text && !/→/.test(p.text)) ? h('div', { class: 'tl-text' }, p.text) : null)));
    }
    if (progress.length > limit) {
      P.timeline.appendChild(h('button', { type: 'button', class: 'btn xs ghost tl-more', onclick: () => { P.timeline.dataset.all = '1'; renderTimeline(getItem(D.itemId)); } }, `显示全部 ${progress.length} 条`));
    }
  }

  // ------------------------------------------------------------------ modals
  let modalEl = null;
  function closeModal() { if (modalEl) { modalEl.remove(); modalEl = null; } }
  function openModal({ title, body, foot, wide }) {
    closeModal();
    closeOverflowMenu();
    const close = h('button', { type: 'button', class: 'btn sm ghost icon', 'aria-label': '关闭', onclick: closeModal }, '✕');
    const modal = h('div', { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h2', null, title), close),
      h('div', { class: 'modal-body' }, body),
      foot ? h('div', { class: 'modal-foot' }, foot) : null);
    modalEl = h('div', { class: 'modal-wrap' }, h('div', { class: 'overlay', onclick: closeModal }), modal);
    $('#modal-root').appendChild(modalEl);
    return modal;
  }

  function openCreate({ status } = {}) {
    const title = h('input', { class: 'input', type: 'text', placeholder: '需求标题（必填）', maxlength: '200' });
    const prio = h('select', { class: 'select' }, PRIORITIES.map((p) => h('option', { value: p, selected: p === 'p2' }, p.toUpperCase())));
    const st = h('select', { class: 'select' }, ['todo', 'doing'].map((s) => h('option', { value: s, selected: s === (status === 'doing' ? 'doing' : 'todo') }, STATUS_LABELS[s])));
    const next = h('input', { class: 'input', type: 'text', placeholder: '下一步（可选）' });
    const desc = h('textarea', { class: 'textarea', rows: '3', placeholder: '补充背景或范围（可选）' });
    const ws = h('select', { class: 'select' });
    const defWs = scopeWorkspaceForCreate();
    const keys = new Set(workspaces().map((w) => w.key));
    const wsOptions = [];
    if (defWs && !keys.has(defWs)) wsOptions.push([defWs, `${workspaceName(defWs)}（当前）`]);
    for (const w of workspaces()) wsOptions.push([w.key, w.name || workspaceName(w.key)]);
    if (!keys.has('__global__')) wsOptions.push(['__global__', '全局']);
    const defKey = (S.data && S.data.scope && !S.data.scope.all && S.data.scope.workspaceKey) || defWs || '__global__';
    for (const [k, label] of wsOptions) ws.appendChild(h('option', { value: k, selected: k === defKey }, label));
    const link = h('input', { type: 'checkbox', checked: Boolean(CONV) });
    const submit = h('button', { type: 'submit', class: 'btn primary', form: 'kb-create' }, '创建');
    const form = h('form', { id: 'kb-create', class: 'drawer-section', style: 'gap:10px' },
      h('div', { class: 'field' }, h('label', null, '标题'), title),
      h('div', { class: 'field-grid' },
        h('div', { class: 'field' }, h('label', null, '状态'), st),
        h('div', { class: 'field' }, h('label', null, '优先级'), prio),
        h('div', { class: 'field full' }, h('label', null, '项目'), ws)),
      h('div', { class: 'field' }, h('label', null, '下一步'), next),
      h('div', { class: 'field' }, h('label', null, '描述'), desc),
      CONV ? h('label', { class: 'switch' }, link, '关联当前会话') : null);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!title.value.trim()) { title.focus(); return; }
      submit.disabled = true;
      try {
        const r = await act('/api/items/create', {
          title: title.value.trim(),
          description: desc.value.trim() || undefined,
          priority: prio.value,
          status: st.value,
          nextStep: next.value.trim() || undefined,
          workspace: ws.value || undefined,
          conversationId: CONV && link.checked ? CONV : undefined,
        });
        closeModal();
        if (r && r.item) {
          if (r.duplicate) toast(`已存在同名需求 ${r.item.id}`);
          else toast(`已创建「${short(r.item.title, 20)}」`, { type: 'ok' });
          setTimeout(() => openDrawer(r.item.id), 180);
        }
      } catch { submit.disabled = false; }
    });
    openModal({
      title: '新建需求',
      body: form,
      foot: [
        h('span', { class: 'note' }, '⌘/Ctrl+Enter 快速创建'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, '取消'),
        submit,
      ],
    });
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } });
    setTimeout(() => title.focus(), 30);
  }

  async function openDshImport() {
    const body = h('div', { class: 'drawer-section' }, h('div', { class: 'loading', style: 'min-height:120px' }, h('span', { class: 'spinner' }), '正在扫描 DSH 需求清单…'));
    const includeDone = h('input', { type: 'checkbox' });
    const countEl = h('span', { class: 'note' });
    const submit = h('button', { type: 'button', class: 'btn primary', disabled: true }, '导入所选');
    openModal({
      title: '导入 DSH 历史看板',
      wide: true,
      body,
      foot: [h('label', { class: 'switch' }, includeDone, '包含已完成'), h('span', { class: 'spacer' }), countEl, h('button', { type: 'button', class: 'btn ghost', onclick: closeModal }, '取消'), submit],
    });
    let data;
    try { data = await api('/api/dsh-preview'); } catch (err) {
      clear(body).appendChild(h('div', { class: 'note' }, `扫描失败：${err.message}`));
      return;
    }
    clear(body);
    const list = (data && data.items) || [];
    if (!data || data.available === false || !list.length) {
      body.appendChild(h('div', { class: 'list-empty' }, data && data.available === false ? `未找到 DSH 需求清单数据（${data.dshDir || '~/.dsh'}）` : 'DSH 中没有可导入的需求。'));
      return;
    }
    body.appendChild(h('div', { class: 'note' }, `扫描了 ${data.sessionsScanned ?? '若干'} 个 DSH 会话，共 ${list.length} 条。只读导入，不会修改 ~/.dsh。`));
    const boxes = [];
    const groups = new Map();
    for (const it of list) {
      const key = it.workspaceName || it.workspaceKey || '未知项目';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    }
    const update = () => {
      let n = 0;
      for (const { cb, it, row } of boxes) {
        const hide = it.status === 'done' && !includeDone.checked;
        row.hidden = hide;
        if (hide) cb.checked = false;
        if (cb.checked && !cb.disabled) n += 1;
      }
      countEl.textContent = `已选 ${n} 条`;
      submit.disabled = n === 0;
    };
    for (const [name, arr] of groups) {
      const groupCb = h('input', { type: 'checkbox', 'aria-label': `全选 ${name}` });
      const group = h('div', { class: 'dsh-group' }, h('label', { class: 'dsh-group-head' }, groupCb, name, h('span', { class: 'note' }, `${arr.length} 条`)));
      const mine = [];
      for (const it of arr) {
        const cb = h('input', { type: 'checkbox', checked: !it.alreadyImported && it.status !== 'done', disabled: Boolean(it.alreadyImported) });
        const row = h('label', { class: `dsh-item ${it.alreadyImported ? 'disabled' : ''}` }, cb,
          h('div', { class: 'di-main' },
            h('span', { class: 'di-title' }, it.title || '(无标题)', ' ', it.status === 'done' ? h('span', { class: 'chip' }, '已完成') : null, it.alreadyImported ? h('span', { class: 'chip' }, '已导入') : null),
            it.details ? h('span', { class: 'di-details' }, short(it.details, 260)) : null,
            h('span', { class: 'faint', style: 'font-size:11px' }, `更新于 ${relTime(it.updatedAt)}`)));
        cb.addEventListener('change', update);
        const entry = { cb, it, row };
        boxes.push(entry);
        mine.push(entry);
        group.appendChild(row);
      }
      groupCb.addEventListener('change', () => { for (const m of mine) if (!m.cb.disabled && !m.row.hidden) m.cb.checked = groupCb.checked; update(); });
      body.appendChild(group);
    }
    includeDone.addEventListener('change', update);
    update();
    submit.addEventListener('click', async () => {
      const sourceRefs = boxes.filter((b) => b.cb.checked && !b.cb.disabled).map((b) => b.it.sourceRef);
      if (!sourceRefs.length) return;
      submit.disabled = true;
      try {
        const r = await act('/api/dsh-import', { sourceRefs, includeDone: includeDone.checked });
        const imported = Array.isArray(r.imported) ? r.imported.length : Number(r.imported) || 0;
        const skipped = Array.isArray(r.skipped) ? r.skipped.length : Number(r.skipped) || 0;
        clear(body).appendChild(h('div', { class: 'summary-box' }, `✓ 已导入 ${imported} 条需求`, skipped ? `，跳过 ${skipped} 条（已存在或已完成）` : '', '。'));
        submit.hidden = true;
        countEl.textContent = '';
      } catch { submit.disabled = false; }
    });
  }

  async function openExport() {
    const sc = (S.data && S.data.scope) || { all: true };
    const fmt = h('div', { class: 'seg' });
    const mdBtn = h('button', { type: 'button', 'aria-pressed': 'true' }, 'Markdown');
    const jsonBtn = h('button', { type: 'button', 'aria-pressed': 'false' }, 'JSON');
    append(fmt, [mdBtn, jsonBtn]);
    const area = h('textarea', { class: 'textarea export-text', readonly: true, spellcheck: 'false' });
    const copy = h('button', { type: 'button', class: 'btn' }, '复制');
    const dl = h('button', { type: 'button', class: 'btn primary' }, '下载');
    let format = 'md';
    let filename = 'agy-kanban.md';
    const load = async () => {
      area.value = '加载中…';
      const q = new URLSearchParams({ format });
      if (sc.all) q.set('allWorkspaces', '1'); else q.set('workspace', sc.workspaceKey);
      if (prefs.showArchived) q.set('includeArchived', '1');
      try {
        area.value = await apiText(`/api/export?${q.toString()}`);
        const name = sc.all ? 'all' : (sc.workspaceName || 'workspace');
        filename = `agy-kanban-${name}-${new Date().toISOString().slice(0, 10)}.${format === 'json' ? 'json' : 'md'}`;
      } catch (err) { area.value = `导出失败：${err.message}`; }
    };
    mdBtn.addEventListener('click', () => { format = 'md'; mdBtn.setAttribute('aria-pressed', 'true'); jsonBtn.setAttribute('aria-pressed', 'false'); load(); });
    jsonBtn.addEventListener('click', () => { format = 'json'; jsonBtn.setAttribute('aria-pressed', 'true'); mdBtn.setAttribute('aria-pressed', 'false'); load(); });
    copy.addEventListener('click', () => copyText(area.value, '已复制到剪贴板'));
    dl.addEventListener('click', () => {
      try {
        const blob = new Blob([area.value], { type: format === 'json' ? 'application/json' : 'text/markdown' });
        const a = h('a', { href: URL.createObjectURL(blob), download: filename });
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      } catch { toast('当前环境不支持下载，请使用复制', { type: 'error' }); }
    });
    openModal({
      title: `导出 · ${sc.all ? '全部项目' : sc.workspaceName || ''}`,
      wide: true,
      body: [fmt, area],
      foot: [h('span', { class: 'spacer' }), copy, dl],
    });
    load();
  }

  // ------------------------------------------------------------------ keyboard & global clicks
  document.addEventListener('click', (e) => {
    if (S.overflowMenuOpen && els.overflowPop && !els.overflowPop.contains(e.target) && els.moreBtn && !els.moreBtn.contains(e.target)) {
      closeOverflowMenu();
    }
    if (D.drawerMenuOpen && D.drawerMenuPop && !D.drawerMenuPop.contains(e.target) && D.parts && D.parts.moreBtn && !D.parts.moreBtn.contains(e.target)) {
      closeDrawerMenu();
    }
  });
  document.addEventListener('keydown', (e) => {
    const typing = isTyping(e.target);
    if (e.key === 'Escape') {
      if (S.overflowMenuOpen) { closeOverflowMenu(); return; }
      if (D.drawerMenuOpen) { closeDrawerMenu(); return; }
      if (typing) { e.target.blur(); return; }
      if (modalEl) { closeModal(); return; }
      if (D.el) { closeDrawer(); return; }
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') {
      e.preventDefault();
      const targetSearch = prefs.viewTab === 'feishu' ? els.fsSearch : els.search;
      if (targetSearch) { targetSearch.focus(); targetSearch.select(); }
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      if (prefs.viewTab === 'kanban' && MODE === 'aux' && els.qaInput && !modalEl && !D.el) {
        els.qaInput.focus();
        els.qaInput.scrollIntoView({ block: 'nearest' });
      } else {
        openCreate();
      }
    }
  });

  // ------------------------------------------------------------------ boot
  async function initHostWorkspace() {
    if (!HAS_HOST || !SC) return;
    if (typeof SC.getWorkspaceUris === 'function') {
      try {
        const uris = await Promise.race([SC.getWorkspaceUris(), new Promise((r) => setTimeout(() => r(null), 1500))]);
        if (Array.isArray(uris)) S.hostUris = uris;
      } catch { /* ignore */ }
    }
    if (typeof SC.onWorkspaceChange === 'function') {
      SC.onWorkspaceChange((uris) => {
        const next = Array.isArray(uris) ? uris : [];
        const changed = next.join('|') !== S.hostUris.join('|');
        S.hostUris = next;
        if (changed && prefs.scopeMode === 'current') {
          S.etag = '';
          refresh(true);
        }
      });
    }
  }

  async function boot() {
    syncTheme();
    window.addEventListener('message', (e) => { if (e.data && e.data.type === 'theme-change') setTimeout(syncTheme, 0); });
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', syncTheme);
    }
    setTimeout(syncTheme, 300);
    buildSkeleton();
    if (!HAS_HOST && params.get('workspace')) S.hostUris = [params.get('workspace')];
    await initHostWorkspace();
    await refresh(true);
    if (prefs.viewTab === 'feishu') fetchFeishuTasks({ quiet: false });
    connectSync();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !isPageVisible()) {
        flushDrawerDirty();
        stopPolling();
        stopFeishuRefreshPoll();
      } else {
        startPolling();
        scheduleRefresh(0);
        if (prefs.viewTab === 'feishu' || D.el) scheduleFeishuFetch(50);
      }
    });
    window.addEventListener('focus', () => {
      if (isPageVisible()) {
        startPolling();
        scheduleRefresh(0);
        if (prefs.viewTab === 'feishu' || D.el) scheduleFeishuFetch(50);
      }
    });
    window.addEventListener('pagehide', () => {
      flushDrawerDirty();
      stopPolling();
      stopFeishuRefreshPoll();
      if (syncChannel) { try { syncChannel.close(); } catch { /* ignore */ } syncChannel = null; }
    });
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (S.overflowMenuOpen) positionPopover(els.moreBtn, els.overflowPop, { maxWidth: 296 });
      if (D.drawerMenuOpen && D.parts && D.parts.moreBtn) positionPopover(D.parts.moreBtn, D.drawerMenuPop, { maxWidth: 240 });
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (MODE === 'board' && prefs.viewTab === 'kanban' && S.data && !S.drag) renderBoard(); }, 150);
    });
  }

  // Exposed for tests / debugging only.
  window.__agyKanban = {
    state: S,
    prefs,
    refresh,
    render,
    renderAux,
    fetchFeishuTasks,
    buildFeishuTree,
    safeFeishuUrl,
    cardSummaryText,
    hasDistinctSummary,
    buildProfileShortLabels,
    MODE,
    CONV,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
