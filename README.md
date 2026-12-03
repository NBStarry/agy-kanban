# 需求看板 · Agy Kanban

> 解决“切换会话时总会忘记之前的需求以及我们在做什么”。

`agy-kanban` 是 Antigravity 2.0 的原生插件，提供一块**跨会话的需求看板**。需求按工作区（项目）沉淀，不再绑定在单个会话里。每条需求都带有“下一步”、进展时间线和关联会话。新会话开始时，插件自动把“进行中 / 阻塞 / 待验收”的需求简报注入给 Agent，打开新会话也能立刻接上之前的工作。

## 功能

| 能力 | 说明 |
| --- | --- |
| 🗂 精简三列看板（侧栏全页） | **待办**（含待整理）· **进行中**（含阻塞 / 待验收徽标）· **已完成**（可折叠与一键归档）；支持拖拽流转、**默认聚焦当前项目**（可一键切换指定项目或全部项目）、搜索、飞书关联筛选与导出 Markdown；底层完整保留 6 态（`inbox` / `todo` / `doing` / `blocked` / `review` / `done`）+ `archived` |
| 🎯 当前聚焦（右侧面板） | 默认按**当前项目 + 当前会话**聚焦：置顶展示「当前会话」关联需求，其次为「本项目进行中」「本项目待办」与折叠的「已完成」，支持一键切换「需求看板 / 飞书任务」视图、行内展开完整原话、继续推进、记进展、完成或阻塞 |
| 💬 AI 需求摘要 & 完整原话展开 | 自动过滤短确认/系统噪声，生成简洁无截断的 `aiSummary` 与完整标题；卡片支持行内直接展开 100% 完整 `originalPrompt` / `prompts[]`、一键拆卡与删除防复活 |
| 🪶 飞书任务联动（多账号） | 通过 `lark-cli`（纯 `execFile`、零 shell）只读聚合多 profile 飞书任务、任务清单与父子任务树，带 5 分钟本地缓存、智能匹配推荐、幂等拉入看板、显式租户 + 二次确认的新建/完成/评论联动 |
| 🔄 轻量实时同步 | 前端采用**可见性感知的 ETag 轮询 + `BroadcastChannel`**（零浏览器 `EventSource` 长连接，避免 HTTP/1.1 连接池占满）；后端同时保留有界 `/api/events` SSE 端点 |
| 🔁 跨会话延续 | `SessionStart` hook 每个会话只注入一次简报（不超过 600 字）；`PreInvocation` 实时记录用户轮次并自动提取原话（不注入）；`Stop` hook 刷新关联会话的活跃时间 |
| 🤖 Agent 意图工具（MCP） | 共 14 个 `kanban_*` 工具（含 `kanban_feishu_tasks`、`kanban_link_feishu` 与 `aiSummary` 支持），输出紧凑结果，同名需求幂等复用 |
| 🧹 看板整理 | 超过 3 天未更新会提醒；进行中超过 3 条时给出 WIP 警告；已完成的需求可一键归档 |
| 📥 DSH 导入 | 只读扫描旧版 DSH `backlog-plugin` 的数据（`~/.dsh/storages/session_backlog`），按 DSH 的 `workspace.json` 还原工作区，按 `sourceRef` 幂等导入 |

## 安装

```bash
git clone https://github.com/NBStarry/agy-kanban.git
cd agy-kanban
./install.sh          # 复制到 ~/.gemini/config/plugins/agy-kanban（再次运行即更新）
./install.sh --link   # 开发模式：软链接到当前目录
./uninstall.sh        # 卸载插件，保留看板数据；加 --purge 同时删除数据
```

- 需要 Node.js 20 及以上（MCP 和 hooks 使用 `PATH` 中的 `node`）。
- 安装脚本**不会**修改 `~/.gemini/config/config.json`，Antigravity 会自动发现插件。
- 侧栏界面只在 Antigravity App 中可用，并且插件必须安装在全局目录；CLI 和 IDE 中仍可使用 MCP 工具与 hooks。
- 更新插件后，请在设置中重启 MCP 服务器 `agy-kanban_board` 和看板侧边面板，以加载新代码。

## 数据

- 所有数据存放在 `~/.gemini/antigravity/plugin_data/agy-kanban/`（CLI/IDE 下会落在各自的 app 数据目录）：
  - `store.json`：看板主数据，schema v2（含 `settings` 与 `dismissedRefs`）；
  - `activity.jsonl`：会话活动日志，自动压缩；
  - `injected-sessions.json`：已注入简报的会话（用于去重）；
  - `hook-state.json`：hooks 的状态记录；
  - `sync-state.json`：历史会话 `transcript.jsonl` 增量同步缓存（按 `mtimeMs` / `size` / `mode` 实现 O(1) 跳过）；
  - `feishu-cache.json`：多账号飞书任务公开元数据缓存（TTL 5 分钟，原子写入，绝不存放令牌或密钥）。
- 写入方式：原子写入（先写临时文件再 rename），加跨进程锁文件（超过 10 秒视为陈旧锁并自动回收），进程内再串行化。MCP、hooks 和侧边面板可以同时写入，不会丢失更新。
- 数据目录的优先级：`AGY_KANBAN_DATA_DIR` > `PLUGIN_DATA` > 由侧边面板的 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` 推导 > `ANTIGRAVITY_APP_DATA_DIR/plugin_data/agy-kanban` > `~/.gemini/antigravity/plugin_data/agy-kanban`。
- Brain 目录的优先级（用于读取历史会话 `transcript.jsonl`）：`AGY_KANBAN_BRAIN_DIR` > 由 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` 推导 > `ANTIGRAVITY_APP_DATA_DIR/brain` > `~/.gemini/antigravity/brain`。

需求的字段如下：`id`（`REQ-001` 格式）、`workspaceKey`、`title`、`aiSummary`（简洁需求摘要）、`summarySource`（`ai` / `conversation` / `heuristic` / `manual`）、`feishuTask`（关联飞书任务元数据）、`originalPrompt`（完整用户原话）、`prompts[]`（最近 30 条原话记录）、`autoCaptured`、`description`、`status`、`priority`（p0–p3）、`order`、`tags`、`nextStep`、`blocker`、`acceptanceCriteria[]`、`progress[]`（最近 50 条）、`sessions[]`（主会话/相关会话）、`relatedFiles`、`source`/`sourceRef`，以及各类时间戳。

## MCP 工具（服务器 `agy-kanban_board`）

| 工具 | 用途 |
| --- | --- |
| `kanban_brief` | 当前项目的简报（进行中、阻塞、待验收、待办前列、本会话关联、久未更新、摘要与飞书状态） |
| `kanban_list` | 按状态、优先级、标签、飞书关联状态（`feishuLinked`）、关键词、会话、久未更新筛选，可跨项目（`allWorkspaces`） |
| `kanban_get` | 单条需求详情（进展只取最近 N 条） |
| `kanban_add` | 登记需求（支持 `aiSummary` 与 `originalPrompt`）；同名的活跃需求会复用；`start: true` 直接开始推进 |
| `kanban_start` | 移到“进行中”，并把当前会话设为主会话；返回 WIP 警告 |
| `kanban_note` | 记录进展，并可同时更新 `aiSummary`、下一步、状态、验收勾选、相关文件 |
| `kanban_block` / `kanban_review` / `kanban_complete` | 阻塞（必须写原因）/ 待验收 / 完成 |
| `kanban_update` | 修改字段（含 `aiSummary`），或把需求迁移到其他工作区 |
| `kanban_archive` | 归档单条，或归档 N 天前已完成的需求 |
| `kanban_link_session` | 关联或解除关联会话 |
| `kanban_feishu_tasks` | 只读查询多账号飞书任务、profile 授权状态及已关联本地卡片 ID |
| `kanban_link_feishu` | 显式 `profile` 关联或解除关联飞书任务（不跨租户回退） |

- 工作区解析顺序：参数 `workspace` > hooks 记录的“会话 → 工作区”映射 > 最近 10 分钟内活跃的会话 > 全局。
- 会话 ID 的来源：参数 `conversationId` > 环境变量 `ANTIGRAVITY_CONVERSATION_ID`。
- 删除需求只能在看板界面操作，Agent 没有删除工具。

## Hooks

| 事件 | 行为 |
| --- | --- |
| `SessionStart` | 记录活动；如果当前工作区有活跃需求且本会话尚未注入，就注入一条 `systemMessage`（纯字符串、无 `metadata`，不超过 600 字） |
| `PreInvocation` | 只在新的用户轮次（`invocationNum == 0` 或 `lastUserInput` 变化）时记录活动，并自动提取非噪声的用户原话写入看板（fail-open）；始终输出 `{}` |
| `Stop` | 记录本轮结束，并刷新关联需求中该会话的 `lastActiveAt`（没有关联时不写盘）；始终输出 `{}` |

hooks 的约束：

- 不访问网络，并且 fail-open：任何异常都输出 `{}`，并以退出码 0 结束；
- 硬超时 3.5 秒（配置的 timeout 为 5 秒）；
- 子会话（带 `parentConversationId`，例如子代理或 swarm worker）一律跳过。

## 目录结构

```
agy-kanban/
├── plugin.json  mcp_config.json  hooks.json  package.json
├── assets/logo.svg
├── rules/AGENTS.md            # 常驻规则：记录、更新需求，回答“在做什么”
├── skills/kanban/SKILL.md     # /kanban 梳理、简报、整理、DSH 导入
├── lib/                       # paths · feishu · prompt-extractor · store · transcript-sync · activity · dsh-importer（零依赖）
├── scripts/kanban-mcp.mjs     # stdio MCP 服务器
├── scripts/hook-runner.mjs    # hooks 入口
├── sidecars/board/            # 看板 UI（侧栏全页 /board + 右侧面板 /）
└── tests/                     # node --test
```

## 开发与测试

```bash
npm test   # 等同于 node --test tests/*.test.mjs，零依赖（101 项测试全覆盖）
```

---

### English summary

**Agy Kanban** is a cross-conversation requirement board for Antigravity 2.0. Requirements are scoped per workspace rather than per conversation. Each item carries a `nextStep`, a progress timeline and the conversations that worked on it. At session start, a hook injects a short resume brief (doing, blocked and review items) once per conversation.

The plugin ships:

- a simplified **3-column sidebar Kanban board** (Todo / Doing / Done, with full 6-status badges and detail drawer) and an **aux-pane companion** that defaults to **current-project + current-session focus**, synced via visibility-aware ETag polling + `BroadcastChannel` (zero browser `EventSource` sockets);
- **AI-summarized requirement fields** (`aiSummary`, `summarySource`) with full inline-expandable **verbatim user prompts** (`originalPrompt`, `prompts[]`), real-time `PreInvocation` capture, and incremental `transcript.jsonl` sync;
- first-class **multi-profile Feishu Task sync** via `lark-cli` (read-only caching, parent-subtask trees, deterministic match suggestions, idempotent import, and explicit-profile confirmed writes);
- 14 compact MCP intent tools (`kanban_brief`, `kanban_add`, `kanban_feishu_tasks`, `kanban_link_feishu`, …) with server-side merge;
- fail-open hooks (`SessionStart`, `PreInvocation`, `Stop`);
- an idempotent, read-only importer for the legacy DSH `backlog-plugin`.

Install it with `./install.sh` (or `--link` for development). Data lives in `~/.gemini/antigravity/plugin_data/agy-kanban/`. Run the 101 zero-dependency tests with `npm test`.
