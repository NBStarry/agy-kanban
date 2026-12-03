import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getFeishuCachePath } from '../lib/paths.mjs';
import {
  FEISHU_CACHE_TTL_MS,
  safeFeishuErrorCode,
  safeFeishuUrl,
  readFeishuCache,
  writeFeishuCache,
  listFeishuProfiles,
  loadFeishuWorkspace,
  suggestFeishuMatches,
  formatFeishuTaskDescription,
  createFeishuTask,
  setFeishuTaskCompleted,
  commentFeishuTask,
} from '../lib/feishu.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-kanban-feishu-'));

function okUser(data) {
  return JSON.stringify({ ok: true, identity: 'user', data });
}

test('safeFeishuUrl strictly allows https on feishu.cn and larksuite.com without credentials', () => {
  assert.equal(
    safeFeishuUrl('https://applink.feishu.cn/client/todo/task?guid=abc-123'),
    'https://applink.feishu.cn/client/todo/task?guid=abc-123',
  );
  assert.equal(safeFeishuUrl('https://feishu.cn/task/1'), 'https://feishu.cn/task/1');
  assert.equal(safeFeishuUrl('https://sample.larksuite.com/task/detail?guid=1'), 'https://sample.larksuite.com/task/detail?guid=1');
  assert.equal(safeFeishuUrl('https://larksuite.com/x'), 'https://larksuite.com/x');

  const unsafe = [
    '', null, undefined, 123,
    'http://applink.feishu.cn/client/todo/task?guid=1',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@applink.feishu.cn/task/1',
    'https://user@feishu.cn/task/1',
    'https://evil-feishu.cn/task/1',
    'https://feishu.cn.evil.com/task/1',
    'https://applink.larkoffice.com/client/todo/detail?guid=1',
    'not a url',
  ];
  for (const sample of unsafe) {
    assert.equal(safeFeishuUrl(sample), '', `expected rejected URL: ${String(sample)}`);
  }
});

test('safeFeishuErrorCode maps known codes and masks unknown errors', () => {
  for (const code of [
    'CLI_AUTH', 'CLI_STORAGE', 'CLI_MISSING', 'CLI_TIMEOUT', 'CLI_FORMAT',
    'CLI_FAILED', 'INVALID_ACCOUNT', 'INVALID_STATUS', 'NO_ACCOUNTS', 'ABORT_ERR',
  ]) {
    assert.equal(safeFeishuErrorCode({ code }), code);
  }
  assert.equal(safeFeishuErrorCode(new Error('secret_token=abc123')), 'CLI_FAILED');
  assert.equal(safeFeishuErrorCode({ code: 'EACCES' }), 'CLI_FAILED');
  assert.equal(safeFeishuErrorCode(null), 'CLI_FAILED');
});

test('readFeishuCache / writeFeishuCache write atomically, strip secrets, sanitize URLs, never throw', () => {
  const opts = { dataDir: tmp() };
  assert.equal(readFeishuCache(opts), null);
  assert.equal(FEISHU_CACHE_TTL_MS, 5 * 60 * 1000);

  const now = Date.now();
  writeFeishuCache({
    fetchedAt: now,
    secretLeak: 'SHOULD_NOT_BE_WRITTEN',
    accounts: [{
      id: 'team-work',
      label: 'Alice · team-work',
      user: 'Alice',
      brand: 'feishu',
      ok: true,
      count: 1,
      todoCount: 1,
      doneCount: 0,
      tasklistCount: 1,
      accessToken: 'tok_secret_xyz',
      appSecret: 'sec_secret_xyz',
    }],
    tasklists: [{ guid: 'tl-1', name: 'Team Tasks', profile: 'team-work', profileLabel: 'Alice · team-work', secret: 'nope' }],
    tasks: [{
      guid: 't-1',
      profile: 'team-work',
      profileLabel: 'Alice · team-work',
      title: '完成驱动升级',
      url: 'javascript:alert(1)',
      completed: false,
      tasklistGuids: ['tl-1'],
      tasklistGuid: 'tl-1',
      tasklistName: 'Team Tasks',
      rawToken: 'should-strip',
    }],
    contextTasks: [],
  }, opts);

  const file = getFeishuCachePath(opts);
  const rawOnDisk = fs.readFileSync(file, 'utf8');
  assert.ok(!rawOnDisk.includes('SHOULD_NOT_BE_WRITTEN'));
  assert.ok(!rawOnDisk.includes('tok_secret_xyz'));
  assert.ok(!rawOnDisk.includes('sec_secret_xyz'));
  assert.ok(!rawOnDisk.includes('should-strip'));
  assert.ok(!rawOnDisk.includes('javascript:'));
  assert.deepEqual(fs.readdirSync(opts.dataDir).filter(f => f.endsWith('.tmp')), []);

  const read = readFeishuCache(opts);
  assert.equal(read.fetchedAt, now);
  assert.equal(read.profiles.length, 1);
  assert.equal(read.accounts.length, 1);
  assert.equal(read.tasks[0].key, 'team-work:t-1');
  assert.equal(read.tasks[0].url, '');

  // Corrupt cache never throws
  fs.writeFileSync(file, '{corrupt json', 'utf8');
  assert.equal(readFeishuCache(opts), null);
});

test('listFeishuProfiles validates output, strips extra keys, masks stderr secrets', async () => {
  const profiles = await listFeishuProfiles({
    runFile: (bin, args, opts, cb) => {
      assert.deepEqual(args, ['profile', 'list']);
      assert.equal(opts.env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER, '1');
      assert.equal(opts.env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER, '1');
      cb(null, JSON.stringify([
        { name: 'p1', appId: 'cli_123', brand: 'feishu', active: true, effective: true, user: 'Alice', tokenStatus: 'valid' },
        { name: 'p2', brand: 'lark', active: false },
      ]), '');
    },
  });
  assert.deepEqual(profiles, [
    { id: 'p1', label: 'Alice · p1', user: 'Alice', brand: 'feishu', active: true, effective: true },
    { id: 'p2', label: 'p2', user: '', brand: 'lark', active: false, effective: false },
  ]);

  await assert.rejects(
    listFeishuProfiles({ runFile: (_b, _a, _o, cb) => cb(null, '[]', '') }),
    { code: 'NO_ACCOUNTS' },
  );

  // Storage error must not leak raw stderr secret
  await assert.rejects(
    listFeishuProfiles({
      runFile: (_b, _a, _o, cb) => {
        const err = new Error('raw-secret-message');
        cb(err, '', JSON.stringify({ ok: false, error: { type: 'internal', subtype: 'storage', message: 'KEYCHAIN_SECRET_LEAK' } }));
      },
    }),
    err => err.code === 'CLI_STORAGE' && !err.message.includes('KEYCHAIN_SECRET_LEAK') && !err.message.includes('raw-secret-message'),
  );

  // ENOENT -> CLI_MISSING
  await assert.rejects(
    listFeishuProfiles({
      runFile: (_b, _a, _o, cb) => {
        const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
        cb(err, '', '');
      },
    }),
    { code: 'CLI_MISSING' },
  );

  // Timeout -> CLI_TIMEOUT
  await assert.rejects(
    listFeishuProfiles({
      runFile: (_b, _a, _o, cb) => {
        const err = Object.assign(new Error('killed'), { killed: true });
        cb(err, '', '');
      },
    }),
    { code: 'CLI_TIMEOUT' },
  );
});

test('loadFeishuWorkspace handles multi-profile concurrency, pagination, tasklists, ancestors, CLI_AUTH hints and cache', async () => {
  const opts = { dataDir: tmp() };
  let inFlight = 0;
  let maxInFlight = 0;
  let callCount = 0;

  const mockRunFile = (_bin, args, _options, cb) => {
    callCount += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      if (args[0] === 'profile' && args[1] === 'list') {
        cb(null, JSON.stringify([
          { name: 'auth-expired', user: 'Alice', brand: 'feishu', active: true, effective: true },
          { name: 'team-work', user: 'Alice', brand: 'feishu', active: false },
          { name: 'personal', user: 'Alice', brand: 'feishu', active: false },
        ]), '');
        return;
      }
      const profileIdx = args.indexOf('--profile');
      const profile = profileIdx >= 0 ? args[profileIdx + 1] : '';
      const paramsIdx = args.indexOf('--params');
      const params = paramsIdx >= 0 ? JSON.parse(args[paramsIdx + 1]) : {};

      if (profile === 'auth-expired') {
        const err = new Error('exit 1');
        cb(err, '', JSON.stringify({
          ok: false,
          identity: 'user',
          error: { type: 'authorization', subtype: 'missing_scope', message: 'TOP_SECRET_BEARER_TOKEN' },
        }));
        return;
      }

      if (args[1] === 'tasks' && args[2] === 'list' && profile === 'team-work') {
        if (!params.page_token) {
          cb(null, okUser({
            has_more: true,
            page_token: 'p2',
            items: [{
              guid: 'g-child',
              summary: '实现 DeviceX 驱动重连',
              description: '详细说明',
              status: 'todo',
              url: 'https://applink.feishu.cn/client/todo/task?guid=g-child',
              due: { timestamp: '1796284800000', is_all_day: true },
              parent_task_guid: 'g-parent',
              subtask_count: 0,
              reminders: [{ id: '1', relative_fire_minute: 30 }],
              tasklists: [{ tasklist_guid: 'tl-core' }],
              created_at: '1796000000000',
              updated_at: '1796100000000',
            }],
          }), '');
        } else {
          cb(null, okUser({
            has_more: false,
            items: [{
              guid: 'g-done',
              summary: '旧版接口清理',
              completed_at: '1796150000000',
              url: 'https://evil.com/phish',
              tasklists: [{ tasklist_guid: 'tl-core' }],
            }],
          }), '');
        }
        return;
      }

      if (args[1] === 'tasklists' && args[2] === 'list' && profile === 'team-work') {
        cb(null, okUser({
          has_more: false,
          items: [{ guid: 'tl-core', name: '核心研发' }],
        }), '');
        return;
      }

      if (args[1] === 'tasks' && args[2] === 'get' && profile === 'team-work' && params.task_guid === 'g-parent') {
        cb(null, okUser({
          task: {
            guid: 'g-parent',
            summary: 'DeviceX 底层通信稳定性',
            status: 'todo',
            url: 'https://applink.feishu.cn/client/todo/task?guid=g-parent',
            tasklists: [{ tasklist_guid: 'tl-core' }],
          },
        }), '');
        return;
      }

      if (args[1] === 'tasks' && args[2] === 'list' && profile === 'personal') {
        cb(null, okUser({
          has_more: false,
          items: [{ guid: 'g-p1', summary: '整理个人周报', status: 'todo' }],
        }), '');
        return;
      }

      if (args[1] === 'tasklists' && args[2] === 'list' && profile === 'personal') {
        // Simulate missing task:tasklist:read scope -> graceful degradation
        cb(new Error('scope'), '', JSON.stringify({ ok: false, error: { type: 'authorization', subtype: 'missing_scope' } }));
        return;
      }

      cb(new Error('unexpected call'), '', '');
    }, 10);
  };

  const ws = await loadFeishuWorkspace({ status: 'all', profile: 'all', runFile: mockRunFile }, opts);
  assert.equal(ws.fromCache, false);
  assert.ok(maxInFlight <= 2, `concurrency exceeded 2: ${maxInFlight}`);
  assert.equal(ws.accounts.length, 3);

  const expiredAcc = ws.accounts.find(a => a.id === 'auth-expired');
  assert.equal(expiredAcc.ok, false);
  assert.equal(expiredAcc.errorCode, 'CLI_AUTH');
  assert.equal(expiredAcc.authHint, 'lark-cli auth login --profile auth-expired --domain task');
  assert.ok(!expiredAcc.errorMessage.includes('TOP_SECRET_BEARER_TOKEN'));

  const teamAcc = ws.accounts.find(a => a.id === 'team-work');
  assert.equal(teamAcc.ok, true);
  assert.equal(teamAcc.count, 2);
  assert.equal(teamAcc.todoCount, 1);
  assert.equal(teamAcc.doneCount, 1);
  assert.equal(teamAcc.tasklistCount, 1);
  assert.equal(teamAcc.truncated, false);
  assert.equal(teamAcc.contextPartial, false);

  const child = ws.tasks.find(t => t.guid === 'g-child');
  assert.equal(child.key, 'team-work:g-child');
  assert.equal(child.tasklistName, '核心研发');
  assert.equal(child.parentTitle, 'DeviceX 底层通信稳定性');
  assert.equal(child.due, 1796284800000);
  assert.equal(child.allDay, true);
  assert.equal(child.hasReminder, true);
  assert.equal(child.contextOnly, false);

  const done = ws.tasks.find(t => t.guid === 'g-done');
  assert.equal(done.completed, true);
  assert.equal(done.status, 'done');
  assert.equal(done.url, '', 'non-feishu URL stripped');

  assert.equal(ws.contextTasks.length, 1);
  assert.equal(ws.contextTasks[0].guid, 'g-parent');
  assert.equal(ws.contextTasks[0].contextOnly, true);

  // Personal tasks still loaded despite tasklists scope failure
  assert.equal(ws.tasks.find(t => t.guid === 'g-p1').profile, 'personal');

  // Cached filtered view triggers 0 CLI calls while preserving accounts & tasklists
  const callsAfterLoad = callCount;
  const cachedTodo = await loadFeishuWorkspace({ status: 'todo', profile: 'team-work', runFile: mockRunFile }, opts);
  assert.equal(cachedTodo.fromCache, true);
  assert.equal(callCount, callsAfterLoad);
  assert.equal(cachedTodo.tasks.length, 1);
  assert.equal(cachedTodo.tasks[0].guid, 'g-child');
  assert.equal(cachedTodo.accounts.length, 3);
  assert.equal(cachedTodo.tasklists.length, 1);

  // force: true re-fetches single profile and merges cleanly into full cache
  const refreshedSingle = await loadFeishuWorkspace({ status: 'all', profile: 'personal', force: true, runFile: mockRunFile }, opts);
  assert.equal(refreshedSingle.fromCache, false);
  assert.equal(refreshedSingle.tasks.length, 1);
  const mergedCache = readFeishuCache(opts);
  assert.equal(mergedCache.tasks.length, 3, 'other profiles preserved on partial refresh');

  // Validation errors
  await assert.rejects(loadFeishuWorkspace({ status: 'bogus', runFile: mockRunFile }, opts), { code: 'INVALID_STATUS' });
  await assert.rejects(loadFeishuWorkspace({ profile: '--evil', runFile: mockRunFile }, opts), { code: 'INVALID_ACCOUNT' });
});

test('loadFeishuWorkspace rejects non-user identity and legacy {code:0} envelopes, enforces 15 ancestor cap', async () => {
  const opts = { dataDir: tmp() };

  // Legacy OpenAPI { code: 0 } without ok:true & identity:'user' -> CLI_FORMAT
  const badEnvelopeWs = await loadFeishuWorkspace({
    force: true,
    runFile: (_bin, args, _o, cb) => {
      if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p1', user: 'U' }]), '');
      return cb(null, JSON.stringify({ code: 0, msg: 'ok', data: { items: [], has_more: false } }), '');
    },
  }, opts);
  assert.equal(badEnvelopeWs.accounts[0].ok, false);
  assert.equal(badEnvelopeWs.accounts[0].errorCode, 'CLI_FORMAT');

  // Bot identity rejected -> CLI_FORMAT
  const botWs = await loadFeishuWorkspace({
    force: true,
    runFile: (_bin, args, _o, cb) => {
      if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p1', user: 'U' }]), '');
      return cb(null, JSON.stringify({ ok: true, identity: 'bot', data: { items: [], has_more: false } }), '');
    },
  }, opts);
  assert.equal(botWs.accounts[0].errorCode, 'CLI_FORMAT');

  // 18 distinct missing parents -> capped at 15 `tasks get` calls with contextPartial: true
  let getCalls = 0;
  const tasksWithParents = Array.from({ length: 18 }, (_, i) => ({
    guid: `c-${i}`,
    summary: `子任务 ${i}`,
    status: 'todo',
    parent_task_guid: `p-${i}`,
  }));
  const capped = await loadFeishuWorkspace({
    force: true,
    runFile: (_bin, args, _o, cb) => {
      if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p1', user: 'U' }]), '');
      if (args[1] === 'tasks' && args[2] === 'list') return cb(null, okUser({ has_more: false, items: tasksWithParents }), '');
      if (args[1] === 'tasklists') return cb(null, okUser({ has_more: false, items: [] }), '');
      if (args[1] === 'tasks' && args[2] === 'get') {
        getCalls += 1;
        const params = JSON.parse(args[args.indexOf('--params') + 1]);
        return cb(null, okUser({ task: { guid: params.task_guid, summary: `父 ${params.task_guid}`, status: 'todo' } }), '');
      }
      return cb(new Error('unexpected'), '', '');
    },
  }, opts);
  assert.equal(getCalls, 15);
  assert.equal(capped.accounts[0].contextPartial, true);
  assert.equal(capped.contextTasks.filter(c => c.contextReason === 'REQUEST_LIMIT').length, 3);
});

test('suggestFeishuMatches supports Tier 1 GUID, Tier 2 bilingual overlap, stopword filtering and todo tie-break', () => {
  const feishuTasks = [
    { guid: 'guid-exact-999', profile: 'p1', profileLabel: 'U · p1', title: '完全不同的标题', url: 'https://feishu.cn/t/1', completed: false, tasklistName: '其他', parentTitle: '', due: null },
    { guid: 'guid-td-done', profile: 'p1', profileLabel: 'U · p1', title: 'UsageDeck 支持 Gemini 额度显示', url: 'https://feishu.cn/t/2', completed: true, tasklistName: '插件', parentTitle: '', due: null },
    { guid: 'guid-td-todo', profile: 'p1', profileLabel: 'U · p1', title: 'UsageDeck 支持 Gemini 额度显示', url: 'https://feishu.cn/t/3', completed: false, tasklistName: '插件', parentTitle: '', due: 1796284800000 },
    { guid: 'guid-im', profile: 'p2', profileLabel: 'U · p2', title: 'IM 助手消息断连排查', url: '', completed: false, tasklistName: 'IM助手', parentTitle: '', due: null },
    { guid: 'guid-model', profile: 'p2', profileLabel: 'U · p2', title: 'DeviceX 策略训练加速', url: '', completed: false, tasklistName: '模型项目', parentTitle: '训练任务', due: null },
    { guid: 'guid-stop', profile: 'p1', profileLabel: 'U · p1', title: '帮我们完成一下这个任务问题', url: '', completed: false, tasklistName: '', parentTitle: '', due: null },
    { guid: 'guid-ctx', profile: 'p1', profileLabel: 'U · p1', title: 'UsageDeck 额度显示', url: '', completed: false, contextOnly: true },
  ];

  // Tier 1 applink GUID match -> score 100
  const exact = suggestFeishuMatches({
    title: '随便一个本地标题',
    originalPrompt: '请处理 https://applink.feishu.cn/client/todo/task?guid=guid-exact-999 的验收',
  }, feishuTasks);
  assert.equal(exact[0].guid, 'guid-exact-999');
  assert.equal(exact[0].score, 100);

  // Tier 2 UsageDeck overlap + uncompleted preferred on tie + contextOnly skipped
  const td = suggestFeishuMatches({
    title: 'UsageDeck 额度显示开发',
    aiSummary: '在 UsageDeck 增加 Gemini 订阅额度展示',
    workspaceKey: '/tmp/UsageDeck',
  }, feishuTasks, { limit: 2 });
  assert.equal(td.length, 2);
  assert.equal(td[0].guid, 'guid-td-todo', 'uncompleted task wins tie');
  assert.equal(td[1].guid, 'guid-td-done');
  assert.ok(td[0].score >= 50 && td[0].score <= 95);
  assert.ok(td[0].reason.includes('关键词匹配'));

  // Tier 2 DeviceX training match
  const modelMatch = suggestFeishuMatches({
    title: '策略训练加速优化',
    originalPrompt: '排查 DeviceX 策略训练吞吐量瓶颈',
  }, feishuTasks);
  assert.equal(modelMatch[0].guid, 'guid-model');

  // Stopword-only prompt matches nothing
  const noise = suggestFeishuMatches({
    title: '帮我完成一下这个任务',
    originalPrompt: '我们目前可以进行这个问题',
  }, feishuTasks);
  assert.deepEqual(noise, []);

  // Regression: Chinese particles, generic dev stopwords, ultra-long completed tasks,
  // and workspace/DSH-only mentions must NOT produce noisy false positives.
  const noisyPool = [
    {
      guid: 'guid-long-done',
      profile: 'p1',
      profileLabel: 'U · p1',
      title: '采集的 rgb、depth、红外图像与传感器数据的仓库配置检查，确认是否需要增加当前显示方案并在测试环境下完成同步测试与复核归档流程记录说明文档',
      completed: true,
      tasklistName: 'Team Tasks',
    },
    {
      guid: 'guid-pr-done',
      profile: 'p1',
      profileLabel: 'U · p1',
      title: '飞书插件 PR review 并跑通配置测试',
      completed: true,
      tasklistName: '工作',
    },
    {
      guid: 'guid-im-dsh',
      profile: 'p1',
      profileLabel: 'U · p1',
      title: '交付 DSH 单 IM 助手并完成一题端到端验收',
      completed: false,
      tasklistName: 'Plugin Suite',
    },
    {
      guid: 'guid-pointcloud',
      profile: 'p1',
      profileLabel: 'U · p1',
      title: '3D 渲染视图当前显示优化',
      completed: false,
      tasklistName: '',
    },
    {
      guid: 'guid-action-done',
      profile: 'p1',
      profileLabel: 'U · p1',
      title: 'DeviceX 运动模型：逐条体检视频与动作数据',
      completed: true,
      tasklistName: '',
    },
  ];

  // REQ-001 (UsageDeck): must not match 180-char completed task on "增加/的显/显示"
  assert.deepEqual(suggestFeishuMatches({
    title: 'UsageDeck Gemini Subscription Display',
    aiSummary: '指挥该会话完成 usagedeck 新功能，增加 Gemini 订阅额度的显示',
  }, noisyPool), []);

  // REQ-003 (Proxy config): must not match completed tasks on "仓库/配置/是否/方案/测试/同步"
  assert.deepEqual(suggestFeishuMatches({
    title: '了解一下当前仓库的任务和状态',
    aiSummary: '同步仓库配置并在代理工具中测试导入方案是否正常',
  }, noisyPool), []);

  // REQ-006 / REQ-007 (DSH browser / kanban): must not hit IM 助手 solely on DSH + Plugins or 3D view on "当前/显示"
  assert.deepEqual(suggestFeishuMatches({
    title: 'DSH 侧边浏览器',
    workspaceKey: '/Users/dev/projects/my-plugins',
    originalPrompt: '在 DSH plugins 里优化侧边浏览器当前显示效果',
  }, noisyPool), []);
  assert.deepEqual(suggestFeishuMatches({
    title: 'Antigravity 中的需求看板重新设计',
    workspaceKey: '/Users/dev/projects/agy-plugins',
    originalPrompt: '在 antigravity 做一个我在 dsh 中的需求看板，当前显示不全',
  }, noisyPool), []);

  // REQ-010 (policy model): must not hit completed task on single generic CJK term "动作"
  assert.deepEqual(suggestFeishuMatches({
    title: '我想知道 policy-v2 在实际训练使用中有什么细节技巧吗，为什么动作不连贯',
  }, noisyPool), []);

  // Real high-signal match REQ-002 (IM 助手开发) still hits IM 助手 strongly
  const imHit = suggestFeishuMatches({
    title: 'IM 助手开发',
    aiSummary: 'IM 助手开发；最新关注：开发通过 dsh 工作 session',
  }, noisyPool);
  assert.equal(imHit.length, 1);
  assert.equal(imHit[0].guid, 'guid-im-dsh');
  assert.ok(imHit[0].score >= 50);
});

test('formatFeishuTaskDescription follows standard task template and redacts secrets', () => {
  const md = formatFeishuTaskDescription({
    id: 'REQ-012',
    workspaceKey: '/Users/dev/projects/agy-kanban',
    title: '接入飞书任务联动',
    originalPrompt: '帮我把飞书任务接入看板，不要泄露 sk-secret1234567890abcdef 和 Bearer abcdefghijklmnop1234',
    prompts: [
      { text: '帮我把飞书任务接入看板，不要泄露 sk-secret1234567890abcdef 和 Bearer abcdefghijklmnop1234' },
      { text: '再补一个多账号授权提示，app_secret=mySuperSecretValue99' },
    ],
    acceptanceCriteria: [
      { text: '支持多 profile 读取', done: true },
      { text: '写入前二次确认', done: false },
    ],
    status: 'doing',
    nextStep: '补全离线单测',
    blocker: '',
    relatedFiles: ['/Users/dev/projects/agy-kanban/lib/feishu.mjs'],
  });
  assert.match(md, /## 用户要求/);
  assert.match(md, /## 验收条件/);
  assert.match(md, /- \[x\] 支持多 profile 读取/);
  assert.match(md, /- \[ \] 写入前二次确认/);
  assert.match(md, /## 当前推进/);
  assert.match(md, /补全离线单测/);
  assert.match(md, /## 成果与证据入口/);
  assert.match(md, /agy-kanban/);
  assert.match(md, /REQ-012/);
  assert.match(md, /需要本地项目访问权限/);
  assert.match(md, /lib\/feishu\.mjs/);
  assert.ok(!md.includes('sk-secret1234567890abcdef'));
  assert.ok(!md.includes('abcdefghijklmnop1234'));
  assert.ok(!md.includes('mySuperSecretValue99'));
});

test('write helpers use verified lark-cli flags, require explicit profile, check ok && identity=user (mocked only)', async () => {
  const calls = [];
  const mockRun = (_bin, args, _opts, cb) => {
    calls.push(args);
    if (args[1] === '+create') {
      return cb(null, okUser({ guid: 'new-guid-1', url: 'https://applink.feishu.cn/client/todo/task?guid=new-guid-1' }), '');
    }
    if (args[1] === '+complete') {
      return cb(null, okUser({ status: 'done', completed_at: '1796284800000', already_completed: false }), '');
    }
    if (args[1] === '+reopen') {
      return cb(null, okUser({ status: 'todo' }), '');
    }
    if (args[1] === '+comment') {
      return cb(null, okUser({ comment_id: 'cmt-77' }), '');
    }
    return cb(new Error('unexpected'), '', '');
  };

  const created = await createFeishuTask({
    profile: 'team-work',
    summary: '实现飞书联动',
    description: '## 用户要求\n测试',
    tasklistGuid: 'tl-1',
    dueTimestamp: 1796284800000,
    runFile: mockRun,
  });
  assert.deepEqual(created, {
    guid: 'new-guid-1',
    profile: 'team-work',
    title: '实现飞书联动',
    url: 'https://applink.feishu.cn/client/todo/task?guid=new-guid-1',
    completed: false,
    tasklistGuid: 'tl-1',
    due: 1796284800000,
  });
  assert.deepEqual(calls[0], [
    'task', '+create', '--as', 'user', '--format', 'json',
    '--profile', 'team-work',
    '--summary', '实现飞书联动',
    '--description', '## 用户要求\n测试',
    '--tasklist-id', 'tl-1',
    '--due', '1796284800000',
  ]);

  const done = await setFeishuTaskCompleted({ profile: 'team-work', guid: 'new-guid-1', completed: true, runFile: mockRun });
  assert.deepEqual(done, { guid: 'new-guid-1', profile: 'team-work', completed: true, status: 'done' });
  assert.deepEqual(calls[1], ['task', '+complete', '--as', 'user', '--format', 'json', '--profile', 'team-work', '--task-id', 'new-guid-1']);

  const reopened = await setFeishuTaskCompleted({ profile: 'team-work', guid: 'new-guid-1', completed: false, runFile: mockRun });
  assert.deepEqual(reopened, { guid: 'new-guid-1', profile: 'team-work', completed: false, status: 'todo' });
  assert.deepEqual(calls[2], ['task', '+reopen', '--as', 'user', '--format', 'json', '--profile', 'team-work', '--task-id', 'new-guid-1']);

  const commented = await commentFeishuTask({ profile: 'team-work', guid: 'new-guid-1', content: '已完成离线单测', runFile: mockRun });
  assert.deepEqual(commented, { ok: true, guid: 'new-guid-1', profile: 'team-work', commentId: 'cmt-77' });
  assert.deepEqual(calls[3], ['task', '+comment', '--as', 'user', '--format', 'json', '--profile', 'team-work', '--task-id', 'new-guid-1', '--content', '已完成离线单测']);

  // Missing or flag-like profile strictly rejected (never falls back!)
  await assert.rejects(createFeishuTask({ summary: 'x', runFile: mockRun }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(createFeishuTask({ profile: '--bad', summary: 'x', runFile: mockRun }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(setFeishuTaskCompleted({ guid: 'g1', runFile: mockRun }), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(commentFeishuTask({ guid: 'g1', content: 'hi', runFile: mockRun }), { code: 'INVALID_ACCOUNT' });

  // Bot identity or legacy code:0 rejected
  await assert.rejects(
    createFeishuTask({
      profile: 'team-work',
      summary: 'x',
      runFile: (_b, _a, _o, cb) => cb(null, JSON.stringify({ code: 0, data: { guid: 'g1' } }), ''),
    }),
    { code: 'CLI_FORMAT' },
  );
  await assert.rejects(
    commentFeishuTask({
      profile: 'team-work',
      guid: 'g1',
      content: 'hi',
      runFile: (_b, _a, _o, cb) => cb(new Error('auth'), '', JSON.stringify({ ok: false, error: { type: 'authentication', message: 'SECRET_TOKEN_XYZ' } })),
    }),
    err => err.code === 'CLI_AUTH' && !err.message.includes('SECRET_TOKEN_XYZ'),
  );
});
