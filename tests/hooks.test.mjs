import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bindSession, readBindings, saveWorkspaceBinding, updateTaskSessions } from '../lib/bindings.mjs';
import { writeFeishuCache } from '../lib/feishu.mjs';
import { appendActivity, readRecentActivity, hasInjectedSession, recordBoundTurn, recordUnboundTurn } from '../lib/activity.mjs';
import { formatResumeBrief, runHook as invokeHook } from '../scripts/hook-runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'scripts', 'hook-runner.mjs');
const WS = '/tmp/agy-kanban-hooks/proj';
const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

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

test('hooks.json commands run via sh -c with or without PLUGIN_ROOT', async t => {
  const dataDir = tmp(t);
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

const message = result => result.output.injectSteps?.[0]?.systemMessage?.systemMessage;
const binding = { profile: 'team', taskGuid: 'task-1', tasklistGuid: 'list-1', title: '验收登录', workspaceKey: WS, kanbanStatus: 'review' };

function seedCache(dataDir, tasks) {
  writeFeishuCache({
    tasklists: [{ guid: 'list-1', name: 'proj', profile: 'team', sections: [
      { guid: 'section-1', name: '待验收', role: 'review', kanbanStatus: 'review' },
    ] }],
    tasks: tasks.map(task => ({ profile: 'team', tasklistGuids: ['list-1'], ...task })),
  }, { dataDir });
}

function seedProfiles(dataDir) {
  const data = readBindings({ dataDir });
  data.profileRules = [{ prefix: '/mock/personal', profile: 'personal-alpha' }];
  fs.writeFileSync(path.join(dataDir, 'bindings.json'), JSON.stringify(data));
  return data;
}

test('SessionStart is cache-only, scoped to profile and project, and injects once', async t => {
  const dataDir = tmp(t);
  assert.deepEqual((await runHook('SessionStart', base('global-empty', { workspacePaths: [] }), dataDir)).output, {});
  const seeded = seedProfiles(dataDir);
  const newMatched = await runHook('SessionStart', base('new-ai-project', { workspacePaths: ['/mock/personal/TileTrace'] }), dataDir);
  const newMatchedText = message(newMatched);
  assert.match(newMatchedText, /TileTrace.*personal-alpha.*kanban Skill.*kanban_add.*无需确认/);
  assert.ok(newMatchedText.length <= 600);
  assert.deepEqual(readBindings({ dataDir }), seeded);
  assert.deepEqual((await runHook('SessionStart', base('new-ai-project', { workspacePaths: ['/mock/personal/TileTrace'] }), dataDir)).output, {});
  await saveWorkspaceBinding(WS, binding, { dataDir });
  await bindSession('one', binding, { dataDir });
  seedCache(dataDir, [
    { guid: 'task-1', title: '登录验收', description: '## 最新结论（3 行）\n定了什么: 用缓存\n为什么: 离线\n下一步唯一动作: 复测' }, { guid: 'task-2', title: '导出页面' },
    { guid: 'task-3', title: '其他账号', profile: 'other' },
    { guid: 'task-4', title: '其他项目', tasklistGuids: ['list-other'] },
    { guid: 'task-5', title: '历史完成', completed: true },
  ]);
  const result = await runHook('SessionStart', base('one', { workspacePaths: ['file://' + WS + '/'] }), dataDir, { env: { AGY_KANBAN_LARK_CLI: '/nonexistent/mock' } });
  const text = message(result);
  assert.equal(result.code, 0);
  assert.deepEqual(Object.keys(result.output.injectSteps[0].systemMessage), ['systemMessage']);
  assert.match(text, /本会话绑定.*登录验收.*task-1/);
  assert.match(text, /task-1\]\n结论：用缓存｜下一步：复测/);
  assert.match(text, /待办.*导出页面/);
  assert.doesNotMatch(text, /其他账号|其他项目|历史完成/);
  assert.ok(text.length <= 600);
  assert.ok(hasInjectedSession('one', { dataDir }));
  assert.deepEqual((await runHook('SessionStart', base('one'), dataDir)).output, {});
  const unboundInMapped = await runHook('SessionStart', base('unbound-with-tasks'), dataDir);
  const unboundText = message(unboundInMapped);
  assert.match(unboundText, /导出页面/);
  assert.match(unboundText, /kanban_add.*kanban_start/);
  assert.ok(unboundText.length <= 600);
  const concurrent = await Promise.all(Array.from({ length: 3 }, () => runHook('SessionStart', base('race'), dataDir)));
  assert.equal(concurrent.filter(message).length, 1, 'concurrent hooks must not both inject');
  const otherResult = await runHook('SessionStart', base('other', { workspacePaths: ['/unrelated'] }), dataDir);
  const otherText = message(otherResult);
  assert.match(otherText, /unrelated.*未匹配默认飞书账号.*kanban Skill/);
  assert.doesNotMatch(otherText, /登录验收|导出页面|其他账号|其他项目|历史完成/);
  assert.equal(fs.existsSync(path.join(dataDir, 'store.json')), false);
});

test('PreInvocation deduplicates visibility but surfaces acceptance without changing review', async t => {
  const dataDir = tmp(t);
  await bindSession('session', binding, { dataDir });
  const turn = (lastUserInput, invocationNum = 0) => runHook('PreInvocation', base('session', { lastUserInput, invocationNum }), dataDir);
  assert.deepEqual((await turn('验收通过', 1)).output, {});
  assert.match(message(await turn('还有什么要做？')), /验收登录.*task-1.*待验收.*询问/);
  assert.deepEqual((await turn('继续核验')).output, {});
  assert.match(message(await turn('验收通过')), /可能的验收表达.*kanban_complete/);
  assert.match(message(await turn('looks good')), /可能的验收表达/);
  const session = readBindings({ dataDir }).sessions.session;
  assert.equal(session.kanbanStatus, 'review');
  assert.equal(session.lastNotifiedKey, 'team:task-1:review');
  await updateTaskSessions('team', 'task-1', { kanbanStatus: 'doing' }, { dataDir });
  assert.match(message(await turn('继续核验')), /进行中/);
  seedCache(dataDir, [{ guid: 'task-1', title: '验收登录', completed: true }]);
  assert.deepEqual((await turn('验收通过')).output, {});
  assert.equal(readBindings({ dataDir }).sessions.session.lastNotifiedKey, '');
});

test('concurrent processes preserve hook counters, injections and activity through compaction', async t => {
  const dataDir = tmp(t);
  const log = path.join(dataDir, 'activity.jsonl');
  const row = JSON.stringify({ conversationId: 'prior', event: 'Stop', terminationReason: 'x'.repeat(80) });
  fs.writeFileSync(log, (row + '\n').repeat(599));
  const script = [
    "import { appendActivity, recordBoundTurn, recordUnboundTurn, markInjectedSession } from './lib/activity.mjs';",
    'const opts = { dataDir: process.argv[1] };',
    'const id = process.argv[2];',
    'markInjectedSession(id, opts);',
    'for (let i = 0; i < 8; i++) {',
    "  recordBoundTurn('bound', 'p:t:doing', { status: 'doing' }, opts);",
    "  recordUnboundTurn('unbound', {}, opts);",
    "  await appendActivity({ conversationId: id + '-' + i, event: 'Stop' }, opts);",
    '}',
  ].join('\n');
  const ids = Array.from({ length: 6 }, (_, i) => 'worker-' + i);
  await Promise.all(ids.map(id => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, dataDir, id], { cwd: ROOT })));
  const expected = ids.flatMap(id => Array.from({ length: 8 }, (_, i) => id + '-' + i));
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'hook-state.json'), 'utf8'));
  assert.equal(state.bound.bound.turns, expected.length);
  assert.equal(state.turns.unbound.count, expected.length);
  for (const id of ids) assert.ok(hasInjectedSession(id, { dataDir }));
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 400 + expected.length - 2);
  assert.deepEqual(rows.map(r => r.conversationId).filter(id => id !== 'prior').sort(), expected.sort());
  const files = ['activity.jsonl', 'hook-state.json', 'injected-sessions.json'];
  assert.deepEqual(fs.readdirSync(dataDir).sort(), files);
  for (const file of files) assert.equal(fs.statSync(path.join(dataDir, file)).mode & 0o777, 0o600);
});

test('recent activity reuses only matching path, size and timestamp and protects existing logs', async t => {
  const opts = { dataDir: tmp(t) };
  const file = path.join(opts.dataDir, 'activity.jsonl');
  const other = { dataDir: tmp(t) };
  const second = path.join(other.dataDir, 'activity.jsonl');
  await appendActivity(base('one'), opts);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  await appendActivity(base('two'), opts);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.copyFileSync(file, second);
  for (const target of [file, second]) fs.utimesSync(target, 1, 1);
  const reads = t.mock.method(fs, 'readFileSync');
  const first = await readRecentActivity({}, opts);
  first[0].workspacePaths.length = 0;
  assert.deepEqual((await readRecentActivity({}, opts))[0].workspacePaths, [WS]);
  assert.equal(reads.mock.callCount(), 1);
  await readRecentActivity({}, other);
  assert.equal(reads.mock.callCount(), 2);
  fs.utimesSync(second, 2, 2);
  await readRecentActivity({}, other);
  assert.equal(reads.mock.callCount(), 3);
  fs.appendFileSync(second, JSON.stringify({ conversationId: 'extra', ts: '2026' }) + '\n');
  fs.utimesSync(second, 2, 2);
  assert.equal((await readRecentActivity({}, other)).length, 3);
  assert.equal(reads.mock.callCount(), 4);
});

test('bound turn state resets by key, respects six-hour intervals and stays separate and bounded', t => {
  const opts = { dataDir: tmp(t) };
  const now = Date.parse('2026-12-17T10:00:00Z');
  const sixHours = 6 * 3600_000;
  const turn = (status, offset = 0) => recordBoundTurn('c', 'p:g:' + status, { status, boundAt: now, nowMs: now + offset }, opts);
  assert.equal(turn('review', sixHours - 1).shouldNudge, false);
  assert.equal(turn('review', sixHours).shouldNudge, true);
  assert.deepEqual(turn('doing'), { turns: 1, shouldNudge: false });
  assert.equal(turn('doing', sixHours).shouldNudge, true);
  assert.equal(turn('doing', 2 * sixHours - 1).shouldNudge, false);
  assert.equal(turn('doing', 2 * sixHours).shouldNudge, true);
  assert.equal(turn('done', sixHours).shouldNudge, false);
  assert.equal(turn('done', sixHours).shouldNudge, false);
  assert.equal(turn('done', sixHours).shouldNudge, true);
  assert.equal(turn('done', 2 * sixHours).shouldNudge, true);
  recordUnboundTurn('unbound', {}, opts);
  assert.equal(turn('done', 2 * sixHours).turns, 5);
  for (let i = 1; i <= 201; i++) recordBoundTurn('id-' + i, 'p:g:todo', { nowMs: now + 3 * sixHours + i, status: 'todo' }, opts);
  const state = JSON.parse(fs.readFileSync(path.join(opts.dataDir, 'hook-state.json'), 'utf8'));
  assert.equal(Object.keys(state.bound).length, 200);
  assert.equal(state.bound['id-1'], undefined);
  assert.equal(state.turns.unbound.count, 1);
  assert.deepEqual(fs.readdirSync(opts.dataDir), ['hook-state.json']);
  assert.equal(recordBoundTurn('bad', 'p:g:doing', {}, { dataDir: path.join(opts.dataDir, 'hook-state.json') }).shouldNudge, false);
});

test('PreInvocation counts only quiet user turns and nudges review/done on 3 and 11, doing on 12', async t => {
  const opts = { dataDir: tmp(t) };
  for (const status of ['review', 'doing', 'done']) {
    const turn = async (lastUserInput = '继续', invocationNum = 0) => {
      const output = await invokeHook('PreInvocation', base(status, { lastUserInput, invocationNum }), opts);
      return message({ output }) || '';
    };
    await bindSession(status, { ...binding, kanbanStatus: status }, opts);
    if (status !== 'done') assert.match(await turn(), /本会话绑定的飞书任务/);
    const snapshot = readBindings(opts).sessions[status];
    assert.equal(snapshot.lastNotifiedKey, snapshot.tasks[0].lastNotifiedKey);
    for (let i = 1; i <= 13; i++) {
      if (i === 3) {
        assert.equal(await turn('继续', 1), '');
        const acceptance = await turn('验收通过');
        if (status !== 'done') assert.match(acceptance, /可能的验收表达/);
        assert.doesNotMatch(acceptance, /漂移核对|锚定/);
      }
      const text = await turn();
      if (status === 'doing' && i === 12) assert.match(text, /需求看板必办 · 任务锚定.*本轮回复前.*新 PR.*kanban_list.*kanban_start.*kanban_add.*kanban_decision/);
      else if (status !== 'doing' && (i === 3 || i === 11)) {
        assert.match(text, status === 'done' ? /漂移核对.*已完成.*新工程/ : /漂移核对.*待验收.*新 PR.*非该老任务的验收收尾/);
        assert.match(text, /需求看板必办.*本轮回复前.*保留老任务不动.*kanban_list.*kanban_start.*kanban_add.*置顶显示.*同步进度或收口.*并附链接/);
      } else assert.equal(text, '');
    }
    assert.deepEqual(readBindings(opts).sessions[status], snapshot);
  }
});

test('old notified review and doing bindings nudge immediately and SessionStart counts secondary open tasks', async t => {
  const opts = { dataDir: tmp(t) };
  for (const status of ['review', 'doing']) {
    await bindSession(status, { ...binding, taskGuid: 'older' }, opts);
    await bindSession(status, { ...binding, kanbanStatus: status }, opts);
    const file = path.join(opts.dataDir, 'bindings.json');
    const data = readBindings(opts);
    const record = data.sessions[status];
    record.boundAt = record.tasks[0].boundAt = new Date(Date.now() - 7 * 3600_000).toISOString();
    record.lastNotifiedKey = record.tasks[0].lastNotifiedKey = 'team:task-1:' + status;
    fs.writeFileSync(file, JSON.stringify(data));
    const turn = () => invokeHook('PreInvocation', base(status, { invocationNum: 0, lastUserInput: '继续' }), opts);
    assert.match(message({ output: await turn() }), status === 'review' ? /漂移核对.*待验收/ : /锚定.*进行中/);
    assert.deepEqual(await turn(), {});
    const brief = message({ output: await invokeHook('SessionStart', base(status), opts) });
    assert.match(brief, /另有 1 项同会话未完成任务/);
    assert.ok(brief.length <= 600);
  }
});

test('PreInvocation nudges unbound multi-turn project sessions on turns 3 and 8 without touching bindings', async t => {
  const dataDir = tmp(t);
  const legacy = path.join(dataDir, 'store.json');
  fs.writeFileSync(legacy, 'legacy-sentinel');
  const seeded = seedProfiles(dataDir);
  const aiWs = ['/mock/personal/超级勇者村'];
  const turn = (id, invocationNum = 0, workspacePaths = aiWs) => runHook('PreInvocation', base(id, { invocationNum, workspacePaths, lastUserInput: '讨论一下地图系统' }), dataDir);
  assert.deepEqual((await turn('multi', 0)).output, {});
  assert.deepEqual((await turn('multi', 1)).output, {}); // tool sub-invocation does not count as a user turn
  assert.deepEqual((await turn('multi', 0)).output, {});
  const third = await turn('multi', 0);
  assert.match(message(third), /需求看板必办.*多轮对话.*超级勇者村.*personal-alpha.*本轮回复前立即核对.*无需询问.*同步进度或收口.*kanban_list.*kanban_start.*kanban_add.*kanban Skill/);
  for (let i = 4; i <= 7; i++) assert.deepEqual((await turn('multi')).output, {});
  assert.match(message(await turn('multi')), /此前或当前.*开发、PR、配置、脚本或文档改造.*查重.*kanban_start.*用纯文本填 decided\/why\/nextAction/);
  assert.deepEqual((await turn('multi')).output, {});
  const unmapped = () => turn('unmapped', 0, ['/mock/unmapped']);
  await unmapped();
  await unmapped();
  assert.match(message(await unmapped()), /需求看板必办.*未匹配默认账号.*非纯问答.*先确认一次飞书账号.*kanban_add.*用纯文本填.*nextAction.*附链接/);
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual((await turn('global-chat', 0, [])).output, {});
  }
  assert.deepEqual(readBindings({ dataDir }), seeded);
  assert.equal(fs.existsSync(path.join(dataDir, 'activity.jsonl')), false);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy-sentinel');
  // Corrupt hook-state.json fails open and recovers cleanly.
  fs.writeFileSync(path.join(dataDir, 'hook-state.json'), '{broken');
  assert.deepEqual((await turn('recover', 0)).output, {});
  assert.deepEqual((await turn('recover', 0)).output, {});
  assert.match(message(await turn('recover', 0)), /多轮对话.*超级勇者村/);
  // Binding a session before turn 3 switches cleanly to bound visibility and suppresses the unbound nudge.
  assert.deepEqual((await turn('bound-early', 0)).output, {});
  assert.deepEqual((await turn('bound-early', 0)).output, {});
  await bindSession('bound-early', binding, { dataDir });
  const boundTurn = await turn('bound-early', 0);
  assert.match(message(boundTurn), /本会话绑定的飞书任务.*task-1/);
  assert.doesNotMatch(message(boundTurn), /尚未绑定/);
});

test('unbound cooldown starts only after the first nudge and resets the five-turn interval', t => {
  const opts = { dataDir: tmp(t) };
  const start = Date.now();
  const hour = 3600_000;
  const turn = offset => recordUnboundTurn('new', { nowMs: start + offset }, opts).shouldNudge;
  assert.equal(turn(0), false);
  assert.equal(turn(2 * hour), false);
  assert.equal(turn(2 * hour), true);
  assert.equal(turn(3 * hour - 1), false);
  assert.equal(turn(3 * hour), true);
  for (let i = 1; i <= 4; i++) assert.equal(turn(3 * hour + i), false);
  assert.equal(turn(3 * hour + 5), true);
});

test('legacy nudged sessions resume from their last timestamp and count without migration', t => {
  const opts = { dataDir: tmp(t) };
  const nowMs = Date.now();
  const legacy = { count: 3, nudged: true, updatedAt: new Date(nowMs - 2 * 3600_000).toISOString() };
  const turns = { old: legacy, recent: { ...legacy, updatedAt: new Date(nowMs).toISOString() } };
  fs.writeFileSync(path.join(opts.dataDir, 'hook-state.json'), JSON.stringify({ turns }));
  const turn = id => recordUnboundTurn(id, { nowMs }, opts);
  assert.deepEqual(turn('old'), { count: 4, shouldNudge: true });
  assert.deepEqual(turn('old'), { count: 5, shouldNudge: false });
  for (let count = 4; count <= 8; count++) assert.deepEqual(turn('recent'), { count, shouldNudge: count === 8 });
});

test('ordinary prompts and child conversations never modify either card or binding files', async t => {
  const dataDir = tmp(t);
  const legacy = path.join(dataDir, 'store.json');
  fs.writeFileSync(legacy, 'legacy-sentinel');
  assert.deepEqual((await runHook('PreInvocation', base('ordinary', { invocationNum: 0, lastUserInput: '修复登录错误' }), dataDir)).output, {});
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.deepEqual((await runHook(event, base('child', { parentConversationId: 'parent' }), dataDir)).output, {});
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'bindings.json')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'activity.jsonl')), false);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy-sentinel');
});

test('Stop logs activity and touches only its bound session without continuing', async t => {
  const dataDir = tmp(t);
  await bindSession('one', binding, { dataDir });
  await bindSession('other', binding, { dataDir });
  const before = readBindings({ dataDir }).sessions;
  const result = await runHook('Stop', base('one', { terminationReason: 'NO_TOOL_CALL' }), dataDir);
  assert.deepEqual(result.output, {});
  const after = readBindings({ dataDir }).sessions;
  assert.ok(after.one.lastActiveAt > before.one.lastActiveAt);
  assert.equal(after.one.lastActiveAt, after.one.tasks[0].lastActiveAt);
  assert.deepEqual(after.other, before.other);
  assert.equal((await readRecentActivity({}, { dataDir }))[0].lastEvent, 'Stop');
  assert.ok(result.ms < 1500);
});

test('fail-open: invalid stdin, unknown event, corrupt bindings and bad data directory', async t => {
  const dataDir = tmp(t);
  const garbage = await runHook('SessionStart', null, dataDir, { rawInput: 'not json' });
  assert.deepEqual(garbage.output, {});
  assert.equal(garbage.code, 0);
  assert.deepEqual((await runHook('PostToolUse', base('unknown'), dataDir)).output, {});
  const blocker = path.join(dataDir, 'bindings.json');
  fs.writeFileSync(blocker, 'broken');
  assert.deepEqual((await runHook('PreInvocation', base('corrupt', { invocationNum: 0 }), dataDir)).output, {});
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'broken');
  assert.deepEqual((await runHook('Stop', base('broken'), path.join(blocker, 'data'))).output, {});
});

test('brief remains bounded even with very long task titles', () => {
  const long = 'x'.repeat(10_000);
  const doing = { title: '任务', guid: 't1', kanbanStatus: 'doing', latestDecision: { nextAction: long } };
  const brief = formatResumeBrief({ tasks: [doing, doing] }, 900);
  assert.equal(brief.match(/｜下一步：/g)?.length, 1);
  assert.ok(brief.length <= 600);
  const text = formatResumeBrief({ workspaceName: long, session: { ...binding, title: long }, tasks: Array.from({ length: 20 }, () => ({ guid: long, title: long, kanbanStatus: 'doing' })) });
  assert.ok(text.length <= 600);
  assert.match(text, /task-1/);
  assert.match(text, /kanban_complete/);
  assert.equal(formatResumeBrief(), '');
});

test('hook-runner ignores foreign PLUGIN_DATA', async t => {
  const fakeApp = tmp(t);
  const foreignDir = path.join(fakeApp, 'plugin_data', 'agy-powertools');
  const kanbanDir = path.join(fakeApp, 'plugin_data', 'agy-kanban');
  await bindSession('conv-leak', binding, { dataDir: kanbanDir });
  const result = await runHook('SessionStart', base('conv-leak'), '', {
    env: { PLUGIN_DATA: foreignDir, ANTIGRAVITY_APP_DATA_DIR: fakeApp },
  });
  assert.match(message(result), /task-1/);
  assert.equal(fs.existsSync(foreignDir), false);
  assert.ok(fs.existsSync(path.join(kanbanDir, 'activity.jsonl')));
});
