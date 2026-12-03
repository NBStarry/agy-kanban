import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { scanDshBacklog, importDshItems, decodeDshSlug } from '../lib/dsh-importer.mjs';
import * as store from '../lib/store.mjs';

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** Builds a fake ~/.dsh with the legacy backlog layout. */
function makeFixture() {
  const dshDir = tmp('agy-kanban-dsh-');
  const projectDir = tmp('agy-kanban-dsh-proj-');
  const hyphenParent = tmp('agy-kanban-dsh-slug-');
  const hyphenProject = path.join(hyphenParent, 'dsh-plugins');
  fs.mkdirSync(hyphenProject);
  const backlog = path.join(dshDir, 'storages', 'session_backlog', 'sessions');
  fs.mkdirSync(backlog, { recursive: true });
  const item = (id, title, status, extra = {}) => ({ id, title, details: `${title} 详情`, status, revision: 2, createdAt: '2026-11-02T09:40:00.000Z', updatedAt: '2026-11-02T10:00:00.000Z', ...extra });
  fs.writeFileSync(path.join(backlog, 'session-aaaa.json'), JSON.stringify({ version: 1, record: { items: [item('i1', '修复竞态', 'pending'), item('i2', '已完成的事', 'done')] } }, null, 2));
  fs.writeFileSync(path.join(backlog, 'bbbb.json'), JSON.stringify({ version: 1, record: { items: [item('i3', '无前缀会话的需求', 'pending', { details: 'x'.repeat(9000) })] } }));
  fs.writeFileSync(path.join(backlog, 'session-cccc.json'), JSON.stringify({ version: 1, record: { items: [item('i4', '找不到工作区', 'pending')] } }));
  fs.writeFileSync(path.join(backlog, 'session-broken.json'), '{ nope');
  fs.writeFileSync(path.join(backlog, 'notes.txt'), 'ignored');
  // workspace.json maps session-aaaa -> projectDir
  fs.writeFileSync(path.join(dshDir, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    tables: { workspaces: { w1: { path: projectDir, title: 'proj', sessionIds: ['session-aaaa'] } } },
  }));
  // bbbb is only discoverable via the sessions/<slug>/ folder layout (with a hyphenated dir name).
  const slug = `-${hyphenProject.split(path.sep).join('-')}--`;
  fs.mkdirSync(path.join(dshDir, 'sessions', slug, 'bbbb'), { recursive: true });
  return { dshDir, projectDir, hyphenProject };
}

function snapshot(dir) {
  const out = {};
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const stat = fs.statSync(full);
      if (entry.isDirectory()) { out[full] = `dir:${stat.mtimeMs}`; walk(full); } else out[full] = `${stat.mtimeMs}:${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}

test('slug decoding resolves hyphenated and unicode path segments', () => {
  const parent = tmp('agy-kanban-slug-');
  const target = path.join(parent, 'my-proj', '中文项目');
  fs.mkdirSync(target, { recursive: true });
  const encoded = target.split(path.sep).filter(Boolean).map(segment => [...segment].map(char => (char.codePointAt(0) > 127 ? `~${char.codePointAt(0).toString(16).toUpperCase()}` : char)).join('')).join('-');
  assert.equal(decodeDshSlug(`--${encoded}--`), target);
  assert.equal(decodeDshSlug('--Nope-does-not-exist--'), path.join('/', 'Nope', 'does', 'not', 'exist'));
});

test('scan maps workspaces, statuses and import markers without touching the DSH dir', async () => {
  const { dshDir, projectDir, hyphenProject } = makeFixture();
  const dataDir = tmp('agy-kanban-dsh-data-');
  const before = snapshot(dshDir);
  const scan = await scanDshBacklog({ dshDir }, { dataDir });
  assert.equal(scan.available, true);
  assert.equal(scan.sessionsScanned, 4);
  assert.equal(scan.items.length, 4);
  const byRef = Object.fromEntries(scan.items.map(entry => [entry.sourceRef, entry]));
  assert.equal(byRef['dsh:session-aaaa:i1'].workspaceKey, projectDir);
  assert.equal(byRef['dsh:session-aaaa:i1'].workspaceName, path.basename(projectDir));
  assert.equal(byRef['dsh:session-aaaa:i2'].status, 'done');
  assert.equal(byRef['dsh:bbbb:i3'].workspaceKey, hyphenProject, 'resolved from sessions/<slug> with hyphenated dir');
  assert.equal(byRef['dsh:session-cccc:i4'].workspaceKey, '__global__');
  assert.ok(scan.items.every(entry => entry.alreadyImported === false));
  assert.deepEqual(snapshot(dshDir), before, 'DSH directory untouched');

  const missing = await scanDshBacklog({ dshDir: path.join(dshDir, 'nope') }, { dataDir });
  assert.deepEqual([missing.available, missing.items.length], [false, 0]);
});

test('import is idempotent, maps fields, respects includeDone and selection, stays read-only', async () => {
  const { dshDir, projectDir } = makeFixture();
  const dataDir = tmp('agy-kanban-dsh-data-');
  const before = snapshot(dshDir);

  const first = await importDshItems({ dshDir }, { dataDir });
  assert.equal(first.imported.length, 3, 'pending items only by default');
  assert.ok(first.skipped.some(entry => entry.sourceRef === 'dsh:session-aaaa:i2' && entry.reason === 'done_excluded'));
  const imported = (await store.listItems({ tag: 'dsh-import' }, { dataDir })).items;
  const race = imported.find(item => item.sourceRef === 'dsh:session-aaaa:i1');
  assert.equal(race.status, 'todo');
  assert.equal(race.source, 'dsh-import');
  assert.equal(race.workspaceKey, projectDir);
  assert.equal(race.description, '修复竞态 详情');
  assert.equal(race.createdAt, '2026-11-02T09:40:00.000Z');
  assert.match(race.progress[0].text, /DSH 会话 session-aaaa/);
  assert.equal(imported.find(item => item.sourceRef === 'dsh:bbbb:i3').description.length, 8000, 'details truncated to the store limit');

  const second = await importDshItems({ dshDir, includeDone: true }, { dataDir });
  assert.deepEqual(second.imported.map(entry => entry.sourceRef), ['dsh:session-aaaa:i2']);
  assert.equal(second.imported[0].status, 'done');
  assert.equal(second.skipped.filter(entry => entry.reason === 'already_imported').length, 3);

  const third = await importDshItems({ dshDir, includeDone: true }, { dataDir });
  assert.equal(third.imported.length, 0);
  assert.equal((await store.readStore({ dataDir })).items.length, 4);

  const rescan = await scanDshBacklog({ dshDir }, { dataDir });
  assert.ok(rescan.items.every(entry => entry.alreadyImported));

  const selectiveData = tmp('agy-kanban-dsh-data-');
  const selective = await importDshItems({ dshDir, sourceRefs: ['dsh:session-cccc:i4', 'dsh:ghost:x'] }, { dataDir: selectiveData });
  assert.deepEqual(selective.imported.map(entry => entry.sourceRef), ['dsh:session-cccc:i4']);
  assert.ok(selective.skipped.some(entry => entry.sourceRef === 'dsh:ghost:x' && entry.reason === 'not_found'));

  const concurrentData = tmp('agy-kanban-dsh-data-');
  await Promise.all([importDshItems({ dshDir }, { dataDir: concurrentData }), importDshItems({ dshDir }, { dataDir: concurrentData })]);
  const refs = (await store.readStore({ dataDir: concurrentData })).items.map(item => item.sourceRef);
  assert.equal(refs.length, new Set(refs).size, 'no duplicates under concurrent imports');

  assert.deepEqual(snapshot(dshDir), before, 'DSH directory untouched after imports');
});
