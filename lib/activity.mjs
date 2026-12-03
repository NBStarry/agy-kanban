// Lightweight conversation activity log written by hooks (JSONL, auto-compacted).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getActivityFilePath, getInjectedStatePath, normalizeWorkspaceKey, resolveDataDir } from './paths.mjs';

const COMPACT_ABOVE = 600;
const COMPACT_TO = 400;
const COMPACT_CHECK_BYTES = 48 * 1024;
const INJECTED_CAP = 200;

function writeAtomicSync(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  try { fs.renameSync(tmp, file); } catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
}

function compactIfNeeded(file) {
  const { size } = fs.statSync(file);
  if (size < COMPACT_CHECK_BYTES) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  if (lines.length <= COMPACT_ABOVE) return;
  writeAtomicSync(file, `${lines.slice(-COMPACT_TO).join('\n')}\n`);
}

export async function appendActivity(entry = {}, opts = {}) {
  fs.mkdirSync(resolveDataDir(opts), { recursive: true });
  const file = getActivityFilePath(opts);
  const workspacePaths = Array.isArray(entry.workspacePaths) ? entry.workspacePaths.filter(value => typeof value === 'string' && value).slice(0, 5) : [];
  const record = {
    ts: entry.ts || new Date().toISOString(),
    event: String(entry.event || 'unknown'),
    conversationId: String(entry.conversationId || ''),
    workspacePaths,
    workspaceKey: normalizeWorkspaceKey(workspacePaths[0]),
  };
  if (entry.lastUserInput) record.lastUserInput = String(entry.lastUserInput).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (entry.terminationReason) record.terminationReason = String(entry.terminationReason);
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  try { compactIfNeeded(file); } catch { /* compaction is best effort */ }
  return record;
}

function readLines(opts) {
  try {
    return fs.readFileSync(getActivityFilePath(opts), 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch { return []; }
}

export async function readRecentActivity({ workspace, limit = 30 } = {}, opts = {}) {
  const byConversation = new Map();
  for (const entry of readLines(opts)) {
    if (!entry.conversationId) continue;
    let summary = byConversation.get(entry.conversationId);
    if (!summary) {
      summary = { conversationId: entry.conversationId, workspaceKey: entry.workspaceKey || normalizeWorkspaceKey(entry.workspacePaths?.[0]), workspacePaths: entry.workspacePaths ?? [], lastEvent: '', lastUserInput: '', lastTs: '', startedAt: entry.ts };
      byConversation.set(entry.conversationId, summary);
    }
    if (entry.event === 'SessionStart' && entry.ts < summary.startedAt) summary.startedAt = entry.ts;
    if (entry.ts >= summary.lastTs) {
      summary.lastTs = entry.ts;
      summary.lastEvent = entry.event;
      if (entry.workspacePaths?.length) { summary.workspacePaths = entry.workspacePaths; summary.workspaceKey = entry.workspaceKey || normalizeWorkspaceKey(entry.workspacePaths[0]); }
    }
    if (entry.lastUserInput) summary.lastUserInput = entry.lastUserInput;
  }
  const workspaceKey = workspace ? normalizeWorkspaceKey(workspace) : null;
  return [...byConversation.values()]
    .filter(summary => !workspaceKey || summary.workspaceKey === workspaceKey)
    .sort((a, b) => b.lastTs.localeCompare(a.lastTs))
    .slice(0, Math.max(0, limit));
}

/** Workspace of a conversation as recorded by hooks; null when unknown. */
export async function lookupConversationWorkspace(conversationId, opts = {}) {
  if (!conversationId) return null;
  const lines = readLines(opts);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = lines[index];
    if (entry.conversationId === conversationId && entry.workspacePaths?.length) return normalizeWorkspaceKey(entry.workspacePaths[0]);
  }
  return null;
}

function readInjected(opts) {
  try {
    const data = JSON.parse(fs.readFileSync(getInjectedStatePath(opts), 'utf8'));
    return Array.isArray(data?.ids) ? data.ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

export function hasInjectedSession(conversationId, opts = {}) {
  return Boolean(conversationId) && readInjected(opts).includes(conversationId);
}

export function markInjectedSession(conversationId, opts = {}) {
  if (!conversationId) return;
  fs.mkdirSync(path.dirname(getInjectedStatePath(opts)), { recursive: true });
  const ids = readInjected(opts).filter(id => id !== conversationId);
  ids.push(conversationId);
  writeAtomicSync(getInjectedStatePath(opts), JSON.stringify({ ids: ids.slice(-INJECTED_CAP) }));
}
