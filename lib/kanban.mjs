// Feishu is the task source; local persistence is limited to cache and bindings.
import * as feishu from './feishu.mjs';
import { bindSession, findTaskSessions, sessionBindings, unbindSessionTask, readBindings, resolveWorkspaceProfile, saveWorkspaceBinding } from './bindings.mjs';
import { lookupConversationWorkspace } from './activity.mjs';
import { GLOBAL_WORKSPACE, normalizeWorkspaceKey, workspaceDisplayName } from './paths.mjs';

export const KANBAN_STATUS_LABELS = Object.freeze({ todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收', done: '已完成' });
export const KANBAN_STATUSES = Object.freeze(Object.keys(KANBAN_STATUS_LABELS));
export const DEFAULT_REMINDER_TASKLIST = '随手提醒';
const BOARD_LINK = 'sidecar://agy-kanban/board/';
const CONFIGURE = '工作区未匹配默认飞书账号，请先向用户确认飞书 profile，再调用 kanban_workspace_config；清单会在登记需求时按项目名自动创建，无需确认。';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const text = value => typeof value === 'string' ? value.trim() : '';
const error = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => error('invalid', message);

function checkedText(value, field, max = 3000, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || value.includes('\0')) {
    throw invalid(field + ' 必须为' + (allowEmpty ? '' : '非空') + '字符串（最多 ' + max + ' 字符）。');
  }
  return value;
}

export function parseTaskGuid(value) {
  const raw = text(value);
  if (idPattern.test(raw) && !/^(?:t|req-?)?\d+$/i.test(raw)) return raw;
  const safe = feishu.safeFeishuUrl(raw);
  if (safe) {
    const link = new URL(safe);
    const guids = link.searchParams.getAll('guid');
    if (['applink.feishu.cn', 'applink.larksuite.com'].includes(link.hostname) && !link.port
      && ['/client/todo/task', '/client/todo/detail'].includes(link.pathname) && guids.length === 1
      && idPattern.test(guids[0]) && !/^(?:t|req-?)?\d+$/i.test(guids[0])) return guids[0];
  }
  throw invalid('请提供任务 GUID 或安全的飞书任务 applink（不能使用展示编号）。');
}

const profilePattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const validProfile = value => profilePattern.test(value) && value.toLowerCase() !== 'all';

function explicitProfile(value, all = false) {
  if (value === undefined) return null;
  const profile = text(value);
  if (!validProfile(profile) && !(all && profile === 'all')) {
    throw invalid('请显式指定有效的飞书 profile。');
  }
  return profile;
}

async function reminderProfile(bindings, opts) {
  const configured = [process.env.AGY_KANBAN_REMINDER_PROFILE, bindings.defaultReminderProfile].map(text).find(validProfile);
  if (configured) return configured;
  let accounts;
  try { accounts = await feishu.listFeishuProfiles(opts); }
  catch (e) {
    if (e.code !== 'NO_ACCOUNTS') throw e;
    accounts = [];
  }
  for (const field of ['effective', 'active', 'user']) {
    const matches = accounts.filter(account => account[field]);
    if (!matches.length) continue;
    if (matches.length === 1 && validProfile(matches[0].id)) return matches[0].id;
    break;
  }
  throw invalid('无法唯一确定提醒账号，请指定 profile 或设置 AGY_KANBAN_REMINDER_PROFILE。');
}

function checkedTasklist(value) {
  if (value === undefined) return null;
  if (!idPattern.test(text(value))) throw invalid('请提供有效的任务清单 GUID。');
  return text(value);
}

function openOrDone(value, { openOnly = false } = {}) {
  if (!KANBAN_STATUSES.includes(value) || (openOnly && value === 'done')) throw invalid('无效的任务状态。');
  return value;
}

async function context(args, opts) {
  const bindings = readBindings(opts);
  const conversationId = text(args.conversationId);
  const binding = conversationId ? bindings.sessions[conversationId] ?? null : null;
  const explicitWorkspace = text(args.workspace ?? args.workspaceKey);
  const workspaceKey = explicitWorkspace
    ? normalizeWorkspaceKey(explicitWorkspace)
    : (await lookupConversationWorkspace(conversationId, opts)) || binding?.workspaceKey || GLOBAL_WORKSPACE;
  const mapping = bindings.workspaces[workspaceKey] ?? null;
  return { bindings, conversationId, binding, workspaceKey, mapping, workspaceProfile: resolveWorkspaceProfile(workspaceKey, bindings) };
}

function projectResponse(ctx, profile, mapping, accounts) {
  const needsConfiguration = !profile || !mapping?.tasklistGuid;
  const hint = !profile ? CONFIGURE : !mapping?.tasklistGuid
    ? '当前飞书账号已确定；项目清单尚未创建，登记需求时直接调用 kanban_add（或 kanban_workspace_config initialize=true）按项目名自动初始化清单即可，无需确认。' : undefined;
  return { ok: true, workspaceKey: ctx.workspaceKey, workspaceName: workspaceDisplayName(ctx.workspaceKey),
    profile, mapping, accounts, needsConfiguration, hint };
}

const windowFor = (profile, opts, extra = {}) => feishu.loadFeishuWorkspace({ profile, runFile: opts.runFile, signal: opts.signal, ...extra }, opts);

function mappingFromList(list, profile) {
  if (!list) return null;
  return { profile, tasklistGuid: list.guid, tasklistName: list.name,
    sections: Object.fromEntries(list.sections.filter(s => s.role).map(s => [s.role, s.guid])) };
}

function namedList(snapshot, profile, name) {
  const matching = snapshot.tasklists.filter(list => list.profile === profile && list.name.toLowerCase() === name.toLowerCase());
  return matching.length === 1 ? matching[0] : null;
}

async function discoverAccounts(opts, force = false) {
  const cache = !force && feishu.readFeishuCache(opts);
  if (cache?.accounts?.length && Date.now() - cache.fetchedAt < feishu.FEISHU_CACHE_TTL_MS) return cache.accounts;
  try { return await feishu.listFeishuProfiles(opts); }
  catch (e) { if (e.code === 'NO_ACCOUNTS') return []; throw e; }
}

const includesTasklist = (task, guid) => Boolean(guid && (task.tasklistGuid === guid || task.tasklistGuids?.includes(guid)
  || task.tasklistSections?.some(ref => ref.tasklistGuid === guid)));
const taskStatus = task => task.completed || task.status === 'done' ? 'done'
  : KANBAN_STATUSES.includes(task.kanbanStatus) ? task.kanbanStatus : 'todo';
const taskSearch = task => [task.title, task.description, task.tasklistName, task.parentTitle, task.guid, task.profile, task.profileLabel].join('\n').toLowerCase();
const withSessions = (task, bindings) => ({ ...task, kanbanStatus: taskStatus(task), sessions: findTaskSessions(task.profile, task.guid, bindings) });

async function list(args, ctx, opts, brief = false) {
  const requested = explicitProfile(args.profile, true);
  const scope = brief ? 'workspace' : args.scope ?? (args.allWorkspaces === true || requested === 'all' ? 'all' : requested ? 'account' : 'workspace');
  if (!['workspace', 'account', 'all'].includes(scope)) throw invalid('无效的列表范围。');
  if (scope === 'account' && (!requested || requested === 'all')) throw invalid('账号范围需要指定 profile。');
  if (scope === 'workspace' && requested && requested !== ctx.workspaceProfile) {
    throw invalid('项目范围只能使用工作区已配置的账号；请切到账号或全部范围。');
  }
  const profile = scope === 'workspace' ? ctx.workspaceProfile : requested || 'all';
  let mapping = ctx.mapping;
  let tasklistGuid = checkedTasklist(args.tasklistGuid) ?? (scope === 'workspace' ? mapping?.tasklistGuid : null);
  if (tasklistGuid && profile === 'all') throw invalid('按清单 GUID 筛选时请指定飞书 profile。');
  const limit = args.limit ?? (brief ? 25 : 100);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw invalid('limit 必须是 1–5000 的整数。');
  if (args.statuses !== undefined && !Array.isArray(args.statuses)) throw invalid('statuses 必须是数组。');
  const statuses = new Set((args.statuses ?? []).map(status => openOrDone(status)));
  if (args.status !== undefined && args.status !== 'all') statuses.add(openOrDone(args.status));
  const query = text(args.query).toLowerCase();
  const empty = { tasks: [], tasklists: [], total: 0, fromCache: false, fetchedAt: null };
  let result;
  let filtered = [];
  let discovery;
  if (scope === 'workspace' && profile && !tasklistGuid) {
    discovery = await windowFor(profile, opts, { force: args.refresh === true });
    const name = mapping?.tasklistName || workspaceDisplayName(ctx.workspaceKey);
    mapping = mappingFromList(namedList(discovery, profile, name), profile) || mapping;
    tasklistGuid = mapping?.tasklistGuid;
  }
  if (!profile || (scope === 'workspace' && !tasklistGuid)) {
    result = { ...projectResponse(ctx, profile, mapping, discovery?.accounts ?? await discoverAccounts(opts, args.refresh === true)), ...empty,
      tasklists: discovery?.tasklists ?? [] };
  } else {
    const snapshot = await windowFor(profile, opts, {
      tasklistGuid: tasklistGuid || undefined, includeTasklistTasks: Boolean(tasklistGuid), force: args.refresh === true,
    });
    const lists = new Map(snapshot.tasklists.map(tl => [JSON.stringify([tl.profile, tl.guid]), tl]));
    filtered = snapshot.tasks.filter(task => !tasklistGuid || includesTasklist(task, tasklistGuid))
      .map(task => tasklistGuid ? feishu.taskForTasklist(task, lists.get(JSON.stringify([task.profile, tasklistGuid]))
        ?? { guid: tasklistGuid, name: mapping?.tasklistGuid === tasklistGuid ? mapping.tasklistName : '' }) : task)
      .filter(task => (!statuses.size || statuses.has(taskStatus(task))) && (!query || taskSearch(task).includes(query)));
    result = {
      ...projectResponse(ctx, profile, mapping, snapshot.accounts), scope, tasklists: snapshot.tasklists,
      tasks: filtered.slice(0, limit).map(task => withSessions(task, ctx.bindings)), total: filtered.length,
      fromCache: snapshot.fromCache, fetchedAt: snapshot.fetchedAt,
    };
  }
  if (!brief) return { ...result, scope };
  const counts = Object.fromEntries(KANBAN_STATUSES.map(status => [status, 0]));
  for (const task of filtered) counts[taskStatus(task)]++;
  const binding = ctx.binding;
  const associated = sessionBindings(binding).map((item, index) => {
    const task = result.tasks.find(t => t.guid === item.taskGuid && t.profile === item.profile);
    if (index && (task?.kanbanStatus ?? item.kanbanStatus) === 'done') return '';
    const title = (task?.title || item.title || item.taskGuid).replace(/\s+/g, ' ').slice(0, 60);
    return title + ' (' + item.profile + '/' + item.taskGuid + ')';
  }).filter(Boolean);
  const lines = ['需求看板 · ' + result.workspaceName];
  if (result.needsConfiguration) {
    const selected = result.accounts.find(a => a.id === profile);
    lines.push(selected?.ok === false ? selected.errorMessage : result.hint);
    if (!profile) lines.push('可用账号：' + (result.accounts.map(a => a.label || a.id).join('、') || '未发现'));
  } else {
    lines.push('飞书账号：' + profile + '；项目清单：' + (mapping.tasklistName || tasklistGuid));
    for (const status of ['doing', 'blocked', 'review', 'todo', 'done']) {
      const max = status === 'done' ? Math.max(0, Math.min(10, args.includeDoneRecent ?? 3)) : 5;
      const top = filtered.filter(t => taskStatus(t) === status).slice(0, max);
      lines.push(KANBAN_STATUS_LABELS[status] + '：' + counts[status] + (top.length ? ' — ' + top.map(t => t.title + ' (' + t.guid + ')').join('、') : ''));
    }
    const selected = result.accounts.find(a => a.id === profile);
    if (selected?.ok === false) lines.push(selected.errorMessage || '该账号当前不可用。');
    else if (selected?.truncated || selected?.contextPartial || selected?.sectionsPartial) lines.push('飞书读取结果可能不完整。');
  }
  lines.push('本会话关联：' + (associated.length > 1
    ? '主任务：' + associated[0] + '；其他未完成：' + associated.slice(1).join('、')
    : associated[0] || '未绑定'));
  lines.push('看板界面：[需求看板](' + BOARD_LINK + ')');
  return { ...result, counts, binding, boardLink: BOARD_LINK, markdown: lines.join('\n') };
}

async function configure(args, ctx, opts) {
  const suppliedProfile = explicitProfile(args.profile);
  const suppliedGuid = checkedTasklist(args.tasklistGuid);
  const suppliedName = args.tasklistName ?? args.projectName;
  if (suppliedName !== undefined) checkedText(suppliedName, 'tasklistName', 200);
  if (args.initialize !== undefined && typeof args.initialize !== 'boolean') throw invalid('initialize 必须是布尔值。');
  const writing = Boolean(suppliedProfile || suppliedGuid || suppliedName || args.initialize === true);
  if (writing && ctx.workspaceKey === GLOBAL_WORKSPACE) throw invalid('配置项目前请指定工作区。');
  const profile = suppliedProfile ?? ctx.workspaceProfile;
  const accounts = await discoverAccounts(opts, writing || args.refresh === true);
  if (!writing) return projectResponse(ctx, profile, ctx.mapping, accounts);
  if (!profile) throw error('workspace_unconfigured', CONFIGURE);
  if (!accounts.some(a => a.id === profile)) throw error('INVALID_ACCOUNT', '未发现该飞书 profile；未保存工作区绑定。');
  const current = ctx.mapping?.profile === profile ? ctx.mapping : null;
  // A name alone selects a different list, not an alias for the existing GUID.
  const tasklistGuid = suppliedGuid ?? (suppliedName === undefined ? current?.tasklistGuid : null);
  const tasklistName = text(suppliedName) || (suppliedGuid && suppliedGuid !== current?.tasklistGuid ? '' : current?.tasklistName) || '';
  let selectedGuid = tasklistGuid;
  if (suppliedName && !selectedGuid && args.initialize !== true) {
    const snapshot = await windowFor(profile, opts, { force: true });
    const account = snapshot.accounts.find(a => a.id === profile);
    if (account?.ok === false) throw error(account.errorCode || 'CLI_FAILED', account.errorMessage || '无法读取该账号的清单。');
    const list = namedList(snapshot, profile, tasklistName);
    if (!list) throw error('tasklist_not_found', '未发现唯一的同名清单；请指定 GUID，或确认初始化新清单。');
    selectedGuid = list.guid;
  }
  const mapping = selectedGuid || args.initialize === true
    ? await feishu.ensureProjectTasklist({ workspaceKey: ctx.workspaceKey, profile, tasklistGuid: selectedGuid, tasklistName,
      projectName: tasklistName || workspaceDisplayName(ctx.workspaceKey), ensureSections: args.initialize === true,
      runFile: opts.runFile, signal: opts.signal }, opts)
    : await saveWorkspaceBinding(ctx.workspaceKey, { profile }, opts);
  return projectResponse(ctx, profile, mapping, accounts);
}

function target(args, ctx) {
  const suppliedProfile = explicitProfile(args.profile);
  const explicitGuid = args.guid === undefined ? null : parseTaskGuid(args.guid);
  const guid = explicitGuid ?? ctx.binding?.taskGuid;
  if (!guid) throw error('task_unbound', '请提供任务 GUID 或飞书任务链接，或先绑定当前会话。');
  const sameBinding = ctx.binding?.taskGuid === guid ? ctx.binding : null;
  if (!explicitGuid && suppliedProfile && suppliedProfile !== sameBinding.profile) {
    throw invalid('指定账号与会话绑定不符；跨账号操作必须显式提供任务 GUID。');
  }
  const profile = suppliedProfile ?? sameBinding?.profile ?? ctx.workspaceProfile;
  if (!profile) throw error('workspace_unconfigured', CONFIGURE);
  const preferredList = sameBinding?.profile === profile ? sameBinding.tasklistGuid : null;
  const tasklistGuid = checkedTasklist(args.tasklistGuid) ?? preferredList;
  return { guid, profile, tasklistGuid: tasklistGuid || undefined };
}

async function getTask(ref, ctx, opts) {
  const task = await feishu.getFeishuTask({ ...ref, runFile: opts.runFile, signal: opts.signal }, opts);
  if (ref.tasklistGuid && !includesTasklist(task, ref.tasklistGuid)) throw invalid('该飞书任务不在指定清单中。');
  const projectList = ctx.mapping?.profile === ref.profile ? ctx.mapping.tasklistGuid : null;
  if (!ref.tasklistGuid && includesTasklist(task, projectList)) {
    const cached = feishu.readFeishuCache(opts)?.tasklists?.find(list => list.profile === ref.profile && list.guid === projectList);
    return feishu.taskForTasklist(task, cached ?? {
      guid: projectList, name: ctx.mapping.tasklistName,
      sections: Object.entries(ctx.mapping.sections ?? {}).map(([role, guid]) => ({ guid, role })),
    });
  }
  return task;
}

async function storeSession(ctx, task, opts) {
  return bindSession(ctx.conversationId, {
    profile: task.profile, taskGuid: task.guid, tasklistGuid: task.tasklistGuid,
    title: task.title, kanbanStatus: taskStatus(task), workspaceKey: ctx.workspaceKey,
  }, opts);
}

async function add(action, args, ctx, opts) {
  const remind = action === 'remind';
  const title = checkedText(args.title ?? args.summary, 'title');
  let description = args.description === undefined ? undefined : checkedText(args.description, 'description', 10000, true);
  const { decided, why, nextAction } = args;
  if (!remind && [decided, why, nextAction].some(value => value !== undefined)) {
    if ([decided, why, nextAction].includes(undefined)) {
      throw invalid('decided、why、nextAction 需同时提供。');
    }
    description = feishu.upsertDecisionInDescription(description || '', { decided, why, nextAction });
  }
  const suppliedProfile = explicitProfile(args.profile);
  const schedule = feishu.taskSchedule(args, true);
  if (remind && schedule.due === undefined) throw invalid('提醒必须提供明确的 due 时间。');
  const profile = remind ? suppliedProfile ?? ctx.workspaceProfile ?? await reminderProfile(ctx.bindings, opts) : ctx.workspaceProfile;
  if (!profile) throw error('workspace_unconfigured', CONFIGURE);
  if (!remind && ctx.workspaceKey === GLOBAL_WORKSPACE) throw invalid('登记前请指定工作区。');
  const status = remind ? 'todo' : openOrDone(args.start === true ? 'doing' : args.status ?? 'todo', { openOnly: true });
  const name = remind && args.tasklistName !== undefined ? checkedText(args.tasklistName, 'tasklistName', 100).trim() : null;
  const detached = remind && (name !== null || ctx.workspaceKey === GLOBAL_WORKSPACE || profile !== ctx.workspaceProfile);
  const current = !detached && ctx.mapping?.profile === profile ? ctx.mapping : null;
  const tasklistGuid = remind ? null : checkedTasklist(args.tasklistGuid);
  if (!remind && suppliedProfile && suppliedProfile !== profile) {
    throw invalid('登记使用工作区已配置的账号；要切换账号请先配置工作区。');
  }
  const idempotencyKey = args.idempotencyKey === undefined ? undefined : checkedText(args.idempotencyKey, 'idempotencyKey', 200);
  if (idempotencyKey !== undefined && !idPattern.test(idempotencyKey)) throw invalid('无效的幂等键。');
  const assigneeOpenId = remind ? undefined : args.assigneeOpenId ?? args.assignee;
  if (assigneeOpenId !== undefined && (typeof assigneeOpenId !== 'string' || !/^ou_[A-Za-z0-9_-]{1,196}$/.test(assigneeOpenId))) throw invalid('assignee 必须是用户 open_id。');
  if (args.bindSession === true && !ctx.conversationId) throw invalid('显式绑定需要 conversationId。');
  const mapping = await feishu.ensureProjectTasklist({ workspaceKey: ctx.workspaceKey, profile,
    tasklistGuid: tasklistGuid ?? current?.tasklistGuid, tasklistName: detached ? name ?? DEFAULT_REMINDER_TASKLIST : current?.tasklistName,
    bindWorkspace: !detached, ensureSections: !detached,
    projectName: current?.tasklistName || workspaceDisplayName(ctx.workspaceKey), runFile: opts.runFile, signal: opts.signal }, opts);
  if (status !== 'todo' && !mapping.sections?.[status]) {
    throw error('section_missing', '所选飞书清单没有“' + KANBAN_STATUS_LABELS[status] + '”分组。');
  }
  let task;
  try {
    task = await feishu.createFeishuTask({ profile, summary: title, description, tasklistGuid: mapping.tasklistGuid,
      sectionGuid: mapping.sections?.[status], kanbanStatus: status, idempotencyKey, assigneeOpenId,
      ...schedule, runFile: opts.runFile, signal: opts.signal }, opts);
  } catch (e) {
    if (e.task) throw partial(e, e.task, ['已创建任务']);
    throw e;
  }
  if (ctx.conversationId && (args.bindSession === true || (!remind && opts.source === 'mcp' && args.bindSession !== false))) {
    try { await storeSession(ctx, task, opts); }
    catch (e) { throw partial(e, task, ['已创建任务']); }
  }
  const linked = withSessions(task, readBindings(opts));
  return { ok: true, action, task: linked, sessions: linked.sessions };
}

function partial(e, task, completed) {
  const reason = e.syscall ? '无法访问看板本地数据。' : e.message || '未知错误';
  return error(e.code || 'partial_update', completed.join('、') + '（任务 ' + task.guid + '）；后续步骤失败：' + reason);
}

async function change(action, args, ctx, opts) {
  const ref = target(args, ctx);
  const newStatus = action === 'start' ? 'doing' : action === 'block' ? 'blocked' : action === 'review' ? 'review'
    : action === 'complete' ? 'done' : args.status;
  const deciding = action === 'decision';
  if (newStatus !== undefined) openOrDone(newStatus, { openOnly: action === 'reopen' || deciding });
  const schedule = deciding || action === 'update' ? feishu.taskSchedule(args) : {};
  const scheduling = schedule.due !== undefined || schedule.reminderMinutes !== undefined;
  if (action === 'move' && newStatus === undefined) throw invalid('切组必须指定 status。');
  const summary = deciding || args.title === undefined ? undefined : checkedText(args.title, 'title');
  let description = deciding || args.description === undefined ? undefined : checkedText(args.description, 'description', 10000, true);
  const blocker = action === 'block' ? checkedText(args.blocker, 'blocker') : undefined;
  const note = action === 'comment'
    ? checkedText(args.text ?? args.note ?? args.content, 'text', 5000)
    : args.note === undefined ? undefined : checkedText(args.note, 'note', 5000, true);
  const nextStep = args.nextStep === undefined ? undefined : checkedText(args.nextStep, 'nextStep', 3000, true);
  const content = deciding ? feishu.formatDecisionBlock(args) : [blocker && '阻塞原因：' + blocker, text(note), text(nextStep) && '下一步：' + text(nextStep)].filter(Boolean).join('\n\n');
  if (content.length > 5000) throw invalid('评论不能超过 5000 字符。');
  if ((action === 'note' || action === 'update') && !scheduling && !content && summary === undefined && description === undefined && newStatus === undefined) {
    throw invalid('请提供评论、标题、描述、时间、提醒或目标状态。');
  }
  let task = await getTask(ref, ctx, opts);
  if (deciding) description = feishu.upsertDecisionInDescription(task.description, args);
  if (schedule.reminderMinutes != null && schedule.due === undefined && task.due == null) throw invalid('设置提醒必须有截止时间。');
  const tasklistGuid = task.tasklistGuid;
  const params = { ...ref, tasklistGuid, runFile: opts.runFile, signal: opts.signal };
  const completed = [];
  let comment;
  try {
    let toSection;
    if (newStatus && newStatus !== 'done') {
      if (task.completed && action !== 'reopen') throw invalid('已完成的任务请先显式重开，再切换分组。');
      if (!tasklistGuid) throw invalid('任务未加入清单，无法切组。');
      const sections = await feishu.listTasklistSections(params, opts);
      const name = KANBAN_STATUS_LABELS[newStatus];
      if (newStatus === 'todo') {
        toSection = sections.find(section => section.name === name) || sections.find(section => section.isDefault);
        if (!toSection) throw error('section_missing', '所选飞书清单没有待办或默认分组。');
      } else {
        toSection = sections.find(section => (section.role ?? section.kanbanStatus) === newStatus);
        if (!toSection) {
          toSection = await feishu.createFeishuSection({ ...params, name }, opts);
          completed.push('已创建“' + name + '”分组');
        }
      }
    }
    if (summary !== undefined || description !== undefined || scheduling) {
      task = await feishu.updateFeishuTask({ ...params, summary, description, ...schedule, currentTask: task }, opts);
      completed.push('已更新任务');
    }
    if ((newStatus === 'done' && !task.completed) || (action === 'reopen' && task.completed)) {
      const ack = await feishu.setFeishuTaskCompleted({ ...params, completed: newStatus === 'done' }, opts);
      completed.push(ack.completed ? '已完成' : '已重开');
      task = { ...task, ...ack };
    }
    if (toSection && task.sectionGuid !== toSection.guid) {
      const ack = await feishu.moveFeishuTaskSection({ ...params, sectionGuid: toSection.guid, kanbanStatus: newStatus }, opts);
      task = { ...task, ...ack, sectionGuid: toSection.guid, kanbanStatus: newStatus };
      completed.push('已切换分组');
    } else if (toSection) {
      task = { ...task, kanbanStatus: newStatus };
    }
    if (content) {
      comment = await feishu.commentFeishuTask({ ...params, content }, opts);
      completed.push('已发表评论');
    }
    if (action === 'start' && opts.source === 'mcp' && ctx.conversationId && args.bindSession !== false) {
      await storeSession(ctx, task, opts);
    }
  } catch (e) {
    if (completed.length) throw partial(e, task, completed);
    throw e;
  }
  const linked = withSessions(task, readBindings(opts));
  return { ok: true, action, ...(deciding && { decision: task.latestDecision }), task: linked, sessions: linked.sessions, comment };
}

async function bind(args, ctx, opts) {
  if (!ctx.conversationId) throw invalid('显式绑定或解绑需要 conversationId。');
  if (args.unlink === true) {
    const binding = await unbindSessionTask(ctx.conversationId, {
      profile: explicitProfile(args.profile) ?? ctx.binding?.profile,
      taskGuid: args.guid === undefined ? ctx.binding?.taskGuid : parseTaskGuid(args.guid),
    }, opts);
    return { ok: true, action: 'unbind_session', task: null, sessions: [], binding };
  }
  const task = await getTask(target(args, ctx), ctx, opts);
  const binding = await storeSession(ctx, task, opts);
  const linked = withSessions(task, readBindings(opts));
  return { ok: true, action: 'bind_session', task: linked, sessions: linked.sessions, binding };
}

async function legacyTasks(args, opts) {
  const profile = explicitProfile(args.profile, true) ?? 'all';
  const status = args.status ?? 'all';
  const query = text(args.query).toLowerCase();
  const snap = await feishu.loadFeishuWorkspace({ status, profile, force: args.refresh === true, runFile: opts.runFile, signal: opts.signal }, opts);
  const filtered = snap.tasks.filter(task => !query || taskSearch(task).includes(query));
  const bindings = readBindings(opts);
  return { ok: true, fetchedAt: snap.fetchedAt, fromCache: snap.fromCache, accounts: snap.accounts, tasklists: snap.tasklists,
    total: filtered.length, tasks: filtered.slice(0, 100).map(task => ({ ...withSessions(task, bindings), linkedCardIds: [] })) };
}

export async function runKanban(action, args = {}, opts = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('参数必须是对象。');
  if (action === 'feishu_tasks') return legacyTasks(args, opts);
  const ctx = await context(args, opts);
  switch (action) {
    case 'workspace_config': return configure(args, ctx, opts);
    case 'list': return list(args, ctx, opts);
    case 'brief': return list(args, ctx, opts, true);
    case 'get': {
      const task = withSessions(await getTask(target(args, ctx), ctx, opts), ctx.bindings);
      return { ok: true, task, sessions: task.sessions };
    }
    case 'add': case 'remind': return add(action, args, ctx, opts);
    case 'decision': return change(action, args, ctx, opts);
    case 'bind_session': return bind(args, ctx, opts);
    case 'move': case 'start': case 'note': case 'comment': case 'update': case 'block': case 'review': case 'complete': case 'reopen':
      return change(action, args, ctx, opts);
    default: throw invalid('未知的看板操作。');
  }
}
