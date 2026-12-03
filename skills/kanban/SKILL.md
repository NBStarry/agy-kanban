---
name: kanban
description: 跨会话需求看板（agy-kanban）的操作指南：/kanban 需求梳理、恢复简报“我们在做什么”、登记/推进/阻塞/验收需求、看板整理（久未更新、归档）、从 DSH 需求清单导入，以及打开看板界面。用户提到需求看板、kanban、backlog、需求清单、进度延续、切换会话后接着做时使用。
---

# 需求看板 (agy-kanban)

看板数据存放在 `~/.gemini/antigravity/plugin_data/agy-kanban/store.json`，以工作区为维度，所有会话共享。修改看板一律用 MCP 工具 `kanban_*`，不要手动编辑 JSON。界面入口：

- 侧栏「插件 → 需求看板」可以打开全页的三列看板（待办 / 进行中 / 已完成），带拖拽、按项目聚焦、搜索和详情抽屉。
- 在聊天里给出 `[需求看板](sidecar://agy-kanban/board/)` 链接，点击后在右侧面板打开当前聚焦视图。

## 数据模型速览

| 字段 | 说明 |
| --- | --- |
| `id` | `REQ-001` 形式（工具也接受 `3`、`req-3`） |
| `status` | `inbox` 待整理 → `todo` 待办 → `doing` 进行中 → `blocked` 阻塞 / `review` 待验收 → `done` 已完成 → `archived` 已归档 |
| `priority` | `p0` 紧急 · `p1` 高 · `p2` 普通（默认） · `p3` 低 |
| `aiSummary` | 简洁完整的需求摘要（支持启发式自动生成、Agent 精炼或手动编辑），绝不截断或覆盖原话 |
| `summarySource` | 摘要来源：`ai` / `conversation` / `heuristic` / `manual` / `""` |
| `feishuTask` | 关联的飞书任务元数据（`guid`、`profile`、`profileLabel`、`title`、`url`、`completed`、`status`、`due`、`tasklistName`、`parentTitle` 等） |
| `originalPrompt` | 自动提取或手动登记的用户原始需求表述（完整原话） |
| `prompts[]` | 本需求收集到的用户原话记录（带时间戳、会话 ID、步骤索引），最多保留最近 30 条 |
| `autoCaptured` | 是否由 hook 实时提取或会话记录同步自动生成 |
| `nextStep` | 下一步具体动作，是跨会话衔接的关键 |
| `progress[]` | 带时间戳的进展记录（作者为用户或 Agent，附会话 ID），只保留最近 50 条 |
| `sessions[]` | 关联的会话（`primary` 主会话 / `related` 相关会话） |
| `acceptanceCriteria[]` | 验收标准清单 |

## 0. 自动原话采集、AI 摘要与历史会话同步

插件默认开启自动原话采集（`settings.autoCaptureEnabled = true`，`autoCaptureMode = "per-conversation"`），无需手动录入即可避免空看板：

- **实时采集 & 启发式摘要**：`PreInvocation` hook 在每轮新用户输入时自动过滤短确认/系统消息等噪声（如「好的」「继续」「ok」「/compact」），完整保留 verbatim `originalPrompt` / `prompts[]`，同时自动生成简洁无截断的标题与 `aiSummary`（来源 `heuristic` / `conversation`；绝不覆盖 `ai` 或 `manual` 摘要）。
- **历史同步与旧卡迁移**：看板侧边面板会自动增量扫描 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`（跳过子代理和 swarm worker），通过 `sync-state.json` 按 mtime/size/mode 去重；对旧版缺少 `aiSummary` 或标题以 `…`/`...` 截断的自动采集卡片，同步时会自动补齐启发式摘要并升级完整标题（不触碰原话与 `ai`/`manual` 摘要）。
- **拆卡与删除保护**：详情抽屉和卡片展开原话区可将单条原话一键拆成独立需求；用户删除自动采集的卡片后，其 `sourceRef` 会记入 `dismissedRefs`，后续同步不会将其复活。
- **Agent 协作原则**：本会话若已有自动采集的卡片，优先用 `kanban_note` / `kanban_update` 补充精炼的 `aiSummary`（自动标记 `summarySource: "ai"`）、下一步和验收标准，避免用 `kanban_add` 重复建卡；需要手动拆卡时，可通过 `kanban_add` 的 `originalPrompt` 保留原话。

## 0.5 飞书任务联动（多账号 `lark-cli`）

若使用飞书任务协作，**飞书任务可作为正式需求、验收条件和待办状态的真源**，本地看板负责会话原话与工程进度延续：

- **只读查询与缓存**：调用 `kanban_feishu_tasks`（参数 `status`、`profile`、`query`、`refresh`）查看所有已配置 `lark-cli` profile 的任务、授权状态及已关联的本地卡片 ID。本地缓存保存在 `feishu-cache.json`（默认 TTL 5 分钟，仅存公开任务元数据，零令牌/密钥）。
- **关联 / 解除关联**：调用 `kanban_link_feishu({ id, guid, profile })` 绑定飞书任务，或 `unlink: true` 解除关联。必须**显式指定 `profile`**，绝不跨租户回退。
- **筛选**：`kanban_list` 支持 `feishuLinked: "all" | "linked" | "unlinked"`，`query` 同时检索 `aiSummary` 与关联的飞书任务标题。
- **写入确认门禁**：看板界面支持新建飞书任务（按标准任务模板预填）、同步完成/重开、以及推送进度评论，但均要求显式 `profile` 与用户二次确认。Agent 如需写入飞书任务，必须先获用户明确确认，并严格走对应 `lark-task` 规范。
- **授权提示**：若某个 profile 返回 `CLI_AUTH`，按返回的 `authHint`（`lark-cli auth login --profile <id> --domain task`）提醒用户重新授权，绝不静默切换到其他租户。

## 1. 恢复简报（“我们在做什么？”）

1. 调用 `kanban_brief`，传入 `workspace`（当前工作区绝对路径）和 `conversationId`（当前会话 ID）。
2. 用中文汇报，按以下顺序组织：
   - 🎯 进行中的需求，以及每条的下一步；
   - ⛔ 阻塞项，以及需要用户做什么决定；
   - 👀 待验收项；
   - ⏭ 接下来可做的事项；
   - ⚠ 久未更新的需求。
3. 结尾附上 `[需求看板](sidecar://agy-kanban/board/)`。如果用户要继续某条需求，先 `kanban_start` 再开工。
4. 需要跨项目的全景时，调用 `kanban_list`，参数 `allWorkspaces: true, statuses: ["doing","blocked","review"]`。

## 2. /kanban 需求梳理（triage）

用户说 `/kanban`、“整理需求”或一次性列出多条需求时：

1. 先用 `kanban_list` 查看当前工作区已有的需求，避免重复登记（`kanban_add` 也会自动复用同名的活跃需求）。
2. 把用户的输入拆成独立需求，每条一句话标题，必要时补充描述和验收标准。逐条调用 `kanban_add`：
   - 优先级拿不准时用 `p2`，并向用户确认；
   - 来源不清楚、范围模糊的需求放进 `inbox`；
   - 明确要做的放进 `todo`。
3. 用一张小表回显登记结果（ID、标题、优先级、状态），然后询问用户先做哪一条。
4. 用户选定后，用 `kanban_start` 开始推进，并写上第一步 `nextStep`。

## 3. 推进中的维护规范

- 有阶段性结论、完成关键步骤或交接时，调用 `kanban_note`，填写 `note`（做了什么、证据）和 `nextStep`。勾选验收标准用 `acceptanceCriteriaUpdates: [{index: 0, done: true}]`。
- 等待用户决定或外部依赖时，调用 `kanban_block`，填写 `blocker`（明确需要谁做什么）。
- 实现完成、等用户验收时调用 `kanban_review`；用户确认后调用 `kanban_complete`。
- 在新会话里接手旧需求时，用 `kanban_start`（自动把当前会话设为主会话）或 `kanban_link_session`。
- 同时进行中的需求超过 3 条时，`kanban_start` 会返回 `wipWarning`，应提醒用户先收敛。

## 4. 看板整理（hygiene）

1. 用 `kanban_list` 加 `staleOnly: true` 找出超过 3 天未更新的进行中、阻塞或待验收需求，逐条问用户：继续、阻塞、降级为待办，还是关闭。
2. 用 `kanban_list` 加 `status: "inbox"` 列出待整理需求，帮用户补齐优先级并转为 `todo`（用 `kanban_update`），或者归档。
3. 用 `kanban_archive` 加 `archiveDoneOlderThanDays: 7` 归档 7 天前已完成的需求（不传天数则归档全部已完成的需求）。
4. 删除需求只能由用户在看板界面操作。Agent 没有删除工具，不要尝试修改 JSON 来删除。

## 5. 从 DSH 需求清单导入

旧版 DSH `backlog-plugin` 的数据位于 `~/.dsh/storages/session_backlog/sessions/*.json`。导入过程对 `~/.dsh` **只读**，并且是幂等的：每条导入的需求带有 `sourceRef = dsh:<sessionId>:<itemId>` 和 `dsh-import` 标签，重复导入会自动跳过。DSH 中的 `pending` 映射为 `todo`，`done` 映射为 `done`；工作区按 DSH 的 `workspace.json` 自动还原。

推荐让用户在看板界面点击「导入 DSH」，勾选要导入的条目即可。用户要求由 Agent 代为执行时：

```bash
# 预览（只读）
node --input-type=module -e "const m = await import('$HOME/.gemini/config/plugins/agy-kanban/lib/dsh-importer.mjs'); const r = await m.scanDshBacklog(); console.log(JSON.stringify({ sessions: r.sessionsScanned, items: r.items.map(i => ({ ref: i.sourceRef, ws: i.workspaceName, status: i.status, title: i.title, imported: i.alreadyImported })) }, null, 2))"

# 导入未完成的条目（includeDone: true 则同时导入已完成的）
node --input-type=module -e "const m = await import('$HOME/.gemini/config/plugins/agy-kanban/lib/dsh-importer.mjs'); console.log(JSON.stringify(await m.importDshItems({ includeDone: false }), null, 2))"
```

导入后调用 `kanban_list` 并带上 `tag: "dsh-import", allWorkspaces: true` 回显结果，然后建议用户逐条确认：这些旧条目大多已经很久没有更新，适合趁机归档或重新排优先级。

## 6. 故障排查

- **工具不可用**：在设置中刷新 MCP 服务器 `agy-kanban_board`。更新插件后，MCP 和侧边面板都需要重启才会加载新代码。
- **界面不显示**：侧边面板只在 Antigravity App 中提供（CLI 和 IDE 中只有 MCP 工具和 hooks），并且插件必须安装在全局目录 `~/.gemini/config/plugins/agy-kanban`。
- **会话开始时没有注入简报**：简报只在当前工作区存在进行中、阻塞、待验收或待办需求时注入，每个会话只注入一次；子会话不注入。
