import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getFeishuCachePath } from '../lib/paths.mjs';
import { bindSession, readBindings } from '../lib/bindings.mjs';
import {
  formatDecisionBlock, upsertDecisionInDescription, parseDecisionFromDescription,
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
  ensureProjectTasklist,
  getFeishuTask,
  moveFeishuTaskSection,
  updateFeishuTask,
  taskForTasklist,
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
              tasklists: [{ tasklist_guid: 'tl-core', section_guid: 's-doing' }],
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

      if (args[1] === 'sections' && args[2] === 'list' && profile === 'team-work') {
        assert.equal(params.resource_type, 'tasklist');
        assert.equal(params.resource_id, 'tl-core');
        cb(null, okUser(params.page_token ? { has_more: false, items: [{ guid: 's-doing', name: '进行中' }] }
          : { has_more: true, page_token: 'sections-page-2', items: [{ guid: 's-default', name: 'Default', is_default: true }] }), '');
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
  assert.equal(child.kanbanStatus, 'doing');
  assert.deepEqual(child.tasklistSections, [{ tasklistGuid: 'tl-core', sectionGuid: 's-doing' }]);
  assert.equal(ws.tasklists[0].sections.find(s => s.isDefault).role, 'todo');
  assert.equal(teamAcc.sectionsPartial, false);
  assert.equal(ws.accounts.find(a => a.id === 'personal').sectionsPartial, true);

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

test('decision updates upgrade legacy blocks without consuming text or accumulating blank lines', () => {
  const legacy = '## 最新结论（3 行）\r\n- 定了什么: 旧方案\r\n- 为什么：兼容\r\n- 下一步唯一动作: 验证';
  const before = { decided: '旧方案', why: '兼容', nextAction: '验证' };
  const after = { ...before, decided: '新方案' };
  assert.deepEqual(parseDecisionFromDescription(legacy), before);
  for (const [separator, body] of [
    ['\r\n  \r\n\r\n', '要做什么：\n1. 保留正文\n\n怎么验收：\n核对结果'],
    ['\n', '要做什么：\n1. 保留正文'], ['\n', '【验收】\n保留'], ['\n', '## 证据\n保留'],
  ]) {
    const upgraded = upsertDecisionInDescription(legacy + separator + body, after);
    assert.equal(upgraded, formatDecisionBlock(after) + '\n\n' + body);
    assert.equal(upsertDecisionInDescription(upgraded, after), upgraded);
    assert.deepEqual(parseDecisionFromDescription(upgraded), after);
  }
});

test('decision blocks preserve adjacent sections, redact and reject invalid or oversized content', () => {
  const d = { decided: '切换\n  原生任务', why: '安全', nextAction: '验证' };
  const block = formatDecisionBlock(d);
  assert.equal(block, '【最新结论】\n定了什么：切换 原生任务\n为什么：安全\n下一步：验证');
  assert.equal(upsertDecisionInDescription('原文', d), block + '\n\n原文');
  const old = '前言\n## 最新结论（3 行）\n旧内容\n## 证据\n保留';
  assert.equal(upsertDecisionInDescription(old, d), '前言\n' + block + '\n\n## 证据\n保留');
  assert.equal(upsertDecisionInDescription(block, d), block);
  assert.deepEqual(parseDecisionFromDescription(block), { ...d, decided: '切换 原生任务' });
  assert.equal(parseDecisionFromDescription(old), null);
  assert.ok(!upsertDecisionInDescription('password=abcdefghijk', { ...d, why: 'sk-0123456789abcdefgh' }).includes('abcdefgh'));
  for (const why of [' ', 'x'.repeat(501), 1]) assert.throws(() => formatDecisionBlock({ ...d, why }), { code: 'invalid' });
  assert.throws(() => upsertDecisionInDescription('x'.repeat(10000), d), { code: 'invalid' });
});

test('write helpers enforce user and profile, default to own open ID, and patch only the same task/profile', async () => {
  const opts = { dataDir: tmp() };
  const calls = [];
  const runFile = (_bin, args, execOpts, cb) => {
    assert.equal(execOpts.shell, undefined);
    calls.push(args);
    if (args[0] === 'auth') return cb(null, JSON.stringify({ identities: { user: { openId: 'ou_self' } } }), '');
    if (args[1] === 'tasks' && args[2] === 'create') return cb(null, okUser({ guid: 'g-task', url: 'https://applink.feishu.cn/client/todo/task?guid=g-task' }), '');
    if (args[1] === '+reminder') return cb(null, okUser({}), '');
    if (args[1] === '+tasklist-task-add') return cb(null, okUser({ failed_count: 0 }), '');
    if (args[1] === '+complete') return cb(null, okUser({ status: 'done' }), '');
    if (args[1] === '+reopen') return cb(null, okUser({ status: 'todo' }), '');
    if (args[1] === '+comment') return cb(null, okUser({ comment_id: 'cmt-77' }), '');
    if (args[1] === 'tasks' && ['patch', 'get'].includes(args[2])) {
      if (args[2] === 'patch') assert.deepEqual(JSON.parse(args[args.indexOf('--data') + 1]), { task: { summary: '新标题', description: '', due: { timestamp: '1796284800000', is_all_day: false } }, update_fields: ['summary', 'description', 'due'] });
      return cb(null, okUser({ task: { guid: 'g-task', summary: '新标题', status: 'todo',
        tasklists: [{ tasklist_guid: 'tl-1', section_guid: 's-doing' }], url: 'https://evil.example' } }), '');
    }
    throw new Error('unexpected mock CLI command');
  };
  writeFeishuCache({
    fetchedAt: Date.now(), accounts: [{ id: 'team-work' }, { id: 'other' }],
    tasklists: [{ guid: 'tl-1', name: 'Team', profile: 'team-work', sections: [
      { guid: 's-default', name: '默认', isDefault: true }, { guid: 's-doing', name: '进行中' },
    ] }],
    tasks: [{ profile: 'other', guid: 'g-task', title: 'Foreign task stays unchanged' }],
  }, opts);
  await bindSession('conv-1', { profile: 'team-work', taskGuid: 'g-task', tasklistGuid: 'tl-1', workspaceKey: '/tmp/w' }, opts);
  await bindSession('conv-2', { profile: 'other', taskGuid: 'g-task', tasklistGuid: 'tl-1', workspaceKey: '/tmp/w' }, opts);
  const created = await createFeishuTask({ profile: 'team-work', summary: '实现飞书联动', description: 'Bearer abcdefghijklmnop1234',
    tasklistGuid: 'tl-1', sectionGuid: 's-doing', kanbanStatus: 'doing', dueTimestamp: 1796284800000, idempotencyKey: 'request-1', runFile }, opts);
  assert.equal(created.guid, 'g-task');
  assert.equal(created.kanbanStatus, 'doing');
  assert.equal(created.sectionGuid, 's-doing');
  assert.deepEqual(calls[0], ['auth', 'status', '--json', '--profile', 'team-work']);
  assert.deepEqual(calls[1].slice(0, -1), ['task', 'tasks', 'create', '--as', 'user', '--format', 'json', '--profile', 'team-work', '--params', '{"user_id_type":"open_id"}', '--data']);
  assert.deepEqual(JSON.parse(calls[1].at(-1)), { summary: '实现飞书联动', client_token: 'request-1', description: 'Bearer [已脱敏]',
    members: [{ id: 'ou_self', role: 'assignee', type: 'user' }], tasklists: [{ tasklist_guid: 'tl-1' }],
    due: { timestamp: '1796284800000', is_all_day: false }, reminders: [{ relative_fire_minute: 0 }] });
  assert.equal(created.reminderMinutes, 0);
  assert.deepEqual(calls[2].slice(-6), ['--tasklist-id', 'tl-1', '--task-id', 'g-task', '--section-guid', 's-doing']);
  assert.equal(readBindings(opts).sessions['conv-1'].kanbanStatus, 'doing');

  const ref = { profile: 'team-work', guid: 'g-task', runFile };
  assert.equal((await setFeishuTaskCompleted(ref, opts)).kanbanStatus, 'done');
  assert.equal((await setFeishuTaskCompleted({ ...ref, completed: false }, opts)).kanbanStatus, 'doing');
  const comment = await commentFeishuTask({ ...ref, content: '进展：Bearer abcdefghijklmnop1234' }, opts);
  assert.equal(comment.commentId, 'cmt-77');
  assert.equal((await updateFeishuTask({ ...ref, summary: '新标题', description: '', dueTimestamp: 1796284800000 }, opts)).title, '新标题');
  assert.deepEqual(calls.at(-1), ['task', '+reminder', '--as', 'user', '--format', 'json', '--profile', 'team-work', '--task-id', 'g-task', '--set', '0m']);
  const detail = await getFeishuTask(ref, opts);
  assert.equal(detail.url, '');
  assert.equal(detail.kanbanStatus, 'doing');
  assert.equal(detail.recentComments[0].content, '进展：Bearer [已脱敏]');
  assert.equal(readBindings(opts).sessions['conv-1'].title, '新标题');
  assert.notEqual(readBindings(opts).sessions['conv-2'].title, '新标题');
  assert.equal(readFeishuCache(opts).tasks.find(t => t.profile === 'other').title, 'Foreign task stays unchanged');
  assert.ok(!fs.readFileSync(getFeishuCachePath(opts), 'utf8').includes('ou_self'));

  await assert.rejects(createFeishuTask({ summary: 'x', runFile }, opts), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(createFeishuTask({ profile: '--bad', summary: 'x', runFile }, opts), { code: 'INVALID_ACCOUNT' });
  await assert.rejects(moveFeishuTaskSection({ ...ref, guid: 'g-one,g-two', tasklistGuid: 'tl-1', sectionGuid: 's-doing' }, opts), { code: 'invalid' });
  await assert.rejects(createFeishuTask({ profile: 'team-work', summary: 'x', assignee: 'ou_self',
    runFile: (_b, _a, _o, cb) => cb(null, JSON.stringify({ code: 0, data: { guid: 'g1' } }), '') }, opts), { code: 'CLI_FORMAT' });
  await assert.rejects(commentFeishuTask({ ...ref, content: 'hi', runFile: (_b, _a, _o, cb) => cb(new Error('auth'), '',
    JSON.stringify({ ok: false, error: { type: 'authentication', message: 'SECRET_TOKEN_XYZ' } })) }, opts),
    err => err.code === 'CLI_AUTH' && !err.message.includes('SECRET_TOKEN_XYZ'));
});

test('ensureProjectTasklist reuses matching names case-insensitively, creates missing native sections, and binds incrementally', async () => {
  const opts = { dataDir: tmp() };
  const tasklists = [{ guid: 'tl-1', name: 'Existing' }];
  const sectionRows = new Map([['tl-1', [{ guid: 's-default', is_default: true, name: '默认' }, { guid: 's-doing', name: '进行中' }]]]);
  const sectionCreates = [];
  const runFile = (_bin, args, _opts, cb) => {
    const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1]) : {};
    const data = args.includes('--data') ? JSON.parse(args[args.indexOf('--data') + 1]) : {};
    const ok = payload => cb(null, okUser(payload), '');
    switch (args.slice(1, 3).join(' ')) {
      case 'tasklists list': return ok({ items: tasklists, has_more: false });
      case 'tasklists get': return ok({ tasklist: tasklists.find(t => t.guid === params.tasklist_guid) });
      case '+tasklist-create --as': {
        const tasklist = { guid: 'tl-new', name: args[args.indexOf('--name') + 1] };
        tasklists.push(tasklist);
        sectionRows.set(tasklist.guid, [{ guid: 's-new-default', is_default: true, name: '默认' }]);
        return ok({ tasklist_guid: tasklist.guid });
      }
      case 'sections list': return ok({ has_more: false, items: sectionRows.get(params.resource_id) });
      case 'sections create': {
        assert.equal(data.resource_type, 'tasklist');
        const section = { guid: 's-' + sectionCreates.length, name: data.name };
        sectionCreates.push(data.name);
        sectionRows.get(data.resource_id).push(section);
        return ok({ section });
      }
      default: throw new Error('unexpected mock CLI command');
    }
  };
  const base = { workspaceKey: '/tmp/example', profile: 'p', runFile };
  const mapping = await ensureProjectTasklist({ ...base, tasklistName: 'eXISTING' }, opts);
  assert.deepEqual(mapping, { profile: 'p', tasklistGuid: 'tl-1', tasklistName: 'Existing',
    sections: { todo: 's-default', doing: 's-doing', blocked: 's-0', review: 's-1' } });
  assert.deepEqual(sectionCreates, ['阻塞', '待验收']);
  await ensureProjectTasklist(base, opts);
  assert.equal(sectionCreates.length, 2);
  const other = await ensureProjectTasklist({ ...base, workspaceKey: '/tmp/other', projectName: 'New' }, opts);
  assert.equal(other.tasklistGuid, 'tl-new');
  assert.equal(other.sections.todo, 's-new-default');
  assert.equal(sectionCreates.length, 5);
  assert.equal(readBindings(opts).workspaces['/tmp/example'].tasklistGuid, 'tl-1');
  assert.equal(readBindings(opts).workspaces['/tmp/other'].tasklistGuid, 'tl-new');
  assert.equal(readFeishuCache(opts).tasklists.find(t => t.guid === 'tl-1').sections.length, 4);
});

test('project workspace includes tasks assigned to other users; native section membership survives cache and projects per list', async () => {
  const opts = { dataDir: tmp() };
  const runFile = (_bin, args, _opts, cb) => {
    const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1]) : {};
    const remote = { guid: 'foreign', summary: 'User B task', completed_at: '0' };
    const rows = items => cb(null, okUser({ items, has_more: false }), '');
    if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p' }]), '');
    switch (args.slice(1, 3).join(' ')) {
      case 'tasks list': return rows([{ guid: 'mine', summary: 'Private task', status: 'todo' }]);
      case 'tasklists get': return cb(null, okUser({ tasklist: { guid: params.tasklist_guid, name: 'Project' } }), '');
      case 'tasklists tasks': return rows([remote]);
      case 'sections list': return rows([{ guid: 's-review', name: '待验收' }]);
      case 'sections tasks': return rows([remote]);
      default: throw new Error('unexpected mock CLI command');
    }
  };
  const query = { profile: 'p', tasklistGuid: 'tl', runFile };
  const snapshot = await loadFeishuWorkspace(query, opts);
  assert.deepEqual(snapshot.tasks.map(t => [t.guid, t.kanbanStatus]), [['foreign', 'review']]);
  const cached = await loadFeishuWorkspace({ ...query, runFile: () => { throw Error('should use cache'); } }, opts);
  assert.equal(cached.fromCache, true);
  const task = cached.tasks[0];
  assert.deepEqual(task.tasklistSections, [{ tasklistGuid: 'tl', sectionGuid: 's-review' }]);
  const projected = taskForTasklist({ ...task, tasklistSections: [...task.tasklistSections, { tasklistGuid: 'alternate', sectionGuid: 's-blocked' }] },
    { guid: 'alternate', name: 'Other', sections: [{ guid: 's-blocked', role: 'blocked' }] });
  assert.equal(projected.kanbanStatus, 'blocked');
});

test('an in-flight stale workspace refresh cannot undo a confirmed completion', async () => {
  const opts = { dataDir: tmp() };
  const task = { guid: 't', summary: 'Task', status: 'todo' };
  writeFeishuCache({ fetchedAt: Date.now(), accounts: [{ id: 'p' }], tasks: [{ profile: 'p', guid: 't', title: 'Task' }] }, opts);
  let reply;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const runFile = (_bin, args, _options, cb) => {
    if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p' }]), '');
    if (args[1] === '+complete') return cb(null, okUser({ status: 'done' }), '');
    if (args[1] === 'tasks') {
      reply = () => cb(null, okUser({ items: [task], has_more: false }), '');
      started();
      return;
    }
    return cb(null, okUser({ items: [], has_more: false }), '');
  };
  const work = loadFeishuWorkspace({ profile: 'p', force: true, runFile }, opts);
  await waiting;
  await setFeishuTaskCompleted({ profile: 'p', guid: 't', runFile }, opts);
  reply();
  assert.equal((await work).tasks[0].completed, true);
  assert.equal(readFeishuCache(opts).tasks[0].completed, true);
});

test('project refresh preserves other lists and tenants without renewing broad coverage', async () => {
  const opts = { dataDir: tmp() };
  const fetchedAt = Date.now() - FEISHU_CACHE_TTL_MS - 1000;
  const lists = [{ profile: 'p1', guid: 'a', name: 'Alpha' }, { profile: 'p1', guid: 'b', name: 'Beta' }, { profile: 'p2', guid: 'a', name: 'Other tenant' }];
  writeFeishuCache({ fetchedAt, accounts: [{ id: 'p1' }, { id: 'p2' }], tasklists: lists, tasks: [
    { profile: 'p1', guid: 'multi', tasklistGuids: ['a', 'b'], myTask: false, parentTaskGuid: 'parent' },
    { profile: 'p1', guid: 'removed', tasklistGuids: ['a'], myTask: false },
    { profile: 'p2', guid: 'new', tasklistGuids: ['a'], myTask: true },
  ], contextTasks: [{ profile: 'p1', guid: 'parent' }] }, opts);
  const runFile = (_bin, args, _options, cb) => {
    if (args[0] === 'profile') return cb(null, JSON.stringify([{ name: 'p1' }, { name: 'p2' }]), '');
    const profile = args[args.indexOf('--profile') + 1];
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    const rows = items => cb(null, okUser({ items, has_more: false }), '');
    if (args[1] === 'tasks') return rows([]);
    if (args[1] === 'sections') return rows([]);
    if (args[2] === 'list') return rows(lists.filter(list => list.profile === profile));
    if (args[2] === 'get') return cb(null, okUser({ tasklist: lists.find(list => list.profile === profile && list.guid === params.tasklist_guid) }), '');
    if (args[2] === 'tasks') return rows(params.tasklist_guid === 'a' ? [{ guid: 'new', summary: 'New', completed_at: '0' }] : []);
    throw Error('unexpected mock command');
  };
  const alpha = { profile: 'p1', tasklistGuid: 'a', runFile };
  assert.deepEqual((await loadFeishuWorkspace(alpha, opts)).tasks.map(t => t.guid), ['new']);
  const cache = readFeishuCache(opts);
  assert.equal(cache.fetchedAt, fetchedAt);
  assert.equal(cache.tasklists.length, 3);
  assert.deepEqual(cache.tasks.find(t => t.guid === 'multi').tasklistGuids, ['b']);
  assert.ok(cache.tasks.some(t => t.profile === 'p2' && t.guid === 'new'));
  assert.ok(!cache.tasks.some(t => t.guid === 'removed'));
  assert.deepEqual(cache.contextTasks.map(t => t.guid), ['parent']);
  const offline = () => { throw Error('unexpected mock call'); };
  assert.equal((await loadFeishuWorkspace({ ...alpha, runFile: offline }, opts)).fromCache, true);
  assert.equal((await loadFeishuWorkspace({ ...alpha, tasklistGuid: 'b' }, opts)).fromCache, false);
  const broad = await loadFeishuWorkspace({ profile: 'all', runFile }, opts);
  assert.equal(broad.fromCache, false);
  assert.deepEqual(broad.tasks, []);
  assert.deepEqual((await loadFeishuWorkspace({ profile: 'all', runFile: offline }, opts)).tasks, []);
  assert.deepEqual((await loadFeishuWorkspace({ ...alpha, runFile: offline }, opts)).tasks.map(t => t.guid), ['new']);
});

test('description writes restore literal newlines only in single-line text and validate original length', async () => {
  const opts = { dataDir: tmp() };
  const sent = [];
  const runFile = (_bin, args, _options, cb) => {
    const description = args[1] === '+create' ? args[args.indexOf('--description') + 1] : JSON.parse(args.at(-1)).task.description;
    sent.push(description);
    cb(null, okUser({ task: { guid: 'task', status: 'todo', summary: '标题', description } }), '');
  };
  const ref = { profile: 'p', guid: 'task', runFile };
  const create = { ...ref, summary: '标题', assignee: 'ou_self' };
  const paths = 'C:\\new D:\\work\\notes';
  const mixed = '首行\n保留字面量\\n';
  for (const [description, expected] of [
    ['摘要。\\n\\n定位：\\n1. ' + paths, '摘要。\n\n定位：\n1. ' + paths],
    ['Path:\\n' + paths, 'Path:\n' + paths], [mixed, mixed],
  ]) {
    assert.equal((await createFeishuTask({ ...create, description }, opts)).description, expected);
    assert.equal((await updateFeishuTask({ ...ref, description }, opts)).description, expected);
    assert.deepEqual(sent.splice(0), [expected, expected]);
  }
  const oversized = '文'.repeat(9999) + '\\n';
  await assert.rejects(createFeishuTask({ ...create, description: oversized }, opts), { code: 'invalid' });
  await assert.rejects(updateFeishuTask({ ...ref, description: oversized }, opts), { code: 'invalid' });
  assert.equal(sent.length, 0);
});

test('legacy single-line descriptions recover decision fields on cache and API reads without rewriting the cache', async () => {
  const opts = { dataDir: tmp() };
  const decision = { decided: '提前提醒', why: '避免遗漏', nextAction: '验证' };
  const expected = formatDecisionBlock(decision) + '\n\n要做什么：\n验证';
  const description = expected.replaceAll('\n', '\\n');
  const ref = { profile: 'p', guid: 'legacy' };
  const file = getFeishuCachePath(opts);
  const original = JSON.stringify({ fetchedAt: 1, tasks: [{ ...ref, title: '标题', description }] });
  fs.writeFileSync(file, original);
  const runFile = (_bin, args, _options, cb) => {
    assert.deepEqual(args.slice(0, 3), ['task', 'tasks', 'get']);
    cb(null, okUser({ task: { guid: ref.guid, status: 'todo', summary: '标题', description } }), '');
  };
  for (const task of [readFeishuCache(opts).tasks[0], await getFeishuTask({ ...ref, runFile }, opts)]) {
    assert.equal(task.description, expected);
    assert.deepEqual(task.latestDecision, decision);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('create and update pass through 10000-character descriptions and reject 10001 locally', async () => {
  const opts = { dataDir: tmp() };
  const description = '文'.repeat(10000);
  let called = 0;
  const runFile = (_bin, args, _options, cb) => {
    called++;
    if (args[1] === '+create') {
      assert.equal(args[args.indexOf('--description') + 1], description);
      return cb(null, okUser({ guid: 'task' }), '');
    }
    assert.equal(JSON.parse(args[args.indexOf('--data') + 1]).task.description, description);
    return cb(null, okUser({ task: { guid: 'task', status: 'todo', summary: 'title', description } }), '');
  };
  const ref = { profile: 'p', guid: 'task', runFile };
  const create = { ...ref, summary: 'title', assignee: 'ou_self' };
  assert.equal((await createFeishuTask({ ...create, description }, opts)).description, description);
  assert.equal((await updateFeishuTask({ ...ref, description }, opts)).description, description);
  await assert.rejects(createFeishuTask({ ...create, description: description + 'x' }, opts), { code: 'invalid' });
  await assert.rejects(updateFeishuTask({ ...ref, description: description + 'x' }, opts), { code: 'invalid' });
  assert.equal(called, 2);
});
