import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindSession, readBindings, saveWorkspaceBinding } from '../lib/bindings.mjs';
import { loadFeishuWorkspace, readFeishuCache, writeFeishuCache } from '../lib/feishu.mjs';
import { runKanban } from '../lib/kanban.mjs';
import { runHook } from '../scripts/hook-runner.mjs';

test('acceptance reminder -> MCP completion -> cache + hooks -> reopen in original section', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-acceptance-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const profile = 'team-work', guid = 'task-acceptance', tasklistGuid = 'project-list';
  const sectionGuid = 'review-section', conversationId = 'session-acceptance', workspaceKey = '/tmp/agy-kanban-project';
  const tasklist = { profile, guid: tasklistGuid, name: '项目', sections: [{ guid: sectionGuid, name: '待验收', role: 'review' }] };
  const task = { profile, guid, title: '验收登录', tasklistGuid, sectionGuid, kanbanStatus: 'review', tasklistSections: [{ tasklistGuid, sectionGuid }] };
  writeFeishuCache({ tasks: [task], tasklists: [tasklist] }, { dataDir });
  await bindSession(conversationId, { profile, taskGuid: guid, tasklistGuid, title: task.title, workspaceKey, kanbanStatus: 'review' }, { dataDir });
  let completed = false;
  const writes = [];
  const runFile = (_command, args, _options, cb) => {
    assert.equal(args[args.indexOf('--profile') + 1], profile);
    assert.equal(args[args.indexOf('--as') + 1], 'user');
    const respond = data => cb(null, JSON.stringify({ ok: true, identity: 'user', data }), '');
    if (args[1] === 'tasks' && args[2] === 'get') return respond({ task: {
      guid, summary: task.title, status: completed ? 'done' : 'todo',
      tasklists: [{ tasklist_guid: tasklistGuid, section_guid: sectionGuid }],
    } });
    assert.ok(['+complete', '+reopen'].includes(args[1]), args.join(' '));
    writes.push(args[1]);
    completed = args[1] === '+complete';
    return respond({ status: completed ? 'done' : 'todo' });
  };
  const hook = lastUserInput => runHook('PreInvocation', { conversationId, workspacePaths: [workspaceKey], lastUserInput, invocationNum: 0 }, { dataDir });
  assert.match(JSON.stringify(await hook('验收通过')), /可能的验收表达.*kanban_complete/);
  assert.deepEqual(writes, []);
  const opts = { dataDir, runFile, source: 'mcp' };
  assert.equal((await runKanban('complete', { conversationId }, opts)).task.kanbanStatus, 'done');
  assert.equal(readFeishuCache({ dataDir }).tasks[0].kanbanStatus, 'done');
  assert.equal(readBindings({ dataDir }).sessions[conversationId].kanbanStatus, 'done');
  assert.deepEqual(await hook('可以了'), {});
  assert.equal((await runKanban('reopen', { conversationId }, opts)).task.kanbanStatus, 'review');
  assert.equal(readFeishuCache({ dataDir }).tasks[0].sectionGuid, sectionGuid);
  assert.match(JSON.stringify(await hook('继续验收')), /待验收/);
  assert.deepEqual(writes, ['+complete', '+reopen']);
});

test('refreshing one project preserves another project’s zero-network start brief', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-cross-project-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const profiles = ['alpha', 'beta'];
  for (const profile of profiles) {
    await saveWorkspaceBinding('/tmp/agy-project-' + profile, { profile, tasklistGuid: 'list-' + profile }, { dataDir });
  }
  const calls = [];
  const runFile = (_command, args, _options, cb) => {
    if (args[0] === 'profile') return cb(null, JSON.stringify(profiles.map(name => ({ name }))), '');
    const profile = args[args.indexOf('--profile') + 1];
    assert.ok(profiles.includes(profile));
    calls.push(profile);
    const rawTask = { guid: 'task-' + profile, summary: '未完成任务-' + profile, status: 'todo' };
    const respond = data => cb(null, JSON.stringify({ ok: true, identity: 'user', data }), '');
    switch (args.slice(1, 3).join(' ')) {
      case 'tasks list': case 'sections list': return respond({ items: [], has_more: false });
      case 'tasklists get': return respond({ tasklist: { guid: 'list-' + profile, name: '项目-' + profile } });
      case 'tasklists tasks': return respond({ items: [rawTask], has_more: false });
      default: assert.fail('unexpected mock call: ' + args.join(' '));
    }
  };
  await loadFeishuWorkspace({ profile: 'beta', tasklistGuid: 'list-beta', runFile }, { dataDir });
  calls.length = 0;
  await loadFeishuWorkspace({ profile: 'alpha', tasklistGuid: 'list-alpha', runFile }, { dataDir });
  assert.ok(calls.length > 0);
  assert.ok(calls.every(profile => profile === 'alpha'), 'refresh must not query the other account');
  const brief = await runHook('SessionStart', { conversationId: 'beta-session', workspacePaths: ['/tmp/agy-project-beta'] }, { dataDir });
  assert.match(JSON.stringify(brief), /未完成任务-beta/);
  assert.doesNotMatch(JSON.stringify(brief), /未完成任务-alpha/);
});
