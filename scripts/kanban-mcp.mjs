#!/usr/bin/env node
// Zero-dependency stdio MCP server exposing intent tools for the requirement board.
// Speaks JSON-RPC 2.0 over newline-delimited JSON (and Content-Length framing if a
// client uses it). Outputs are compact summaries, never the whole store.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as store from '../lib/store.mjs';
import { loadFeishuWorkspace, readFeishuCache, safeFeishuErrorCode } from '../lib/feishu.mjs';
import { lookupConversationWorkspace, readRecentActivity } from '../lib/activity.mjs';
import { GLOBAL_WORKSPACE, normalizeWorkspaceKey } from '../lib/paths.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = (() => { try { return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '1.0.0'; } })();
const DEFAULT_PROTOCOL = '2025-06-18';
const BOARD_LINK = 'sidecar://agy-kanban/board/';

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--data' && argv[index + 1] !== undefined) out.dataDir = argv[(index += 1)];
    else if (argv[index].startsWith('--data=')) out.dataDir = argv[index].slice(7);
  }
  if (!out.dataDir || out.dataDir.includes('${')) delete out.dataDir;
  return out;
}
const OPTS = parseArgs(process.argv.slice(2));

// ------------------------------------------------------------ tool schemas

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const conv = { conversationId: S('当前会话 ID（来自 user_information 的 Conversation ID）。用于把需求与会话关联、跨会话延续。') };
const ws = { workspace: S('工作区绝对路径或 file:// URI（当前活动工作区）。省略时按会话活动推断，推断不到则归入全局。') };
const statusEnum = { type: 'string', enum: store.STATUSES };
const priorityEnum = { type: 'string', enum: store.PRIORITIES, description: 'p0 紧急 · p1 高 · p2 普通(默认) · p3 低' };
const strList = description => ({ type: 'array', items: { type: 'string' }, description });
const id = { id: S('需求 ID，如 REQ-003（也接受 3 / req-3）') };

const TOOLS = [
  {
    name: 'kanban_brief',
    description: '获取当前项目的需求看板简报（进行中/阻塞/待验收/待办前列/本会话关联/久未更新）。会话开始、切换回某项工作、或用户问“我们在做什么/做到哪了”时调用。',
    inputSchema: { type: 'object', properties: { ...ws, ...conv, includeDoneRecent: { type: 'integer', minimum: 0, maximum: 10 } } },
  },
  {
    name: 'kanban_list',
    description: '按条件列出需求（紧凑摘要）。默认只看当前工作区的未归档需求。',
    inputSchema: {
      type: 'object',
      properties: {
        ...ws, allWorkspaces: { type: 'boolean', description: '跨所有项目' }, status: statusEnum,
        statuses: { type: 'array', items: statusEnum }, priority: priorityEnum, tag: S('标签'), query: S('关键词（标题/摘要/原话/描述/下一步/进展/飞书任务）'),
        feishuLinked: { type: 'string', enum: ['all', 'linked', 'unlinked'], description: '按飞书任务关联状态筛选' },
        sessionId: S('只看关联到此会话的需求'), staleOnly: { type: 'boolean' }, includeArchived: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'kanban_get',
    description: '查看单个需求详情（用户原话记录、描述、验收标准、下一步、最近进展、关联会话、相关文件）。',
    inputSchema: { type: 'object', properties: { ...id, progressLimit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['id'] },
  },
  {
    name: 'kanban_add',
    description: '登记新需求（用户提出新需求/想法/缺陷时立即记录）。同一项目已有同名活跃需求时返回已有条目而不重复创建。start=true 时直接进入进行中并关联本会话。',
    inputSchema: {
      type: 'object',
      properties: {
        title: S('一句话需求标题（≤200 字）'), aiSummary: S('AI 总结的简洁需求摘要（不截断，不覆盖原话）'), description: S('需求背景与细节'), originalPrompt: S('用户原话（可选，保留用户原始表述）'), status: statusEnum, priority: priorityEnum,
        tags: strList('标签'), nextStep: S('下一步具体动作'), acceptanceCriteria: strList('验收标准（每条一句）'),
        relatedFiles: strList('相关文件绝对路径'), ...ws, ...conv, sessionTitle: S('会话标题（可选）'),
        start: { type: 'boolean', description: '立即开始推进（status=doing，并把本会话设为主会话）' },
      },
      required: ['title'],
    },
  },
  {
    name: 'kanban_start',
    description: '开始/继续推进某需求：移到“进行中”，并把本会话设为主会话。返回 WIP 数量与过载提醒。',
    inputSchema: { type: 'object', properties: { ...id, nextStep: S('下一步'), note: S('进展说明'), ...conv, sessionTitle: S('会话标题') }, required: ['id'] },
  },
  {
    name: 'kanban_note',
    description: '记录进展（里程碑、交接、阶段结论），同时可更新下一步/状态/验收勾选/相关文件。切换会话或结束一轮工作前务必调用，保证下次能接上。',
    inputSchema: {
      type: 'object',
      properties: {
        ...id, note: S('进展说明（做了什么、结论、证据）'), aiSummary: S('AI 总结的需求摘要（自动标记 summarySource=ai）'), nextStep: S('新的下一步'), status: statusEnum, blocker: S('阻塞原因'),
        acceptanceCriteriaUpdates: {
          type: 'array', description: '验收标准更新：{id|index, done} 勾选；{text} 新增；{id, remove:true} 删除',
          items: { type: 'object', properties: { id: { type: 'string' }, index: { type: 'integer' }, text: { type: 'string' }, done: { type: 'boolean' }, remove: { type: 'boolean' } } },
        },
        addFiles: strList('新增相关文件'), ...conv, sessionTitle: S('会话标题'),
      },
      required: ['id'],
    },
  },
  {
    name: 'kanban_block',
    description: '标记需求阻塞（等待用户决定、外部依赖、环境问题等），必须给出阻塞原因。',
    inputSchema: { type: 'object', properties: { ...id, blocker: S('阻塞原因'), nextStep: S('解除阻塞后的下一步'), note: S('补充说明'), ...conv }, required: ['id', 'blocker'] },
  },
  {
    name: 'kanban_review',
    description: '实现完成、等待用户验收时调用：移到“待验收”。',
    inputSchema: { type: 'object', properties: { ...id, note: S('交付说明/验证证据'), nextStep: S('验收要点'), ...conv }, required: ['id'] },
  },
  {
    name: 'kanban_complete',
    description: '需求完成（通常在用户确认验收后）：移到“已完成”。',
    inputSchema: { type: 'object', properties: { ...id, note: S('完成总结'), checkAllCriteria: { type: 'boolean', description: '同时勾选全部验收标准' }, ...conv }, required: ['id'] },
  },
  {
    name: 'kanban_update',
    description: '修改需求字段（标题、描述、优先级、标签、状态、下一步、阻塞原因、验收标准全量替换、相关文件全量替换、迁移工作区）。',
    inputSchema: {
      type: 'object',
      properties: {
        ...id, title: S('标题'), aiSummary: S('AI 总结的需求摘要（自动标记 summarySource=ai）'), description: S('描述'), originalPrompt: S('用户原话'), status: statusEnum, priority: priorityEnum, tags: strList('标签（全量替换）'),
        nextStep: S('下一步'), blocker: S('阻塞原因'), acceptanceCriteria: strList('验收标准（全量替换）'), relatedFiles: strList('相关文件（全量替换）'),
        workspace: S('迁移到的工作区路径'), note: S('附带进展说明'), ...conv,
      },
      required: ['id'],
    },
  },
  {
    name: 'kanban_archive',
    description: '归档：指定 id 归档单条；或归档已完成超过 N 天的需求（默认 0 = 全部已完成）。',
    inputSchema: { type: 'object', properties: { id: S('需求 ID'), archiveDoneOlderThanDays: { type: 'number', minimum: 0 }, ...ws } },
  },
  {
    name: 'kanban_link_session',
    description: '把会话关联到需求（或 unlink=true 解除关联）。在一个会话中接手已有需求时调用。',
    inputSchema: {
      type: 'object',
      properties: { ...id, ...conv, title: S('会话标题'), role: { type: 'string', enum: ['primary', 'related'] }, unlink: { type: 'boolean' } },
      required: ['id'],
    },
  },
  {
    name: 'kanban_feishu_tasks',
    description: '只读查询多账号飞书任务、各 profile 授权状态以及已关联的本地看板卡片 ID。默认读取 5 分钟内的本地缓存，refresh=true 时强制通过 lark-cli 刷新。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['todo', 'done', 'all'], description: '任务状态筛选（默认 all）' },
        profile: S('飞书账号 profile ID，或 all（默认 all）'),
        query: S('关键词筛选（标题/清单/父任务/GUID/账号）'),
        refresh: { type: 'boolean', description: 'true 时强制从 lark-cli 刷新缓存' },
      },
    },
  },
  {
    name: 'kanban_link_feishu',
    description: '将本地需求卡与指定飞书任务关联（或 unlink=true 解除关联）。必须显式指定 profile，禁止跨租户回退；自动从本地缓存/只读 CLI 补全任务元数据。',
    inputSchema: {
      type: 'object',
      properties: {
        ...id,
        guid: S('飞书任务 GUID（unlink=true 时可省略）'),
        profile: S('显式飞书账号 profile ID（unlink=true 时可省略）'),
        unlink: { type: 'boolean', description: 'true 时解除飞书任务关联' },
      },
      required: ['id'],
    },
  },
];

// ------------------------------------------------------------ helpers

const pickConversation = args => (typeof args.conversationId === 'string' && args.conversationId.trim()) || process.env.ANTIGRAVITY_CONVERSATION_ID || undefined;

async function resolveWorkspace(args) {
  if (typeof args.workspace === 'string' && args.workspace.trim()) return normalizeWorkspaceKey(args.workspace);
  const conversationId = pickConversation(args);
  const fromConversation = await lookupConversationWorkspace(conversationId, OPTS);
  if (fromConversation) return fromConversation;
  // Last resort: the most recently active conversation (hooks log each user turn).
  const [latest] = await readRecentActivity({ limit: 1 }, OPTS);
  if (latest && Date.now() - Date.parse(latest.lastTs) < 10 * 60_000) return latest.workspaceKey;
  return GLOBAL_WORKSPACE;
}

const label = status => store.STATUS_LABELS[status] ?? status;
function line(item) {
  const summary = store.summarizeItem(item);
  let text = `${summary.id} [${summary.priority.toUpperCase()}][${label(summary.status)}] ${summary.title}`;
  if (summary.blocker) text += ` | 阻塞: ${summary.blocker.slice(0, 100)}`;
  if (summary.nextStep) text += ` | 下一步: ${summary.nextStep.slice(0, 100)}`;
  if (summary.criteria) text += ` | 验收 ${summary.criteria}`;
  if (summary.feishuTask) text += ` | 飞书:${summary.feishuTask.completed ? '已完成' : '待办'}`;
  if (summary.promptsCount > 0) text += ` | 原话 ${summary.promptsCount}条`;
  if (summary.stale) text += ' | ⚠久未更新';
  return text;
}
const compact = item => {
  const { lastProgress, ...rest } = store.summarizeItem(item);
  return { ...rest, last: lastProgress?.text };
};
const changed = (verb, item, extra = {}) => ({ ok: true, action: verb, item: compact(item), ...extra });

// ------------------------------------------------------------ tool handlers

const handlers = {
  async kanban_brief(args) {
    const conversationId = pickConversation(args);
    const workspace = await resolveWorkspace(args);
    const brief = await store.getBrief({ workspace, conversationId, includeDoneRecent: args.includeDoneRecent ?? 3 }, OPTS);
    return `${brief.markdown}\n\n看板界面：[需求看板](${BOARD_LINK})`;
  },
  async kanban_list(args) {
    const filters = { ...args };
    if (!args.allWorkspaces) filters.workspace = await resolveWorkspace(args);
    filters.limit = args.limit ?? 30;
    const { items, total } = await store.listItems(filters, OPTS);
    if (!items.length) return `没有匹配的需求（范围：${args.allWorkspaces ? '全部项目' : filters.workspace}）。`;
    const head = `共 ${total} 条${total > items.length ? `，显示前 ${items.length} 条` : ''}（范围：${args.allWorkspaces ? '全部项目' : filters.workspace}）`;
    return [head, ...items.map(item => (args.allWorkspaces ? `${line(item)} @${path.basename(item.workspaceKey) || item.workspaceKey}` : line(item)))].join('\n');
  },
  async kanban_get(args) {
    const item = await store.getItem(args.id, OPTS);
    if (!item) throw new store.KanbanError('not_found', `Requirement ${args.id} not found.`);
    const limit = args.progressLimit ?? 10;
    return {
      ...item,
      originalPrompt: item.originalPrompt || '',
      promptsCount: (item.prompts ?? []).length,
      progress: item.progress.slice(-limit),
      progressOmitted: Math.max(0, item.progress.length - limit),
      sessions: item.sessions.slice(-10),
      stale: store.isItemStale(item),
    };
  },
  async kanban_add(args) {
    const conversationId = pickConversation(args);
    const input = {
      title: args.title, description: args.description, originalPrompt: args.originalPrompt,
      aiSummary: args.aiSummary,
      summarySource: args.aiSummary !== undefined ? (String(args.aiSummary).trim() ? 'ai' : '') : undefined,
      status: args.start ? 'doing' : args.status, priority: args.priority,
      tags: args.tags, nextStep: args.nextStep, acceptanceCriteria: args.acceptanceCriteria, relatedFiles: args.relatedFiles,
      workspace: await resolveWorkspace(args), conversationId, sessionTitle: args.sessionTitle, author: 'agent',
      role: args.start ? 'primary' : undefined,
    };
    const result = await store.addItem(input, OPTS);
    if (result.duplicate && args.start && result.item.status !== 'doing') {
      const started = await store.startItem(result.item.id, { nextStep: args.nextStep, conversationId, sessionTitle: args.sessionTitle, author: 'agent' }, OPTS);
      return changed('started_existing', started.item, { duplicate: true, wipWarning: started.wipWarning || undefined });
    }
    return changed(result.duplicate ? 'existing' : 'added', result.item, result.duplicate ? { duplicate: true, hint: '已存在同名活跃需求，未重复创建' } : {});
  },
  async kanban_start(args) {
    const result = await store.startItem(args.id, { nextStep: args.nextStep, note: args.note, conversationId: pickConversation(args), sessionTitle: args.sessionTitle, author: 'agent' }, OPTS);
    return changed('started', result.item, { wipCount: result.wipCount, wipWarning: result.wipWarning || undefined });
  },
  async kanban_note(args) {
    const result = await store.addNote(args.id, {
      note: args.note, nextStep: args.nextStep, status: args.status, blocker: args.blocker,
      aiSummary: args.aiSummary,
      summarySource: args.aiSummary !== undefined ? (String(args.aiSummary).trim() ? 'ai' : '') : undefined,
      acceptanceCriteriaUpdates: args.acceptanceCriteriaUpdates,
      addFiles: args.addFiles, conversationId: pickConversation(args), sessionTitle: args.sessionTitle, author: 'agent',
    }, OPTS);
    return changed('noted', result.item);
  },
  async kanban_block(args) {
    const result = await store.blockItem(args.id, { blocker: args.blocker, nextStep: args.nextStep, note: args.note, conversationId: pickConversation(args), author: 'agent' }, OPTS);
    return changed('blocked', result.item);
  },
  async kanban_review(args) {
    const result = await store.reviewItem(args.id, { note: args.note, nextStep: args.nextStep, conversationId: pickConversation(args), author: 'agent' }, OPTS);
    return changed('in_review', result.item);
  },
  async kanban_complete(args) {
    const result = await store.completeItem(args.id, { note: args.note, checkAllCriteria: args.checkAllCriteria, conversationId: pickConversation(args), author: 'agent' }, OPTS);
    return changed('completed', result.item);
  },
  async kanban_update(args) {
    const { id: itemId, ...patch } = args;
    patch.author = 'agent';
    patch.conversationId = pickConversation(args);
    if (args.aiSummary !== undefined) {
      patch.summarySource = typeof args.aiSummary === 'string' && args.aiSummary.trim() ? 'ai' : '';
    }
    const result = await store.updateItem(itemId, patch, OPTS);
    return changed('updated', result.item, result.ignored?.length ? { ignored: result.ignored } : {});
  },
  async kanban_archive(args) {
    const hasId = typeof args.id === 'string' && args.id.trim();
    const workspace = hasId ? undefined : await resolveWorkspace(args);
    const result = await store.archiveItems({ id: hasId ? args.id : undefined, archiveDoneOlderThanDays: args.archiveDoneOlderThanDays, workspace }, OPTS);
    return { ok: true, action: 'archived', ...result };
  },
  async kanban_link_session(args) {
    const conversationId = pickConversation(args);
    if (!conversationId) throw new store.KanbanError('invalid', 'conversationId is required.');
    const result = args.unlink
      ? await store.unlinkSession(args.id, conversationId, OPTS)
      : await store.linkSession(args.id, { conversationId, title: args.title, role: args.role }, OPTS);
    return changed(args.unlink ? 'unlinked' : 'linked', result.item, { sessions: result.item.sessions.map(session => `${session.conversationId}${session.role === 'primary' ? '(主)' : ''}`) });
  },
  async kanban_feishu_tasks(args) {
    const status = args.status || 'all';
    const profile = typeof args.profile === 'string' && args.profile.trim() ? args.profile.trim() : 'all';
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    let snapshot;
    try {
      snapshot = await loadFeishuWorkspace({ status, profile, force: Boolean(args.refresh) }, OPTS);
    } catch (error) {
      const code = safeFeishuErrorCode(error);
      throw new store.KanbanError(code, error?.code === code && error?.message ? error.message : '读取飞书任务失败，请检查本机 lark-cli 状态。');
    }
    if (!snapshot.fromCache && snapshot.tasks.length > 0) {
      await store.syncLinkedFeishuStatuses(snapshot.tasks, OPTS);
    }
    const data = await store.readStore(OPTS);
    const linkedByKey = new Map();
    for (const item of data.items) {
      if (!item.feishuTask) continue;
      const key = `${item.feishuTask.profile}:${item.feishuTask.guid}`;
      const list = linkedByKey.get(key) ?? [];
      list.push(item.id);
      linkedByKey.set(key, list);
    }
    const filtered = query
      ? snapshot.tasks.filter(t => [t.title, t.tasklistName, t.parentTitle, t.guid, t.profile, t.profileLabel].join('\n').toLowerCase().includes(query))
      : snapshot.tasks;
    return {
      ok: true,
      fetchedAt: snapshot.fetchedAt,
      fromCache: snapshot.fromCache,
      accounts: snapshot.accounts,
      tasklists: snapshot.tasklists,
      total: filtered.length,
      tasks: filtered.slice(0, 100).map(t => ({
        guid: t.guid,
        profile: t.profile,
        profileLabel: t.profileLabel,
        title: t.title,
        status: t.status,
        completed: t.completed,
        tasklistGuid: t.tasklistGuid,
        tasklistName: t.tasklistName,
        parentTaskGuid: t.parentTaskGuid,
        parentTitle: t.parentTitle,
        due: t.due,
        allDay: t.allDay,
        url: t.url,
        linkedCardIds: linkedByKey.get(`${t.profile}:${t.guid}`) ?? [],
      })),
    };
  },
  async kanban_link_feishu(args) {
    if (args.unlink) {
      const result = await store.unlinkFeishuTask(args.id, OPTS);
      return changed('unlinked_feishu', result.item);
    }
    const guid = typeof args.guid === 'string' ? args.guid.trim() : '';
    const profile = typeof args.profile === 'string' ? args.profile.trim() : '';
    if (!guid) throw new store.KanbanError('invalid', 'guid is required when unlink is not true.');
    if (!profile) throw new store.KanbanError('invalid', 'profile is required (explicit Feishu account profile).');

    const findMatch = snap => {
      if (!snap) return null;
      return (snap.tasks ?? []).find(t => t.profile === profile && t.guid === guid)
        || (snap.contextTasks ?? []).find(t => t.profile === profile && t.guid === guid)
        || null;
    };

    let cache = readFeishuCache(OPTS);
    let matched = findMatch(cache);
    if (!matched) {
      try {
        const fetched = await loadFeishuWorkspace({ status: 'all', profile, force: false }, OPTS);
        cache = fetched;
        matched = findMatch(fetched);
      } catch {
        // Offline or unauthenticated profile: still allow explicit local link with guid + profile.
      }
    }
    const accountMeta = (cache?.accounts ?? cache?.profiles ?? []).find(a => a.id === profile);
    const result = await store.linkFeishuTask(args.id, {
      ...(matched || {}),
      guid,
      profile,
      profileLabel: matched?.profileLabel || accountMeta?.label || profile,
      author: 'agent',
    }, OPTS);
    return changed('linked_feishu', result.item, { metadataFound: Boolean(matched) });
  },
};

export async function callTool(name, args = {}) {
  const handler = handlers[name];
  if (!handler) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  try {
    const value = await handler(args && typeof args === 'object' ? args : {});
    return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
  } catch (error) {
    const code = error?.code || 'error';
    return { isError: true, content: [{ type: 'text', text: `${code}: ${error?.message || String(error)}` }] };
  }
}

// ------------------------------------------------------------ JSON-RPC plumbing

async function handle(message) {
  const { id: requestId, method, params = {} } = message ?? {};
  const isRequest = requestId !== undefined && requestId !== null;
  const reply = result => (isRequest ? { jsonrpc: '2.0', id: requestId, result } : null);
  const fail = (code, text) => (isRequest ? { jsonrpc: '2.0', id: requestId, error: { code, message: text } } : null);
  if (!message || message.jsonrpc !== '2.0' || typeof method !== 'string') return isRequest ? fail(-32600, 'Invalid Request') : null;
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agy-kanban', title: '需求看板', version: VERSION },
        instructions: '跨会话需求看板：用 kanban_* 工具登记需求、记录进展与下一步，切换会话后用 kanban_brief 恢复上下文。',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': return reply(await callTool(params.name, params.arguments));
    case 'resources/list': return reply({ resources: [] });
    case 'resources/templates/list': return reply({ resourceTemplates: [] });
    case 'prompts/list': return reply({ prompts: [] });
    default:
      if (method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

function startStdio() {
  let buffer = Buffer.alloc(0);
  let framed = false;
  let pending = Promise.resolve();
  const send = response => {
    if (!response) return;
    const body = JSON.stringify(response);
    process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`);
  };
  const dispatch = text => {
    let message;
    try { message = JSON.parse(text); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    // Requests run concurrently (store writes are serialized internally); responses carry ids.
    const work = Array.isArray(message)
      ? Promise.all(message.map(handle)).then(results => { const out = results.filter(Boolean); if (out.length) send(out); })
      : handle(message).then(send);
    pending = Promise.all([pending, work.catch(error => process.stderr.write(`[agy-kanban] ${error?.stack || error}\n`))]);
  };
  const drain = () => {
    for (;;) {
      const text = buffer.toString('utf8');
      if (/^\s*Content-Length:/i.test(text)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const match = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString('utf8'));
        const length = match ? Number(match[1]) : 0;
        if (buffer.length < headerEnd + 4 + length) return;
        framed = true;
        const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
        buffer = buffer.subarray(headerEnd + 4 + length);
        dispatch(body);
        continue;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      const lineText = buffer.subarray(0, newline).toString('utf8').trim();
      buffer = buffer.subarray(newline + 1);
      if (lineText) dispatch(lineText);
    }
  };
  process.stdout.on('error', () => {});
  process.stdin.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); drain(); });
  process.stdin.on('end', () => {
    const rest = buffer.toString('utf8').trim();
    if (rest && !/^Content-Length:/i.test(rest)) dispatch(rest);
    pending.finally(() => process.exit(0));
  });
  const stop = () => pending.finally(() => process.exit(0));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startStdio();
