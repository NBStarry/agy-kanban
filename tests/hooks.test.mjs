import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as store from '../lib/store.mjs';
import { readRecentActivity, hasInjectedSession } from '../lib/activity.mjs';
import { formatResumeBrief } from '../scripts/hook-runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'scripts', 'hook-runner.mjs');
const WS = '/tmp/agy-kanban-hooks/proj';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-hooks-'));

function runHook(event, payload, dataDir, { rawInput, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [RUNNER, event], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_KANBAN_DATA_DIR: dataDir, PLUGIN_DATA: '', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '', ANTIGRAVITY_APP_DATA_DIR: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => {
      try { resolve({ code, output: JSON.parse(stdout), stdout, stderr, ms: Date.now() - started }); } catch (error) { reject(new Error(`invalid stdout ${JSON.stringify(stdout)} ${stderr}`)); }
    });
    child.stdin.end(rawInput ?? JSON.stringify(payload));
  });
}

const base = (conversationId, extra = {}) => ({ conversationId, workspacePaths: [WS], hookEventName: 'x', lastUserInput: '', ...extra });

test('hooks.json wires the three events with short timeouts and valid commands', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'));
  const group = hooks['agy-kanban-continuity'];
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.equal(group[event].length, 1);
    assert.equal(group[event][0].type, 'command');
    assert.ok(group[event][0].timeout <= 5);
    assert.match(group[event][0].command, new RegExp(`scripts/hook-runner\\.mjs" ${event}$`));
  }
});

test('hooks.json commands run via sh -c with or without PLUGIN_ROOT', async () => {
  const dataDir = tmp();
  const command = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'))['agy-kanban-continuity'].Stop[0].command;
  const run = (cwd, extraEnv) => new Promise(resolve => {
    const env = { ...process.env, AGY_KANBAN_DATA_DIR: dataDir, PLUGIN_DATA: '', ...extraEnv };
    if (!extraEnv.PLUGIN_ROOT) delete env.PLUGIN_ROOT;
    const child = spawn('sh', ['-c', command], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('exit', code => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(base('conv-sh')));
  });
  const relative = await run(ROOT, {});
  assert.equal(relative.code, 0);
  assert.equal(relative.stdout.trim(), '{}');
  const absolute = await run(os.tmpdir(), { PLUGIN_ROOT: ROOT });
  assert.equal(absolute.code, 0);
  assert.equal(absolute.stdout.trim(), '{}');
  assert.equal((await readRecentActivity({}, { dataDir })).length, 1);
});

test('SessionStart injects a compact brief once per conversation; skips empty boards', async () => {
  const dataDir = tmp();
  const empty = await runHook('SessionStart', base('conv-empty'), dataDir);
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.output, {}, 'nothing to inject on an empty board');

  const { item } = await store.addItem({ title: '登录页面', workspace: WS, priority: 'p1' }, { dataDir });
  await store.startItem(item.id, { nextStep: '接 OAuth 回调' }, { dataDir });
  const blocked = await store.addItem({ title: '报表导出', workspace: WS }, { dataDir });
  await store.blockItem(blocked.item.id, { blocker: '等产品确认字段' }, { dataDir });

  const first = await runHook('SessionStart', base('conv-1'), dataDir);
  assert.equal(first.code, 0);
  const steps = first.output.injectSteps;
  assert.equal(steps.length, 1);
  assert.deepEqual(Object.keys(steps[0]), ['systemMessage']);
  assert.deepEqual(Object.keys(steps[0].systemMessage), ['systemMessage'], 'plain string only, no metadata');
  const message = steps[0].systemMessage.systemMessage;
  assert.equal(typeof message, 'string');
  assert.ok(message.length <= 600, `brief too long: ${message.length}`);
  assert.match(message, /REQ-001/);
  assert.match(message, /接 OAuth 回调/);
  assert.match(message, /等产品确认字段/);
  assert.match(message, /kanban_note/);
  assert.ok(hasInjectedSession('conv-1', { dataDir }));

  const second = await runHook('SessionStart', base('conv-1'), dataDir);
  assert.deepEqual(second.output, {}, 'deduplicated per conversation');
  const otherWorkspace = await runHook('SessionStart', base('conv-2', { workspacePaths: ['/tmp/unrelated'] }), dataDir);
  assert.deepEqual(otherWorkspace.output, {}, 'brief is workspace scoped');

  const fileUri = await runHook('SessionStart', base('conv-3', { workspacePaths: [`file://${WS}/`] }), dataDir);
  assert.ok(fileUri.output.injectSteps, 'file:// workspace URIs are normalized');

  const activity = await readRecentActivity({}, { dataDir });
  assert.ok(activity.some(entry => entry.conversationId === 'conv-1' && entry.lastEvent === 'SessionStart' && entry.workspaceKey === WS));
});

test('todo-only boards inject the top of the queue', async () => {
  const dataDir = tmp();
  await store.addItem({ title: '待办一', workspace: WS, priority: 'p0' }, { dataDir });
  const result = await runHook('SessionStart', base('conv-todo'), dataDir);
  assert.match(result.output.injectSteps[0].systemMessage.systemMessage, /待办：REQ-001 待办一/);
});

test('child conversations (subagents / swarm workers) are ignored entirely', async () => {
  const dataDir = tmp();
  await store.addItem({ title: 'x', workspace: WS }, { dataDir });
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    const result = await runHook(event, base('child', { parentConversationId: 'parent' }), dataDir);
    assert.deepEqual(result.output, {});
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'activity.jsonl')), false);
});

test('PreInvocation logs only new user turns and never injects', async () => {
  const dataDir = tmp();
  const turn = (num, input) => runHook('PreInvocation', base('conv-p', { invocationNum: num, lastUserInput: input }), dataDir);
  assert.deepEqual((await turn(undefined, '修一下登录')).output, {});
  assert.deepEqual((await turn(1, '修一下登录')).output, {});
  assert.deepEqual((await turn(2, '修一下登录')).output, {});
  assert.deepEqual((await turn(0, '再加个导出')).output, {});
  const lines = fs.readFileSync(path.join(dataDir, 'activity.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.lastUserInput), ['修一下登录', '再加个导出']);
  assert.ok(lines.every(line => line.event === 'UserTurn'));
  const [summary] = await readRecentActivity({ workspace: WS }, { dataDir });
  assert.equal(summary.lastUserInput, '再加个导出');
});

test('Stop logs turn end and refreshes linked items; no store write when unlinked', async () => {
  const dataDir = tmp();
  const { item } = await store.addItem({ title: 'linked', workspace: WS, conversationId: 'conv-s' }, { dataDir });
  const storeFile = path.join(dataDir, 'store.json');
  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  raw.items[0].sessions[0].lastActiveAt = '2020-01-01T00:00:00.000Z';
  fs.writeFileSync(storeFile, JSON.stringify(raw));

  const before = fs.statSync(storeFile).mtimeMs;
  const unlinked = await runHook('Stop', base('conv-other', { terminationReason: 'NO_TOOL_CALL' }), dataDir);
  assert.deepEqual(unlinked.output, {});
  assert.equal(fs.statSync(storeFile).mtimeMs, before);

  const linked = await runHook('Stop', base('conv-s', { terminationReason: 'NO_TOOL_CALL' }), dataDir);
  assert.deepEqual(linked.output, {});
  const after = await store.getItem(item.id, { dataDir });
  assert.notEqual(after.sessions[0].lastActiveAt, '2020-01-01T00:00:00.000Z');
  const activity = await readRecentActivity({}, { dataDir });
  assert.equal(activity.find(entry => entry.conversationId === 'conv-s').lastEvent, 'Stop');
});

test('fail-open: garbage stdin, unknown events, unwritable data dir all yield {} and exit 0', async () => {
  const dataDir = tmp();
  const garbage = await runHook('SessionStart', null, dataDir, { rawInput: 'not json at all' });
  assert.equal(garbage.code, 0);
  assert.deepEqual(garbage.output, {});
  const unknown = await runHook('PostToolUse', base('conv-u'), dataDir);
  assert.deepEqual(unknown.output, {});
  const noConversation = await runHook('SessionStart', { workspacePaths: [WS] }, dataDir);
  assert.deepEqual(noConversation.output, {});

  const blocker = path.join(tmp(), 'file-not-dir');
  fs.writeFileSync(blocker, 'x');
  const broken = await runHook('SessionStart', base('conv-b'), path.join(blocker, 'data'));
  assert.equal(broken.code, 0);
  assert.deepEqual(broken.output, {});
  const brokenStop = await runHook('Stop', base('conv-b'), path.join(blocker, 'data'));
  assert.equal(brokenStop.code, 0);
  assert.deepEqual(brokenStop.output, {});
});

test('hooks are fast', async () => {
  const dataDir = tmp();
  for (let index = 0; index < 30; index += 1) await store.addItem({ title: `item ${index}`, workspace: WS }, { dataDir });
  const timings = [];
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) timings.push((await runHook(event, base('conv-fast', { lastUserInput: 'hi' }), dataDir)).ms);
  // Includes node process startup; the hook budget is 5s, target well under 1s.
  assert.ok(Math.max(...timings) < 1500, `slow hooks: ${timings.join(', ')}ms`);
});

test('formatResumeBrief respects the size budget', () => {
  const long = 'x'.repeat(300);
  const brief = {
    workspace: { name: 'proj' },
    focus: [1, 2, 3].map(index => ({ id: `REQ-00${index}`, priority: 'p1', title: long, nextStep: long })),
    blocked: [{ id: 'REQ-009', title: long, blocker: long }], review: [], upNext: [], sessionItems: [],
  };
  const message = formatResumeBrief(brief, 600);
  assert.ok(message.length <= 600, String(message.length));
  assert.match(message, /REQ-001/);
  assert.equal(formatResumeBrief({ focus: [], blocked: [], review: [], upNext: [] }), '');
});

test('hook-runner ignores leaked foreign PLUGIN_DATA and resolves agy-kanban data dir', async () => {
  const fakeApp = tmp();
  const foreignDir = path.join(fakeApp, 'plugin_data', 'agy-powertools');
  const kanbanDir = path.join(fakeApp, 'plugin_data', 'agy-kanban');
  const { item } = await store.addItem({ title: '防串目录回归', workspace: WS, priority: 'p0' }, { dataDir: kanbanDir });
  await store.startItem(item.id, { nextStep: '验证路径解析' }, { dataDir: kanbanDir });

  const result = await runHook('SessionStart', base('conv-leak'), '', {
    env: { AGY_KANBAN_DATA_DIR: '', PLUGIN_DATA: foreignDir, ANTIGRAVITY_APP_DATA_DIR: fakeApp },
  });
  assert.equal(result.code, 0);
  assert.match(result.output.injectSteps[0].systemMessage.systemMessage, /REQ-001/);
  assert.equal(fs.existsSync(foreignDir), false, 'must never write into foreign PLUGIN_DATA');
  assert.ok(fs.existsSync(path.join(kanbanDir, 'activity.jsonl')));
});

test('PreInvocation auto-captures verbatim prompts into doing card, ignores noise, appends follow-ups', async () => {
  const dataDir = tmp();
  const opts = { dataDir };
  const turn = (num, input) => runHook('PreInvocation', base('conv-auto', { invocationNum: num, lastUserInput: input }), dataDir);

  // Noise prompt does not create any card
  assert.deepEqual((await turn(0, '好的')).output, {});
  assert.deepEqual((await turn(0, '/compact')).output, {});
  assert.equal((await store.listItems({ workspace: WS }, opts)).total, 0);

  // Real user prompt creates a doing card with exact verbatim originalPrompt
  const real1 = '帮我修复 WebSocket 断线重连后状态不同步的问题';
  assert.deepEqual((await turn(0, real1)).output, {});
  // Same turn repeated invocations must not duplicate
  assert.deepEqual((await turn(1, real1)).output, {});
  assert.deepEqual((await turn(2, real1)).output, {});

  let { items } = await store.listItems({ workspace: WS }, opts);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'doing');
  assert.equal(items[0].autoCaptured, true);
  assert.equal(items[0].originalPrompt, real1);
  assert.equal(items[0].prompts.length, 1);

  // Follow-up real prompt appends to the same conversation card; follow-up noise ignored
  const real2 = '顺便加一个重连超时提示';
  assert.deepEqual((await turn(0, real2)).output, {});
  assert.deepEqual((await turn(0, '继续')).output, {});

  ({ items } = await store.listItems({ workspace: WS }, opts));
  assert.equal(items.length, 1);
  assert.equal(items[0].prompts.length, 2);
  assert.equal(items[0].prompts[1].text, real2);

  // Disabling autoCaptureEnabled stops PreInvocation from creating new cards
  await store.updateSettings({ autoCaptureEnabled: false }, opts);
  assert.deepEqual(
    (await runHook('PreInvocation', base('conv-disabled', { invocationNum: 0, lastUserInput: '关闭自动采集后的新需求' }), dataDir)).output,
    {},
  );
  assert.equal((await store.listItems({ workspace: WS }, opts)).total, 1);
});
