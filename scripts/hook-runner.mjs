#!/usr/bin/env node
// Lifecycle hook runner. Contract: fast, zero-network, fail-open.
// Always prints exactly one JSON object to stdout and exits 0.
//   SessionStart  -> log activity; inject a short resume brief once per conversation
//   PreInvocation -> log user turns and auto-capture verbatim user prompts; never injects
//   Stop          -> log turn end; refresh lastActiveAt of linked requirements
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HARD_TIMEOUT_MS = 3500;
const STDIN_TIMEOUT_MS = 1500;
const BRIEF_MAX_CHARS = 600;
const BOARD_LINK = 'sidecar://agy-kanban/board/';

let finished = false;
function finish(output = {}) {
  if (finished) return;
  finished = true;
  try { process.stdout.write(`${JSON.stringify(output)}\n`, () => process.exit(0)); } catch { process.exit(0); }
}

const clip = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text || '');

/** Builds the injected system message from a getBrief() result; '' when nothing worth injecting. */
export function formatResumeBrief(brief, maxChars = BRIEF_MAX_CHARS) {
  const { focus = [], blocked = [], review = [], upNext = [], sessionItems = [] } = brief ?? {};
  if (!focus.length && !blocked.length && !review.length && !upNext.length) return '';
  const head = `[需求看板 · ${brief.workspace?.name ?? ''}] 本项目跨会话的进行中需求（agy-kanban 自动注入）：`;
  const tail = '若本次工作与其相关：用 kanban_start / kanban_note 关联当前 conversationId 并更新进展与下一步；新需求用 kanban_add；用户问“在做什么”时调用 kanban_brief，并给出 '
    + `[需求看板](${BOARD_LINK})。`;
  const lines = [];
  for (const item of focus.slice(0, 3)) lines.push(`进行中 ${item.id} [${item.priority.toUpperCase()}] ${clip(item.title, 50)}${item.nextStep ? ` → 下一步：${clip(item.nextStep, 70)}` : ''}`);
  for (const item of blocked.slice(0, 2)) lines.push(`阻塞 ${item.id} ${clip(item.title, 40)}（${clip(item.blocker, 50)}）`);
  for (const item of review.slice(0, 2)) lines.push(`待验收 ${item.id} ${clip(item.title, 50)}`);
  if (!focus.length && upNext.length) lines.push(`待办：${upNext.slice(0, 3).map(item => `${item.id} ${clip(item.title, 30)}`).join('；')}`);
  if (sessionItems.length) lines.push(`本会话已关联：${sessionItems.map(item => item.id).join('、')}`);
  const budget = Math.max(0, maxChars - head.length - tail.length - 2);
  const body = [];
  let used = 0;
  for (const entry of lines) {
    if (used + entry.length + 1 > budget) break;
    body.push(entry);
    used += entry.length + 1;
  }
  if (!body.length) body.push(clip(lines[0], Math.max(20, budget)));
  return `${head}\n${body.join('\n')}\n${tail}`;
}

function readHookState(file) {
  try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data && typeof data === 'object' ? data : {}; } catch { return {}; }
}

/** True when this PreInvocation represents a new user turn (and records it). */
function isNewUserTurn(payload, opts, getHookStatePath) {
  const file = getHookStatePath(opts);
  const state = readHookState(file);
  const inputs = state.lastInputs && typeof state.lastInputs === 'object' ? state.lastInputs : {};
  const input = String(payload.lastUserInput ?? '').slice(0, 300);
  const previous = inputs[payload.conversationId];
  const invocationNum = Number(payload.invocationNum ?? 0);
  const isNew = invocationNum === 0 || previous === undefined || previous !== input;
  if (previous !== input) {
    delete inputs[payload.conversationId];
    inputs[payload.conversationId] = input;
    const keys = Object.keys(inputs);
    for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete inputs[key];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lastInputs: inputs }));
    fs.renameSync(tmp, file);
  }
  return isNew;
}

export async function runHook(event, payload, opts = {}) {
  if (!payload || typeof payload !== 'object' || payload.parentConversationId) return {};
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  if (!conversationId) return {};
  const [{ appendActivity, hasInjectedSession, markInjectedSession }, paths] = await Promise.all([
    import('../lib/activity.mjs'), import('../lib/paths.mjs'),
  ]);
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const base = { conversationId, workspacePaths, lastUserInput: payload.lastUserInput };

  if (event === 'SessionStart') {
    await appendActivity({ ...base, event }, opts);
    if (hasInjectedSession(conversationId, opts)) return {};
    const { getBrief } = await import('../lib/store.mjs');
    const brief = await getBrief({ workspace: paths.normalizeWorkspaceKey(workspacePaths[0]), conversationId, includeDoneRecent: 0 }, opts);
    const message = formatResumeBrief(brief);
    if (!message) return {};
    markInjectedSession(conversationId, opts);
    return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
  }
  if (event === 'PreInvocation') {
    if (isNewUserTurn(payload, opts, paths.getHookStatePath)) {
      await appendActivity({ ...base, event: 'UserTurn' }, opts);
      try {
        const { captureUserPrompt } = await import('../lib/store.mjs');
        await captureUserPrompt({
          text: payload.lastUserInput,
          conversationId,
          workspace: workspacePaths[0],
          ts: new Date().toISOString(),
          isLive: true,
        }, opts);
      } catch { /* fail-open */ }
    }
    return {};
  }
  if (event === 'Stop') {
    await appendActivity({ ...base, event, terminationReason: payload.terminationReason }, opts);
    const { touchSessionItems } = await import('../lib/store.mjs');
    await touchSessionItems(conversationId, {}, opts);
    return {};
  }
  return {};
}

function main() {
  const event = process.argv[2] || '';
  setTimeout(() => finish({}), HARD_TIMEOUT_MS).unref();
  let raw = '';
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    let payload = {};
    try { payload = JSON.parse(raw || '{}'); } catch { finish({}); return; }
    runHook(event || payload.hookEventName || '', payload)
      .then(output => finish(output && typeof output === 'object' ? output : {}))
      .catch(error => { try { process.stderr.write(`[agy-kanban hook] ${error?.message || error}\n`); } catch { /* ignore */ } finish({}); });
  };
  setTimeout(go, STDIN_TIMEOUT_MS).unref();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', go);
  process.stdin.on('error', go);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { finish({}); }
}
