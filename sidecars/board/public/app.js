/* Feishu-only board. Untrusted text enters the DOM via h(), never as HTML. */
(() => {
  'use strict';
  const SC = window.sidecar;
  const params = new URLSearchParams(location.search);
  const mode = location.pathname === '/board' || params.get('view') === 'board' ? 'board' : 'aux';
  const conversationId = SC?.conversationId || params.get('conversationId') || '';
  const app = document.querySelector('#app');
  const main = document.querySelector('#main');
  const filters = document.querySelector('#topbar-sub');
  const actions = document.querySelector('#topbar-actions');
  const notice = document.querySelector('#toast-root');
  const LABELS = { todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收', done: '已完成' };
  const OPEN = Object.keys(LABELS).filter((key) => key !== 'done');
  const GLOBAL = '__global__';
  const prefKey = 'agy-kanban:feishu:aux';
  const collapsed = new Set(['todo', 'done']);
  try {
    const saved = localStorage.getItem(prefKey);
    if (saved) {
      const decoded = JSON.parse(saved);
      if (Array.isArray(decoded)) {
        collapsed.clear();
        decoded.forEach((group) => collapsed.add(group));
      }
    }
  } catch { /* no storage */ }
  let scope = mode === 'aux' && conversationId ? 'session' : 'workspace';
  let selectedWorkspace = '';
  let selectedProfile = '';
  let hostWorkspaces = params.has('workspace') ? [params.get('workspace')] : [];
  let state;
  let loadError = '';
  let pending = 0;
  let loadSeq = 0;
  let dialog;
  const toggling = new Set();
  const DAY_MS = 86_400_000;
  const pad2 = (n) => String(n).padStart(2, '0');
  app.dataset.mode = mode;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child != null && child !== false) el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const button = (label, onclick, attrs) => h('button', { type: 'button', onclick, ...attrs }, label);
  const field = (title, node) => h('label', { class: 'field' }, h('span', {}, title), node);
  const option = (value, label, disabled) => h('option', { value, disabled }, label);
  function select(options, value, attrs) {
    const node = h('select', attrs, options);
    node.value = value;
    return node;
  }

  const scopeFields = h('div', { class: 'scope-fields' });
  const search = h('input', { type: 'search', placeholder: '筛选任务…', oninput: () => renderTasks() });
  const searchField = field('筛选任务', search);
  searchField.classList.add('search-field');
  filters.append(scopeFields, searchField);

  function notify(text) {
    notice.textContent = text;
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => { notice.textContent = ''; }, 4500);
  }

  async function api(path, body) {
    const request = SC?.fetch ? SC.fetch.bind(SC) : window.fetch.bind(window);
    const init = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
    if (!SC?.fetch && params.get('token')) init.headers = { ...init.headers, 'X-Sidecar-Token': params.get('token') };
    const response = await request(path, init);
    const payload = await response.json();
    if (!response.ok || payload.ok === false) throw new Error(payload.error || '请求失败');
    return payload;
  }

  function scopeArgs() {
    return { scope, workspace: selectedWorkspace || hostWorkspaces[0] || '', currentWorkspace: hostWorkspaces[0] || '', profile: selectedProfile, conversationId };
  }

  async function load({ force = false, silent = false, reset = false } = {}) {
    if (silent && (pending || dialog || document.hidden || app.contains(document.activeElement))) return;
    const seq = ++loadSeq;
    if (!silent) pending = seq;
    if (reset) state = state && { ...state, tasks: [], mapping: null, needsConfiguration: false };
    if (!silent) {
      loadError = '';
      render();
    }
    try {
      const args = scopeArgs();
      const result = force ? await api('/api/feishu/refresh', args) : await api('/api/state?' + new URLSearchParams(args));
      if (silent && (dialog || app.contains(document.activeElement))) return;
      if (seq !== loadSeq) return;
      if (silent && JSON.stringify(result) === JSON.stringify(state)) return;
      state = result;
      loadError = '';
    } catch (e) {
      if (seq === loadSeq && !silent) loadError = e.message;
    } finally {
      if (pending === seq) pending = 0;
      if (!silent && seq === loadSeq) render();
    }
    if (silent && seq === loadSeq && !dialog && !app.contains(document.activeElement)) render();
  }

  function accountId(account) { return account.id || account.profile; }
  function accountName(id) {
    const account = state?.accounts?.find((a) => accountId(a) === id);
    return account?.label || account?.user || id || '未绑定';
  }

  function render() {
    const data = state || {};
    const workspaceKey = selectedWorkspace || data.currentWorkspace || data.workspaceKey || GLOBAL;
    const workspaceName = data.workspaces?.find((item) => item.key === workspaceKey)?.name || data.workspaceName;
    const mapping = data.mapping;
    const accountOptions = (data.accounts || []).map((account) => option(accountId(account), accountName(accountId(account))));
    const scopeControl = select([
      ...(conversationId ? [option('session', '当前会话')] : []),
      option('workspace', '工作区'), option('all', '全部项目'),
      ...accountOptions.map((it) => option('account:' + it.value, '账号 · ' + it.textContent)),
    ], scope === 'account' ? 'account:' + selectedProfile : scope, {
      'aria-label': '查看范围', onchange: (event) => {
        const value = event.target.value;
        scope = value.startsWith('account:') ? 'account' : value;
        selectedProfile = scope === 'account' ? value.slice(8) : '';
        if (scope === 'session') search.value = '';
        load({ reset: true });
      },
    });
    searchField.hidden = scope === 'session';
    const projects = new Map((data.workspaces || []).map(({ key, name }) => [key, name]));
    hostWorkspaces.forEach((key) => {
      if (!projects.has(key) && ![...projects.keys()].some((path) => 'file://' + path === key)) {
        projects.set(key, key.split(/[\\/]/).filter(Boolean).at(-1));
      }
    });
    const sessionTitle = data.currentConversation?.displayTitle || data.currentConversation?.title || '当前会话';
    const sessionSub = data.sessionBinding
      ? [accountName(data.tasks?.[0]?.profile || data.sessionBinding.profile), data.tasks?.[0]?.tasklistName || mapping?.tasklistName || workspaceName].filter(Boolean).join(' / ')
      : [workspaceName ? '项目 · ' + workspaceName : '未识别工作区', '尚未绑定飞书任务'].join(' · ');
    scopeFields.replaceChildren(field('范围', scopeControl), scope === 'workspace' ? field('工作区', select([
      option('', '当前工作区'), ...[...projects].map(([key, name]) => option(key, name)),
    ], selectedWorkspace, { 'aria-label': '切换工作区', onchange: (event) => {
      selectedWorkspace = event.target.value;
      load({ reset: true });
    } })) : '', h('div', { class: 'scope-context' },
      h('strong', {}, scope === 'session' ? sessionTitle : scope === 'all' ? '全部项目' : scope === 'account' ? accountName(selectedProfile) : workspaceName || '未识别工作区'),
      h('span', {}, scope === 'session' ? sessionSub
        : scope === 'all' ? '所有已配置账号的飞书任务'
          : scope === 'account' ? '此账号的所有项目'
            : [accountName(mapping?.profile || data.profile), mapping?.tasklistName || '未绑定项目清单'].join(' / ')),
    ));
    actions.replaceChildren(
      button('刷新', () => load({ force: true }), { disabled: Boolean(pending) }),
      button('绑定工作区', () => openWorkspaceBind(workspaceKey, workspaceName), { disabled: workspaceKey === GLOBAL || !data.accounts?.some((a) => a.ok !== false) || Boolean(pending) }),
      button('新建任务', () => openCreate(), { class: 'primary', disabled: !creationLists().length || Boolean(pending), title: (scope === 'workspace' || scope === 'session') ? '' : '请切换到当前会话或具体工作区以创建任务' }),
    );
    const dot = document.querySelector('#sync-dot');
    dot.dataset.state = pending ? 'connecting' : loadError ? 'offline' : 'live';
    dot.title = pending ? '正在加载' : loadError || (data.fetchedAt ? '飞书任务已加载' : '未读取任务');
    app.setAttribute('aria-busy', String(Boolean(pending)));

    renderTasks();
  }

  function renderTasks() {
    const data = state || {};
    const mapping = data.mapping;
    const tasks = data.tasks || [];
    const query = search.value.trim().toLowerCase();
    const matched = query ? tasks.filter((task) => [task.title, task.description, task.tasklistName, task.guid]
      .some((value) => (value || '').toLowerCase().includes(query))) : tasks;
    const groups = Object.fromEntries(Object.keys(LABELS).map((status) => [status, []]));
    for (const task of matched) groups[statusOf(task)].push(task);
    if (scope !== 'session') {
      for (const items of Object.values(groups)) items.sort(byNewestCreated);
    }
    const failed = (data.accounts || []).filter((account) => account.ok === false &&
      (scope === 'all' || accountId(account) === (data.sessionBinding?.profile || mapping?.profile || data.profile || selectedProfile)));
    const banners = [
      loadError && h('p', { role: 'alert', class: 'banner error' }, '无法加载：' + loadError),
      failed.length > 0 && h('p', { role: 'status', class: 'banner error' }, failed.map((a) => accountName(accountId(a))).join('、') + ' 的飞书任务读取失败；请检查授权后刷新。'),
      scope === 'workspace' && !pending && data.needsConfiguration && h('p', { class: 'banner' }, '当前工作区还未配置飞书项目。请先在上方绑定飞书账号和清单。'),
      pending && !tasks.length && h('p', { role: 'status', class: 'banner' }, '正在加载飞书任务…'),
      query && !pending && h('p', { role: 'status', class: 'banner' }, matched.length ? '筛选结果：' + matched.length + ' 项任务' : '没有符合筛选条件的任务。'),
      data.total > tasks.length && !pending && h('p', { class: 'banner' }, '展示 ' + tasks.length + ' / ' + data.total + ' 项任务。'),
    ];
    if (scope === 'session') {
      const wsLabel = data.workspaceName || '工作区';
      const switchToWorkspace = () => {
        scope = 'workspace';
        load({ reset: true });
      };
      const sessionContent = matched.length > 0
        ? h('section', { class: 'session-view' },
          h('div', { class: 'session-view-head' },
            h('span', { class: 'session-view-title' }, matched.length > 1 ? '当前会话绑定任务（' + matched.length + '）' : '当前会话绑定任务'),
            button('查看「' + wsLabel + '」全部任务 →', switchToWorkspace, { class: 'text-button session-switch' }),
          ),
          h('div', { class: 'stack session-stack' }, matched.map((item) => card(item, true))))
        : (!pending && h('section', { class: 'session-empty' },
          h('h3', {}, '当前会话尚未绑定飞书任务'),
          h('p', { class: 'muted' }, '此处仅展示当前会话关联的任务，不混入工作区其他项目需求。你可以直接新建任务并绑定本会话，或切到工作区挑选已有任务绑定。'),
          h('div', { class: 'session-empty-actions' }, [
            creationLists().length > 0 && button('新建并绑定任务', () => openCreate({ bindCurrentSession: true }), { class: 'primary' }),
            data.needsConfiguration && data.workspaceKey && data.workspaceKey !== GLOBAL && button('绑定工作区', () => openWorkspaceBind(data.workspaceKey, data.workspaceName), { class: 'primary' }),
            button('查看工作区任务', switchToWorkspace),
          ])));
      main.replaceChildren(...banners.filter(Boolean), ...(sessionContent ? [sessionContent] : []));
      return;
    }
    const activeItems = [...groups.doing, ...groups.blocked, ...groups.review].sort(byNewestCreated);
    main.replaceChildren(...banners.filter(Boolean), mode === 'board'
      ? h('div', { class: 'board' }, Object.entries(groups).map(([status, items]) => column(status, items)))
      : h('div', { class: 'aux' }, [
        ['doing', '进行中', activeItems],
        ['todo', LABELS.todo, groups.todo], ['done', LABELS.done, groups.done],
      ].map(([key, label, items]) => h('details', { class: 'aux-group', open: query ? items.length > 0 : !collapsed.has(key), ontoggle: (event) => {
        if (query || !event.target.isConnected) return;
        if (event.target.open) collapsed.delete(key); else collapsed.add(key);
        try { localStorage.setItem(prefKey, JSON.stringify([...collapsed])); } catch { /* no storage */ }
      } }, h('summary', {}, label, h('span', { class: 'count' }, items.length)),
      h('div', { class: 'stack' }, items.length ? items.map((item) => card(item, true)) : empty())))));
  }

  const statusOf = (task) => task.completed ? 'done' : Object.hasOwn(LABELS, task.kanbanStatus) ? task.kanbanStatus : 'todo';
  function taskCreatedMs(task) {
    const created = Date.parse(task?.createdAt || '');
    if (Number.isFinite(created) && created > 0) return created;
    if (Number.isFinite(task?.localMutationAt) && task.localMutationAt > 0) return task.localMutationAt;
    const updated = Date.parse(task?.updatedAt || '');
    return Number.isFinite(updated) && updated > 0 ? updated : 0;
  }
  const byNewestCreated = (a, b) => taskCreatedMs(b) - taskCreatedMs(a);
  const empty = () => h('p', { class: 'empty' }, '暂无任务');

  function column(status, items) {
    const id = 'col-' + status;
    return h('section', { class: 'column', 'data-status': status, 'aria-labelledby': id },
      h('div', { class: 'column-head' }, h('span', { class: 'status-dot', 'aria-hidden': 'true' }), h('h2', { id }, LABELS[status]), h('span', { class: 'count' }, items.length)),
      h('div', { class: 'stack' }, items.length ? items.map((item) => card(item, false)) : empty()));
  }

  const DECISION_SECTION_RE = /^(?:【最新结论】|## 最新结论（3 行）)[ \t]*\r?$(?:\r?\n(?!## |【|[ \t]*\r?$).*){0,3}/m;
  const PLAIN_HEADING_RE = /^(?:【([^】]+)】[：:]?|((?:要做什么|怎么验收|验收条件|验收标准|需求摘要|需求背景|背景说明|当前推进|下一步|补充说明))[：:])$/;

  function normalizeNewlines(text = '') {
    const raw = String(text || '');
    if (raw.includes('\n') || !raw.includes('\\n')) return raw;
    return raw.replace(/(?:\b|(?<=\\n))[A-Za-z]:\\[^\s，。；]*|\\n/g, (part) => (part === '\\n' ? '\n' : part));
  }

  function stripDecisionSection(description = '') {
    return normalizeNewlines(description).replace(DECISION_SECTION_RE, '').trim();
  }

  function cleanInlineMarkdown(line = '') {
    return String(line)
      .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)\s]+)\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`|\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isSectionHeading(line = '') {
    const trimmed = line.trim();
    return /^#{1,6}(\s|$)/.test(trimmed) || PLAIN_HEADING_RE.test(trimmed);
  }

  function cardExcerptLines(description = '', hasDecision = false) {
    const source = hasDecision ? stripDecisionSection(description) : normalizeNewlines(description);
    const out = [];
    for (const raw of source.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed || isSectionHeading(trimmed)) continue;
      const cleaned = cleanInlineMarkdown(
        trimmed
          .replace(/^(?:[-*+•]\s+)?(?:\[[ xX]\]|[☐☑☒])\s*/, '')
          .replace(/^[-*+•]\s+/, ''),
      );
      if (cleaned) out.push(cleaned);
      if (out.length >= 2) break;
    }
    return out;
  }

  function renderInline(text) {
    const nodes = [];
    const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) nodes.push(text.slice(last, m.index));
      if (m[1] !== undefined) nodes.push(h('strong', {}, m[1]));
      else if (m[2] !== undefined) nodes.push(h('code', { class: 'inline-code' }, m[2]));
      else if (m[3] !== undefined) nodes.push(m[3]);
      last = m.index + m[0].length;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return nodes.length ? nodes : [text];
  }

  function renderDescription(text) {
    const raw = normalizeNewlines(text).trim();
    if (!raw) return h('p', { class: 'description' }, '暂无描述');
    const blocks = [];
    let listEl = null;
    const flushList = () => {
      if (listEl) {
        blocks.push(listEl);
        listEl = null;
      }
    };
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      const mdHead = /^#{1,6}\s+(.+)$/.exec(trimmed);
      const plainHead = !mdHead && PLAIN_HEADING_RE.exec(trimmed);
      if (mdHead || plainHead) {
        flushList();
        const headingText = mdHead ? cleanInlineMarkdown(mdHead[1]) : (plainHead[1] || plainHead[2]);
        blocks.push(h('h4', { class: 'desc-heading' }, headingText));
        continue;
      }
      const checkMatch = /^(?:[-*+•]\s+)?(\[[ xX]\]|[☐☑☒])\s*(.+)$/.exec(trimmed);
      const bulletMatch = !checkMatch && /^[-*+•]\s+(.+)$/.exec(trimmed);
      const numMatch = !checkMatch && !bulletMatch && /^(\d+[.)、])\s*(.+)$/.exec(trimmed);
      if (checkMatch || bulletMatch || numMatch) {
        if (!listEl) listEl = h('ul', { class: 'desc-list' });
        if (checkMatch) {
          const checked = /^\[[xX]\]$|[☑☒]/.test(checkMatch[1]);
          listEl.append(h('li', { class: checked ? 'desc-item is-checked' : 'desc-item' },
            h('span', { class: 'desc-mark', 'aria-hidden': 'true' }, checked ? '☑' : '☐'),
            h('span', { class: 'desc-text' }, renderInline(checkMatch[2]))));
        } else if (bulletMatch) {
          listEl.append(h('li', { class: 'desc-item' },
            h('span', { class: 'desc-mark', 'aria-hidden': 'true' }, '•'),
            h('span', { class: 'desc-text' }, renderInline(bulletMatch[1]))));
        } else {
          listEl.append(h('li', { class: 'desc-item' },
            h('span', { class: 'desc-mark', 'aria-hidden': 'true' }, numMatch[1]),
            h('span', { class: 'desc-text' }, renderInline(numMatch[2]))));
        }
        continue;
      }
      flushList();
      blocks.push(h('p', { class: 'desc-para' }, renderInline(trimmed)));
    }
    flushList();
    return h('div', { class: 'description-rich' }, blocks);
  }

  function reminderLabel(task) {
    if (!task?.hasReminder) return '';
    const m = task.reminderMinutes;
    if (m === 0) return '到点准时响';
    if (Number.isInteger(m) && m > 0) {
      if (m % 1440 === 0) return '提前 ' + (m / 1440) + ' 天响';
      if (m % 60 === 0) return '提前 ' + (m / 60) + ' 小时响';
      return '提前 ' + m + ' 分钟响';
    }
    return '已设飞书提醒';
  }

  function toLocalInputValue(ms) {
    const raw = Number(ms);
    if (!Number.isFinite(raw) || raw <= 0) return '';
    const dt = new Date(raw);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  }

  function localInputToIso(value) {
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
    if (!m) return '';
    const dt = new Date(`${m[1]}:${m[2] || '00'}`);
    if (!Number.isFinite(dt.getTime())) return '';
    const offsetMin = -dt.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    return `${m[1]}:${m[2] || '00'}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }

  function scheduleControls(task = null) {
    const initialDue = task && !task.allDay && task.due ? toLocalInputValue(task.due) : '';
    const initialRem = !initialDue ? '0' : (!task?.hasReminder ? 'none' : String(Number.isInteger(task.reminderMinutes) ? task.reminderMinutes : 0));
    const presets = [['0', '到点准时响（默认）'], ['15', '提前 15 分钟响'], ['30', '提前 30 分钟响'], ['60', '提前 1 小时响'], ['none', '不提醒']];
    if (initialRem !== 'none' && !presets.some(([val]) => val === initialRem)) {
      presets.splice(1, 0, [initialRem, '提前 ' + initialRem + ' 分钟响']);
    }
    const dueId = 'kb-due-' + Math.random().toString(36).slice(2, 8);
    const dueInput = h('input', { id: dueId, type: 'datetime-local', name: 'dueLocal', value: initialDue });
    const remSelect = select(presets.map(([val, label]) => option(val, label)), initialRem, { name: 'reminderMinutes' });
    const syncDisabled = () => {
      remSelect.disabled = !dueInput.value;
    };
    dueInput.addEventListener('input', syncDisabled);
    dueInput.addEventListener('change', syncDisabled);
    syncDisabled();
    const clearBtn = button('清空时间', () => {
      dueInput.value = '';
      syncDisabled();
    }, { class: 'text-button schedule-clear' });
    const node = h('div', { class: 'schedule-grid' },
      h('div', { class: 'field' }, h('div', { class: 'field-head' }, h('label', { for: dueId }, '截止时间（可选）'), clearBtn), dueInput),
      field('飞书响铃提醒', remSelect),
    );
    const read = (isUpdate = false) => {
      const nextDue = dueInput.value.trim();
      const nextRem = remSelect.value;
      if (!isUpdate) {
        if (!nextDue) return {};
        return { due: localInputToIso(nextDue), reminderMinutes: nextRem === 'none' ? null : Number(nextRem) };
      }
      if (!nextDue) return initialDue ? { due: null } : {};
      if (nextDue === initialDue && nextRem === initialRem) return {};
      const payload = {};
      if (nextDue !== initialDue) payload.due = localInputToIso(nextDue);
      payload.reminderMinutes = nextRem === 'none' ? null : Number(nextRem);
      return payload;
    };
    return { node, read };
  }

  function formatDue(task, nowMs = Date.now()) {
    const raw = Number(task?.due);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const now = new Date(nowMs);
    const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let y; let m; let d; let hh = 0; let mm = 0; let deadlineMs; let full;
    if (task.allDay) {
      const dt = new Date(raw);
      y = dt.getUTCFullYear();
      m = dt.getUTCMonth();
      d = dt.getUTCDate();
      deadlineMs = new Date(y, m, d, 23, 59, 59, 999).getTime();
      full = `${y}-${pad2(m + 1)}-${pad2(d)}（全天）`;
    } else {
      const dt = new Date(raw);
      y = dt.getFullYear();
      m = dt.getMonth();
      d = dt.getDate();
      hh = dt.getHours();
      mm = dt.getMinutes();
      deadlineMs = raw;
      full = `${y}-${pad2(m + 1)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}`;
    }
    const targetDayMs = new Date(y, m, d).getTime();
    const dayDiff = Math.round((targetDayMs - todayMs) / DAY_MS);
    const timeSuffix = task.allDay ? '' : ` ${pad2(hh)}:${pad2(mm)}`;
    let shortDate;
    if (dayDiff === 0) shortDate = '今天';
    else if (dayDiff === 1) shortDate = '明天';
    else if (dayDiff === -1) shortDate = '昨天';
    else if (y === now.getFullYear()) shortDate = `${m + 1}/${d}`;
    else shortDate = `${y}/${m + 1}/${d}`;
    const isDone = statusOf(task) === 'done';
    let tone = 'upcoming';
    let prefix = 'DDL ';
    if (isDone) {
      tone = 'done';
    } else if (nowMs > deadlineMs) {
      tone = 'overdue';
      prefix = '已逾期 ';
    } else if (dayDiff === 0 || (deadlineMs - nowMs) <= DAY_MS) {
      tone = 'soon';
    }
    return { tone, label: prefix + shortDate + timeSuffix, full };
  }

  function dueChip(task, detailed = false) {
    const due = formatDue(task);
    if (!due) return false;
    const isDone = statusOf(task) === 'done';
    const ring = Boolean(task.hasReminder) && !isDone;
    const ringNote = reminderLabel(task);
    const text = detailed
      ? (ring ? '🔔 ' : '') + (due.tone === 'overdue' ? '已逾期 · ' + due.full : 'DDL · ' + due.full) + (ring && ringNote ? '（' + ringNote + '）' : '')
      : (ring ? '🔔 ' : '') + due.label;
    const title = '截止时间：' + due.full + (ringNote ? ' · ' + ringNote : '');
    return h('span', { class: 'due-chip', 'data-due': due.tone, 'data-reminder': ring ? 'on' : 'off', title }, text);
  }

  async function toggleComplete(task, event) {
    event?.stopPropagation();
    const key = task.profile + '|' + task.guid;
    if (toggling.has(key)) return;
    const nextCompleted = statusOf(task) !== 'done';
    const workspace = (scope === 'workspace' || scope === 'session') ? state.workspaceKey : '';
    const target = {
      workspace,
      profile: task.profile,
      guid: task.guid,
      ...(task.tasklistGuid ? { tasklistGuid: task.tasklistGuid } : {}),
      completed: nextCompleted,
    };
    toggling.add(key);
    renderTasks();
    try {
      await write('/api/feishu/complete', target);
      notify(nextCompleted ? '任务已完成' : '任务已重开');
      await load();
    } catch (e) {
      notify(e.message || (nextCompleted ? '标记完成失败' : '重开任务失败'));
    } finally {
      toggling.delete(key);
      if (state) renderTasks();
    }
  }

  function card(task, aux) {
    const status = statusOf(task);
    const isDone = status === 'done';
    const key = task.profile + '|' + task.guid;
    const busy = toggling.has(key);
    const decision = task.latestDecision;
    const excerptLines = decision ? [] : cardExcerptLines(task.description, false);
    const showProfile = scope === 'all' || (scope === 'workspace' && !state.mapping)
      || (scope === 'session' && task.profile && task.profile !== state.sessionBinding?.profile);
    const actionLabel = busy ? (isDone ? '重开中…' : '完成中…') : (isDone ? '↺ 重开' : '✓ 完成');
    return h('article', { class: 'card', 'data-status': status },
      h('h3', {}, button(task.title || '未命名任务', (event) => openTask(task, event.currentTarget), { class: 'card-title', 'data-task-key': key })),
      decision?.decided && h('p', { class: 'decision-summary', title: '定了什么：' + decision.decided }, '已定：' + decision.decided),
      decision?.nextAction && h('p', { class: 'decision-next', title: '定了什么：' + decision.decided + '\n为什么：' + decision.why },
        h('span', { class: 'decision-next-tag' }, '▶ 下一步'),
        h('span', { class: 'decision-next-text' }, decision.nextAction)),
      excerptLines.length > 0 && h('div', { class: 'excerpt-lines' }, excerptLines.map((line) => h('p', { class: 'excerpt-line' }, line))),
      h('div', { class: 'card-meta' }, [
        aux && h('span', { class: 'status-chip' }, LABELS[status]),
        dueChip(task),
        h('span', {}, task.tasklistName || '未分配清单'),
        showProfile && h('span', {}, task.profileLabel || accountName(task.profile)),
        Boolean(task.sessions?.length) && h('span', { class: 'session-chip' }, task.sessions.length + ' 个关联会话'),
        button(actionLabel, (event) => toggleComplete(task, event), {
          class: isDone ? 'card-action is-done' : 'card-action',
          'data-action': isDone ? 'reopen' : 'complete',
          'data-complete-key': key,
          disabled: busy,
          title: isDone ? '点击重开此任务' : '点击标记为已完成',
          'aria-label': (isDone ? '重开任务：' : '完成任务：') + (task.title || '未命名任务'),
        }),
      ]));
  }

  function showDialog(title, contents) {
    const previous = document.activeElement;
    const current = h('dialog', { class: 'dialog', 'aria-labelledby': 'dialog-title' });
    const close = button('关闭', () => current.close());
    const body = h('div', { class: 'dialog-body' }, contents);
    current.append(h('header', { class: 'dialog-head' }, h('h2', { id: 'dialog-title' }, title), close), body);
    dialog = current;
    current.addEventListener('close', () => {
      current.remove();
      if (dialog === current) dialog = null;
      if (previous?.isConnected) previous.focus();
      else if (previous?.dataset.taskKey) [...main.querySelectorAll('[data-task-key]')].find((node) => node.dataset.taskKey === previous.dataset.taskKey)?.focus();
    });
    document.body.append(current);
    current.showModal();
    return body;
  }

  function operation(label, work, onSuccess, content) {
    const error = h('p', { class: 'error field-error', role: 'alert' });
    const submit = h('button', { type: 'submit', class: 'primary' }, label);
    const form = h('form', { class: 'form' }, content, h('div', { class: 'form-actions' }, submit), error);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const current = dialog;
      const fields = new FormData(form);
      submit.disabled = true;
      form.setAttribute('aria-busy', 'true');
      submit.textContent = '正在提交…';
      error.textContent = '';
      try {
        const result = await work(fields, event.submitter);
        await onSuccess?.(result, current);
      } catch (e) {
        error.textContent = e.message || '操作失败';
      } finally {
        submit.disabled = false;
        submit.textContent = label;
        form.removeAttribute('aria-busy');
      }
    });
    return form;
  }

  const write = (route, fields) => api(route, { ...fields, confirm: true });
  function finish(label) {
    return (_result, current) => {
      current?.close();
      notify(label);
      load();
    };
  }

  function openWorkspaceBind(key, name) {
    const profile = select([option('', '请选择飞书账号'), ...(state.accounts || []).filter((a) => a.ok !== false)
      .map((a) => option(accountId(a), accountName(accountId(a))))], state.mapping?.profile || '', { name: 'profile', required: true });
    const list = select([], '', { name: 'tasklistGuid', required: true });
    const createValue = '__initialize__';
    const listName = h('input', { name: 'tasklistName', value: name || '', maxlength: 200, required: true });
    const nameField = field('新建或复用同名清单', listName);
    const setMode = () => {
      nameField.hidden = list.value !== createValue;
      listName.disabled = nameField.hidden;
    };
    const hint = h('p', { class: 'muted', role: 'status' });
    let generation = 0;
    const updateLists = async (selection = '') => {
      const seq = ++generation;
      const pickedProfile = profile.value;
      list.replaceChildren(option('', pickedProfile ? '正在读取账号清单…' : '请先选择账号'));
      hint.textContent = '';
      setMode();
      if (!pickedProfile) return;
      let tasklists = [];
      try {
        const data = await api('/api/feishu/tasklists?' + new URLSearchParams({ profile: pickedProfile }));
        tasklists = data.tasklists;
      } catch (e) {
        if (seq === generation) hint.textContent = e.message;
      }
      if (seq !== generation) return;
      list.replaceChildren(option('', '请选择现有清单或按名称初始化'),
        ...tasklists.map((t) => option(t.guid, t.name)), option(createValue, '按名称初始化项目'));
      list.value = selection;
      if (list.selectedIndex < 0) list.value = '';
      setMode();
    };
    profile.addEventListener('change', () => updateLists());
    list.addEventListener('change', setMode);
    updateLists(state.mapping?.tasklistGuid || '');
    showDialog('绑定工作区', operation('绑定项目', (f) => {
      const tasklistGuid = f.get('tasklistGuid');
      return write('/api/workspace/bind', tasklistGuid === createValue
        ? { workspace: key, profile: f.get('profile'), tasklistName: f.get('tasklistName'), initialize: true }
        : { workspace: key, profile: f.get('profile'), tasklistGuid, initialize: true });
    }, finish('工作区已绑定'), [h('p', { class: 'muted' }, name || key), field('飞书账号', profile), field('项目清单', list), hint, nameField]));
  }

  function creationLists() {
    const list = state?.tasklists || [];
    const mapping = state?.mapping;
    if (scope === 'workspace' || scope === 'session') {
      if (!mapping?.profile || !mapping.tasklistGuid || state?.needsConfiguration ||
        state.accounts?.some((a) => accountId(a) === mapping.profile && a.ok === false)) return [];
      return [list.find((t) => t.profile === mapping.profile && t.guid === mapping.tasklistGuid) || {
        profile: mapping.profile, guid: mapping.tasklistGuid, name: mapping.tasklistName, sections: mapping.sections,
      }];
    }
    return [];
  }

  function openGroups(tasklistGuid) {
    return tasklistGuid ? OPEN : [];
  }

  function openCreate({ bindCurrentSession = scope === 'session' } = {}) {
    const choices = creationLists();
    const picked = select([option('', '请选择项目清单'), ...choices.map((t, i) => option(String(i), accountName(t.profile) + ' / ' + t.name))], choices.length === 1 ? '0' : '', { required: true });
    const status = select([], 'todo', { name: 'status', required: true });
    const change = () => {
      status.replaceChildren(...openGroups(choices[picked.value === '' ? -1 : Number(picked.value)]?.guid).map((s) => option(s, LABELS[s])));
      status.value = bindCurrentSession ? 'doing' : 'todo';
    };
    picked.addEventListener('change', change);
    change();
    const idempotencyKey = crypto.randomUUID();
    const workspace = (scope === 'workspace' || scope === 'session') ? state.workspaceKey : (state.currentWorkspace || GLOBAL);
    const bindCheck = conversationId ? h('label', { class: 'check-field' },
      h('input', { type: 'checkbox', name: 'bindSession', checked: Boolean(bindCurrentSession) }),
      h('span', {}, '创建后同时绑定到当前会话')) : false;
    const sched = scheduleControls();
    showDialog('新建飞书任务', operation('创建任务', async (f) => {
      const list = choices[Number(picked.value)];
      const created = await write('/api/feishu/create', { workspace, profile: list.profile, tasklistGuid: list.guid,
        status: f.get('status'), title: f.get('title'), description: f.get('description'), ...sched.read(false), idempotencyKey });
      if (conversationId && f.get('bindSession') && created?.task?.guid) {
        await write('/api/feishu/bind-session', { workspace, profile: list.profile, guid: created.task.guid, tasklistGuid: list.guid, conversationId });
      }
      return created;
    }, finish('飞书任务已创建'), [field('标题', h('input', { name: 'title', maxlength: 300, required: true, autofocus: true })),
      field('描述', h('textarea', { name: 'description', maxlength: 10000, rows: 4 })),
      sched.node,
      field('项目清单', picked), field('加入分组', status),
      bindCheck,
      h('p', { class: 'muted' }, '新任务默认指派给所选飞书账号本人；设截止时间后默认到点响铃推送。')]));
  }

  function openConversation(id) {
    if (SC?.ui?.toggleConversation) SC.ui.toggleConversation(id);
    else notify('请在 Antigravity 中打开以跳转会话。');
  }

  function safeFeishuUrl(raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password && /(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname)) return url.href;
    } catch { /* invalid URL */ }
    return '';
  }

  async function openTask(card) {
    const workspace = (scope === 'workspace' || scope === 'session') ? state.workspaceKey : '';
    const target = { workspace, profile: card.profile, guid: card.guid, ...(card.tasklistGuid ? { tasklistGuid: card.tasklistGuid } : {}) };
    const body = showDialog(card.title || '飞书任务', h('p', { role: 'status' }, '正在读取任务详情…'));
    try {
      const { task, sessions } = await api('/api/feishu/task?' + new URLSearchParams(target));
      if (!body.isConnected) return;
      body.replaceChildren(taskDetails(task, sessions || task.sessions || [], target));
    } catch (e) {
      if (body.isConnected) body.replaceChildren(h('p', { role: 'alert', class: 'error' }, e.message));
    }
  }

  function taskDetails(task, sessions, target) {
    const status = statusOf(task);
    const tasklistGuid = target.tasklistGuid || task.tasklistGuid;
    const moveTargets = openGroups(tasklistGuid).filter((s) => s !== status);
    const sched = scheduleControls(task);
    const edit = operation('保存任务修改', (f) => write('/api/feishu/update', {
      ...target, title: f.get('title'), description: f.get('description'), ...sched.read(true),
    }), finish('任务已更新'), [
      field('标题', h('input', { name: 'title', value: task.title, maxlength: 300, required: true })),
      sched.node,
      field('描述', h('textarea', { name: 'description', rows: 5, maxlength: 10000 }, task.description || '')),
    ]);
    const decision = task.latestDecision;
    const decisionForm = operation('落盘 3 行结论', (f) => write('/api/feishu/decision', {
      ...target, decided: f.get('decided'), why: f.get('why'), nextAction: f.get('nextAction'),
    }), finish('3 行结论已落盘'), [
      field('定了什么（结论）', h('input', { name: 'decided', value: decision?.decided || '', maxlength: 500, required: true, placeholder: '一句话拍板结论' })),
      field('为什么（依据/防推翻）', h('textarea', { name: 'why', rows: 2, maxlength: 500, required: true, placeholder: '核心取舍与约束条件' }, decision?.why || '')),
      field('下一步唯一动作（下次冷启动跑道）', h('input', { name: 'nextAction', value: decision?.nextAction || '', maxlength: 500, required: true, placeholder: '下次打开直接动手的第一步' })),
    ]);
    const comment = operation('发送飞书评论', (f) => write('/api/feishu/comment', { ...target, content: f.get('content') }), finish('评论已发送'),
      field('评论', h('textarea', { name: 'content', maxlength: 4000, rows: 3, required: true })));
    const move = status !== 'done' && moveTargets.length > 0 && operation('移动到分组', (f) => write('/api/feishu/move', { ...target, tasklistGuid, status: f.get('status') }), finish('任务已移动'),
      field('目标分组', select([option('', '请选择目标分组'), ...moveTargets.map((s) => option(s, LABELS[s]))], '', { name: 'status', required: true })));
    const completion = operation(status === 'done' ? '重开任务' : '完成任务', () => write('/api/feishu/complete', { ...target, completed: status !== 'done' }),
      finish(status === 'done' ? '任务已重开' : '任务已完成'));
    const href = safeFeishuUrl(task.url);
    const decisionCard = decision && h('section', { class: 'decision-card', 'aria-label': '最新结论（3 行）' },
      h('div', { class: 'decision-card-head' }, '最新结论（3 行）'),
      h('dl', { class: 'decision-list' },
        h('div', { class: 'decision-row' }, h('dt', {}, '定了什么'), h('dd', {}, decision.decided)),
        h('div', { class: 'decision-row' }, h('dt', {}, '为什么'), h('dd', {}, decision.why)),
        h('div', { class: 'decision-row is-next' }, h('dt', {}, '下一步'), h('dd', {}, decision.nextAction)),
      ));
    const bodyDescription = decision ? stripDecisionSection(task.description) : (task.description || '');
    return h('div', {}, h('div', { class: 'task-meta' },
      h('span', { class: 'status-chip', 'data-status': status }, LABELS[status]),
      dueChip(task, true),
      h('span', {}, [task.profileLabel || accountName(task.profile), task.tasklistName].filter(Boolean).join(' / ')),
      href && h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, '在飞书打开')),
    decisionCard,
    (bodyDescription || !decision) && renderDescription(bodyDescription),
    h('details', { open: true }, h('summary', {}, '更新状态'), move, completion),
    h('details', {}, h('summary', {}, decision ? '更新 3 行方案结论' : '记录 3 行方案结论'), decisionForm),
    h('details', {}, h('summary', {}, '编辑标题、时间提醒与描述'), edit),
    h('details', {}, h('summary', {}, '评论'), comment),
    sessionControls(target, sessions));
  }

  function sessionControls(target, sessions) {
    const current = state.currentConversation;
    const recent = new Map([...(state.recentSessions || []), ...(current ? [current] : [])].map((c) => [c.id, c]));
    const label = (id) => recent.get(id)?.displayTitle || recent.get(id)?.title || id;
    const rows = sessions.map(({ conversationId: id }) => h('div', { class: 'session-row' },
      button(label(id), () => openConversation(id), { class: 'text-button' }),
      operation('解绑', () => write('/api/feishu/unbind-session', { ...target, conversationId: id }), finish('会话已解绑'))));
    const linked = new Set(sessions.map((s) => s.conversationId));
    const sessionIds = new Set([...recent.keys(), ...linked]);
    const options = (allowLinked) => [option('', '请选择会话'), ...[...sessionIds].filter((id) => allowLinked || !linked.has(id)).map((id) => option(id, label(id)))];
    const command = (name, route, allowLinked) => operation(name, (f) => write(route, { ...target, conversationId: f.get('conversationId') }),
      finish(name === '绑定会话' ? '会话已绑定' : '会话已绑定并发送任务上下文'),
      field('目标会话', select(options(allowLinked), '', { name: 'conversationId', required: true })));
    return h('details', {}, h('summary', {}, '关联会话' + (sessions.length ? ' (' + sessions.length + ')' : '')),
      rows.length ? rows : h('p', { class: 'muted' }, '尚未绑定会话。'),
      sessionIds.size > linked.size && command('绑定会话', '/api/feishu/bind-session', false),
      sessionIds.size > 0 && command('绑定并发送任务上下文', '/api/feishu/send-to-session', true));
  }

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


  async function boot() {
    syncTheme();
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
    window.addEventListener('message', (e) => { if (e.data?.type === 'theme-change') setTimeout(syncTheme, 0); });
    if (SC?.getWorkspaceUris) {
      try {
        const uris = await Promise.race([SC.getWorkspaceUris(), new Promise((resolve) => setTimeout(resolve, 1500))]);
        if (Array.isArray(uris)) hostWorkspaces = uris;
      } catch { /* keep query workspace */ }
    }
    SC?.onWorkspaceChange?.((uris) => {
      const next = Array.isArray(uris) ? uris : [];
      if (next.join('\n') === hostWorkspaces.join('\n')) return;
      hostWorkspaces = next;
      if ((scope === 'workspace' || scope === 'session') && !selectedWorkspace) load({ reset: true });
    });
    await load();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load({ silent: true }); });
    setInterval(() => load({ silent: true }), 60_000);
  }

  boot();
})();
