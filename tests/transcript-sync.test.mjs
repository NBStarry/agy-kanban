import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../lib/store.mjs';
import { appendActivity } from '../lib/activity.mjs';
import { getSyncStatePath } from '../lib/paths.mjs';
import { syncConversationTranscripts } from '../lib/transcript-sync.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-sync-'));
const WS = '/tmp/agy-kanban-sync-ws/proj';

function writeTranscript(brainDir, convId, entries, mtimeDate) {
  const file = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${entries.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  if (mtimeDate) fs.utimesSync(file, mtimeDate, mtimeDate);
  return file;
}

const userEntry = (stepIndex, text, createdAt = new Date().toISOString()) => ({
  step_index: stepIndex,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  created_at: createdAt,
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>`,
});

test('syncConversationTranscripts imports verbatim prompts, filters noise, caches in sync-state.json', async () => {
  const dataDir = tmp();
  const brainDir = tmp();
  const opts = { dataDir };
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 3 * 86_400_000).toISOString();

  writeTranscript(brainDir, 'conv-recent', [
    userEntry(0, '给需求看板增加自动提取原话功能', nowIso),
    userEntry(10, '好的', nowIso),
    userEntry(20, '还要支持一键拆成独立需求', nowIso),
  ]);
  writeTranscript(brainDir, 'conv-old', [
    userEntry(0, '排查一下构建缓存失效的问题', oldIso),
  ], new Date(Date.now() - 3 * 86_400_000));

  const conversations = [
    { id: 'conv-recent', title: '看板升级', runState: 'RUN_STATE_RUNNING', updateTime: nowIso, workspaceKey: WS },
    { id: 'conv-old', title: '缓存排查', runState: 'RUN_STATE_IDLE', updateTime: oldIso, workspaceKey: WS },
    { id: 'conv-missing', title: '无日志', runState: 'RUN_STATE_IDLE', updateTime: nowIso, workspaceKey: WS },
  ];

  const first = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(first.scanned, 2);
  assert.equal(first.created, 2);
  assert.equal(first.appended, 1);
  assert.equal(first.ignored, 1);
  assert.equal(first.skipped, 1);
  assert.ok(fs.existsSync(getSyncStatePath(opts)));

  const { items } = await store.listItems({ workspace: WS }, opts);
  assert.equal(items.length, 2);
  const recentCard = items.find(i => i.sourceRef === 'conv:conv-recent');
  const oldCard = items.find(i => i.sourceRef === 'conv:conv-old');
  assert.equal(recentCard.status, 'doing');
  assert.equal(recentCard.originalPrompt, '给需求看板增加自动提取原话功能');
  assert.equal(recentCard.prompts.length, 2);
  assert.equal(recentCard.prompts[1].text, '还要支持一键拆成独立需求');
  assert.equal(recentCard.autoCaptured, true);
  assert.equal(recentCard.sessions[0].title, '看板升级');
  assert.equal(oldCard.status, 'todo', 'idle conversation older than 24h starts in todo');

  // Second run skips unchanged transcripts in O(1)
  const second = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(second.scanned, 0);
  assert.equal(second.skipped, 3);

  // Forced re-sync scans again and reports duplicates (no new cards)
  const forced = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(forced.scanned, 2);
  assert.equal(forced.created, 0);
  assert.equal(forced.appended, 0);
  assert.equal(forced.duplicates, 3);
  assert.equal(forced.ignored, 1);

  // Appending a new prompt to transcript triggers incremental re-scan
  const recentFile = path.join(brainDir, 'conv-recent', '.system_generated', 'logs', 'transcript.jsonl');
  fs.appendFileSync(recentFile, `${JSON.stringify(userEntry(30, '顺便补一下 MCP 单元测试', new Date().toISOString()))}\n`);
  const third = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(third.scanned, 1);
  assert.equal(third.appended, 1);
  assert.equal(third.duplicates, 2);
  assert.equal(third.skipped, 2);
  assert.equal((await store.getItem(recentCard.id, opts)).prompts.length, 3);
});

test('standalone brainDir scan skips child/swarm transcripts, respects maxAgeDays, and recovers workspace from activity', async () => {
  const dataDir = tmp();
  const brainDir = tmp();
  const opts = { dataDir };

  await appendActivity({ event: 'SessionStart', conversationId: 'conv-user', workspacePaths: [WS] }, opts);
  writeTranscript(brainDir, 'conv-user', [userEntry(0, '分析一下登录接口延迟高的原因')]);
  writeTranscript(brainDir, 'conv-worker', [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[swarm] new board message #1' },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'You have just started. Your assignment is ...' },
    userEntry(2, '不应该被采集的 worker 内容'),
  ]);
  writeTranscript(brainDir, 'conv-ancient', [
    userEntry(0, '一个月前的老任务', new Date(Date.now() - 30 * 86_400_000).toISOString()),
  ], new Date(Date.now() - 30 * 86_400_000));

  const res = await syncConversationTranscripts({ brainDir, maxAgeDays: 14 }, opts);
  assert.equal(res.scanned, 1);
  assert.equal(res.created, 1);
  assert.equal(res.skipped, 2);

  const { items } = await store.listItems({ allWorkspaces: true }, opts);
  assert.equal(items.length, 1);
  assert.equal(items[0].workspaceKey, WS);
  assert.equal(items[0].originalPrompt, '分析一下登录接口延迟高的原因');
});

test('sync respects autoCaptureEnabled, mode switch, dismissedRefs, and splitPromptToItem', async () => {
  const dataDir = tmp();
  const brainDir = tmp();
  const opts = { dataDir };
  const nowIso = new Date().toISOString();

  writeTranscript(brainDir, 'conv-a', [
    userEntry(0, '第一条独立需求：支持暗黑主题', nowIso),
    userEntry(5, '第二条独立需求：导出 Markdown', nowIso),
  ]);
  const conversations = [{ id: 'conv-a', title: '主题与导出', updateTime: nowIso, workspaceKey: WS }];

  // Disabled autoCapture skips non-forced sync
  await store.updateSettings({ autoCaptureEnabled: false }, opts);
  const disabledRes = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(disabledRes.scanned, 0);
  assert.equal(disabledRes.created, 0);

  // Forced sync works even when disabled
  const forcedRes = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(forcedRes.created, 1);
  assert.equal(forcedRes.appended, 1);

  // Split second prompt into standalone card, then force-sync again: must NOT re-append to source!
  await store.updateSettings({ autoCaptureEnabled: true }, opts);
  const card = (await store.listItems({ workspace: WS }, opts)).items[0];
  assert.equal(card.prompts.length, 2);
  const split = await store.splitPromptToItem(card.id, card.prompts[1].id, opts);
  assert.equal(split.sourceItem.prompts.length, 1);
  assert.equal(split.item.originalPrompt, '第二条独立需求：导出 Markdown');

  const afterSplitSync = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(afterSplitSync.created, 0);
  assert.equal(afterSplitSync.appended, 0);
  assert.equal(afterSplitSync.duplicates, 2);
  assert.equal((await store.getItem(card.id, opts)).prompts.length, 1);

  // Delete source card -> conv:conv-a goes into dismissedRefs -> sync never resurrects it
  await store.deleteItem(card.id, opts);
  const afterDeleteSync = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(afterDeleteSync.created, 0);
  assert.equal(afterDeleteSync.ignored, 2);

  // Mode change invalidates sync-state cache automatically
  writeTranscript(brainDir, 'conv-b', [
    userEntry(0, '需求一：重构路由', nowIso),
    userEntry(8, '需求二：补充日志', nowIso),
  ]);
  const convsB = [{ id: 'conv-b', title: '路由与日志', updateTime: nowIso, workspaceKey: WS }];
  const perConv = await syncConversationTranscripts({ conversations: convsB, brainDir, mode: 'per-conversation' }, opts);
  assert.equal(perConv.created, 1);
  assert.equal(perConv.appended, 1);

  // Switching to per-prompt rescans even without force, and deduplicates already-captured prompts
  const perPrompt = await syncConversationTranscripts({ conversations: convsB, brainDir, mode: 'per-prompt' }, opts);
  assert.equal(perPrompt.scanned, 1);
  assert.equal(perPrompt.created, 0);
  assert.equal(perPrompt.duplicates, 2);
});

test('regression: >30 prompts do not cascade-evict or regenerate IDs on mtime bump or force rescan', async () => {
  const dataDir = tmp();
  const brainDir = tmp();
  const opts = { dataDir };
  const baseMs = Date.now() - 3_600_000;

  // 35 valid prompts (> PROMPTS_CAP=30) plus 2 noise entries
  const entries = [];
  for (let i = 0; i < 35; i += 1) {
    entries.push(userEntry(i * 10, `第 ${i} 轮真实需求：排查并优化模块 ${i}`, new Date(baseMs + i * 10_000).toISOString()));
  }
  entries.splice(5, 0, userEntry(45, '好的', new Date(baseMs + 45_000).toISOString()));
  entries.splice(20, 0, userEntry(185, '继续', new Date(baseMs + 185_000).toISOString()));

  const transcriptFile = writeTranscript(brainDir, 'conv-heavy', entries);
  const conversations = [{
    id: 'conv-heavy',
    title: '模型训练卡',
    runState: 'RUN_STATE_RUNNING',
    updateTime: new Date().toISOString(),
    workspaceKey: WS,
  }];

  // Pass 1: creates 1 card + appends 34 prompts (keeps latest 30, evicts 0..4)
  const pass1 = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(pass1.scanned, 1);
  assert.equal(pass1.created, 1);
  assert.equal(pass1.appended, 34);
  assert.equal(pass1.ignored, 2);

  const beforeCard = (await store.listItems({ workspace: WS }, opts)).items[0];
  assert.equal(beforeCard.prompts.length, 30);
  assert.equal(beforeCard.originalPrompt, '第 0 轮真实需求：排查并优化模块 0');
  assert.equal(beforeCard.prompts[0].stepIndex, '50');
  assert.equal(beforeCard.prompts[29].stepIndex, '340');
  const stablePromptIds = beforeCard.prompts.map(p => p.id);

  // Pass 2: agent turn appended to transcript (mtime & size bump, no new user prompt)
  const storePath = path.join(dataDir, 'store.json');
  const mtimeBefore = fs.statSync(storePath).mtimeMs;
  fs.appendFileSync(transcriptFile, `${JSON.stringify({ step_index: 345, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'done' })}\n`);
  const pass2 = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(pass2.scanned, 1);
  assert.equal(pass2.created, 0);
  assert.equal(pass2.appended, 0);
  assert.equal(pass2.duplicates, 35);
  assert.equal(pass2.ignored, 2);
  assert.equal(fs.statSync(storePath).mtimeMs, mtimeBefore, 'store.json must not be rewritten when nothing changed');
  assert.deepEqual((await store.getItem(beforeCard.id, opts)).prompts.map(p => p.id), stablePromptIds);

  // Pass 3: force: true rescan ALSO produces 0 appends and preserves all 30 prompt IDs
  const pass3 = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(pass3.scanned, 1);
  assert.equal(pass3.created, 0);
  assert.equal(pass3.appended, 0);
  assert.equal(pass3.duplicates, 35);
  assert.deepEqual((await store.getItem(beforeCard.id, opts)).prompts.map(p => p.id), stablePromptIds);

  // Pass 4: legacy card already on disk with 30 prompts and NO evictedMaxStep metadata still avoids cascade
  const rawStore = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  delete rawStore.items[0].sessions[0].evictedMaxStep;
  delete rawStore.items[0].sessions[0].evictedMaxTs;
  fs.writeFileSync(storePath, JSON.stringify(rawStore, null, 2));
  const pass4 = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(pass4.created, 0);
  assert.equal(pass4.appended, 0);
  assert.equal(pass4.duplicates, 35);
  assert.deepEqual((await store.getItem(beforeCard.id, opts)).prompts.map(p => p.id), stablePromptIds);

  // Pass 5: genuinely NEW user prompt at step 350 appends cleanly (exactly 1 append, 35 duplicates)
  fs.appendFileSync(transcriptFile, `${JSON.stringify(userEntry(350, '第 35 轮真实新需求：补充告警阈值', new Date().toISOString()))}\n`);
  const pass5 = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(pass5.scanned, 1);
  assert.equal(pass5.created, 0);
  assert.equal(pass5.appended, 1);
  assert.equal(pass5.duplicates, 35);
  const afterNew = await store.getItem(beforeCard.id, opts);
  assert.equal(afterNew.prompts.length, 30);
  assert.equal(afterNew.prompts[29].stepIndex, '350');
  assert.deepEqual(afterNew.prompts.slice(0, 29).map(p => p.id), stablePromptIds.slice(1));

  // Pass 6: splitting 1 prompt out (dropping prompts.length to 29) + force rescan still never resurrects 0..5
  await store.splitPromptToItem(beforeCard.id, afterNew.prompts[29].id, opts);
  const pass6 = await syncConversationTranscripts({ conversations, brainDir, force: true }, opts);
  assert.equal(pass6.created, 0);
  assert.equal(pass6.appended, 0);
  assert.equal(pass6.duplicates, 36);
});

test('sync migrates legacy autoCaptured cards (empty aiSummary & truncated title) without touching originalPrompt or ai/manual summaries', async () => {
  const dataDir = tmp();
  const brainDir = tmp();
  const opts = { dataDir };
  const nowIso = new Date().toISOString();
  const longPrompt = '帮我把多账号飞书任务接入需求看板，支持自动缓存刷新、父子任务树、智能匹配建议与二次确认写入';

  writeTranscript(brainDir, 'conv-legacy', [userEntry(0, longPrompt, nowIso)]);
  writeTranscript(brainDir, 'conv-locked', [userEntry(0, '另一个由 AI 精炼过的长需求，包含很多实现细节和验收要求，不应该被覆盖', nowIso)]);

  const conversations = [
    { id: 'conv-legacy', title: '飞书任务多账号接入', updateTime: nowIso, workspaceKey: WS },
    { id: 'conv-locked', title: '新会话标题', updateTime: nowIso, workspaceKey: WS },
  ];

  // Initial sync populates sync-state.json so transcripts become "unchanged"
  await syncConversationTranscripts({ conversations, brainDir }, opts);
  const storePath = path.join(dataDir, 'store.json');
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const legacyCard = raw.items.find(i => i.sourceRef === 'conv:conv-legacy');
  const lockedCard = raw.items.find(i => i.sourceRef === 'conv:conv-locked');

  // Simulate previous-build card: truncated title + empty aiSummary
  legacyCard.title = '帮我把多账号飞书任务接入需求看板…';
  legacyCard.aiSummary = '';
  legacyCard.summarySource = '';

  // Simulate AI-authored card whose summarySource='ai' must NEVER be overwritten
  lockedCard.title = 'AI 指定的截断标题…';
  lockedCard.aiSummary = '保留的 AI 精炼摘要';
  lockedCard.summarySource = 'ai';

  fs.writeFileSync(storePath, JSON.stringify(raw, null, 2));

  // Non-forced sync with unchanged transcripts still migrates legacy card cleanly
  const res = await syncConversationTranscripts({ conversations, brainDir }, opts);
  assert.equal(res.scanned, 0);

  const migratedLegacy = await store.getItem(legacyCard.id, opts);
  assert.equal(migratedLegacy.title, '飞书任务多账号接入');
  assert.ok(migratedLegacy.aiSummary.includes('飞书任务'));
  assert.equal(migratedLegacy.summarySource, 'heuristic');
  assert.equal(migratedLegacy.originalPrompt, longPrompt);
  assert.equal(migratedLegacy.prompts[0].text, longPrompt);

  const untouchedLocked = await store.getItem(lockedCard.id, opts);
  assert.equal(untouchedLocked.title, 'AI 指定的截断标题…');
  assert.equal(untouchedLocked.aiSummary, '保留的 AI 精炼摘要');
  assert.equal(untouchedLocked.summarySource, 'ai');

  // Legacy cards that already have summarySource='heuristic' from pass 1 but still carry
  // raw session-<uuid> titles or broken mid-sentence summary holes are also cleanly repaired.
  const raw2 = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  raw2.items.push(
    {
      id: 'REQ-091',
      workspaceKey: WS,
      title: 'session-33333333-4444-4555-8666-777777777777 指挥该会话完成 usagedeck 新功能',
      originalPrompt: 'session-33333333-4444-4555-8666-777777777777 指挥该会话完成 usagedeck 新功能，增加 Gemini 订阅额度的显示',
      prompts: [{ id: 'p91', ts: nowIso, conversationId: 'conv-uuid-title', text: 'session-33333333-4444-4555-8666-777777777777 指挥该会话完成 usagedeck 新功能，增加 Gemini 订阅额度的显示' }],
      sessions: [{ conversationId: 'conv-uuid-title', title: 'UsageDeck Gemini Subscription Display', role: 'primary', linkedAt: nowIso, lastActiveAt: nowIso }],
      autoCaptured: true,
      aiSummary: '已有信息可以从 读，开发工作可以安排给',
      summarySource: 'heuristic',
      status: 'doing',
      priority: 'p2',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastTouchedAt: nowIso,
    },
    {
      id: 'REQ-092',
      workspaceKey: WS,
      title: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee 排查登录超时',
      originalPrompt: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee 排查登录超时',
      prompts: [{ id: 'p92', ts: nowIso, conversationId: 'conv-no-title', text: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee 排查登录超时' }],
      sessions: [{ conversationId: 'conv-no-title', title: '', role: 'primary', linkedAt: nowIso, lastActiveAt: nowIso }],
      autoCaptured: true,
      aiSummary: '排查登录超时',
      summarySource: 'heuristic',
      status: 'doing',
      priority: 'p2',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastTouchedAt: nowIso,
    },
  );
  fs.writeFileSync(storePath, JSON.stringify(raw2, null, 2));

  await syncConversationTranscripts({ conversations, brainDir }, opts);
  const fixed91 = await store.getItem('REQ-091', opts);
  assert.equal(fixed91.title, 'UsageDeck Gemini Subscription Display');
  assert.ok(fixed91.aiSummary.includes('usagedeck'));
  assert.ok(fixed91.originalPrompt.startsWith('session-33333333'), 'originalPrompt never mutated');

  const fixed92 = await store.getItem('REQ-092', opts);
  assert.equal(fixed92.title, '排查登录超时', 'leading session-<uuid> stripped even without conversationTitle');
});
