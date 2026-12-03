// One-shot importer for the legacy DSH "session backlog" plugin.
// STRICTLY READ-ONLY against the DSH directory: only readdir/readFile/stat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GLOBAL_WORKSPACE, normalizeWorkspaceKey, workspaceDisplayName } from './paths.mjs';
import { addItems, readStore } from './store.mjs';

const bareId = id => String(id).replace(/^session-/, '');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** sessionId (bare) -> workspace path, from DSH's workspace.json storage unit. */
function workspaceIndex(dshDir) {
  const index = new Map();
  const data = readJson(path.join(dshDir, 'storages', 'workspace.json'));
  const workspaces = data?.tables?.workspaces;
  if (workspaces && typeof workspaces === 'object') {
    for (const workspace of Object.values(workspaces)) {
      if (!workspace?.path || !Array.isArray(workspace.sessionIds)) continue;
      for (const sessionId of workspace.sessionIds) index.set(bareId(sessionId), workspace.path);
    }
  }
  return index;
}

/**
 * Decodes a DSH session folder slug such as
 * `--Users-me-Documents-dsh-plugins--` (`/` became `-`, non-ASCII became `~XXXX`).
 * `-` is ambiguous, so prefer segment splits that exist on disk.
 */
export function decodeDshSlug(slug) {
  const body = String(slug).replace(/^--/, '').replace(/--$/, '')
    .replace(/~([0-9A-Fa-f]{4,6})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
  const tokens = body.split('-').filter(token => token !== '');
  if (!tokens.length) return null;
  let budget = 2000;
  const walk = (base, start) => {
    if (start >= tokens.length) return base;
    for (let end = start + 1; end <= tokens.length && budget > 0; end += 1) {
      budget -= 1;
      const candidate = path.join(base, tokens.slice(start, end).join('-'));
      if (fs.existsSync(candidate)) {
        const resolved = walk(candidate, end);
        if (resolved) return resolved;
      }
    }
    return null;
  };
  return walk(path.sep, 0) ?? path.join(path.sep, ...tokens);
}

/** sessionId (bare) -> decoded slug path, from the layout ~/.dsh/sessions/<slug>/<session dir>. */
function slugIndex(dshDir, wanted) {
  const index = new Map();
  if (!wanted.size) return index;
  for (const slugEntry of listDir(path.join(dshDir, 'sessions'))) {
    if (!slugEntry.isDirectory()) continue;
    for (const sessionEntry of listDir(path.join(dshDir, 'sessions', slugEntry.name))) {
      const id = bareId(sessionEntry.name);
      if (wanted.has(id) && !index.has(id)) index.set(id, decodeDshSlug(slugEntry.name));
    }
  }
  return index;
}

export async function scanDshBacklog({ dshDir } = {}, opts = {}) {
  const root = path.resolve(dshDir || path.join(os.homedir(), '.dsh'));
  const backlogDir = path.join(root, 'storages', 'session_backlog', 'sessions');
  const files = listDir(backlogDir).filter(entry => entry.isFile() && entry.name.endsWith('.json'));
  if (!files.length) return { available: fs.existsSync(backlogDir), dshDir: root, sessionsScanned: 0, items: [] };

  const imported = new Set((await readStore(opts)).items.map(item => item.sourceRef).filter(Boolean));
  const sessions = files.map(entry => {
    const data = readJson(path.join(backlogDir, entry.name));
    const record = data?.record ?? data;
    return { sessionId: entry.name.slice(0, -5), items: Array.isArray(record?.items) ? record.items : [] };
  });
  const byWorkspace = workspaceIndex(root);
  const missing = new Set(sessions.map(session => bareId(session.sessionId)).filter(id => !byWorkspace.has(id)));
  const bySlug = slugIndex(root, missing);

  const items = [];
  for (const session of sessions) {
    const bare = bareId(session.sessionId);
    const workspaceKey = normalizeWorkspaceKey(byWorkspace.get(bare) ?? bySlug.get(bare) ?? GLOBAL_WORKSPACE);
    for (const item of session.items) {
      if (!item || typeof item.id !== 'string' || typeof item.title !== 'string') continue;
      const sourceRef = `dsh:${session.sessionId}:${item.id}`;
      items.push({
        sourceRef, sessionId: session.sessionId, itemId: item.id, workspaceKey, workspaceName: workspaceDisplayName(workspaceKey),
        title: item.title, details: typeof item.details === 'string' ? item.details : '', status: item.status === 'done' ? 'done' : 'pending',
        revision: Number(item.revision) || 1, createdAt: item.createdAt || '', updatedAt: item.updatedAt || item.createdAt || '',
        alreadyImported: imported.has(sourceRef),
      });
    }
  }
  items.sort((a, b) => a.workspaceKey.localeCompare(b.workspaceKey) || String(a.createdAt).localeCompare(String(b.createdAt)));
  return { available: true, dshDir: root, sessionsScanned: sessions.length, items };
}

export async function importDshItems({ sourceRefs, includeDone = false, dshDir } = {}, opts = {}) {
  const scan = await scanDshBacklog({ dshDir }, opts);
  const wanted = Array.isArray(sourceRefs) && sourceRefs.length ? new Set(sourceRefs) : null;
  const skipped = [];
  const toImport = [];
  for (const entry of scan.items) {
    if (wanted && !wanted.has(entry.sourceRef)) continue;
    if (entry.alreadyImported) skipped.push({ sourceRef: entry.sourceRef, reason: 'already_imported' });
    else if (entry.status === 'done' && !includeDone) skipped.push({ sourceRef: entry.sourceRef, reason: 'done_excluded' });
    else toImport.push(entry);
  }
  if (wanted) for (const ref of wanted) if (!scan.items.some(entry => entry.sourceRef === ref)) skipped.push({ sourceRef: ref, reason: 'not_found' });

  // addItems re-checks sourceRef inside the store lock, so racing imports cannot duplicate.
  const { items, skippedRefs } = toImport.length ? await addItems(toImport.map(entry => ({
    title: entry.title.trim().slice(0, 200) || '(untitled)',
    description: entry.details.slice(0, 8000),
    status: entry.status === 'done' ? 'done' : 'todo',
    workspaceKey: entry.workspaceKey,
    tags: ['dsh-import'],
    source: 'dsh-import',
    sourceRef: entry.sourceRef,
    createdAt: entry.createdAt || undefined,
    updatedAt: entry.updatedAt || undefined,
    completedAt: entry.status === 'done' ? entry.updatedAt || undefined : undefined,
    note: `从 DSH 会话 ${entry.sessionId} 导入（原修订号 r${entry.revision}）`,
  })), opts) : { items: [], skippedRefs: [] };
  for (const ref of skippedRefs) skipped.push({ sourceRef: ref, reason: 'already_imported' });
  return { imported: items.map(item => ({ id: item.id, title: item.title, sourceRef: item.sourceRef, workspaceKey: item.workspaceKey, status: item.status })), skipped };
}
