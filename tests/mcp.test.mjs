import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendActivity } from '../lib/activity.mjs';
import { readBindings } from '../lib/bindings.mjs';
import { readFeishuCache } from '../lib/feishu.mjs';
import { runKanban } from '../lib/kanban.mjs';
import { callTool } from '../scripts/kanban-mcp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'scripts', 'kanban-mcp.mjs');
const WS = '/tmp/agy-kanban-mcp/proj';

function startServer(dataDir, { env = {}, args = ['--data', dataDir] } = {}) {
  const child = spawn(process.execPath, [SERVER, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, AGY_KANBAN_DATA_DIR: '', PLUGIN_DATA: '', ANTIGRAVITY_CONVERSATION_ID: '', ...env } });
  let buffer = '';
  let nextId = 1;
  const waiting = new Map();
  const raw = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    raw.push(chunk);
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; } // framed output is inspected via `raw`
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const request = (method, params) => new Promise(resolve => {
    const id = nextId++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const call = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args });
    assert.ok(response.result, `no result for ${name}: ${JSON.stringify(response)}`);
    const text = response.result.content[0].text;
    return { isError: Boolean(response.result.isError), text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const close = () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); });
  return { child, request, notify, call, close, raw };
}

const ROUTED = '/mock/personal/Project';
const PREFIX_PROFILE = 'personal-alpha';
const profileRules = [
  { prefix: '/mock/team', profile: 'team-alpha' },
  { prefix: '/mock/personal', profile: PREFIX_PROFILE },
];
const GUID = 'b3b69b14-c727-4403-be31-aa5ef14d3b68';
const OTHER = 'ffd77f6e-59a2-4a15-b5aa-c9f1274dfe09';
const LINK = 'https://applink.feishu.cn/client/todo/task?guid=' + GUID;
const LIST = 'list-one';
const ROLE_NAMES = { todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收' };

test.beforeEach(t => {
  const previous = process.env.AGY_KANBAN_REMINDER_PROFILE;
  delete process.env.AGY_KANBAN_REMINDER_PROFILE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_KANBAN_REMINDER_PROFILE;
    else process.env.AGY_KANBAN_REMINDER_PROFILE = previous;
  });
});

function fixture(t, { existing = true, deny = null, failReminder = false, defaultSectionName = ROLE_NAMES.todo, defaultReminderProfile,
  tenantRows = [{ name: PREFIX_PROFILE, user: 'Project User', effective: true }, { name: 'other-tenant', user: 'Other User' },
    { name: 'team-alpha', user: 'Team User' }] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-mcp-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dataDir, 'bindings.json'), JSON.stringify({
    version: 1, profileRules, defaultReminderProfile, workspaces: {}, sessions: {},
  }), { mode: 0o600 });
  const calls = [];
  const comments = [];
  const sections = [{ guid: 'sec-todo', name: defaultSectionName, is_default: true }];
  const tasklist = { guid: LIST, name: 'pRoJeCt' };
  let hasList = existing;
  let own;
  const other = { guid: OTHER, summary: '同事的需求', completed_at: '0', tasklists: [{ tasklist_guid: LIST, section_guid: 'sec-todo' }] };
  const flag = (argv, key) => argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined;
  const page = items => ({ items, has_more: false });
  const opts = { dataDir, runFile(_bin, argv, options, cb) {
    assert.ok(options.env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER);
    calls.push(argv);
    const profile = flag(argv, '--profile');
    const key = argv.slice(0, argv[1]?.startsWith('+') ? 2 : 3).join(' ');
    const params = JSON.parse(flag(argv, '--params') || '{}');
    const data = JSON.parse(flag(argv, '--data') || '{}');
    const guid = flag(argv, '--task-id') || params.task_guid;
    const row = guid === GUID ? own : guid === OTHER ? other : null;
    const reply = payload => cb(null, JSON.stringify(payload), '');
    const ok = payload => reply({ ok: true, identity: 'user', data: payload });
    if (key === 'profile list') return reply(tenantRows);
    assert.ok(tenantRows.some(row => row.name === profile), 'every Feishu call explicitly selects a profile');
    if (key === 'auth status --json') return reply({ identities: { user: { openId: 'ou_fixture' } } });
    assert.equal(flag(argv, '--as'), 'user');
    if (profile === deny) return cb(null, JSON.stringify({ ok: false, error: { type: 'authorization', message: 'never expose fixture token' } }), '');
    const tasks = profile === PREFIX_PROFILE && hasList ? [other, own].filter(Boolean) : [];
    switch (key) {
      case 'task tasks list': return ok(page(own && profile === PREFIX_PROFILE && (params.completed === undefined || params.completed === Boolean(Number(own.completed_at))) ? [own] : []));
      case 'task tasklists list': return ok(page(profile === PREFIX_PROFILE && hasList ? [tasklist] : []));
      case 'task tasklists get': assert.equal(params.tasklist_guid, LIST); return ok({ tasklist });
      case 'task +tasklist-create': case 'task tasklists create':
        hasList = true;
        tasklist.name = data.name || flag(argv, '--name');
        return ok({ tasklist });
      case 'task tasklists tasks': return ok(page(tasks));
      case 'task sections list': return ok(page(sections));
      case 'task sections tasks': return ok(page(tasks.filter(t => t.tasklists[0].section_guid === params.section_guid)));
      case 'task sections create': {
        const role = Object.keys(ROLE_NAMES).find(key => ROLE_NAMES[key] === data.name);
        const section = { guid: 'sec-' + role, name: data.name };
        sections.push(section);
        return ok({ section });
      }
      case 'task tasks get': assert.ok(row); return ok({ task: row });
      case 'task tasks create':
        own = { ...data, guid: GUID, completed_at: '0', tasklists: [{ ...data.tasklists[0], section_guid: 'sec-todo' }] };
        return ok({ task: own });
      case 'task +reminder':
        if (failReminder) return reply({ ok: false, error: { type: 'authorization', message: 'private-cli-detail' } });
        row.reminders = argv.includes('--remove') ? [] : [{ relative_fire_minute: parseInt(flag(argv, '--set'), 10) }];
        return ok({});
      case 'task +create':
        assert.equal(flag(argv, '--assignee'), 'ou_fixture');
        assert.ok(flag(argv, '--idempotency-key'));
        assert.equal(flag(argv, '--tasklist-id'), LIST);
        own ||= { guid: GUID, summary: flag(argv, '--summary'), description: flag(argv, '--description') || '', url: LINK,
          completed_at: '0', tasklists: [{ tasklist_guid: LIST, section_guid: 'sec-todo' }] };
        return ok({ task: own });
      case 'task +tasklist-task-add':
        assert.equal(flag(argv, '--tasklist-id'), LIST);
        row.tasklists[0].section_guid = flag(argv, '--section-guid');
        return ok({ success_count: 1 });
      case 'task tasks patch': Object.assign(row, data.task); return ok({ task: row });
      case 'task +complete': case 'task +reopen':
        row.completed_at = key === 'task +complete' ? String(Date.now()) : '0';
        return ok({ status: row.completed_at === '0' ? 'todo' : 'done' });
      case 'task +comment': comments.push(flag(argv, '--content')); return ok({ comment_id: comments.length });
      default: throw new Error('Unexpected mock command: ' + key);
    }
  } };
  const call = async (action, args = {}, fail) => {
    const result = await callTool('kanban_' + action, args, opts);
    const payload = result.content[0].text;
    if (fail) {
      assert.equal(result.isError, true, action + ': ' + payload);
      assert.match(payload, fail);
      return payload;
    }
    assert.notEqual(result.isError, true, action + ': ' + payload);
    return action === 'brief' ? payload : JSON.parse(payload);
  };
  return { opts, calls, comments, call };
}

test('stdio MCP handshake, listed tools, notifications and Content-Length framing', { timeout: 5000 }, async t => {
  const { opts } = fixture(t);
  const server = startServer(opts.dataDir);
  try {
    const init = await server.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'agy-kanban');
    assert.ok(init.result.capabilities.tools);
    server.notify('notifications/initialized', {});
    assert.deepEqual((await server.request('ping')).result, {});
    const listed = (await server.request('tools/list')).result.tools;
    const addSchema = listed.find(tool => tool.name === 'kanban_add').inputSchema;
    assert.deepEqual(addSchema.required, ['title']);
    for (const key of ['decided', 'why', 'nextAction']) assert.equal(addSchema.properties[key].maxLength, 500);
    assert.deepEqual(listed.map(t => t.name).sort(), [
      'kanban_add', 'kanban_bind_session', 'kanban_block', 'kanban_brief', 'kanban_complete', 'kanban_decision', 'kanban_feishu_tasks', 'kanban_get',
      'kanban_list', 'kanban_note', 'kanban_remind', 'kanban_reopen', 'kanban_review', 'kanban_start', 'kanban_update', 'kanban_workspace_config',
    ]);
    assert.equal((await server.request('nope/method')).error.code, -32601);
    assert.equal((await server.call('kanban_archive')).isError, true);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' });
    const framed = new Promise(resolve => server.child.stdout.once('data', resolve));
    server.child.stdin.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
    assert.match(await framed, /^Content-Length: \d+\r\n\r\n.*"id":77/);
  } finally { await server.close(); }
});

const due = '2026-12-18T15:00:00.123+08:00';
test('remind creates a personal timed task without binding global workspace or replacing the main task', async t => {
  const { call, calls, opts } = fixture(t, { existing: false });
  const conversationId = 'quick';
  await call('bind_session', { conversationId, profile: PREFIX_PROFILE, guid: OTHER });
  const before = readBindings(opts);
  calls.length = 0;
  const result = await call('remind', { conversationId, summary: '回电', due, idempotencyKey: 'once' });
  assert.equal(result.action, 'remind');
  assert.equal(result.task.profile, PREFIX_PROFILE);
  assert.equal(result.task.due, 1797577200123);
  assert.equal(result.task.reminderMinutes, 0);
  assert.equal(result.task.hasReminder, true);
  assert.deepEqual(readBindings(opts), before);
  assert.ok(calls.some(a => a[1] === '+tasklist-create' && a.includes('随手提醒')));
  assert.ok(!calls.some(a => a[1] === 'sections' && a[2] === 'create'));
  const created = JSON.parse(calls.find(a => a[1] === 'tasks' && a[2] === 'create').at(-1));
  assert.deepEqual(created.reminders, [{ relative_fire_minute: 0 }]);
  assert.equal(created.client_token, 'once');
  calls.length = 0;
  const muted = await call('remind', { workspace: WS, conversationId, title: '待办', dueTimestamp: 1797577200123, reminderMinutes: false, bindSession: true });
  assert.equal(muted.task.hasReminder, false);
  assert.equal(readBindings(opts).sessions[conversationId].taskGuid, GUID);
  assert.equal(readBindings(opts).workspaces[WS], undefined);
  assert.ok(!calls.some(a => a[1] === '+tasklist-create'));
});

test('remind follows a project or explicit account without remapping it or falling back', async t => {
  const { call, calls, opts } = fixture(t);
  const args = { title: '提醒', workspace: ROUTED, due };
  const project = await call('remind', { ...args, reminderMinutes: 43200 });
  assert.equal(project.task.reminderMinutes, 43200);
  assert.equal(project.task.tasklistName, 'pRoJeCt');
  const mapping = readBindings(opts).workspaces[ROUTED];
  assert.equal(mapping.tasklistGuid, LIST);
  calls.length = 0;
  const other = await call('remind', { ...args, profile: 'other-tenant', tasklistName: '会议跟进' });
  assert.equal(other.task.profile, 'other-tenant');
  assert.ok(calls.every(a => a.includes('other-tenant')));
  assert.ok(calls.some(a => a.includes('会议跟进')));
  assert.deepEqual(readBindings(opts).workspaces[ROUTED], mapping);
  const denied = fixture(t, { deny: 'other-tenant' });
  await denied.call('remind', { ...args, profile: 'other-tenant' }, /未授权/);
  assert.ok(denied.calls.every(a => a.includes('other-tenant')));
});
test('reminder profile precedence: explicit, workspace, environment, bindings, CLI', async t => {
  const args = { title: '回电', due };
  const team = { ...args, workspace: '/mock/team/Project' };
  const { call, calls } = fixture(t, { defaultReminderProfile: 'other-tenant' });
  process.env.AGY_KANBAN_REMINDER_PROFILE = PREFIX_PROFILE;
  assert.equal((await call('remind', { ...team, profile: 'other-tenant' })).task.profile, 'other-tenant');
  assert.equal((await call('remind', team)).task.profile, 'team-alpha');
  assert.equal((await call('remind', args)).task.profile, PREFIX_PROFILE);
  process.env.AGY_KANBAN_REMINDER_PROFILE = 'all';
  assert.equal((await call('remind', args)).task.profile, 'other-tenant');
  assert.ok(calls.every(argv => argv[0] !== 'profile'));
  const fallback = fixture(t, { defaultReminderProfile: '--invalid' });
  assert.equal((await fallback.call('remind', args)).task.profile, PREFIX_PROFILE);
  assert.deepEqual(fallback.calls[0], ['profile', 'list']);
});

test('reminders use the effective, active or single logged-in profile, never the first arbitrary row', async t => {
  const first = { name: 'first', user: 'First' };
  const selected = { name: 'selected', user: 'Selected' };
  const args = { title: '回电', due };
  for (const tenantRows of [
    [{ ...first, active: true }, { ...selected, effective: true }],
    [first, { ...selected, active: true }],
    [{ name: 'logged-out' }, selected],
  ]) {
    const { call } = fixture(t, { tenantRows });
    assert.equal((await call('remind', args)).task.profile, selected.name);
  }
  for (const tenantRows of [[first, selected], [{ ...first, active: true }, { ...selected, active: true }], [{ name: 'logged-out' }], []]) {
    const { call, calls } = fixture(t, { tenantRows });
    await call('remind', args, /profile.*AGY_KANBAN_REMINDER_PROFILE/);
    assert.deepEqual(calls, [['profile', 'list']]);
  }
});


test('invalid schedules fail before any CLI dispatch', async t => {
  const { call, calls } = fixture(t);
  for (const value of [null, undefined, '2026-02-29T11:30:00Z', '2026-12-18T15:00', '2026-12-18', -1, 'bad']) {
    await call('remind', { title: '测试', due: value }, /due|截止/);
  }
  for (const reminderMinutes of [-1, 43201, 0.5, '5', true]) {
    await call('add', { workspace: ROUTED, title: '测试', due, reminderMinutes }, /reminderMinutes/);
  }
  assert.equal(calls.length, 0);
});

test('failed reminder after PATCH reports partial success and caches only the confirmed change', async t => {
  const { call, opts } = fixture(t, { failReminder: true });
  const conversationId = 'partial';
  await call('add', { workspace: ROUTED, conversationId, title: '定时' });
  const message = await call('update', { conversationId, due }, /已更新，但提醒未确认/);
  assert.doesNotMatch(message, /private-cli-detail/);
  const cached = readFeishuCache(opts).tasks.find(task => task.guid === GUID);
  assert.equal(cached.due, Date.parse(due));
  assert.equal(cached.hasReminder, false);
});

test('decision writes bound description then comment; reminders update independently and clear', async t => {
  const { call, calls, comments, opts } = fixture(t);
  const conversationId = 'bound';
  await call('add', { workspace: ROUTED, conversationId, title: '实现', description: '## 证据\n内容' });
  await call('update', { conversationId, title: '新标题' });
  assert.ok(!calls.some(a => a[1] === '+reminder'));
  const decision = { decided: '用缓存', why: '离线', nextAction: '复测' };
  const result = await call('decision', { conversationId, ...decision, status: 'doing', due, reminderMinutes: 15 });
  assert.deepEqual(result.decision, decision);
  assert.equal(result.task.kanbanStatus, 'doing');
  assert.equal(result.task.reminderMinutes, 15);
  const cached = readFeishuCache(opts).tasks.find(task => task.guid === GUID);
  assert.deepEqual(cached.latestDecision, decision);
  assert.equal(cached.reminderMinutes, 15);
  assert.equal(comments[0], '【最新结论】\n定了什么：用缓存\n为什么：离线\n下一步：复测');
  assert.equal(result.task.description, comments[0] + '\n\n## 证据\n内容');
  assert.equal(result.comment.commentId, '1');
  assert.equal(calls.at(-1)[1], '+comment');
  assert.deepEqual(calls.find(a => a[1] === '+reminder').slice(-4), ['--task-id', GUID, '--set', '15m']);
  assert.equal((await call('get', { conversationId })).task.reminderMinutes, 15);
  const off = await call('update', { conversationId, reminderMinutes: null });
  assert.equal(off.task.hasReminder, false);
  assert.equal(off.task.due, Date.parse(due));
  assert.deepEqual(calls.at(-1).slice(-3), ['--task-id', GUID, '--remove']);
  const cleared = await call('update', { conversationId, due: null });
  assert.equal(cleared.task.due, null);
  assert.equal(cleared.task.reminderMinutes, null);
  assert.equal(calls.at(-1).at(-1), '--remove');
  await call('decision', { ...decision, conversationId, status: 'done' }, /状态/);
  assert.equal(comments.length, 1);
});

test('workspace discovery requires no task writes and never guesses an unmatched tenant', async t => {
  const { opts, calls, call } = fixture(t);
  await appendActivity({ event: 'SessionStart', conversationId: 'routed', workspacePaths: [ROUTED] }, opts);
  const brief = await call('brief', { conversationId: 'routed' });
  assert.match(brief, /项目清单：pRoJeCt/);
  assert.match(brief, /同事的需求/);
  assert.ok(brief.includes('sidecar://agy-kanban/board/'));
  assert.equal(Object.keys(readBindings(opts).workspaces).length, 0);
  assert.equal(calls.every(argv => !argv[1]?.startsWith('+') && argv[2] !== 'create'), true);
  calls.length = 0;
  const unconfigured = await call('brief', { conversationId: 'someone-else', refresh: true });
  assert.match(unconfigured, /kanban_workspace_config/);
  assert.match(unconfigured, /Other User/);
  assert.deepEqual(calls, [['profile', 'list']]);
  await call('add', { title: 'unconfigured', workspace: WS, profile: PREFIX_PROFILE }, /^workspace_unconfigured:/);
  await call('get', { guid: GUID, workspace: WS }, /^workspace_unconfigured:/);
  await call('get', { conversationId: 'someone-else' }, /^task_unbound:/);
  assert.deepEqual(calls, [['profile', 'list']]);
});

test('workspace_config, all MCP write intents, task links, account and compatibility reads', async t => {
  const { opts, calls, call, comments } = fixture(t, { existing: false });
  const missingListBrief = await call('brief', { workspace: ROUTED });
  assert.match(missingListBrief, /直接调用 kanban_add.*无需确认/);
  const init = await call('workspace_config', { workspace: WS, profile: PREFIX_PROFILE, tasklistName: 'Project', initialize: true });
  assert.equal(init.mapping.tasklistGuid, LIST);
  assert.deepEqual(Object.keys(init.mapping.sections).sort(), ['blocked', 'doing', 'review', 'todo']);
  assert.equal((await call('workspace_config', { workspace: WS })).profile, PREFIX_PROFILE);
  const newTask = await call('add', { title: 'OAuth 登录', workspace: WS, conversationId: 'conv-main', start: true, idempotencyKey: 'fixture-add' });
  assert.equal(newTask.task.guid, GUID);
  assert.equal(newTask.task.kanbanStatus, 'doing');
  assert.equal(newTask.sessions[0].conversationId, 'conv-main');
  assert.equal((await call('get', { conversationId: 'conv-main' })).task.guid, GUID);
  assert.equal((await call('get', { guid: LINK, workspace: WS })).task.guid, GUID);
  const detailLink = LINK.replace('/task?', '/detail?');
  assert.equal((await call('get', { guid: detailLink, workspace: WS })).task.guid, GUID);
  assert.equal((await call('get', { guid: detailLink.replace('applink.feishu.cn', 'applink.larksuite.com'), workspace: WS })).task.guid, GUID);
  for (const guid of ['REQ-001', 't104121', 'https://applink.feishu.cn.evil.invalid/client/todo/task?guid=' + GUID,
    detailLink + '&guid=' + OTHER, detailLink.replace('https://', 'https://evil@'), detailLink.replace('https:', 'http:'),
    detailLink.replace('feishu.cn', 'feishu.cn:444'), LINK.replace('/task?', '/tasklist?')]) {
    await call('get', { guid, workspace: WS }, /^invalid:/);
  }
  await call('get', { profile: 'other-tenant', conversationId: 'conv-main' }, /^invalid:/);
  const note = await call('note', { conversationId: 'conv-main', note: '联调通过', nextStep: '写文档', title: 'OAuth 登录联调' });
  assert.equal(note.task.title, 'OAuth 登录联调');
  assert.match(comments[0], /联调通过.+下一步：写文档/s);
  const blocked = await call('block', { conversationId: 'conv-main', blocker: '等待账号' });
  assert.equal(blocked.task.kanbanStatus, 'blocked');
  assert.match(comments[1], /阻塞原因：等待账号/);
  const reopenedWork = await call('start', { guid: LINK, workspace: WS, conversationId: 'conv-takeover' });
  assert.equal(reopenedWork.task.kanbanStatus, 'doing');
  assert.deepEqual(reopenedWork.sessions.map(s => s.conversationId).sort(), ['conv-main', 'conv-takeover']);
  const review = await call('review', { conversationId: 'conv-main' });
  assert.equal(review.task.kanbanStatus, 'review');
  const list = await call('list', { workspace: WS, tasklistGuid: LIST, statuses: ['review'], query: 'oauth' });
  assert.deepEqual(list.tasks.map(t => t.guid), [GUID]);
  await call('list', { allWorkspaces: true, tasklistGuid: LIST }, /^invalid:.*profile/);
  assert.deepEqual((await call('list', { profile: PREFIX_PROFILE, tasklistGuid: LIST })).tasks.map(t => t.guid).sort(), [GUID, OTHER].sort());
  for (const filter of [{ allWorkspaces: true }, { scope: 'account', profile: PREFIX_PROFILE }]) {
    const before = calls.length;
    const broad = await call('list', { ...filter, refresh: true });
    assert.deepEqual(broad.tasks.map(t => t.guid), [GUID]);
    const commands = calls.slice(before).map(argv => argv.slice(0, 3).join(' '));
    assert.ok(commands.includes('task tasks list'));
    assert.ok(commands.includes('task sections list'));
    assert.ok(!commands.includes('task tasklists tasks') && !commands.includes('task sections tasks'));
  }
  assert.equal((await call('list', { profile: 'other-tenant' })).total, 0);
  assert.equal((await call('update', { conversationId: 'conv-main', description: '新的验收说明' })).task.description, '新的验收说明');
  assert.equal((await call('complete', { conversationId: 'conv-main' })).task.kanbanStatus, 'done');
  await call('start', { conversationId: 'conv-main' }, /^invalid:.*重开/);
  assert.equal((await call('reopen', { conversationId: 'conv-main' })).task.kanbanStatus, 'review');
  const compat = await call('feishu_tasks', { status: 'todo', profile: PREFIX_PROFILE, query: 'oauth' });
  assert.equal(compat.total, 1);
  assert.deepEqual(compat.tasks[0].linkedCardIds, []);
  assert.equal(compat.tasks[0].sessions.length, 2);
  await call('bind_session', { conversationId: 'conv-main', profile: PREFIX_PROFILE, guid: OTHER });
  const active = { conversationId: 'conv-main', profile: PREFIX_PROFILE };
  assert.deepEqual(readBindings(opts).sessions['conv-main'].tasks.map(t => t.taskGuid), [OTHER, GUID]);
  const brief = await call('brief', { workspace: WS, conversationId: active.conversationId });
  const associated = brief.split('本会话关联：')[1];
  assert.match(associated, /^主任务：.*其他未完成：/);
  assert.ok(associated.includes(OTHER) && associated.indexOf(GUID) > associated.indexOf(OTHER));
  const removed = await call('bind_session', { ...active, unlink: true, guid: OTHER });
  assert.equal(removed.binding.taskGuid, GUID);
  assert.equal((await call('get', { conversationId: active.conversationId })).task.guid, GUID);
  await call('bind_session', { ...active, unlink: true, guid: OTHER }, /^binding_conflict:/);
  await call('bind_session', { ...active, unlink: true, guid: GUID });
  assert.equal(readBindings(opts).sessions['conv-main'], undefined);
  assert.equal(fs.existsSync(path.join(opts.dataDir, 'store.json')), false);
  assert.ok(calls.some(argv => argv.includes('fixture-add')));
});

test('adding a new project task pins it without changing the previous task', async t => {
  const { call, opts } = fixture(t);
  const conversationId = 'multi-project';
  await call('bind_session', { conversationId, profile: PREFIX_PROFILE, guid: OTHER });
  const previous = readBindings(opts).sessions[conversationId].tasks[0];
  await call('add', { workspace: ROUTED, conversationId, title: '新的需求', start: true });
  const record = readBindings(opts).sessions[conversationId];
  assert.equal(record.taskGuid, GUID);
  assert.deepEqual(record.tasks[1], previous);
});

test('workspace_config finds an existing list by name without creating sections', async t => {
  const { call, calls } = fixture(t);
  const response = await call('workspace_config', { workspace: WS, profile: PREFIX_PROFILE, tasklistName: 'project' });
  assert.equal(response.mapping.tasklistGuid, LIST);
  assert.deepEqual(response.mapping.sections, { todo: 'sec-todo' });
  await call('workspace_config', { workspace: WS, tasklistName: 'missing' }, /^tasklist_not_found:/);
  assert.ok(calls.every(argv => !argv[1]?.startsWith('+') && argv[2] !== 'create'));
});

test('an existing list with only a default group gets new groups on first move', async t => {
  const { call, calls } = fixture(t, { defaultSectionName: '默认分组' });
  await call('workspace_config', { workspace: WS, profile: PREFIX_PROFILE, tasklistGuid: LIST });
  const args = { workspace: WS, guid: OTHER };
  assert.equal((await call('start', args)).task.sectionGuid, 'sec-doing');
  assert.equal((await call('review', args)).task.sectionGuid, 'sec-review');
  await call('review', args); // Subsequent moves into the same group must not recreate it.
  assert.equal((await call('note', { ...args, status: 'todo' })).task.sectionGuid, 'sec-todo');
  const changeCalls = calls.filter(argv => argv[1] === '+tasklist-task-add' || argv[1] === 'sections' && argv[2] === 'create');
  assert.deepEqual(changeCalls.map(argv => argv[1] === 'sections'
    ? JSON.parse(argv[argv.indexOf('--data') + 1]).name : argv[argv.indexOf('--section-guid') + 1]),
  ['进行中', 'sec-doing', '待验收', 'sec-review', 'sec-todo']);
});

test('add requires a complete decision and includes it in the initial task without a second write', async t => {
  const { call, calls, opts } = fixture(t);
  const args = { title: '整理提醒', workspace: ROUTED, description: '摘要。\\n\\n问题定位：\\n1. 漏提醒' };
  const decision = { decided: '提前提醒', why: '避免遗漏', nextAction: '明天验证' };
  for (const partial of [{ decided: '提前提醒' }, { why: '避免遗漏', nextAction: '明天验证' }]) {
    await call('add', { ...args, ...partial }, /^invalid:.*decided.*why.*nextAction.*同时提供/);
  }
  await call('add', { ...args, ...decision, description: '文'.repeat(10000) }, /^invalid:.*10000/);
  assert.equal(calls.length, 0);
  const { task } = await call('add', { ...args, ...decision });
  const expected = '【最新结论】\n定了什么：提前提醒\n为什么：避免遗漏\n下一步：明天验证\n\n摘要。\n\n问题定位：\n1. 漏提醒';
  const create = calls.find(argv => argv[1] === '+create');
  assert.equal(create[create.indexOf('--description') + 1], expected);
  assert.equal(task.description, expected);
  assert.deepEqual(task.latestDecision, decision);
  assert.deepEqual(readFeishuCache(opts).tasks.find(row => row.guid === task.guid).latestDecision, decision);
  assert.ok(!calls.some(argv => argv[1] === '+comment' || argv[2] === 'patch'));
});

test('create and update send 10,000 description characters without truncation', async t => {
  const { call, calls } = fixture(t);
  await call('workspace_config', { workspace: WS, profile: PREFIX_PROFILE, tasklistGuid: LIST });
  const description = '测'.repeat(10000);
  const before = calls.length;
  await call('add', { title: 'long', description: description + '!', workspace: WS }, /^invalid:.*10000/);
  await call('update', { guid: OTHER, description: description + '!', workspace: WS }, /^invalid:.*10000/);
  assert.equal(calls.length, before);
  await call('add', { title: 'long', description, workspace: WS });
  const created = calls.find(argv => argv[1] === '+create');
  assert.equal(created[created.indexOf('--description') + 1], description);
  await call('note', { guid: GUID, workspace: WS, description });
  const patch = calls.find(argv => argv[1] === 'tasks' && argv[2] === 'patch');
  assert.equal(JSON.parse(patch[patch.indexOf('--data') + 1]).task.description, description);
});

test('shared service never uses a sidecar conversation as implicit binding intent', async t => {
  const { opts } = fixture(t);
  await runKanban('workspace_config', { workspace: WS, profile: PREFIX_PROFILE, tasklistGuid: LIST }, opts);
  const { task } = await runKanban('add', { workspace: WS, title: 'sidecar', conversationId: 'focus' }, opts);
  const args = { workspace: WS, guid: task.guid, conversationId: 'focus' };
  const moved = await runKanban('move', { ...args, status: 'doing' }, opts);
  assert.equal(moved.task.kanbanStatus, 'doing');
  await runKanban('comment', { ...args, text: 'comment without binding' }, opts);
  await runKanban('complete', args, opts);
  await runKanban('reopen', args, opts);
  assert.equal(readBindings(opts).sessions.focus, undefined);
  await runKanban('bind_session', args, opts);
  assert.equal(readBindings(opts).sessions.focus.taskGuid, task.guid);
});

test('authorization failures never fall back to another profile or expose raw CLI text', async t => {
  const { calls, call } = fixture(t, { deny: PREFIX_PROFILE });
  const result = await call('brief', { workspace: ROUTED });
  assert.match(result, /飞书账号未授权/);
  assert.doesNotMatch(result, /fixture token|Other User/);
  assert.ok(calls.every(argv => !argv.includes('other-tenant')));
});
