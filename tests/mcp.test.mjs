import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendActivity } from '../lib/activity.mjs';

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

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-mcp-'));

test('MCP handshake, tools/list and protocol errors', async () => {
  const server = startServer(tmp());
  try {
    const init = await server.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'agy-kanban');
    assert.ok(init.result.capabilities.tools);
    server.notify('notifications/initialized', {});
    assert.deepEqual((await server.request('ping')).result, {});
    const { result } = await server.request('tools/list', {});
    const names = result.tools.map(tool => tool.name).sort();
    assert.deepEqual(names, [
      'kanban_add', 'kanban_archive', 'kanban_block', 'kanban_brief', 'kanban_complete',
      'kanban_feishu_tasks', 'kanban_get', 'kanban_link_feishu', 'kanban_link_session',
      'kanban_list', 'kanban_note', 'kanban_review', 'kanban_start', 'kanban_update',
    ]);
    for (const tool of result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 10);
    }
    assert.equal((await server.request('nope/method')).error.code, -32601);
    assert.deepEqual((await server.request('resources/list')).result, { resources: [] });
    const unknown = await server.call('kanban_nope');
    assert.equal(unknown.isError, true);
  } finally { await server.close(); }
});

test('all 12 intent tools over stdio, compact outputs', async () => {
  const dataDir = tmp();
  const server = startServer(dataDir);
  try {
    await server.request('initialize', { protocolVersion: '2025-06-18' });

    const added = await server.call('kanban_add', { title: '登录页面', description: '支持 OAuth', priority: 'p1', tags: ['auth'], acceptanceCriteria: ['能登录', '错误提示'], workspace: WS, conversationId: 'conv-1' });
    assert.equal(added.isError, false);
    assert.equal(added.json.action, 'added');
    assert.equal(added.json.item.id, 'REQ-001');
    assert.equal(added.json.item.workspaceKey, WS);
    assert.equal(added.json.item.criteria, '0/2');
    assert.equal(added.json.item.progress, undefined, 'compact output has no progress log');

    const again = await server.call('kanban_add', { title: '登录页面', workspace: WS });
    assert.equal(again.json.duplicate, true);
    assert.equal(again.json.item.id, 'REQ-001');

    const second = await server.call('kanban_add', { title: '导出报表', workspace: WS, start: true, nextStep: '设计 CSV 格式', conversationId: 'conv-2' });
    assert.equal(second.json.item.status, 'doing');

    const started = await server.call('kanban_start', { id: '1', nextStep: '写表单', note: '开工', conversationId: 'conv-1' });
    assert.equal(started.json.item.status, 'doing');
    assert.equal(started.json.wipCount, 2);

    const noted = await server.call('kanban_note', { id: 'REQ-001', note: '表单完成', nextStep: '接 API', acceptanceCriteriaUpdates: [{ index: 0, done: true }], addFiles: ['/src/login.tsx'], conversationId: 'conv-1' });
    assert.equal(noted.json.item.criteria, '1/2');
    assert.equal(noted.json.item.nextStep, '接 API');
    assert.equal(noted.json.item.last, '表单完成');

    const blocked = await server.call('kanban_block', { id: 'REQ-002', blocker: '等产品确认字段' });
    assert.equal(blocked.json.item.status, 'blocked');
    assert.equal(blocked.json.item.blocker, '等产品确认字段');
    const missingBlocker = await server.call('kanban_block', { id: 'REQ-002' });
    assert.equal(missingBlocker.isError, true);
    assert.match(missingBlocker.text, /^invalid:/);

    const review = await server.call('kanban_review', { id: 'REQ-001', note: '自测通过' });
    assert.equal(review.json.item.status, 'review');

    const updated = await server.call('kanban_update', { id: 'REQ-002', priority: 'p0', tags: ['report', 'csv'] });
    assert.equal(updated.json.item.priority, 'p0');
    assert.deepEqual(updated.json.item.tags, ['report', 'csv']);

    const linked = await server.call('kanban_link_session', { id: 'REQ-002', conversationId: 'conv-9', title: '另一个会话', role: 'primary' });
    assert.ok(linked.json.sessions.includes('conv-9(主)'));
    const unlinked = await server.call('kanban_link_session', { id: 'REQ-002', conversationId: 'conv-9', unlink: true });
    assert.ok(!unlinked.json.sessions.some(entry => entry.startsWith('conv-9')));

    const brief = await server.call('kanban_brief', { workspace: WS, conversationId: 'conv-1' });
    assert.match(brief.text, /需求看板 · proj/);
    assert.match(brief.text, /等产品确认字段/);
    assert.match(brief.text, /本会话关联：REQ-001/);
    assert.match(brief.text, /sidecar:\/\/agy-kanban\/board\//);

    const list = await server.call('kanban_list', { workspace: WS });
    assert.match(list.text, /共 2 条/);
    assert.match(list.text, /REQ-001 \[P1\]\[待验收\] 登录页面/);
    const filtered = await server.call('kanban_list', { workspace: WS, status: 'blocked' });
    assert.match(filtered.text, /共 1 条/);
    const all = await server.call('kanban_list', { allWorkspaces: true, query: '登录' });
    assert.match(all.text, /@proj/);

    const got = await server.call('kanban_get', { id: 'req-1', progressLimit: 2 });
    assert.equal(got.json.id, 'REQ-001');
    assert.equal(got.json.progress.length, 2);
    assert.ok(got.json.progressOmitted >= 1);
    assert.deepEqual(got.json.relatedFiles, ['/src/login.tsx']);
    const missing = await server.call('kanban_get', { id: 'REQ-404' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /^not_found:/);

    const done = await server.call('kanban_complete', { id: 'REQ-001', checkAllCriteria: true, note: '用户验收通过' });
    assert.equal(done.json.item.status, 'done');
    assert.equal(done.json.item.criteria, '2/2');

    const archived = await server.call('kanban_archive', { workspace: WS });
    assert.deepEqual(archived.json.archivedIds, ['REQ-001']);
    const single = await server.call('kanban_archive', { id: 'REQ-002' });
    assert.deepEqual(single.json.archivedIds, ['REQ-002']);

    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.equal(onDisk.items.length, 2);
    assert.ok(onDisk.items.every(item => item.status === 'archived'));
    assert.ok(onDisk.items[0].progress.some(entry => entry.author === 'agent'));
  } finally { await server.close(); }
});

test('workspace and conversation fallbacks', async () => {
  const dataDir = tmp();
  await appendActivity({ event: 'SessionStart', conversationId: 'conv-hook', workspacePaths: ['/tmp/from-hook'] }, { dataDir });
  const server = startServer('', { args: [`--data=${dataDir}`], env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-env' } });
  try {
    await server.request('initialize', {});
    const viaConversation = await server.call('kanban_add', { title: 'from conversation', conversationId: 'conv-hook' });
    assert.equal(viaConversation.json.item.workspaceKey, '/tmp/from-hook');
    const viaEnv = await server.call('kanban_add', { title: 'env conversation', workspace: WS });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8')).items.find(item => item.id === viaEnv.json.item.id);
    assert.equal(stored.sessions[0].conversationId, 'conv-env');
    const viaRecent = await server.call('kanban_add', { title: 'latest activity', conversationId: 'conv-unknown' });
    assert.equal(viaRecent.json.item.workspaceKey, '/tmp/from-hook', 'falls back to most recent activity');
  } finally { await server.close(); }
});

test('unexpanded ${PLUGIN_DATA} falls back to env, ignores leaked foreign PLUGIN_DATA, and supports Content-Length framing', async () => {
  const dataDir = path.join(tmp(), 'agy-kanban');
  const server = startServer('', { args: ['--data', '${PLUGIN_DATA}'], env: { PLUGIN_DATA: dataDir } });
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'kanban_add', arguments: { title: 'framed', workspace: WS } } });
    server.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await new Promise(resolve => {
      const check = () => (server.raw.join('').includes('"id":77') ? resolve() : setTimeout(check, 20));
      check();
    });
    const output = server.raw.join('');
    assert.match(output, /^Content-Length: \d+\r\n\r\n/);
    assert.ok(fs.existsSync(path.join(dataDir, 'store.json')));
  } finally { server.child.kill(); }

  const fakeApp = tmp();
  const foreignDir = path.join(fakeApp, 'plugin_data', 'agy-powertools');
  const leaked = startServer('', {
    args: ['--data', '${PLUGIN_DATA}'],
    env: { PLUGIN_DATA: foreignDir, ANTIGRAVITY_APP_DATA_DIR: fakeApp, ANTIGRAVITY_EXECUTABLE_DATA_DIR: '' },
  });
  try {
    await leaked.request('initialize', {});
    const added = await leaked.call('kanban_add', { title: 'isolated', workspace: WS });
    assert.equal(added.isError, false);
    assert.equal(fs.existsSync(foreignDir), false, 'must ignore foreign PLUGIN_DATA');
    assert.ok(fs.existsSync(path.join(fakeApp, 'plugin_data', 'agy-kanban', 'store.json')));
  } finally { await leaked.close(); }
});

test('MCP exposes originalPrompt and promptsCount across kanban_add, kanban_get, kanban_list and kanban_brief', async () => {
  const dataDir = tmp();
  const server = startServer(dataDir);
  try {
    await server.request('initialize', { protocolVersion: '2025-06-18' });

    const added = await server.call('kanban_add', {
      title: '自动提取原话展示',
      originalPrompt: '帮我把用户原话直接展示在看板卡片上',
      workspace: WS,
      conversationId: 'conv-prompt',
      start: true,
    });
    assert.equal(added.isError, false);
    assert.equal(added.json.item.originalPrompt, '帮我把用户原话直接展示在看板卡片上');
    assert.equal(added.json.item.promptsCount, 0);

    const got = await server.call('kanban_get', { id: added.json.item.id });
    assert.equal(got.json.originalPrompt, '帮我把用户原话直接展示在看板卡片上');
    assert.equal(got.json.promptsCount, 0);

    const search = await server.call('kanban_list', { workspace: WS, query: '直接展示在看板卡片' });
    assert.match(search.text, /REQ-001/);
  } finally { await server.close(); }
});

test('MCP supports aiSummary (summarySource=ai), kanban_feishu_tasks (cached offline) and kanban_link_feishu', async () => {
  const dataDir = tmp();
  // Seed a fresh public Feishu cache so tests stay 100% offline with zero live CLI calls
  fs.writeFileSync(path.join(dataDir, 'feishu-cache.json'), JSON.stringify({
    fetchedAt: Date.now(),
    statusScope: 'all',
    profileScope: 'all',
    accounts: [
      { id: 'team-work', label: 'Alice · team-work', user: 'Alice', brand: 'feishu', ok: true, count: 2, todoCount: 1, doneCount: 1, tasklistCount: 1 },
      { id: 'expired-prof', label: 'Alice · expired-prof', user: 'Alice', brand: 'feishu', ok: false, errorCode: 'CLI_AUTH' },
    ],
    tasklists: [{ guid: 'tl-1', name: 'Team Tasks', profile: 'team-work', profileLabel: 'Alice · team-work' }],
    tasks: [
      {
        key: 'team-work:f-101',
        guid: 'f-101',
        profile: 'team-work',
        profileLabel: 'Alice · team-work',
        title: 'DeviceX 控制器驱动联调',
        url: 'https://applink.feishu.cn/client/todo/task?guid=f-101',
        completed: false,
        status: 'todo',
        tasklistGuids: ['tl-1'],
        tasklistGuid: 'tl-1',
        tasklistName: 'Team Tasks',
      },
      {
        key: 'team-work:f-102',
        guid: 'f-102',
        profile: 'team-work',
        profileLabel: 'Alice · team-work',
        title: '历史日志清理',
        completed: true,
        status: 'done',
      },
    ],
    contextTasks: [],
  }, null, 2));

  const server = startServer(dataDir);
  try {
    await server.request('initialize', { protocolVersion: '2025-06-18' });

    const added = await server.call('kanban_add', {
      title: 'DeviceX 联调',
      aiSummary: '完成 DeviceX 控制器驱动联调并验证重连逻辑',
      workspace: WS,
    });
    assert.equal(added.isError, false);
    assert.equal(added.json.item.aiSummary, '完成 DeviceX 控制器驱动联调并验证重连逻辑');
    assert.equal(added.json.item.summarySource, 'ai');

    const noted = await server.call('kanban_note', {
      id: 'REQ-001',
      aiSummary: '通过 note 更新的 AI 摘要',
    });
    assert.equal(noted.isError, false);
    assert.equal(noted.json.item.aiSummary, '通过 note 更新的 AI 摘要');
    assert.equal(noted.json.item.summarySource, 'ai');

    const updated = await server.call('kanban_update', {
      id: 'REQ-001',
      aiSummary: '通过 update 精炼的 AI 摘要',
    });
    assert.equal(updated.isError, false);
    assert.equal(updated.json.item.summarySource, 'ai');

    // Explicit profile required when linking
    const missingProf = await server.call('kanban_link_feishu', { id: 'REQ-001', guid: 'f-101' });
    assert.equal(missingProf.isError, true);
    assert.match(missingProf.text, /^invalid:/);

    // Link enriches metadata from cache
    const linked = await server.call('kanban_link_feishu', { id: 'REQ-001', guid: 'f-101', profile: 'team-work' });
    assert.equal(linked.isError, false);
    assert.equal(linked.json.action, 'linked_feishu');
    assert.equal(linked.json.metadataFound, true);
    assert.equal(linked.json.item.feishuTask.title, 'DeviceX 控制器驱动联调');
    assert.equal(linked.json.item.feishuTask.tasklistName, 'Team Tasks');

    // Read-only kanban_feishu_tasks shows accounts, authHint and linkedCardIds
    const feishuAll = await server.call('kanban_feishu_tasks', { status: 'all' });
    assert.equal(feishuAll.isError, false);
    assert.equal(feishuAll.json.fromCache, true);
    assert.equal(feishuAll.json.total, 2);
    assert.equal(feishuAll.json.accounts.find(a => a.id === 'expired-prof').authHint, 'lark-cli auth login --profile expired-prof --domain task');
    assert.deepEqual(feishuAll.json.tasks.find(t => t.guid === 'f-101').linkedCardIds, ['REQ-001']);

    const feishuFiltered = await server.call('kanban_feishu_tasks', { status: 'todo', query: 'DeviceX' });
    assert.equal(feishuFiltered.json.total, 1);

    // kanban_list feishuLinked filter & badge
    const listLinked = await server.call('kanban_list', { workspace: WS, feishuLinked: 'linked' });
    assert.match(listLinked.text, /飞书:待办/);
    const listUnlinked = await server.call('kanban_list', { workspace: WS, feishuLinked: 'unlinked' });
    assert.match(listUnlinked.text, /没有匹配的需求/);

    // Unlink
    const unlinked = await server.call('kanban_link_feishu', { id: 'REQ-001', unlink: true });
    assert.equal(unlinked.isError, false);
    assert.equal(unlinked.json.action, 'unlinked_feishu');
    assert.equal(unlinked.json.item.feishuTask, null);
  } finally { await server.close(); }
});
