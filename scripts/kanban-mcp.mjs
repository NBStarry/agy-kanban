#!/usr/bin/env node
// Zero-dependency stdio MCP server exposing intent tools for the requirement board.
// Speaks JSON-RPC 2.0 over newline-delimited JSON (and Content-Length framing if a
// client uses it). Outputs are compact summaries, never the whole store.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { KANBAN_STATUSES, runKanban } from '../lib/kanban.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = (() => { try { return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '1.0.0'; } })();
const DEFAULT_PROTOCOL = '2025-06-18';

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

// ------------------------------------------------------------ tools

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const B = description => ({ type: 'boolean', description });
const status = { type: 'string', enum: KANBAN_STATUSES };
const profile = S('飞书账号 profile；禁止根据默认 CLI 账号或任务链接猜租户。');
const project = {
  workspace: S('当前工作区绝对路径或 file:// URI；省略时只从当前会话解析。'),
  conversationId: S('当前会话 ID（user_information 中的 Conversation ID）。'),
};
const tasklist = { tasklistGuid: S('飞书任务清单 GUID，用于限制清单范围。') };
const ref = { ...project, ...tasklist, profile, guid: S('飞书任务 GUID 或 HTTPS 任务 applink；省略则用当前会话绑定。') };
const copyRule = '用人能看懂的纯文本，不用 Markdown，不堆代码、工具名、字段或账号 ID。';
const fields = { title: S('用短句概括预期效果。' + copyRule),
  description: S('只写问题、预期效果和验收方法，一般 3–6 行、200 字以内，允许清空。分段使用真实换行，不写字面量 \\n。' + copyRule) };
const note = { note: S('进展、交付证据或总结，作为飞书任务评论'), nextStep: S('下一步，写入评论') };
const binding = B('是否绑定当前会话；MCP 默认绑定（有 conversationId 时）。');
const schedule = {
  due: { type: ['string', 'integer'], description: '带明确时区的 ISO 8601 时间或 Unix 毫秒时间戳' },
  dueTimestamp: { type: 'integer', minimum: 0, description: '兼容 due 的 Unix 毫秒参数，二选一' },
  reminderMinutes: { anyOf: [{ type: 'integer', minimum: 0, maximum: 43200 }, { enum: [null, false] }],
    description: '截止前分钟数；指定截止默认 0（到点提醒），null/false 移除' },
};
const reschedule = { ...schedule, due: { ...schedule.due, type: ['string', 'integer', 'null'],
  description: schedule.due.description + '，null 清空截止和提醒' } };
const decisionField = label => S(label + '，只写一句话。' + copyRule, { minLength: 1, maxLength: 500 });
const decisionFields = {
  decided: decisionField('定了什么'), why: decisionField('为什么'), nextAction: decisionField('下一步'),
};
const tools = [
  ['brief', '查看当前项目状态概览、当前会话绑定和侧栏链接；仅工作区未匹配飞书账号时才列出账号请求确认。', { ...project, refresh: B('强制刷新'), includeDoneRecent: { type: 'integer', minimum: 0, maximum: 10 } }],
  ['list', '列出飞书任务，默认当前项目，可切换全部或指定账号；支持清单、状态与关键词筛选。', {
    ...project, ...tasklist, profile, scope: { type: 'string', enum: ['workspace', 'all', 'account'] },
    allWorkspaces: B('跨所有项目'), status: { type: 'string', enum: [...KANBAN_STATUSES, 'all'] },
    statuses: { type: 'array', items: status }, query: S('关键词'), refresh: B('强制刷新'), limit: { type: 'integer', minimum: 1, maximum: 5000 },
  }],
  ['get', '查看飞书任务详情和关联会话。', ref],
  ['add', '用纯文本登记已明确的需求到当前项目飞书清单（清单缺失时按项目名自动创建并初始化分组，无需用户确认）；缺省负责人为当前账号本人，start=true 直接进入进行中。建议同时提供三行结论。', {
    ...project, ...tasklist, profile, ...fields, assigneeOpenId: S('负责人 open_id；默认自己'),
    ...schedule, ...decisionFields,
    idempotencyKey: S('同一次新建重试时重用的幂等键'), start: B('立即开工'),
    status: { type: 'string', enum: KANBAN_STATUSES.filter(s => s !== 'done') }, bindSession: binding,
  }, ['title']],
  ['start', '开工或接手续做：移到进行中，并绑定当前会话（可显式禁用）。', { ...ref, ...fields, ...note, bindSession: binding }],
  ['note', '记录飞书任务进展评论，也可更新标题、描述或状态。', { ...ref, ...note, ...fields, status }],
  ['block', '标记阻塞并写入阻塞原因评论。', { ...ref, ...fields, ...note, blocker: S('阻塞原因') }, ['blocker']],
  ['review', '交付自测后将任务移到待验收，可评论交付证据。', { ...ref, ...fields, ...note }],
  ['complete', '用户确认完成或验收通过后，完成飞书任务，可评论总结。', { ...ref, ...fields, ...note }],
  ['reopen', '重开已完成的飞书任务，默认保留原分组；可指定目标分组。', { ...ref, ...fields, ...note, status: { type: 'string', enum: KANBAN_STATUSES.filter(s => s !== 'done') } }],
  ['update', '修改飞书任务纯文本标题、描述、截止时间、提醒或状态，可附评论，不改变会话绑定。', { ...ref, ...fields, ...note, ...reschedule, status }],
  ['remind', '一次性提醒：必填 title（或 summary）和 due（或 dueTimestamp），默认到点提醒，不覆盖主任务。', {
    ...project, ...fields, ...schedule, profile, summary: S('标题别名'), tasklistName: S('指定清单，缺省沿用项目或随手提醒'),
    idempotencyKey: S('同次创建重试复用'), bindSession: B('仅 true 时绑定当前会话，默认 false'),
  }],
  ['decision', '用三句通俗的纯文本更新任务描述中的最新结论，并同步追加飞书评论。', {
    ...ref, ...reschedule, status: { type: 'string', enum: KANBAN_STATUSES.filter(s => s !== 'done') },
    ...decisionFields,
  }, ['decided', 'why', 'nextAction']],
  ['bind_session', '显式绑定或解绑指定会话；unlink=true 只解除目标任务，其余保留，不修改飞书任务。', { ...ref, unlink: B('解除绑定') }, ['conversationId']],
  ['workspace_config', '只查看工作区映射可省略 profile、清单与 initialize。账号已确定时可直接按项目名 initialize=true 自动创建缺失清单与分组，无需用户确认；仅工作区未命中默认账号规则时才需先向用户确认飞书 profile。', {
    ...project, ...tasklist, profile, tasklistName: S('项目清单名称（不区分大小写）'),
    initialize: B('初始化清单与分组'), refresh: B('重新发现账号'),
  }],
  ['feishu_tasks', '兼容旧版只读飞书任务查询，读取账号状态并返回任务。', {
    profile: S('飞书账号 profile ID，默认 all'), status: { type: 'string', enum: ['all', 'todo', 'done'] },
    query: S('关键词'), refresh: B('强制刷新'),
  }],
];
const TOOLS = tools.map(([action, description, properties, required]) => ({
  name: 'kanban_' + action, description, inputSchema: { type: 'object', properties, ...(required && { required }),
    ...(action === 'remind' && { allOf: [
      { anyOf: [{ required: ['title'] }, { required: ['summary'] }] },
      { anyOf: [{ required: ['due'] }, { required: ['dueTimestamp'] }] },
    ] }),
  },
}));

export async function callTool(name, args = {}, opts = OPTS) {
  if (!TOOLS.some(tool => tool.name === name)) return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] };
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Object.assign(new Error('参数必须是对象。'), { code: 'invalid' });
    const conversationId = args.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID;
    const value = await runKanban(name.slice('kanban_'.length), { ...args, conversationId }, { ...opts, source: 'mcp' });
    return { content: [{ type: 'text', text: name === 'kanban_brief' ? value.markdown : JSON.stringify(value) }] };
  } catch (e) {
    const fsFailure = typeof e.syscall === 'string';
    return { isError: true, content: [{ type: 'text', text: fsFailure ? 'io_error: 无法访问看板本地数据。' : (e.code || 'error') + ': ' + (e.message || '看板操作失败。') }] };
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
        instructions: '飞书任务是唯一真源。对话确立明确的开发/工程需求时，查重后主动调用 kanban_add（start=true）自动建/复用本项目飞书清单并绑定会话，无需询问确认；仅当工作区未匹配任何默认飞书账号时先向用户确认账号。' +
          '同会话切到独立新需求，保留未完成老任务的状态和会话关联；查重后直接 kanban_add（start: true，附 decided/why/nextAction），新卡自动置顶为主任务。' +
          '三项各用一句人话。description 使用真实换行，不要写字面量 \\n。' +
          '一次性待办或约定当场 kanban_remind，默认到点提醒，不覆盖主任务；优先使用指定或工作区账号，未匹配时用配置的提醒账号或 CLI 生效账号或唯一登录账号的「随手提醒」清单，歧义时请指定 profile；多人占时会议用 lark-calendar。' +
          '明确拍板、阶段收口或要求压 3 行/落卡片时，给出定了什么、为什么、下一步，调用 kanban_decision。只写飞书，点名文档才另贴；发散讨论不写。' +
          '任务标题、描述和三行结论：' + copyRule,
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
    // Requests run concurrently (binding writes are serialized internally); responses carry ids.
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
