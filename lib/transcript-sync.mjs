// Incremental sync from Antigravity conversation transcripts into the kanban store.
// Unchanged transcripts are skipped in O(1) via sync-state.json (mtimeMs/size/mode).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getBrainDir, getSyncStatePath, resolveDataDir } from './paths.mjs';
import {
  buildHeuristicSummary, cleanConversationTitle, derivePromptTitle,
  extractTranscriptPrompts, isChildTranscript, needsTitleCleanup,
} from './prompt-extractor.mjs';
import { captureUserPrompt, getSettings, readStore, refreshItemSummary } from './store.mjs';
import { lookupConversationWorkspace } from './activity.mjs';

const DAY_MS = 86_400_000;
const SYNC_STATE_CAP = 2000;

function readSyncState(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.files && typeof data.files === 'object') {
      return { files: { ...data.files } };
    }
  } catch { /* missing or corrupt state starts fresh */ }
  return { files: {} };
}

function writeSyncState(file, state) {
  const entries = Object.entries(state.files);
  if (entries.length > SYNC_STATE_CAP) {
    entries.sort((a, b) => (a[1]?.mtimeMs ?? 0) - (b[1]?.mtimeMs ?? 0));
    state.files = Object.fromEntries(entries.slice(-SYNC_STATE_CAP));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function transcriptPathFor(brainDir, convId) {
  return path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function statSafe(filePath) {
  try { return fs.statSync(filePath); } catch { return null; }
}

function isUnchanged(prev, stat, mode) {
  return Boolean(prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size && prev.mode === mode);
}

function resolveKnownConvTitle(item, convTitleMap) {
  if (typeof item.sourceRef === 'string') {
    if (item.sourceRef.startsWith('conv:')) {
      const id = item.sourceRef.slice(5);
      const mapped = cleanConversationTitle(convTitleMap.get(id));
      if (mapped) return mapped;
    } else if (item.sourceRef.startsWith('prompt:')) {
      const id = item.sourceRef.split(':')[1] || '';
      const mapped = cleanConversationTitle(convTitleMap.get(id));
      if (mapped) return mapped;
    }
  }
  const sessions = [...(item.sessions ?? [])].sort(
    (a, b) => (b.role === 'primary' ? 1 : 0) - (a.role === 'primary' ? 1 : 0)
      || String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')),
  );
  for (const session of sessions) {
    const mapped = cleanConversationTitle(convTitleMap.get(session?.conversationId));
    if (mapped) return mapped;
    const stored = cleanConversationTitle(session?.title);
    if (stored) return stored;
  }
  return '';
}

async function migrateAutoCapturedCards(convTitleMap, opts) {
  const data = await readStore(opts);
  for (const item of data.items) {
    if (!item || !item.autoCaptured) continue;
    if (item.summarySource === 'ai' || item.summarySource === 'manual') continue;
    const knownTitle = resolveKnownConvTitle(item, convTitleMap);
    const recomputedSummary = buildHeuristicSummary({
      prompts: item.prompts,
      originalPrompt: item.originalPrompt,
      conversationTitle: knownTitle,
      description: item.description,
    });
    const needsSummary = Boolean(recomputedSummary) && recomputedSummary !== item.aiSummary;
    let needsTitle = false;
    if (needsTitleCleanup(item.title)) {
      const candidate = derivePromptTitle(item.originalPrompt || item.prompts?.[0]?.text || item.title, knownTitle);
      const upgraded = candidate && !needsTitleCleanup(candidate) ? candidate : (knownTitle || candidate);
      needsTitle = Boolean(upgraded && upgraded !== item.title);
    }
    if (!needsSummary && !needsTitle) continue;
    await refreshItemSummary(item.id, { conversationTitle: knownTitle }, opts);
  }
}

/**
 * Syncs verbatim user prompts from Antigravity conversation transcripts into store.json.
 *
 * @param {object} [params]
 * @param {Array<{id: string, title?: string, summary?: string, runState?: string, updateTime?: string, workspaceKey?: string}>} [params.conversations]
 * @param {string} [params.brainDir]
 * @param {number} [params.maxAgeDays=14]
 * @param {boolean} [params.force=false]
 * @param {'per-conversation'|'per-prompt'} [params.mode]
 * @param {object} [opts]
 * @returns {Promise<{scanned: number, created: number, appended: number, duplicates: number, ignored: number, skipped: number}>}
 */
export async function syncConversationTranscripts(
  { conversations, brainDir, maxAgeDays = 14, force = false, mode } = {},
  opts = {},
) {
  const summary = { scanned: 0, created: 0, appended: 0, duplicates: 0, ignored: 0, skipped: 0 };
  const settings = await getSettings(opts);
  const effectiveMode = mode || settings.autoCaptureMode || 'per-conversation';

  if (!force && !settings.autoCaptureEnabled) {
    return summary;
  }

  const resolvedBrainDir = getBrainDir({ brainDir: brainDir ?? opts.brainDir });
  const syncStateFile = getSyncStatePath(opts);
  const state = readSyncState(syncStateFile);
  let stateChanged = false;

  const cutoffMs = Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? Date.now() - maxAgeDays * DAY_MS : 0;
  const toProcess = [];
  const convTitleMap = new Map();

  if (Array.isArray(conversations)) {
    const seen = new Set();
    for (const conv of conversations) {
      const id = typeof conv?.id === 'string' ? conv.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawTitle = conv.title || conv.summary || '';
      if (rawTitle) convTitleMap.set(id, rawTitle);
      const transcriptPath = transcriptPathFor(resolvedBrainDir, id);
      const stat = statSafe(transcriptPath);
      if (!stat || !stat.isFile()) {
        summary.skipped += 1;
        continue;
      }
      const updateMs = Date.parse(conv.updateTime || '');
      const latestMs = Number.isFinite(updateMs) ? Math.max(stat.mtimeMs, updateMs) : stat.mtimeMs;
      if (cutoffMs > 0 && latestMs < cutoffMs) {
        summary.skipped += 1;
        continue;
      }
      if (!force && isUnchanged(state.files[id], stat, effectiveMode)) {
        summary.skipped += 1;
        continue;
      }
      toProcess.push({
        id,
        title: conv.title || '',
        summary: conv.summary || '',
        runState: conv.runState || '',
        updateTime: conv.updateTime || '',
        workspaceKey: conv.workspaceKey || '',
        transcriptPath,
        stat,
      });
    }
  } else {
    let entries;
    try { entries = fs.readdirSync(resolvedBrainDir, { withFileTypes: true }); } catch { return summary; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const transcriptPath = transcriptPathFor(resolvedBrainDir, id);
      const stat = statSafe(transcriptPath);
      if (!stat || !stat.isFile()) continue;
      if (cutoffMs > 0 && stat.mtimeMs < cutoffMs) {
        summary.skipped += 1;
        continue;
      }
      if (!force && isUnchanged(state.files[id], stat, effectiveMode)) {
        summary.skipped += 1;
        continue;
      }
      if (isChildTranscript(transcriptPath)) {
        state.files[id] = { mtimeMs: stat.mtimeMs, size: stat.size, mode: effectiveMode };
        stateChanged = true;
        summary.skipped += 1;
        continue;
      }
      toProcess.push({
        id,
        title: '',
        summary: '',
        runState: '',
        updateTime: new Date(stat.mtimeMs).toISOString(),
        workspaceKey: '',
        transcriptPath,
        stat,
      });
    }
  }

  // Chronological order (oldest modified first) for stable requirement ID assignment.
  toProcess.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);

  for (const item of toProcess) {
    summary.scanned += 1;
    const prompts = extractTranscriptPrompts(item.transcriptPath);
    let workspace = item.workspaceKey;
    if (!workspace && prompts.length > 0) {
      workspace = (await lookupConversationWorkspace(item.id, opts)) || '';
    }
    const fallbackTs = new Date(item.stat.mtimeMs).toISOString();
    const updatedAt = item.updateTime || fallbackTs;
    const conversationTitle = item.title || item.summary || '';

    for (const prompt of prompts) {
      const result = await captureUserPrompt({
        text: prompt.text,
        conversationId: item.id,
        conversationTitle,
        workspace: workspace || undefined,
        ts: prompt.ts || fallbackTs,
        stepIndex: prompt.stepIndex,
        isLive: false,
        runState: item.runState,
        updatedAt,
        mode: effectiveMode,
        force,
      }, opts);
      if (result.action === 'created') summary.created += 1;
      else if (result.action === 'appended') summary.appended += 1;
      else if (result.action === 'duplicate') summary.duplicates += 1;
      else if (result.action === 'ignored') summary.ignored += 1;
    }

    state.files[item.id] = { mtimeMs: item.stat.mtimeMs, size: item.stat.size, mode: effectiveMode };
    stateChanged = true;
  }

  // Migrate legacy auto-captured cards that lack aiSummary or still have truncated titles.
  await migrateAutoCapturedCards(convTitleMap, opts);

  if (stateChanged) {
    fs.mkdirSync(resolveDataDir(opts), { recursive: true });
    writeSyncState(syncStateFile, state);
  }

  return summary;
}
