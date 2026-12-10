# 需求看板 · Agy Kanban v2

Antigravity 的跨会话需求看板。飞书任务是唯一真源，MCP 和侧边栏查看及修改同一份任务；本地没有第二套卡片库。

## 工作区与状态

| 工作区目录前缀 | lark-cli profile |
| --- | --- |
| /Users/hanzebei/Documents/4Paradigm/具身智能团队 | jushen-team |
| /Users/hanzebei/Documents/AI_Projects | cli_aa8b0bc29a781cd4 |

显式工作区绑定优先，其次匹配最长的目录前缀。未命中时，用 kanban_workspace_config 或侧栏绑定账号，不默认选择其他租户。首次创建需求时按工作区目录名（忽略大小写）复用或创建清单；也可显式绑定其他已有清单。

待办、进行中、阻塞、待验收来自飞书原生分组；已完成来自任务的完成标记。侧栏支持工作区、全部项目与账号视图、刷新、编辑、分组移动、评论、完成/重开及显式会话绑定。完成、重开、移动不会隐式绑定当前会话。[打开看板](sidecar://agy-kanban/board/)。

## MCP 与会话衔接

- 查询：kanban_brief、kanban_list、kanban_get。kanban_feishu_tasks 保留为兼容只读接口。
- 处理：kanban_add、kanban_start、kanban_note、kanban_block、kanban_review、kanban_complete、kanban_reopen。
- 绑定：kanban_workspace_config、kanban_bind_session。

工程需求登记、进度衔接和验收结单遵循 [kanban Skill](skills/kanban/SKILL.md)，不再由全局规则注入；普通对话不会自动建卡。SessionStart 只读本地缓存，按会话注入一次简报；PreInvocation 在第一轮调用中提示当前任务及可能的验收表达，不自动改任务状态；Stop 只记活动和更新活跃时间，不强制续跑。交付后主动询问是否结单；明确验收后调用 kanban_complete。

## 本地数据

默认位于 ~/.gemini/antigravity/plugin_data/agy-kanban/，可用 AGY_KANBAN_DATA_DIR 覆盖。bindings.json 记录路由、清单与会话关联，锁内原子写入；feishu-cache.json 是飞书缓存，不是主库，不保存凭据。activity.jsonl 与 injected-sessions.json 分别记录活动与简报去重。旧 store.json 不读取、不修改、不自动导入，仅保留为历史档案。

## 本地验证与安装

需要 Node.js 20+，运行时另需安装并配置 lark-cli 用户 profile。运行 npm test 执行零 npm 依赖的隔离测试；不需要真实飞书凭据。审核变更与测试后，才安排运行 ./install.sh；更新后需在设置里重启 agy-kanban_board MCP 和侧栏。没有安装时，现有插件不会使用这些改动。
