---
name: kanban
description: 飞书任务需求看板；用户提到需求看板、kanban、进度衔接、登记、推进或验收需求时使用。
---

# 需求看板 (agy-kanban)

飞书任务是唯一真源。[打开需求看板](sidecar://agy-kanban/board/)。工具接受任务 GUID 或飞书任务 applink；已绑定会话时可省略任务 GUID。

1. 用 kanban_brief 看当前项目与本会话任务；kanban_list 可按项目、账号、清单、状态和关键词筛选；kanban_get 可看详情及关联会话。
2. 工作区显式绑定优先。未绑定时按最长目录前缀：/Users/hanzebei/Documents/4Paradigm/具身智能团队 → jushen-team；/Users/hanzebei/Documents/AI_Projects → cli_aa8b0bc29a781cd4。未命中时先向用户确认账号，用 kanban_workspace_config 保存，不跨租户回退。
3. 只登记真实开发或工程需求。kanban_add 按工作区名称复用或初始化飞书清单，并绑定当前会话；接手已有任务用 kanban_start；显式绑/解绑用 kanban_bind_session。普通问答不建任务。
4. kanban_note 记录进展，kanban_block 记录阻塞，kanban_review 标待验收，kanban_reopen 重开。未完成任务按飞书原生分组展示；再次发言不会自动把待验收打回进行中。
5. **每次交付完成或问题解决，必须在回复末尾询问是否将绑定的飞书任务标完成。** 用户明确验收通过时直接调用 kanban_complete，不重复询问；含糊表达只提示核查，不自行结单。不要把密钥和无关聊天内容交给飞书。

本地只保留工作区及会话绑定、缓存和活动记录；不要手工编辑缓存或读写旧卡片库。
