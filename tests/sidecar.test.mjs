// Sidecar integration: real HTTP + shared services, injected mock lark-cli and agentapi.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { createKanbanServer } from '../sidecars/board/main.mjs';
import * as conv from '../sidecars/board/conversations.mjs';
import { bindSession, readBindings } from '../lib/bindings.mjs';
import { readFeishuCache, writeFeishuCache } from '../lib/feishu.mjs';

const TOKEN = 'isolated-test-token';
const CONV_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const CONV_B = 'bbbbbbbb-1111-2222-3333-444444444444';
const WS = '/mock/星图工作台';
const LIST = 'list-mock';
const PROFILE = 'mock-alpha';
const opts = { dataDir: mkdtempSync(join(tmpdir(), 'agy-board-test-')) };
const sections = ['待办', '进行中', '阻塞', '待验收'].map((name, i) => ({ name, guid: 'section-' + i, is_default: i === 0 }));
const card = (guid, summary, description, i, done = false) => ({ guid, summary, description, completed_at: done ? '1672531200000' : '0',
  tasklists: [{ tasklist_guid: LIST, section_guid: sections[i].guid }] });
const tasks = new Map([
  card('mock-backlog', '整理近期的无障碍反馈', '## 验收标准\n\n- [ ] 验证键盘操作\n- [x] 校对焦点状态\n\n☑ 检查对比度。', 0),
  card('mock-doing', '完成侧栏状态联调', '对齐飞书任务的原生分组与完成状态。', 1),
  card('mock-blocked', '确认发布窗口与依赖', '等待测试环境完成数据迁移。', 2),
  card('mock-review', '校对移动端任务视图', '验证窄屏下卡片、弹窗和分组计数。', 3),
  card('mock-done', '对齐项目清单结构', '工作区、账号及项目清单已就绪。', 0, true),
  card('mock-xss', '<img src=x onerror=alert(1)>', '<b>文本应原样显示</b>', 0),
].map((task) => [task.guid, task]));
const list = { guid: LIST, name: '星图 · 发布节奏' };
const calls = [];
let sessionGetFailure;
function runFile(_binary, args, options, callback) {
  assert.ok(!options.shell);
  calls.push(args);
  const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const params = JSON.parse(flag('--params') || '{}');
  const profile = flag('--profile');
  const page = (items) => ({ items, has_more: false });
  const result = (data) => callback(null, JSON.stringify(data));
  if (args[0] === 'profile') return result([{ name: PROFILE, user: '演示团队' }, { name: 'mock-beta', user: '示例账号' }]);
  if (args[0] === 'auth') return result({ identities: { user: { openId: 'ou_mock' } } });
  assert.equal(flag('--as'), 'user');
  const command = args[1].startsWith('+') ? args[1] : args[1] + ' ' + args[2];
  const task = tasks.get(params.task_guid || flag('--task-id'));
  let data;
  switch (command) {
    case 'tasks list': data = page(profile === PROFILE ? [tasks.get('mock-backlog')] : []); break;
    case 'tasklists list': data = page(profile === PROFILE ? [list] : []); break;
    case 'tasklists get': data = { tasklist: list }; break;
    case 'tasklists tasks': data = page([...tasks.values()]); break;
    case 'sections list': data = page(sections); break;
    case 'sections tasks': data = page([...tasks.values()].filter((row) => row.tasklists[0].section_guid === params.section_guid)); break;
    case 'tasks get':
      if (profile === 'mock-beta' && params.task_guid === 'mock-done' && sessionGetFailure) {
        return callback(new Error('raw CLI error'), '', JSON.stringify({ ok: false, identity: 'user',
          error: { type: sessionGetFailure, message: 'PRIVATE_CLI_DETAIL' } }));
      }
      if (profile === 'mock-beta' && params.task_guid === 'mock-done') {
        data = { task: { ...task, summary: '远端其他项目任务', tasklists: [
          { tasklist_guid: 'primary-beta', section_guid: 'primary-open' },
          { tasklist_guid: 'bound-beta', section_guid: 'bound-review' },
        ] } };
      } else data = { task };
      break;
    case 'tasks patch': Object.assign(task, JSON.parse(flag('--data')).task); data = { task }; break;
    case 'tasks create': {
      const body = JSON.parse(flag('--data'));
      const added = { ...card('mock-timed', body.summary, '', 0), due: body.due, reminders: body.reminders };
      tasks.set(added.guid, added); data = { task: added }; break;
    }
    case '+reminder': task.reminders = flag('--set') ? [{ relative_fire_minute: parseInt(flag('--set'), 10) }] : []; data = {}; break;
    case '+create': {
      assert.equal(flag('--assignee'), 'ou_mock');
      assert.ok(flag('--idempotency-key'));
      const added = card('mock-created', flag('--summary'), flag('--description') || '', 0);
      tasks.set(added.guid, added);
      data = { task: added };
      break;
    }
    case '+tasklist-task-add': task.tasklists[0].section_guid = flag('--section-guid'); data = { failed_count: 0 }; break;
    case '+complete': task.completed_at = '1672531200000'; data = { status: 'done' }; break;
    case '+reopen': task.completed_at = '0'; data = { status: 'todo' }; break;
    case '+comment': assert.match(flag('--content'), /^(mock note$|【最新结论】|## 最新结论)/); data = { comment_id: 'mock-comment' }; break;
    default: throw new Error('Unhandled mock CLI: ' + command);
  }
  return result({ ok: true, identity: 'user', data });
}

const sessions = new Map([[CONV_A, { id: CONV_A, workspaceKey: WS, projectId: 'antigravity-demo', displayTitle: '当前焦点会话', known: true }],
  [CONV_B, { id: CONV_B, workspaceKey: WS, projectId: 'antigravity-demo', displayTitle: '指定处理会话', known: true }]]);
const sends = [];
let failSend = false;
const preloadJs = 'window.sidecar = { ui:{toggleConversation(id){ window.__lastConversation = id; }} };';
const app = createKanbanServer({ ...opts, token: TOKEN, preloadJs, kanbanOptions: { runFile },
  tracker: { get: (id) => sessions.get(id), recent: () => [...sessions.values()] },
  agentapi: async (args, options) => {
    sends.push({ args, options, binding: readBindings(opts).sessions[args[1]] });
    if (failSend) throw new Error('unconfirmed');
    return {};
  }, log: () => {} });
let base;
before(async () => { const addr = await app.listen(); base = 'http://127.0.0.1:' + addr.port; });
after(async () => { await app.close(); rmSync(opts.dataDir, { force: true, recursive: true }); });
function req(path, body, token = TOKEN) {
  return fetch(base + path, { headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
}
async function ok(path, body) {
  const response = await req(path, body);
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.notEqual(payload.ok, false);
  return payload;
}
const query = (fields) => '?' + new URLSearchParams(fields);
const state = (fields = {}) => ok('/api/state' + query({ conversationId: CONV_A, ...fields }));
const mutate = (route, body) => ok(route, { ...body, confirm: true });
const target = { workspace: WS, profile: PROFILE, guid: 'mock-doing', tasklistGuid: LIST };

// Reused by an opt-in offline browser smoke run.
export { app, opts, TOKEN, CONV_A, WS, PROFILE, LIST, preloadJs };

test('static app boots without exposing Feishu JSON to unauthenticated requests', async () => {
  for (const path of ['/', '/board']) assert.match(await (await req(path, null, '')).text(), /飞书任务看板/);
  assert.match(await (await req('/preload.js', null, '')).text(), /toggleConversation/);
  const source = await (await req('/app.js')).text();
  new Script(source);
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.equal((await req('/api/state', null, '')).status, 401);
  assert.equal((await req('/api/feishu/complete', target, '')).status, 401);
  assert.equal((await req('/api/feishu/complete', { ...target, completed: true })).status, 400);
  assert.equal((await req('/api/items/create', { title: 'removed' })).status, 404);
  assert.equal((await req('/api/dsh-preview')).status, 404);
  assert.equal((await req('/api/sync-transcripts', {})).status, 404);
});

test('only loopback Host values and JSON posts are accepted; generic agent send routes are absent', async () => {
  // fetch may rewrite Host: send the requested value verbatim to our loopback fixture.
  const statusFor = (host, path = '/api/health') => new Promise((resolve, reject) => {
    get(base + path, { headers: { Host: host, 'X-Sidecar-Token': TOKEN } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  for (const host of ['localhost', 'LOCALHOST:1', '127.0.0.1:65535', '[::1]:1234']) assert.equal(await statusFor(host), 200, host);
  for (const host of ['example.invalid', 'localhost.example', '127.0.0.1:0', '[::1]:65536']) assert.equal(await statusFor(host), 403, host);
  assert.equal(await statusFor('example.invalid', '/'), 403);
  const post = headers => fetch(base + '/api/feishu/complete', { method: 'POST', headers: { 'X-Sidecar-Token': TOKEN, ...headers } });
  assert.equal((await post({})).status, 415);
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post({ 'Content-Type': 'Application/JSON; charset=utf-8' })).status, 400, 'JSON reaches payload validation');
  for (const path of ['/_sidecar/send-message', '/_sidecar/new-conversation']) {
    assert.equal((await req(path, { conversationId: CONV_A, message: 'mock' })).status, 404);
  }
});

test('standalone sidecar generates a per-server token and wakes the tracker only after API authentication', async t => {
  let touches = 0;
  const previous = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  t.after(() => { if (previous !== undefined) process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = previous; });
  const create = () => createKanbanServer({ ...opts, preloadJs, kanbanOptions: { runFile },
    tracker: { touch() { touches++; } } });
  const server = create();
  const { port } = await server.listen();
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + port;
  assert.match(server.token, /^[0-9a-f]{48}$/);
  const other = create();
  t.after(() => other.close());
  assert.notEqual(server.token, other.token);
  const denied = await fetch(url + '/api/state');
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(url + '/api/feishu/tasks?token=' + other.token)).status, 401);
  assert.equal(touches, 0);
  const allowed = await fetch(url + '/api/state?scope=session&token=' + server.token);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(touches, 1);
  const tasks = await fetch(url + '/api/feishu/tasks?scope=session', { headers: { 'X-Sidecar-Token': server.token } });
  assert.equal(tasks.status, 200);
  assert.equal(touches, 2);
});

test('app.js boots in a minimal DOM and renders multiple bound tasks as text', async () => {
  class Node {
    dataset = {}; style = {}; value = ''; children = []; classList = { add() {} };
    setAttribute(key, value) { this[key] = value; }
    addEventListener() {}
    remove() {}
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    get textContent() { return this.children.map(node => node.textContent ?? node).join(''); }
  }
  const html = await (await req('/')).text();
  const roots = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => ['#' + id, new Node()]));
  const document = { querySelector: id => roots.get(id), documentElement: new Node(), body: { appendChild() {} },
    createElement: () => new Node(), createTextNode: text => ({ textContent: text }), addEventListener() {} };
  const data = { sessionBinding: { profile: PROFILE }, tasks: ['mock-doing', 'mock-xss'].map(guid => ({
    guid, profile: PROFILE, title: tasks.get(guid).summary, description: tasks.get(guid).description,
  })) };
  const window = { matchMedia: () => ({ addEventListener() {} }), addEventListener() {},
    fetch: async () => ({ ok: true, json: async () => data }) };
  const script = new Script(await (await req('/app.js')).text(), { filename: 'app.js' });
  script.runInNewContext({ window, document, Node, URLSearchParams, location: new URL(base + '?conversationId=' + CONV_A),
    getComputedStyle: () => ({ getPropertyValue: () => '' }), setInterval() {} });
  assert.match(roots.get('#main').textContent, /正在加载飞书任务/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(roots.get('#app')['aria-busy'], 'false');
  assert.equal(roots.get('#sync-dot').dataset.state, 'live');
  assert.match(roots.get('#main').textContent, /当前会话绑定任务（2）.*完成侧栏状态联调.*<img src=x onerror=alert\(1\)>/);
});

test('stylesheet custom properties cannot shadow Antigravity host tokens', async () => {
  const css = await (await req('/styles.css')).text();
  const declarations = [...css.matchAll(/(--[\w-]+)\s*:/g)].map(([, name]) => name);
  assert.ok(declarations.length > 0);
  assert.ok(declarations.every((name) => name.startsWith('--kb-')), declarations.join(', '));
  assert.equal([...css.matchAll(/--kb-muted:\s*var\(--muted-foreground,/g)].length, 2);
  assert.match(css, /\.card-title\s*\{[^}]*min-height:\s*auto;[^}]*padding:\s*2px 0/);
  assert.match(css, /\.card-title:focus-visible\s*\{[^}]*outline:\s*2px solid/);
});

test('workspace and account scopes expose native statuses, with no implicit tenant read', async () => {
  const initial = await state();
  assert.equal(initial.needsConfiguration, true);
  assert.equal(initial.workspaceKey, WS);
  assert.deepEqual(initial.accounts.map((a) => a.id), [PROFILE, 'mock-beta']);
  assert.ok(calls.every((args) => args[0] === 'profile'));
  const data = await ok('/api/feishu/tasklists' + query({ profile: PROFILE }));
  assert.equal(data.tasklists[0].guid, LIST);
  await mutate('/api/workspace/bind', { workspace: WS, profile: PROFILE, tasklistGuid: LIST, initialize: true });
  const scoped = await state();
  assert.equal(scoped.mapping.tasklistName, list.name);
  assert.deepEqual([...new Set(scoped.tasks.map((t) => t.kanbanStatus))].sort(), ['blocked', 'doing', 'done', 'review', 'todo']);
  assert.equal((await state({ scope: 'account', profile: 'mock-beta' })).tasks.length, 0);
  assert.deepEqual((await state({ scope: 'all' })).tasks.map((task) => task.guid), ['mock-backlog']);
  assert.equal((await ok('/api/feishu/refresh', { scope:'workspace', workspace: WS })).tasks.length, scoped.tasks.length);
});

test('create, update, comment, move, complete and reopen do not use the focused conversation', async () => {
  await mutate('/api/feishu/bind-session', { ...target, guid: 'mock-backlog', conversationId: CONV_A });
  const created = await mutate('/api/feishu/create', { ...target, title: '新建验证', description: '说明', status: 'doing', idempotencyKey: 'idempotent-test', conversationId: CONV_A, bindSession: true });
  assert.equal(created.task.kanbanStatus, 'doing');
  assert.equal(created.sessions.length, 0);
  const edit = await mutate('/api/feishu/update', { ...target, title: '新的标题', description: '', conversationId: CONV_A });
  assert.equal(edit.task.title, '新的标题');
  assert.equal(edit.task.description, '');
  assert.equal((await mutate('/api/feishu/comment', { ...target, content: 'mock note', conversationId: CONV_A })).comment.commentId, 'mock-comment');
  const moved = await mutate('/api/feishu/move', { ...target, status: 'review', conversationId: CONV_A });
  assert.equal(moved.task.kanbanStatus, 'review');
  assert.equal((await mutate('/api/feishu/complete', { ...target, completed: true, conversationId: CONV_A })).task.kanbanStatus, 'done');
  assert.equal((await mutate('/api/feishu/complete', { ...target, completed: false, conversationId: CONV_A })).task.kanbanStatus, 'review');
  assert.equal((await req('/api/feishu/complete', { profile: PROFILE, completed: true, confirm: true, conversationId: CONV_A })).status, 400);
  assert.equal(readBindings(opts).sessions[CONV_A].taskGuid, 'mock-backlog');
  assert.equal(tasks.get('mock-backlog').completed_at, '0');
  assert.equal(existsSync(join(opts.dataDir, 'store.json')), false);
});

test('sidecar forwards deadlines and requires an explicit confirmed decision target', async () => {
  const due = '2026-12-18T15:00:00+08:00';
  const created = await mutate('/api/feishu/create', { ...target, title: '定时', due, reminderMinutes: 12 });
  assert.equal(created.task.reminderMinutes, 12);
  const ref = { ...target, guid: created.task.guid };
  const edit = await mutate('/api/feishu/update', { ...ref, dueTimestamp: Date.parse(due) + 1 });
  assert.equal(edit.task.reminderMinutes, 0);
  assert.equal(edit.task.due, Date.parse(due) + 1);
  const decision = { decided: '分批', why: '降低风险', nextAction: '验证首批' };
  const route = '/api/feishu/decision';
  for (const bad of [{ confirm: false }, { guid: '' }, { profile: '' }]) {
    assert.equal((await req(route, { ...ref, ...decision, confirm: true, ...bad })).status, 400);
  }
  const result = await mutate(route, { ...ref, ...decision, due: null });
  assert.deepEqual(result.task.latestDecision, decision);
  assert.equal(result.task.due, null);
  await mutate('/api/feishu/send-to-session', { ...ref, conversationId: CONV_B });
  assert.match(sends.at(-1).args[2], /定了什么：分批.*为什么：降低风险.*下一步：验证首批/s);
  await mutate('/api/feishu/unbind-session', { ...ref, conversationId: CONV_B });
});

test('explicit binding, send and unlink use the selected session; send failures report partial success', async () => {
  await mutate('/api/feishu/bind-session', { ...target, conversationId: CONV_B });
  assert.equal((await ok('/api/feishu/task' + query(target))).sessions[0].conversationId, CONV_B);
  await mutate('/api/feishu/unbind-session', { ...target, conversationId: CONV_B });
  assert.equal(readBindings(opts).sessions[CONV_B], undefined);
  const sent = await mutate('/api/feishu/send-to-session', { ...target, conversationId: CONV_B });
  assert.equal(sent.sent, true);
  assert.equal(sends.at(-1).args[1], CONV_B);
  assert.match(sends.at(-1).args[2], /新的标题/);
  assert.equal(sends.at(-1).binding.taskGuid, target.guid);
  await mutate('/api/feishu/unbind-session', { ...target, conversationId: CONV_B });
  failSend = true;
  const response = await req('/api/feishu/send-to-session', { ...target, conversationId: CONV_B, confirm: true });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).errorCode, 'SEND_UNCONFIRMED');
  assert.equal(readBindings(opts).sessions[CONV_B].taskGuid, target.guid);
});

test('session scope without a binding or conversation only reads account metadata', async () => {
  const initial = calls.length;
  await bindSession(CONV_B, null, opts);
  for (const conversationId of [CONV_B, '', 'invalid/id']) {
    const data = await state({ scope: 'session', conversationId, workspace: WS });
    assert.equal(data.scope, 'session');
    assert.equal(data.sessionBinding, null);
    assert.deepEqual(data.tasks, []);
    assert.equal(data.total, 0);
    assert.equal(data.currentConversation?.id ?? null, conversationId === CONV_B ? CONV_B : null);
    assert.ok(data.accounts.some(account => account.id === PROFILE));
  }
  assert.ok(calls.slice(initial).every(args => args[0] === 'profile' && args[1] === 'list'));
  assert.equal((await state({ scope: 'all', conversationId: CONV_A })).sessionBinding.taskGuid, 'mock-backlog');
});

test('session scope projects exactly its bound profile/list and refreshes only the bound task', async () => {
  const snapshot = readFeishuCache(opts);
  const profile = 'mock-beta';
  const taskGuid = 'mock-done';
  const tasklistGuid = 'bound-beta';
  const binding = { profile, taskGuid, tasklistGuid, workspaceKey: '/mock/other-project', title: '旧绑定标题' };
  await bindSession(CONV_B, binding, opts);
  writeFeishuCache({ ...snapshot, fetchedAt: Date.now(), tasklists: [...snapshot.tasklists,
    { profile, guid: tasklistGuid, name: '绑定项目', sections: [{ guid: 'bound-review', name: '待验收' }] }], tasks: [...snapshot.tasks,
    { guid: taskGuid, profile, title: '缓存已完成任务', completed: true, tasklistGuid: 'primary-beta',
      tasklistGuids: ['primary-beta', tasklistGuid], tasklistSections: [{ tasklistGuid, sectionGuid: 'bound-review' }] }],
  }, opts);
  const fields = { scope: 'session', conversationId: CONV_B, workspace: WS, profile: PROFILE };
  const start = calls.length;
  const data = await state(fields);
  assert.equal(calls.length, start, 'cache hit does not read any Feishu task or list');
  assert.equal(data.sessionBinding.taskGuid, taskGuid);
  assert.equal(data.sessionBinding.profile, profile);
  assert.equal(data.profile, PROFILE, 'workspace metadata is separate from the task tenant');
  assert.equal(data.total, 1);
  assert.equal(data.fromCache, true);
  assert.deepEqual(data.tasks.map(task => [task.profile, task.guid, task.title, task.tasklistGuid, task.sectionGuid, task.kanbanStatus]),
    [[profile, taskGuid, '缓存已完成任务', tasklistGuid, 'bound-review', 'done']]);
  assert.equal(data.tasks[0].tasklistName, '绑定项目');
  assert.deepEqual(data.tasks[0].sessions.map(session => session.conversationId), [CONV_B]);

  const assertTargeted = (offset, refresh = false) => {
    const called = calls.slice(offset);
    if (refresh) assert.deepEqual(called.shift(), ['profile', 'list']);
    assert.deepEqual(called.map(args => args.slice(0, 3)), [['task', 'tasks', 'get']]);
    assert.equal(called[0][called[0].indexOf('--profile') + 1], profile);
    assert.equal(JSON.parse(called[0][called[0].indexOf('--params') + 1]).task_guid, taskGuid);
  };
  const refreshed = await ok('/api/feishu/refresh', fields);
  assertTargeted(start, true);
  assert.equal(refreshed.fromCache, false);
  assert.equal(refreshed.tasks[0].title, '远端其他项目任务');
  assert.equal(refreshed.tasks[0].kanbanStatus, 'done');
  assert.equal(refreshed.tasks[0].tasklistGuid, tasklistGuid);

  const beforeMiss = readFeishuCache(opts);
  writeFeishuCache({ ...beforeMiss, tasks: beforeMiss.tasks.filter(task => task.profile !== profile) }, opts);
  const miss = calls.length;
  assert.equal((await state(fields)).tasks[0].title, '远端其他项目任务');
  assertTargeted(miss);

  try {
    for (const [failure, errorCode] of [['authorization', 'CLI_AUTH'], ['not_found', 'CLI_FAILED']]) {
      sessionGetFailure = failure;
      const offset = calls.length;
      const response = await req('/api/feishu/refresh', fields);
      assert.equal(response.status, 502);
      const payload = await response.json();
      assert.equal(payload.errorCode, errorCode);
      assert.equal(payload.tasks, undefined);
      assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_CLI_DETAIL|raw CLI error/);
      assertTargeted(offset, true);
    }
  } finally { sessionGetFailure = undefined; }
  assert.equal(readBindings(opts).sessions[CONV_B].taskGuid, taskGuid);
});

test('session view keeps newest open tasks first and tolerates a failed historical task', async () => {
  const conversationId = 'cccccccc-1111-2222-3333-444444444444';
  const fields = { conversationId, scope: 'session', workspace: WS };
  const bind = taskGuid => bindSession(conversationId, { profile: PROFILE, taskGuid, tasklistGuid: LIST, workspaceKey: WS }, opts);
  await bindSession(conversationId, { profile: 'mock-beta', taskGuid: 'mock-done', tasklistGuid: 'bound-beta' }, opts);
  await bind('mock-backlog');
  await bind('mock-review');
  await bind('mock-done');
  const all = await ok('/api/feishu/refresh', fields);
  assert.equal(all.total, 4);
  assert.equal(all.sessionBinding.taskGuid, 'mock-done');
  assert.deepEqual(all.tasks.map(task => [task.profile, task.guid]), [
    [PROFILE, 'mock-review'], [PROFILE, 'mock-backlog'], [PROFILE, 'mock-done'], ['mock-beta', 'mock-done'],
  ]);
  assert.ok(all.tasks.every(t => t.sessions.some(s => s.conversationId === conversationId)));
  // A detail refresh does not expand an existing workspace snapshot. Seed a complete cache explicitly.
  writeFeishuCache({ ...readFeishuCache(opts), tasks: all.tasks }, opts);
  const offset = calls.length;
  const cached = await state(fields);
  assert.equal(calls.length, offset, 'complete cache serves every binding without CLI reads');
  assert.equal(cached.fromCache, true);
  assert.deepEqual(cached.tasks.map(t => t.guid), all.tasks.map(t => t.guid));
  try {
    sessionGetFailure = 'authorization';
    const partial = await ok('/api/feishu/refresh', fields);
    assert.equal(partial.total, 3);
    assert.deepEqual(partial.tasks.map(t => t.guid), ['mock-review', 'mock-backlog', 'mock-done']);
    assert.doesNotMatch(JSON.stringify(partial), /PRIVATE_CLI_DETAIL/);
  } finally { sessionGetFailure = undefined; }
});

describe('conversation tracker', () => {
  test('lsBaseUrl only accepts loopback addresses', () => {
    assert.equal(conv.lsBaseUrl('127.0.0.1:5387'), 'http://127.0.0.1:5387');
    assert.equal(conv.lsBaseUrl('http://localhost:80/'), 'http://localhost:80');
    assert.equal(conv.lsBaseUrl('evil.com:80'), '');
    assert.equal(conv.lsBaseUrl('https://127.0.0.1:1'), '');
    assert.equal(conv.lsBaseUrl(''), '');
  });

  test('extractWorkspaceUris / findConversationId', () => {
    const r = conv.extractWorkspaceUris({ response: { conversationMetadata: { metadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///w1' }], workspaceUris: ['file:///w1', 'file:///w2'], parentConversationId: 'p' } } } });
    assert.deepEqual(r.uris, ['file:///w1', 'file:///w2']);
    assert.equal(r.parentConversationId, 'p');
    assert.equal(conv.findConversationId({ response: { x: { conversation_id: CONV_A } } }), CONV_A);
    assert.equal(conv.findConversationId({ nothing: 1 }), '');
  });

  test('tracker waits for touch, pauses on idle and resumes without duplicate polling', async t => {
    let polls = 0;
    let now = 1000;
    const tracker = conv.createConversationTracker({ lsAddress: '', csrfToken: '', pollMs: 5, idleMs: 20,
      now: () => now, readActivity: async () => { polls++; return []; } });
    t.after(() => tracker.stop());
    const tick = () => new Promise(resolve => setTimeout(resolve, 25));
    tracker.start();
    await tick();
    assert.equal(polls, 0);
    tracker.touch();
    tracker.touch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    await tick();
    assert.ok(polls > 1);
    now += 30;
    await tick();
    const asleep = polls;
    await tick();
    assert.equal(polls, asleep);
    tracker.touch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, asleep + 1);
  });

  test('idleMs zero disables idle suspension after the first touch', async t => {
    let polls = 0;
    const tracker = conv.createConversationTracker({ lsAddress: '', csrfToken: '', pollMs: 5, idleMs: 0,
      readActivity: async () => { polls++; return []; } });
    t.after(() => tracker.stop());
    tracker.start();
    tracker.touch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(polls > 1);
  });

  test('polls ListConversations, resolves workspaces in the background and merges activity', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.headers['Connect-Protocol-Version'], '1');
      assert.equal(init.headers['x-antigravity-csrf-token'], 'csrf');
      return { ok: true, json: async () => ({ conversations: [
        { id: CONV_A, annotations: { title: 'A' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString(), summary: 's' }, metadata: { projectId: 'p1' } },
        { id: CONV_B, annotations: {}, state: { runState: 'RUN_STATE_IDLE', summary: 'Beta summary', updateTime: '2026-01-01T00:00:00Z' }, metadata: {} },
        { id: 'child-1', annotations: { title: 'child' }, state: { runState: 'RUN_STATE_RUNNING' }, metadata: { parentConversationId: CONV_A } },
      ] }) };
    };
    const metaCalls = [];
    let changes = 0;
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:5999', csrfToken: 'csrf', fetchImpl,
      agentapi: async (args) => { metaCalls.push(args[1]); return { response: { conversationMetadata: { metadata: { workspaceUris: ['file:///ws/one'] } } } }; },
      normalizeWorkspaceKey: (u) => String(u).replace('file://', ''),
      readActivity: async () => [{ conversationId: 'fresh-conv', workspaceKey: '/ws/one', lastUserInput: 'hello world', lastTs: Date.now(), lastEvent: 'PreInvocation' }],
      onChange: () => { changes += 1; },
    });
    await t.poll();
    assert.match(calls[0].url, /product\.v1\.ConversationService\/ListConversations$/);
    assert.equal(t.get(CONV_A).running, true);
    assert.equal(t.get(CONV_A).projectId, 'p1');
    assert.equal(t.get(CONV_B).displayTitle, 'Beta summary');
    assert.equal(t.get('fresh-conv').workspaceKey, '/ws/one');
    assert.equal(t.get('fresh-conv').displayTitle, 'hello world');
    assert.equal(t.runningCount(), 1, 'child conversations are not counted');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(t.get(CONV_A).workspaceKey, '/ws/one');
    assert.equal(t.projectIdForWorkspace('/ws/one'), 'p1');
    assert.equal(t.projectIdForWorkspace('/ws/missing'), '');
    assert.ok(!metaCalls.includes('fresh-conv'), 'activity-known workspaces skip agentapi');
    const recent = t.recent({ workspaceKey: '/ws/one' });
    assert.equal(recent[0].id, CONV_A, 'running first');
    assert.ok(!recent.some((r) => r.id === 'child-1'), 'children hidden');
    assert.ok(changes > 0);
    assert.equal(t.status().online, true);
  });

  test('degrades gracefully when the language server is unreachable', async () => {
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:1', csrfToken: 'csrf',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      agentapi: async () => { throw new Error('no agentapi'); },
      readActivity: async () => { throw new Error('no file'); },
    });
    await t.poll();
    assert.equal(t.status().online, false);
    assert.equal(t.get(CONV_A), null);
    assert.deepEqual(t.recent(), []);
    const none = conv.createConversationTracker({ lsAddress: '', csrfToken: '' });
    await none.poll();
    assert.equal(none.status().available, false);
  });

  test('workspace resolution is bounded in concurrency', async () => {
    let inflight = 0;
    let peak = 0;
    const list = Array.from({ length: 8 }, (_, i) => ({ id: `conv-${i}`, state: { runState: 'RUN_STATE_IDLE' } }));
    const t = conv.createConversationTracker({
      lsAddress: '127.0.0.1:5999', csrfToken: 'c', concurrency: 2,
      fetchImpl: async () => ({ ok: true, json: async () => ({ conversations: list }) }),
      agentapi: async () => { inflight += 1; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 10)); inflight -= 1; return {}; },
    });
    await t.poll();
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(peak <= 2, `peak concurrency ${peak}`);
  });
});
