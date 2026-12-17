import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { bindSession, findTaskSessions, mutateBindings, readBindings, resolveWorkspaceProfile, saveWorkspaceBinding, sessionBindings, unbindSessionTask, updateTaskSessions } from '../lib/bindings.mjs';
import { getBindingsFilePath, getLockFilePath } from '../lib/paths.mjs';

function options(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-bindings-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir };
}

test('longest directory prefix, explicit override, no cross-tenant fallback or reseeding', async t => {
  const opts = options(t);
  const team = '/Users/hanzebei/Documents/4Paradigm/具身智能团队';
  const ai = '/Users/hanzebei/Documents/AI_Projects';
  let data = readBindings(opts);
  assert.equal(resolveWorkspaceProfile(team, data), 'jushen-team');
  assert.equal(resolveWorkspaceProfile('file://' + encodeURI(team) + '/phanthymotus/', data), 'jushen-team');
  assert.equal(resolveWorkspaceProfile(team + '-other/proj', data), null);
  assert.equal(resolveWorkspaceProfile(ai + '/proj', data), 'cli_aa8b0bc29a781cd4');
  assert.equal(resolveWorkspaceProfile('/not-configured', data), null);
  await mutateBindings(b => b.profileRules.push({ prefix: ai + '/proj', profile: 'another' }), opts);
  assert.equal(resolveWorkspaceProfile(ai + '/proj/child', readBindings(opts)), 'another');
  await saveWorkspaceBinding(ai + '/proj', { profile: 'manual', tasklistGuid: 'list' }, opts);
  assert.equal(resolveWorkspaceProfile(ai + '/proj', readBindings(opts)), 'manual');
  await mutateBindings(b => { b.profileRules = []; }, opts);
  assert.equal(resolveWorkspaceProfile(team, readBindings(opts)), null);
});

test('bindings are tenant-scoped; explicit unbind does not affect other associations', async t => {
  const opts = options(t);
  const binding = { profile: 'alpha', taskGuid: 'same', tasklistGuid: 'one', title: '标题', kanbanStatus: 'review', workspaceKey: '/proj' };
  await Promise.all(['a', 'b', '__proto__'].map(id => bindSession(id, binding, opts)));
  await bindSession('c', { ...binding, profile: 'beta' }, opts);
  await updateTaskSessions('alpha', 'same', { lastNotifiedKey: 'alpha:same:review' }, opts);
  await updateTaskSessions('alpha', 'same', { kanbanStatus: 'done', taskGuid: 'ignored' }, opts);
  await bindSession('b', null, opts);
  const found = findTaskSessions('alpha', 'same', readBindings(opts));
  assert.deepEqual(found.map(s => s.conversationId).sort(), ['__proto__', 'a']);
  assert.ok(found.every(s => s.kanbanStatus === 'done' && s.lastNotifiedKey === ''));
  assert.equal(readBindings(opts).sessions.c.kanbanStatus, 'review');
  assert.equal(Object.getPrototypeOf(readBindings(opts).sessions), null);
  assert.equal(fs.existsSync(path.join(opts.dataDir, 'store.json')), false);
});

test('v1 session retains unfinished tasks across tenants, promotes and updates only the matching task', async t => {
  const opts = options(t);
  const legacy = { profile: 'a', taskGuid: 'same', kanbanStatus: 'review', boundAt: '2025-01-01T00:00:00.000Z', lastNotifiedKey: 'a:same:review' };
  await mutateBindings(data => { data.sessions.c = legacy; }, opts);
  const current = () => readBindings(opts).sessions.c;
  assert.deepEqual(sessionBindings(current()), [legacy]);
  const other = { profile: 'b', taskGuid: 'same', kanbanStatus: 'doing' };
  await bindSession('c', other, opts);
  assert.equal(readBindings(opts).version, 1);
  assert.deepEqual(current().tasks[1], legacy);
  assert.deepEqual(findTaskSessions('a', 'same', readBindings(opts)), [{ ...legacy, conversationId: 'c' }]);
  await bindSession('c', legacy, opts);
  assert.equal(current().boundAt, legacy.boundAt);
  assert.equal(current().lastNotifiedKey, legacy.lastNotifiedKey);
  assert.equal(current().tasks.length, 2);
  await bindSession('c', other, opts);
  await updateTaskSessions('a', 'same', old => ({ title: old.profile, kanbanStatus: 'done' }), opts);
  assert.equal(current().tasks[1].lastNotifiedKey, '');
  assert.equal(current().tasks[1].title, 'a');
  assert.equal(current().kanbanStatus, 'doing');
  await unbindSessionTask('c', other, opts);
  const { tasks, ...mirror } = current();
  assert.deepEqual(mirror, tasks[0]);
  assert.equal(mirror.kanbanStatus, 'done');
  await bindSession('c', other, opts);
  assert.equal(current().tasks.length, 1);
  await assert.rejects(unbindSessionTask('c', legacy, opts), { code: 'binding_conflict' });
  for (let i = 0; i < 21; i++) await bindSession('c', { ...other, taskGuid: String(i) }, opts);
  assert.deepEqual(current().tasks.map(t => t.taskGuid), Array.from({ length: 20 }, (_, i) => String(20 - i)));
  await unbindSessionTask('c', { ...other, taskGuid: '12' }, opts);
  assert.equal(current().taskGuid, '20');
  assert.ok(!current().tasks.some(t => t.taskGuid === '12'));
  await bindSession('c', null, opts);
  assert.equal(current(), undefined);
});

test('concurrent process writers merge under store.lock and do not overwrite legacy store', async t => {
  const opts = options(t);
  const legacy = path.join(opts.dataDir, 'store.json');
  fs.writeFileSync(legacy, 'legacy data');
  fs.writeFileSync(getLockFilePath(opts), 'stale');
  fs.utimesSync(getLockFilePath(opts), 0, 0);
  const run = promisify(execFile);
  await Promise.all(Array.from({ length: 8 }, (_, i) => run(process.execPath, ['--input-type=module', '-e',
    'import { bindSession } from ' + JSON.stringify(new URL('../lib/bindings.mjs', import.meta.url).href) + '; await bindSession(process.argv[1], {profile:"profile", taskGuid:"task"}, {dataDir:process.argv[2]});',
    'session-' + i, opts.dataDir])));
  assert.equal(Object.keys(readBindings(opts).sessions).length, 8);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy data');
  assert.deepEqual(fs.readdirSync(opts.dataDir).sort(), ['bindings.json', 'store.json']);
});

test('invalid existing bindings are not silently reseeded or overwritten', async t => {
  const opts = options(t);
  const file = getBindingsFilePath(opts);
  fs.writeFileSync(file, JSON.stringify({ version: 99 }));
  await assert.rejects(saveWorkspaceBinding('/proj', { profile: 'alpha' }, opts), { code: 'bindings_invalid' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 99);
  assert.equal(fs.existsSync(getLockFilePath(opts)), false);
});
