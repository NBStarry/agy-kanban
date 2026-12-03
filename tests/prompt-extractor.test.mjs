import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  unwrapUserRequest,
  isNoisePrompt,
  derivePromptTitle,
  buildHeuristicSummary,
  needsTitleCleanup,
  extractTranscriptPrompts,
  isChildTranscript,
} from '../lib/prompt-extractor.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-extractor-'));

test('unwrapUserRequest extracts inner <USER_REQUEST> verbatim and strips wrappers', () => {
  const wrapped = '<USER_REQUEST>\n帮我给看板加个自动提取原话的功能\n保留换行和细节\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-03T11:00:00+08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed\n</USER_SETTINGS_CHANGE>';
  assert.equal(unwrapUserRequest(wrapped), '帮我给看板加个自动提取原话的功能\n保留换行和细节');

  const withSystem = '<SYSTEM_MESSAGE>\n[需求看板 · proj] auto injected\n</SYSTEM_MESSAGE>\n<USER_REQUEST>\n排查一下测试失败的原因\n</USER_REQUEST>';
  assert.equal(unwrapUserRequest(withSystem), '排查一下测试失败的原因');

  const plainWithMeta = '  支持导出 CSV 报表  \n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
  assert.equal(unwrapUserRequest(plainWithMeta), '支持导出 CSV 报表');

  const onlySystem = '<SYSTEM_MESSAGE>\ninternal notice\n</SYSTEM_MESSAGE>';
  assert.equal(unwrapUserRequest(onlySystem), '');

  assert.equal(unwrapUserRequest(null), '');
  assert.equal(unwrapUserRequest(undefined), '');
});

test('isNoisePrompt filters noise conservatively without dropping real requirements', () => {
  const noiseCases = [
    '', '   ', 'a', '1', '2', '?', '...', '123', '好', 'ok', 'y', 'n',
    '好的', '好的。', '行', '可以', '继续', '嗯', '嗯嗯', '收到', '谢谢', '感谢',
    '确认', '确认推进吧', '同意', '没问题', '就这样', '也执行了', '执行了',
    'OK', 'okay', 'yes', 'no', 'go', 'continue', 'proceed', 'done', 'LGTM', 'looks good', 'thanks', 'thx',
    'ok go', 'ok 好的', 'ok!',
    '/compact', '/status', '/help', '/swarm',
    '<SYSTEM_MESSAGE>hello', '[swarm] new board message #5', '[board] ping', '[需求看板 · demo] 自动注入',
    '来自 DSH 工作会话自动回流：turn/end', '「来自 DSH 工作会话自动回流」done',
  ];
  for (const sample of noiseCases) {
    assert.equal(isNoisePrompt(sample), true, `expected noise: ${JSON.stringify(sample)}`);
  }

  const realCases = [
    '修一下登录',
    '再加个导出',
    '1 根治一下',
    'ok 验收通过了，合并吧',
    'acp模式是什么，讲一下',
    '/swarm 你在 antigravity 里面也做一个需求看板吧',
    '为什么我的 antigravity app 总是突然切换我的谷歌账号？帮我排查一下',
    'Fix the race condition in lockfile cleanup when sidecar restarts',
    'DSH 唤醒 AGY',
  ];
  for (const sample of realCases) {
    assert.equal(isNoisePrompt(sample), false, `must keep real prompt: ${JSON.stringify(sample)}`);
  }
});

test('derivePromptTitle prefers clean conversationTitle on long prompts, strips slash/session prefixes without trailing ellipsis', () => {
  assert.equal(
    derivePromptTitle('/swarm 做一个跨会话需求看板\n支持自动提取原话'),
    '做一个跨会话需求看板 支持自动提取原话',
  );
  assert.equal(derivePromptTitle('/plan 优化数据库索引性能'), '优化数据库索引性能');
  assert.equal(derivePromptTitle('/boost 加速构建'), '加速构建');

  const longPrompt = '帮我重构整个认证模块，支持 OAuth2 PKCE 流程、自动刷新令牌、多工作区会话隔离、以及失败回退到本地缓存，并补充完整的单元测试和集成测试，覆盖所有边界条件、并发锁竞争、网络断连重连和错误恢复场景';
  // Clean non-generic conversationTitle wins when prompt > 36 chars
  assert.equal(derivePromptTitle(longPrompt, '认证模块 OAuth2 重构'), '认证模块 OAuth2 重构');

  // Without conversationTitle, extracts clean complete clause without ugly trailing ellipsis
  const title = derivePromptTitle(longPrompt);
  assert.ok(title.length <= 90, `title too long: ${title.length}`);
  assert.ok(!title.endsWith('…') && !title.endsWith('...'), `unexpected ellipsis in clause title: ${title}`);
  assert.ok(title.startsWith('帮我重构整个认证模块'));

  // Bare DSH dispatch stub falls back to conversationTitle
  assert.equal(
    derivePromptTitle('session-11111111-2222-4333-8444-555555555555 指挥其完成任务', 'UsageDeck 额度显示开发'),
    'UsageDeck 额度显示开发',
  );
  assert.equal(
    derivePromptTitle('session-22222222-3333-4444-8555-666666666666 指挥这个 session 去完成任务', 'IM 助手开发'),
    'IM 助手开发',
  );
  // Bare DSH stub with empty conversationTitle strips session-<uuid> prefix cleanly
  assert.equal(
    derivePromptTitle('session-11111111-2222-4333-8444-555555555555 指挥其完成任务', ''),
    '指挥其完成任务',
  );
  // Long DSH prompt with generic conversationTitle preserves real words without session UUID
  const richDsh = 'session-33333333-4444-4555-8666-777777777777 指挥该会话完成 usagedeck 新功能，增加 Gemini 订阅额度的显示';
  const richTitle = derivePromptTitle(richDsh, 'Generic Title');
  assert.ok(richTitle.includes('usagedeck'));
  assert.ok(!richTitle.includes('session-33333333'));
  // Long DSH prompt with real conversationTitle prefers conversationTitle
  assert.equal(derivePromptTitle(richDsh, 'UsageDeck Gemini 额度'), 'UsageDeck Gemini 额度');
});

test('buildHeuristicSummary condenses single/multi-turn prompts cleanly without UUIDs or mid-word clips', () => {
  // Strips /cmd and session-<uuid>
  const bare = buildHeuristicSummary({
    prompts: [{ text: 'session-11111111-2222-4333-8444-555555555555 指挥其完成任务' }],
    conversationTitle: 'UsageDeck 额度显示开发',
  });
  assert.equal(bare, 'UsageDeck 额度显示开发');

  // Single rich prompt strips slash cmd & stays complete
  const single = buildHeuristicSummary({
    originalPrompt: '/swarm 帮我把飞书任务接入需求看板，支持多账号缓存与智能匹配。',
  });
  assert.ok(!single.startsWith('/swarm'));
  assert.ok(single.includes('飞书任务'));
  assert.ok(!single.endsWith('…'));

  // Multi-turn divergent prompts combine initial goal + latest focus (ignoring noise acks)
  const multi = buildHeuristicSummary({
    prompts: [
      { text: '给登录接口加上限流与告警日志' },
      { text: '好的' },
      { text: '顺便补充 IP 白名单配置和 Prometheus 指标' },
    ],
  });
  assert.match(multi, /限流/);
  assert.match(multi, /最新关注：/);
  assert.match(multi, /白名单/);

  // Long English sentence avoids cutting mid-word
  const longEn = buildHeuristicSummary({
    originalPrompt: 'Implement comprehensive multi-tenant authentication verification middleware supporting automatic token refreshing mechanisms across isolated workspace containers',
  });
  assert.ok(longEn.length <= 140);
  assert.ok(!longEn.endsWith('…'));
  assert.ok(!/[A-Za-z]-$/.test(longEn));
  // Ensure last ASCII token is a complete word from the source
  const lastWord = longEn.split(/\s+/).pop();
  assert.ok(new RegExp(`\\b${lastWord}\\b`).test('Implement comprehensive multi-tenant authentication verification middleware supporting automatic token refreshing mechanisms across isolated workspace containers'));

  // Empty prompts fall back to description or conversationTitle
  assert.equal(buildHeuristicSummary({ description: '修复离线缓存锁竞争。' }), '修复离线缓存锁竞争');
  assert.equal(buildHeuristicSummary({ conversationTitle: '仅标题会话' }), '仅标题会话');
  assert.equal(buildHeuristicSummary({}), '');

  // Mid-sentence session-<uuid> is replaced with grammatical "关联会话" instead of empty hole
  const midSession = buildHeuristicSummary({
    originalPrompt: '我们要在仿真环境上跑通新模型的推理执行链，已有信息可以从 session-11112222-aaaa-4444 读，开发工作可以安排给 session-33334444-bbbb-5555',
  });
  assert.ok(!midSession.includes('session-'));
  assert.ok(midSession.includes('从关联会话读'), `expected grammatical replacement, got: ${midSession}`);
  assert.ok(midSession.includes('安排给关联会话'), `expected grammatical replacement, got: ${midSession}`);

  // When >30 prompts evicted prompt #1 from prompts[], originalPrompt is still preserved as initial goal
  const evictedSummary = buildHeuristicSummary({
    originalPrompt: 'session-44444444-5555-4666-8777-888888888888 你继续指导该会话，为什么需要通过两段回环转发？节点应该直连主服务才对',
    prompts: [
      { text: '做完了之后应该提 PR 合并' },
      { text: '对齐吧，Alice 的 PR #453 更新了，你帮我看下我们这边需不需要继续更新' },
    ],
    conversationTitle: '模型训练卡',
  });
  assert.ok(evictedSummary.includes('节点应该直连主服务'), `must preserve originalPrompt goal: ${evictedSummary}`);
  assert.match(evictedSummary, /最新关注：.*453/);

  // needsTitleCleanup detects truncated titles, leading session-<uuid>, and leading /cmd
  assert.equal(needsTitleCleanup('旧卡片截断标题…'), true);
  assert.equal(needsTitleCleanup('session-33333333-4444-4555-8666-777777777777 指挥该会话'), true);
  assert.equal(needsTitleCleanup('/swarm 做一个看板'), true);
  assert.equal(needsTitleCleanup('UsageDeck Gemini Subscription Display'), false);
});

test('extractTranscriptPrompts parses real-format JSONL and ignores non-explicit/bad lines', () => {
  const dir = tmp();
  const file = path.join(dir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-02T17:14:28+08:00',
      content: '<USER_REQUEST>\n第一条真实需求\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
    }),
    'not valid json {{{',
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'reply' }),
    JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'USER_INPUT', content: '<USER_REQUEST>system injected</USER_REQUEST>' }),
    JSON.stringify({
      stepIndex: '12',
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      ts: '2026-12-02T10:00:00.000Z',
      content: '<USER_REQUEST>\n第二条追问\n</USER_REQUEST>',
    }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

  const extracted = extractTranscriptPrompts(file);
  assert.equal(extracted.length, 2);
  assert.deepEqual(extracted[0], {
    stepIndex: '0',
    ts: '2026-12-02T09:14:28.000Z',
    text: '第一条真实需求',
  });
  assert.deepEqual(extracted[1], {
    stepIndex: '12',
    ts: '2026-12-02T10:00:00.000Z',
    text: '第二条追问',
  });

  assert.deepEqual(extractTranscriptPrompts(path.join(dir, 'missing.jsonl')), []);
});

test('isChildTranscript identifies swarm/subagent transcripts without false positives', () => {
  const dir = tmp();

  const swarmWorker = path.join(dir, 'worker.jsonl');
  fs.writeFileSync(swarmWorker, [
    JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[swarm] new board message #20' }),
    JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'You have just started. Your assignment ...' }),
  ].join('\n'));
  assert.equal(isChildTranscript(swarmWorker), true);

  const taggedChild = path.join(dir, 'tagged.jsonl');
  fs.writeFileSync(taggedChild, JSON.stringify({ type: 'USER_INPUT', content: '<swarm_worker>You are helper</swarm_worker>' }));
  assert.equal(isChildTranscript(taggedChild), true);

  const parentConv = path.join(dir, 'parent.jsonl');
  fs.writeFileSync(parentConv, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n了解一下当前仓库的任务和状态\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'If you want a subagent to continue working, revive it.' }),
  ].join('\n'));
  assert.equal(isChildTranscript(parentConv), false, 'parent conversation mentioning subagent must not be skipped');
});
