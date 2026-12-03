import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as store from '../lib/store.mjs';
import {
  normalizeWorkspaceKey, resolveDataDir, workspaceDisplayName,
  getStoreFilePath, getLockFilePath, getBrainDir, getSyncStatePath, getFeishuCachePath,
} from '../lib/paths.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-store-'));
const WS = '/tmp/agy-kanban-test/proj';

test('paths: workspace normalization and data dir priority', () => {
  assert.equal(normalizeWorkspaceKey('file:///Users/me/My%20Proj/'), '/Users/me/My Proj');
  assert.equal(normalizeWorkspaceKey('~/code/x/'), path.join(os.homedir(), 'code/x'));
  assert.equal(normalizeWorkspaceKey(''), '__global__');
  assert.equal(normalizeWorkspaceKey(null), '__global__');
  assert.equal(normalizeWorkspaceKey('/'), '/');
  assert.equal(workspaceDisplayName('/a/b/proj'), 'proj');
  assert.equal(workspaceDisplayName('__global__'), '全局 / 未绑定项目');

  const saved = { ...process.env };
  try {
    for (const key of ['AGY_KANBAN_DATA_DIR', 'PLUGIN_DATA', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'ANTIGRAVITY_APP_DATA_DIR']) delete process.env[key];
    assert.equal(resolveDataDir(), path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-kanban'));
    process.env.PLUGIN_DATA = '/tmp/x/plugin_data/agy-powertools';
    assert.equal(resolveDataDir(), path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-kanban'), 'leaked foreign PLUGIN_DATA falls back to default');
    process.env.ANTIGRAVITY_APP_DATA_DIR = '/x/antigravity-cli';
    assert.equal(resolveDataDir(), '/x/antigravity-cli/plugin_data/agy-kanban', 'leaked foreign PLUGIN_DATA falls back to ANTIGRAVITY_APP_DATA_DIR');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = '/h/.gemini/antigravity/sidecar_data/agy-kanban/board/data';
    assert.equal(resolveDataDir(), '/h/.gemini/antigravity/plugin_data/agy-kanban', 'leaked foreign PLUGIN_DATA falls back to ANTIGRAVITY_EXECUTABLE_DATA_DIR');
    process.env.PLUGIN_DATA = '${PLUGIN_DATA}';
    assert.equal(resolveDataDir(), '/h/.gemini/antigravity/plugin_data/agy-kanban', 'unexpanded placeholder ignored');
    process.env.PLUGIN_DATA = '/p/plugin_data/agy-kanban/';
    assert.equal(resolveDataDir(), '/p/plugin_data/agy-kanban', 'matching PLUGIN_DATA basename is accepted');
    process.env.AGY_KANBAN_DATA_DIR = '/k/data';
    assert.equal(resolveDataDir(), '/k/data');
    assert.equal(resolveDataDir({ dataDir: '/o/data' }), '/o/data');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('add: defaults, ids, workspace registration, duplicate reuse, validation', async () => {
  const opts = { dataDir: tmp() };
  const { item } = await store.addItem({ title: '  登录   页面 ', workspace: `file://${WS}/`, conversationId: 'conv-1', tags: 'ui, auth', acceptanceCriteria: ['能登录', '错误提示'] }, opts);
  assert.equal(item.id, 'REQ-001');
  assert.equal(item.title, '登录 页面');
  assert.equal(item.status, 'todo');
  assert.equal(item.priority, 'p2');
  assert.equal(item.workspaceKey, WS);
  assert.deepEqual(item.tags, ['ui', 'auth']);
  assert.equal(item.acceptanceCriteria.length, 2);
  assert.equal(item.sessions[0].conversationId, 'conv-1');
  assert.equal(item.source, 'manual');

  const dup = await store.addItem({ title: '登录 页面', workspace: WS }, opts);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.item.id, 'REQ-001');
  const forced = await store.addItem({ title: '登录 页面', workspace: WS, allowDuplicate: true, author: 'agent' }, opts);
  assert.equal(forced.item.id, 'REQ-002');
  assert.equal(forced.item.source, 'agent');
  const other = await store.addItem({ title: '登录 页面', workspace: '/elsewhere' }, opts);
  assert.equal(other.duplicate, undefined, 'other workspace is not a duplicate');

  await assert.rejects(store.addItem({ title: '   ' }, opts), { code: 'invalid' });
  await assert.rejects(store.addItem({ title: 'x', status: 'nope' }, opts), { code: 'invalid' });
  await assert.rejects(store.addItem({ title: 'x', priority: 'p9' }, opts), { code: 'invalid' });
  await assert.rejects(store.addItem({ title: 'x'.repeat(201) }, opts), { code: 'invalid' });

  const data = await store.readStore(opts);
  assert.equal(data.version, 2);
  assert.equal(data.nextSeq, 4);
  assert.equal(data.workspaces[WS].name, 'proj');
  assert.equal((await store.getItem('req-1', opts)).id, 'REQ-001');
  assert.equal((await store.getItem('3', opts)).id, 'REQ-003');
  assert.equal(await store.getItem('REQ-999', opts), null);
});

test('lifecycle: start/note/block/review/complete/archive with timestamps and progress', async () => {
  const opts = { dataDir: tmp() };
  const { item } = await store.addItem({ title: 'A', workspace: WS, acceptanceCriteria: ['c1', 'c2'] }, opts);
  const started = await store.startItem(item.id, { nextStep: '写表单', note: '开工', conversationId: 'conv-a', sessionTitle: '会话A', author: 'agent' }, opts);
  assert.equal(started.item.status, 'doing');
  assert.ok(started.item.startedAt);
  assert.equal(started.wipCount, 1);
  assert.equal(started.wipWarning, '');
  assert.equal(started.item.sessions[0].role, 'primary');
  assert.equal(started.item.progress.at(-1).text, '开工');
  assert.equal(started.item.progress.at(-1).kind, 'status');

  const noted = await store.addNote(item.id, { note: '表单完成', nextStep: '接 API', acceptanceCriteriaUpdates: [{ index: 0, done: true }, { text: 'c3' }], addFiles: ['/a.js', '/a.js'], conversationId: 'conv-b' }, opts);
  assert.equal(noted.item.nextStep, '接 API');
  assert.deepEqual(noted.item.acceptanceCriteria.map(entry => entry.done), [true, false, false]);
  assert.deepEqual(noted.item.relatedFiles, ['/a.js']);
  assert.equal(noted.item.sessions.length, 2);
  assert.equal(noted.item.sessions.find(session => session.conversationId === 'conv-b').role, 'related');
  await assert.rejects(store.addNote(item.id, {}, opts), { code: 'invalid' });

  await assert.rejects(store.blockItem(item.id, { blocker: ' ' }, opts), { code: 'invalid' });
  const blocked = await store.blockItem(item.id, { blocker: '等接口' }, opts);
  assert.equal(blocked.item.status, 'blocked');
  assert.equal(blocked.item.blocker, '等接口');
  const review = await store.reviewItem(item.id, { note: '已实现' }, opts);
  assert.equal(review.item.status, 'review');
  assert.equal(review.item.blocker, '', 'blocker cleared when leaving blocked');
  const done = await store.completeItem(item.id, { checkAllCriteria: true, note: '验收通过' }, opts);
  assert.equal(done.item.status, 'done');
  assert.ok(done.item.completedAt);
  assert.equal(done.item.nextStep, '');
  assert.ok(done.item.acceptanceCriteria.every(entry => entry.done));

  const reopened = await store.updateItem(item.id, { status: 'todo' }, opts);
  assert.equal(reopened.item.completedAt, undefined);
  await store.completeItem(item.id, {}, opts);
  const none = await store.archiveItems({ archiveDoneOlderThanDays: 5 }, opts);
  assert.equal(none.count, 0);
  const archived = await store.archiveItems({ archiveDoneOlderThanDays: 0, workspace: WS }, opts);
  assert.deepEqual(archived.archivedIds, [item.id]);
  assert.equal((await store.listItems({ workspace: WS }, opts)).total, 0, 'archived hidden by default');
  assert.equal((await store.listItems({ workspace: WS, includeArchived: true }, opts)).total, 1);
  assert.equal((await store.listItems({ status: 'archived' }, opts)).total, 1);

  const { deletedId } = await store.deleteItem(item.id, opts);
  assert.equal(deletedId, item.id);
  await assert.rejects(store.deleteItem(item.id, opts), { code: 'not_found' });
  await assert.rejects(store.startItem('REQ-404', {}, opts), { code: 'not_found' });
});

test('progress capped at 50 and WIP warning above 3', async () => {
  const opts = { dataDir: tmp() };
  const { item } = await store.addItem({ title: 'cap', workspace: WS }, opts);
  for (let index = 0; index < 55; index += 1) await store.addNote(item.id, { note: `n${index}` }, opts);
  const full = await store.getItem(item.id, opts);
  assert.equal(full.progress.length, 50);
  assert.equal(full.progress.at(-1).text, 'n54');
  for (const title of ['w1', 'w2', 'w3']) { const added = await store.addItem({ title, workspace: WS }, opts); await store.startItem(added.item.id, {}, opts); }
  const fourth = await store.startItem(item.id, {}, opts);
  assert.equal(fourth.wipCount, 4);
  assert.match(fourth.wipWarning, /4/);
});

test('update, sessions link/unlink/touch, reorder', async () => {
  const opts = { dataDir: tmp() };
  const ids = [];
  for (const title of ['one', 'two', 'three']) ids.push((await store.addItem({ title, workspace: WS }, opts)).item.id);
  const updated = await store.updateItem(ids[0], { title: 'ONE', priority: 'P0', tags: ['x'], description: 'd', bogus: 1, note: '改名' }, opts);
  assert.equal(updated.item.title, 'ONE');
  assert.equal(updated.item.priority, 'p0');
  assert.deepEqual(updated.ignored, ['bogus']);
  assert.equal(updated.item.progress.at(-1).text, '改名');
  const moved = await store.updateItem(ids[2], { workspace: '/other' }, opts);
  assert.equal(moved.item.workspaceKey, '/other');
  await store.updateItem(ids[2], { workspace: WS }, opts);

  const linked = await store.linkSession(ids[1], { conversationId: 'c1', title: 'T1', role: 'primary' }, opts);
  assert.equal(linked.item.sessions[0].role, 'primary');
  const second = await store.linkSession(ids[1], { conversationId: 'c2', role: 'primary' }, opts);
  assert.deepEqual(second.item.sessions.map(session => session.role), ['related', 'primary'], 'single primary');
  await assert.rejects(store.linkSession(ids[1], {}, opts), { code: 'invalid' });

  const before = fs.statSync(getStoreFilePath(opts)).mtimeMs;
  assert.deepEqual(await store.touchSessionItems('unknown-conv', {}, opts), { touchedIds: [] });
  assert.equal(fs.statSync(getStoreFilePath(opts)).mtimeMs, before, 'no write when nothing linked');
  const later = new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual((await store.touchSessionItems('c1', { timestamp: later }, opts)).touchedIds, [ids[1]]);
  assert.equal((await store.getItem(ids[1], opts)).sessions[0].lastActiveAt, later);
  assert.deepEqual((await store.touchSessionItems('c1', { timestamp: later }, opts)).touchedIds, [], 'throttled');
  assert.equal((await store.listItems({ sessionId: 'c2' }, opts)).items[0].id, ids[1]);
  const unlinked = await store.unlinkSession(ids[1], 'c1', opts);
  assert.equal(unlinked.item.sessions.length, 1);

  const order = async () => (await store.listItems({ workspace: WS, status: 'todo' }, opts)).items.map(item => item.id);
  assert.deepEqual(await order(), ids);
  await store.reorderItem(ids[2], { beforeId: ids[0] }, opts);
  assert.deepEqual(await order(), [ids[2], ids[0], ids[1]]);
  await store.reorderItem(ids[2], { afterId: ids[0] }, opts);
  assert.deepEqual(await order(), [ids[0], ids[2], ids[1]]);
  const toDoing = await store.reorderItem(ids[1], { status: 'doing' }, opts);
  assert.equal(toDoing.item.status, 'doing');
  assert.equal(toDoing.item.progress.at(-1).kind, 'status');
  await store.reorderItem(ids[1], { status: 'todo', beforeId: ids[2] }, opts);
  assert.deepEqual(await order(), [ids[0], ids[1], ids[2]]);
  await assert.rejects(store.reorderItem(ids[1], { beforeId: 'REQ-404' }, opts), { code: 'not_found' });
});

test('list filters, workspaces counts, stale detection, brief and markdown export', async () => {
  const opts = { dataDir: tmp() };
  const a = (await store.addItem({ title: 'Alpha 登录', workspace: WS, priority: 'p1', tags: ['auth'], description: 'oauth flow' }, opts)).item;
  const b = (await store.addItem({ title: 'Beta', workspace: WS, priority: 'p0' }, opts)).item;
  const c = (await store.addItem({ title: 'Gamma', workspace: '/other/ws' }, opts)).item;
  await store.addItem({ title: 'Inbox idea', workspace: WS, status: 'inbox' }, opts);
  await store.startItem(a.id, { nextStep: '接 OAuth', conversationId: 'conv-x' }, opts);
  await store.blockItem(b.id, { blocker: '等设计稿' }, opts);

  assert.equal((await store.listItems({ query: 'oauth' }, opts)).items[0].id, a.id);
  assert.equal((await store.listItems({ tag: 'AUTH' }, opts)).total, 1);
  assert.equal((await store.listItems({ priority: 'p0' }, opts)).items[0].id, b.id);
  assert.equal((await store.listItems({ workspace: '/other/ws' }, opts)).total, 1);
  assert.equal((await store.listItems({ workspace: '/other/ws', allWorkspaces: true }, opts)).total, 4);
  assert.equal((await store.listItems({ statuses: ['doing', 'blocked'] }, opts)).total, 2);
  const limited = await store.listItems({ limit: 1 }, opts);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.total, 4);
  assert.ok(limited.workspaces.length >= 2);

  const workspaces = await store.listWorkspaces(opts);
  const proj = workspaces.find(entry => entry.key === WS);
  assert.deepEqual([proj.counts.doing, proj.counts.blocked, proj.counts.inbox, proj.counts.active], [1, 1, 1, 3]);
  assert.equal(workspaces[0].key, WS, 'workspace with doing items sorted first');

  const old = { status: 'doing', lastTouchedAt: new Date(Date.now() - 4 * 86_400_000).toISOString() };
  assert.equal(store.isItemStale(old), true);
  assert.equal(store.isItemStale(old, 5), false);
  assert.equal(store.isItemStale({ ...old, status: 'todo' }), false, 'only doing/blocked/review go stale');

  // Make "a" stale by rewriting its timestamp directly on disk.
  const raw = JSON.parse(fs.readFileSync(getStoreFilePath(opts), 'utf8'));
  raw.items.find(item => item.id === a.id).lastTouchedAt = old.lastTouchedAt;
  fs.writeFileSync(getStoreFilePath(opts), JSON.stringify(raw));
  assert.equal((await store.listItems({ staleOnly: true }, opts)).items[0].id, a.id);

  const brief = await store.getBrief({ workspace: `file://${WS}`, conversationId: 'conv-x' }, opts);
  assert.equal(brief.workspace.key, WS);
  assert.equal(brief.focus[0].id, a.id);
  assert.equal(brief.focus[0].nextStep, '接 OAuth');
  assert.equal(brief.blocked[0].blocker, '等设计稿');
  assert.equal(brief.inboxCount, 1);
  assert.equal(brief.sessionItems[0].id, a.id);
  assert.equal(brief.staleItems[0].id, a.id);
  assert.equal(brief.focus[0].progress, undefined, 'brief items are compact');
  assert.match(brief.markdown, /进行中/);
  assert.match(brief.markdown, /接 OAuth/);
  assert.match(brief.markdown, /等设计稿/);
  const empty = await store.getBrief({ workspace: '/nothing' }, opts);
  assert.match(empty.markdown, /暂无活跃需求/);
  assert.equal(c.workspaceKey, '/other/ws');

  const md = await store.exportMarkdown({}, opts);
  assert.match(md, /## proj/);
  assert.match(md, /## ws/);
  assert.match(md, /\*\*REQ-001\*\*/);
  const scoped = await store.exportMarkdown({ workspace: '/other/ws' }, opts);
  assert.doesNotMatch(scoped, /Alpha/);
});

test('corrupt store is backed up instead of silently lost', async () => {
  const opts = { dataDir: tmp() };
  fs.mkdirSync(opts.dataDir, { recursive: true });
  fs.writeFileSync(getStoreFilePath(opts), '{ not json');
  assert.deepEqual((await store.readStore(opts)).items, []);
  await store.addItem({ title: 'after corruption' }, opts);
  const backups = fs.readdirSync(opts.dataDir).filter(name => name.startsWith('store.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal((await store.readStore(opts)).items.length, 1);
});

test('stale lockfile is recovered; fresh lock blocks until released', async () => {
  const opts = { dataDir: tmp() };
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const lock = getLockFilePath(opts);
  fs.writeFileSync(lock, '{"pid":1}');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, past, past);
  const started = Date.now();
  await store.addItem({ title: 'recovers' }, opts);
  assert.ok(Date.now() - started < 2000);
  assert.equal(fs.existsSync(lock), false, 'lock released');

  fs.writeFileSync(lock, '{"pid":2}');
  setTimeout(() => fs.rmSync(lock, { force: true }), 300);
  const waitStart = Date.now();
  await store.addItem({ title: 'waits' }, opts);
  assert.ok(Date.now() - waitStart >= 250, 'waited for the live lock');
  assert.equal((await store.readStore(opts)).items.length, 2);
});

test('concurrent writers: in-process and across processes, no lost updates, unique ids', async () => {
  const opts = { dataDir: tmp() };
  await Promise.all(Array.from({ length: 25 }, (_, index) => store.addItem({ title: `local ${index}`, workspace: WS }, opts)));
  const storeUrl = pathToFileURL(path.join(ROOT, 'lib', 'store.mjs')).href;
  const script = `const s = await import(${JSON.stringify(storeUrl)});
    const tag = process.argv[1];
    await Promise.all(Array.from({ length: 15 }, (_, i) => s.addItem({ title: tag + ' ' + i, workspace: ${JSON.stringify(WS)} }, { dataDir: ${JSON.stringify(opts.dataDir)} })));`;
  const runChild = tag => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, tag], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(stderr))));
  });
  await Promise.all([runChild('p1'), runChild('p2'), runChild('p3'), runChild('p4'),
    Promise.all(Array.from({ length: 10 }, (_, index) => store.addNote('REQ-001', { note: `n${index}` }, opts)))]);
  const data = await store.readStore(opts);
  assert.equal(data.items.length, 25 + 60);
  assert.equal(new Set(data.items.map(item => item.id)).size, data.items.length);
  assert.equal(data.nextSeq, 86);
  assert.equal(data.items.find(item => item.id === 'REQ-001').progress.length, 10);
  assert.equal(fs.existsSync(getLockFilePath(opts)), false);
  assert.deepEqual(fs.readdirSync(opts.dataDir).filter(name => name.endsWith('.tmp')), []);
});

test('paths: getBrainDir priority and getSyncStatePath', () => {
  const saved = { ...process.env };
  try {
    for (const key of ['AGY_KANBAN_BRAIN_DIR', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'ANTIGRAVITY_APP_DATA_DIR']) delete process.env[key];
    assert.equal(getBrainDir(), path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
    process.env.ANTIGRAVITY_APP_DATA_DIR = '/x/antigravity-ide';
    assert.equal(getBrainDir(), '/x/antigravity-ide/brain');
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = '/h/.gemini/antigravity/sidecar_data/agy-kanban/board/data';
    assert.equal(getBrainDir(), '/h/.gemini/antigravity/brain');
    process.env.AGY_KANBAN_BRAIN_DIR = '/custom/brain';
    assert.equal(getBrainDir(), '/custom/brain');
    assert.equal(getBrainDir({ brainDir: '/opt/brain' }), '/opt/brain');
    assert.equal(getSyncStatePath({ dataDir: '/o/data' }), '/o/data/sync-state.json');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('store normalizes legacy v2 records and manages settings', async () => {
  const opts = { dataDir: tmp() };
  fs.mkdirSync(opts.dataDir, { recursive: true });
  fs.writeFileSync(getStoreFilePath(opts), JSON.stringify({
    version: 2,
    nextSeq: 2,
    workspaces: {},
    items: [{ id: 'REQ-001', workspaceKey: WS, title: '旧卡片', status: 'todo', priority: 'p2', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
  }));

  const data = await store.readStore(opts);
  assert.deepEqual(data.dismissedRefs, []);
  assert.deepEqual(data.settings, { autoCaptureEnabled: true, autoCaptureMode: 'per-conversation' });
  assert.equal(data.items[0].originalPrompt, '');
  assert.deepEqual(data.items[0].prompts, []);
  assert.equal(data.items[0].autoCaptured, false);

  assert.deepEqual(await store.getSettings(opts), { autoCaptureEnabled: true, autoCaptureMode: 'per-conversation' });
  const updated = await store.updateSettings({ autoCaptureEnabled: false, autoCaptureMode: 'per-prompt' }, opts);
  assert.deepEqual(updated.settings, { autoCaptureEnabled: false, autoCaptureMode: 'per-prompt' });
  assert.deepEqual(await store.getSettings(opts), { autoCaptureEnabled: false, autoCaptureMode: 'per-prompt' });

  await assert.rejects(store.updateSettings({ autoCaptureEnabled: 'yes' }, opts), { code: 'invalid' });
  await assert.rejects(store.updateSettings({ autoCaptureMode: 'bogus' }, opts), { code: 'invalid' });
});

test('captureUserPrompt: per-conversation, per-prompt, dedup, live promotion, done protection, dismissedRefs, splitPromptToItem', async () => {
  const opts = { dataDir: tmp() };
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 4 * 86_400_000).toISOString();

  // Noise ignored
  assert.deepEqual(await store.captureUserPrompt({ text: '好的', conversationId: 'c1', workspace: WS }, opts), { action: 'ignored', reason: 'noise' });

  // First live prompt creates doing card with verbatim originalPrompt
  const c1 = await store.captureUserPrompt({
    text: '<USER_REQUEST>\n帮我给登录接口加上限流和错误日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>',
    conversationId: 'c1',
    conversationTitle: '登录限流',
    workspace: WS,
    ts: now,
    isLive: true,
  }, opts);
  assert.equal(c1.action, 'created');
  assert.equal(c1.item.status, 'doing');
  assert.equal(c1.item.autoCaptured, true);
  assert.equal(c1.item.source, 'auto-prompt');
  assert.equal(c1.item.sourceRef, 'conv:c1');
  assert.equal(c1.item.originalPrompt, '帮我给登录接口加上限流和错误日志');
  assert.equal(c1.item.prompts.length, 1);

  // Transcript sync of same prompt (with stepIndex) deduplicates and backfills stepIndex
  const dup = await store.captureUserPrompt({
    text: '帮我给登录接口加上限流和错误日志',
    conversationId: 'c1',
    workspace: WS,
    ts: now,
    stepIndex: '0',
    isLive: false,
  }, opts);
  assert.equal(dup.action, 'duplicate');
  assert.equal(dup.item.id, c1.item.id);
  assert.equal(dup.item.prompts[0].stepIndex, '0');

  // Move card to review, then send live follow-up -> appends & moves back to doing
  await store.reviewItem(c1.item.id, { note: '初版完成' }, opts);
  const appended = await store.captureUserPrompt({
    text: '另外补充一下 IP 白名单配置',
    conversationId: 'c1',
    workspace: WS,
    ts: new Date(Date.now() + 1000).toISOString(),
    stepIndex: '12',
    isLive: true,
  }, opts);
  assert.equal(appended.action, 'appended');
  assert.equal(appended.item.status, 'doing');
  assert.equal(appended.item.prompts.length, 2);
  assert.equal(appended.item.originalPrompt, '帮我给登录接口加上限流和错误日志');

  // summarizeItem & getBrief include originalPrompt, promptsCount, latestPrompt; search matches originalPrompt
  const sum = store.summarizeItem(appended.item);
  assert.equal(sum.originalPrompt, '帮我给登录接口加上限流和错误日志');
  assert.equal(sum.promptsCount, 2);
  assert.equal(sum.latestPrompt, '另外补充一下 IP 白名单配置');
  const brief = await store.getBrief({ workspace: WS, conversationId: 'c1' }, opts);
  assert.equal(brief.focus[0].promptsCount, 2);
  assert.equal(brief.focus[0].latestPrompt, '另外补充一下 IP 白名单配置');
  assert.equal((await store.listItems({ workspace: WS, query: 'IP 白名单' }, opts)).total, 1);

  // Split second prompt into standalone todo card
  const split = await store.splitPromptToItem(c1.item.id, appended.item.prompts[1].id, opts);
  assert.equal(split.item.status, 'todo');
  assert.equal(split.item.workspaceKey, WS);
  assert.equal(split.item.originalPrompt, '另外补充一下 IP 白名单配置');
  assert.equal(split.item.sourceRef, `split:${c1.item.id}:${appended.item.prompts[1].id}`);
  assert.equal(split.sourceItem.prompts.length, 1);

  // Splitting the only remaining prompt keeps it on sourceItem
  const splitOnly = await store.splitPromptToItem(c1.item.id, split.sourceItem.prompts[0].id, opts);
  assert.equal(splitOnly.sourceItem.prompts.length, 1);
  assert.equal(splitOnly.sourceItem.originalPrompt, '帮我给登录接口加上限流和错误日志');

  // Complete c1 -> re-syncing step 0 does NOT resurrect; new step 30 creates fresh card with promptRef
  await store.completeItem(c1.item.id, { note: '已上线' }, opts);
  const resyncDone = await store.captureUserPrompt({
    text: '帮我给登录接口加上限流和错误日志',
    conversationId: 'c1',
    workspace: WS,
    stepIndex: '0',
    isLive: false,
  }, opts);
  assert.equal(resyncDone.action, 'duplicate');
  const freshAfterDone = await store.captureUserPrompt({
    text: '再帮我做一个限流监控面板',
    conversationId: 'c1',
    workspace: WS,
    stepIndex: '30',
    isLive: true,
  }, opts);
  assert.equal(freshAfterDone.action, 'created');
  assert.equal(freshAfterDone.item.sourceRef, 'prompt:c1:30');

  // Delete an auto-captured card -> adds to dismissedRefs -> non-live sync ignored, live still allowed
  const oldCard = await store.captureUserPrompt({
    text: '清理三天前的测试数据',
    conversationId: 'c-old',
    workspace: WS,
    ts: old,
    updatedAt: old,
    isLive: false,
  }, opts);
  assert.equal(oldCard.action, 'created');
  assert.equal(oldCard.item.status, 'todo');
  await store.deleteItem(oldCard.item.id, opts);
  const afterDelete = await store.readStore(opts);
  assert.ok(afterDelete.dismissedRefs.includes('conv:c-old'));
  const ignoredSync = await store.captureUserPrompt({
    text: '清理三天前的测试数据',
    conversationId: 'c-old',
    workspace: WS,
    ts: old,
    isLive: false,
  }, opts);
  assert.deepEqual(ignoredSync, { action: 'ignored', reason: 'dismissed' });
  const liveAgain = await store.captureUserPrompt({
    text: '清理三天前的测试数据',
    conversationId: 'c-old',
    workspace: WS,
    isLive: true,
  }, opts);
  assert.equal(liveAgain.action, 'created');

  // per-prompt mode creates distinct cards per prompt and deduplicates repeats
  const p1 = await store.captureUserPrompt({
    text: '需求甲：增加健康检查接口',
    conversationId: 'c-multi',
    workspace: WS,
    stepIndex: '0',
    mode: 'per-prompt',
    isLive: false,
    ts: now,
  }, opts);
  const p2 = await store.captureUserPrompt({
    text: '需求乙：增加 Prometheus 指标',
    conversationId: 'c-multi',
    workspace: WS,
    stepIndex: '5',
    mode: 'per-prompt',
    isLive: false,
    ts: now,
  }, opts);
  const p2Dup = await store.captureUserPrompt({
    text: '需求乙：增加 Prometheus 指标',
    conversationId: 'c-multi',
    workspace: WS,
    stepIndex: '5',
    mode: 'per-prompt',
    isLive: false,
    ts: now,
  }, opts);
  assert.equal(p1.action, 'created');
  assert.equal(p2.action, 'created');
  assert.notEqual(p1.item.id, p2.item.id);
  assert.equal(p2Dup.action, 'duplicate');
  assert.equal(p2Dup.item.id, p2.item.id);

  // Disabled autoCaptureEnabled blocks capture unless force: true
  await store.updateSettings({ autoCaptureEnabled: false }, opts);
  assert.deepEqual(
    await store.captureUserPrompt({ text: '不会自动建卡的测试输入', conversationId: 'c-off', workspace: WS }, opts),
    { action: 'ignored', reason: 'disabled' },
  );
  const forced = await store.captureUserPrompt({ text: '强制提取的测试输入', conversationId: 'c-off', workspace: WS, force: true }, opts);
  assert.equal(forced.action, 'created');
});

test('Feishu linkage, idempotent import, status sync no-op, aiSummary & summarySource guards', async () => {
  const opts = { dataDir: tmp() };
  assert.equal(getFeishuCachePath({ dataDir: '/o/data' }), '/o/data/feishu-cache.json');

  // Legacy v2 defaults include aiSummary, summarySource, feishuTask
  fs.mkdirSync(opts.dataDir, { recursive: true });
  fs.writeFileSync(getStoreFilePath(opts), JSON.stringify({
    version: 2,
    nextSeq: 2,
    workspaces: {},
    items: [{ id: 'REQ-001', workspaceKey: WS, title: '旧卡片', status: 'todo', priority: 'p2', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
  }));
  const legacy = await store.getItem('REQ-001', opts);
  assert.equal(legacy.aiSummary, '');
  assert.equal(legacy.summarySource, '');
  assert.equal(legacy.feishuTask, null);

  // Manual updateItem sets summarySource='manual', explicit 'ai' is respected
  const manualEdit = await store.updateItem('REQ-001', { aiSummary: '手工整理的摘要' }, opts);
  assert.equal(manualEdit.item.summarySource, 'manual');
  const aiEdit = await store.updateItem('REQ-001', { aiSummary: 'AI 精炼摘要', summarySource: 'ai' }, opts);
  assert.equal(aiEdit.item.summarySource, 'ai');

  // captureUserPrompt populates heuristic aiSummary, and NEVER overwrites 'ai' or 'manual'
  const cap = await store.captureUserPrompt({
    text: '给看板增加飞书任务关联和摘要展示',
    conversationId: 'conv-sum',
    conversationTitle: '飞书联动',
    workspace: WS,
    isLive: true,
  }, opts);
  assert.equal(cap.item.summarySource, 'heuristic');
  assert.ok(cap.item.aiSummary.includes('飞书任务'));

  await store.updateItem(cap.item.id, { aiSummary: '锁定的人工摘要' }, opts);
  const afterFollowUp = await store.captureUserPrompt({
    text: '另外支持按清单过滤',
    conversationId: 'conv-sum',
    workspace: WS,
    isLive: true,
  }, opts);
  assert.equal(afterFollowUp.item.aiSummary, '锁定的人工摘要');
  assert.equal(afterFollowUp.item.summarySource, 'manual');

  // Bare DSH stub gets summarySource='conversation'
  const dshCap = await store.captureUserPrompt({
    text: 'session-11111111-2222-4333-8444-555555555555 指挥其完成任务',
    conversationId: 'conv-dsh',
    conversationTitle: '用量面板额度',
    workspace: WS,
    isLive: true,
  }, opts);
  assert.equal(dshCap.item.title, '用量面板额度');
  assert.equal(dshCap.item.aiSummary, '用量面板额度');
  assert.equal(dshCap.item.summarySource, 'conversation');

  // linkFeishuTask validation, URL sanitization, progress log
  await assert.rejects(store.linkFeishuTask('REQ-001', { guid: 'g1' }, opts), { code: 'invalid' });
  await assert.rejects(store.linkFeishuTask('REQ-001', { profile: 'team-work' }, opts), { code: 'invalid' });
  const linked = await store.linkFeishuTask('REQ-001', {
    guid: 'f-guid-1',
    profile: 'team-work',
    profileLabel: 'Alice · team-work',
    title: '飞书核心需求',
    url: 'https://applink.feishu.cn/client/todo/task?guid=f-guid-1',
    completed: false,
    tasklistGuid: 'tl-1',
    tasklistName: '主清单',
  }, opts);
  assert.equal(linked.item.feishuTask.guid, 'f-guid-1');
  assert.equal(linked.item.feishuTask.status, 'todo');
  assert.match(linked.item.progress.at(-1).text, /关联飞书任务：飞书核心需求/);

  // listItems feishuLinked filter & query matches aiSummary and feishuTask.title
  assert.equal((await store.listItems({ workspace: WS, feishuLinked: 'linked' }, opts)).total, 1);
  assert.equal((await store.listItems({ workspace: WS, feishuLinked: 'unlinked' }, opts)).total, 2);
  assert.equal((await store.listItems({ workspace: WS, query: 'AI 精炼摘要' }, opts)).items[0].id, 'REQ-001');
  assert.equal((await store.listItems({ workspace: WS, query: '飞书核心需求' }, opts)).items[0].id, 'REQ-001');

  // syncLinkedFeishuStatuses: no-op write when unchanged, updates only on actual diff
  const storePath = getStoreFilePath(opts);
  const mtimeBefore = fs.statSync(storePath).mtimeMs;
  const noop = await store.syncLinkedFeishuStatuses([{
    guid: 'f-guid-1',
    profile: 'team-work',
    title: '飞书核心需求',
    url: 'https://applink.feishu.cn/client/todo/task?guid=f-guid-1',
    completed: false,
    tasklistGuid: 'tl-1',
    tasklistName: '主清单',
  }], opts);
  assert.deepEqual(noop.updatedIds, []);
  assert.equal(fs.statSync(storePath).mtimeMs, mtimeBefore, 'must not write store when Feishu status unchanged');

  // Same guid in a DIFFERENT profile must NOT update team-work card
  const crossTenant = await store.syncLinkedFeishuStatuses([{
    guid: 'f-guid-1',
    profile: 'other-profile',
    title: '其他租户同名 GUID',
    completed: true,
  }], opts);
  assert.deepEqual(crossTenant.updatedIds, []);

  // Real change updates metadata without clobbering local status
  const synced = await store.syncLinkedFeishuStatuses([{
    guid: 'f-guid-1',
    profile: 'team-work',
    title: '飞书核心需求（已改名）',
    url: 'https://applink.feishu.cn/client/todo/task?guid=f-guid-1',
    completed: true,
    tasklistGuid: 'tl-1',
    tasklistName: '主清单',
    parentTaskGuid: 'f-parent',
    parentTitle: '总目标',
    subtaskCount: 2,
  }], opts);
  assert.deepEqual(synced.updatedIds, ['REQ-001']);
  const afterSync = await store.getItem('REQ-001', opts);
  assert.equal(afterSync.feishuTask.completed, true);
  assert.equal(afterSync.feishuTask.status, 'done');
  assert.equal(afterSync.feishuTask.parentTitle, '总目标');
  assert.equal(afterSync.status, 'todo', 'local status preserved so UI can show mismatch');

  // Brief & markdown export include aiSummary & feishuTask
  const brief = await store.getBrief({ workspace: WS }, opts);
  assert.match(brief.markdown, /\[飞书·已完成\]/);
  assert.match(brief.markdown, /AI 精炼摘要/);
  const md = await store.exportMarkdown({ workspace: WS }, opts);
  assert.match(md, /摘要：AI 精炼摘要/);
  assert.match(md, /飞书任务：\[飞书核心需求（已改名）\]/);

  // unlinkFeishuTask
  const unlinked = await store.unlinkFeishuTask('REQ-001', opts);
  assert.equal(unlinked.item.feishuTask, null);

  // importFeishuTaskAsCard is idempotent on (profile, guid)
  const imported1 = await store.importFeishuTaskAsCard({
    guid: 'f-imp-1',
    profile: 'team-work',
    profileLabel: 'Alice · team-work',
    title: '导入的任务',
    description: '任务描述详情',
    completed: false,
    url: 'https://applink.feishu.cn/client/todo/task?guid=f-imp-1',
  }, { workspace: WS, priority: 'p1' }, opts);
  assert.equal(imported1.existed, false);
  assert.equal(imported1.item.source, 'feishu');
  assert.equal(imported1.item.sourceRef, 'feishu:team-work:f-imp-1');
  assert.equal(imported1.item.status, 'todo');
  assert.equal(imported1.item.priority, 'p1');
  assert.equal(imported1.item.feishuTask.guid, 'f-imp-1');

  const imported2 = await store.importFeishuTaskAsCard({
    guid: 'f-imp-1',
    profile: 'team-work',
    title: '导入的任务',
  }, { workspace: WS }, opts);
  assert.equal(imported2.existed, true);
  assert.equal(imported2.item.id, imported1.item.id);

  // Completed Feishu task imports as done
  const importedDone = await store.importFeishuTaskAsCard({
    guid: 'f-imp-done',
    profile: 'team-work',
    title: '已完成飞书任务',
    completed: true,
  }, { workspace: WS }, opts);
  assert.equal(importedDone.item.status, 'done');

  // refreshItemSummary upgrades truncated autoCaptured title without touching originalPrompt
  const longOrig = '帮我重构整个认证模块，支持 OAuth2 PKCE 流程、自动刷新令牌、多工作区会话隔离与本地缓存回退';
  const rawStore = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  rawStore.items.push({
    id: 'REQ-099',
    workspaceKey: WS,
    title: '帮我重构整个认证模块…',
    originalPrompt: longOrig,
    prompts: [{ id: 'p1', ts: '2026-01-01T00:00:00.000Z', conversationId: 'c99', text: longOrig }],
    autoCaptured: true,
    aiSummary: '',
    summarySource: '',
    status: 'todo',
    priority: 'p2',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  fs.writeFileSync(storePath, JSON.stringify(rawStore, null, 2));
  const refreshed = await store.refreshItemSummary('REQ-099', { conversationTitle: '认证模块 OAuth2 重构' }, opts);
  assert.equal(refreshed.item.title, '认证模块 OAuth2 重构');
  assert.ok(refreshed.item.aiSummary.includes('认证模块'));
  assert.equal(refreshed.item.summarySource, 'heuristic');
  assert.equal(refreshed.item.originalPrompt, longOrig, 'originalPrompt untouched');
  assert.equal(refreshed.item.prompts[0].text, longOrig, 'prompts[] untouched');
});
