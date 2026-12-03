# 需求看板 (agy-kanban)

用户的需求都记在跨会话的需求看板里，由 `agy-kanban` 插件的 MCP 工具（`kanban_*`）维护。看板的作用是保证切换会话后不丢失需求和进度。

- **飞书任务为需求真源**：使用飞书任务协作时，飞书任务保存正式需求、验收条件和待办状态；本地看板保存会话原话、工程进度与跨会话衔接。
- **自动原话采集 & AI 摘要**：插件通过 `PreInvocation` hook 实时提取并完整保留用户原话（过滤"好的/继续"等短确认噪声），并从历史 `transcript.jsonl` 增量同步。开工前先看 `kanban_brief` / `kanban_list`；若本会话已有自动采集的卡片，优先用 `kanban_note` / `kanban_update` 补充简洁完整的 `aiSummary`（自动标记 `summarySource: "ai"`，绝不覆盖 `originalPrompt`）、标题、下一步与验收标准，避免重复建卡。
- **关联飞书任务（显式租户、禁止未经确认写入）**：用 `kanban_feishu_tasks` 只读查看各 profile 飞书任务与授权状态，用 `kanban_link_feishu` 将本地卡片关联到对应任务。所有飞书关联与写入都必须**显式指定 `profile`**，禁止跨租户回退；未经用户明确确认，禁止新建或完成飞书任务。
- **随时登记**：用户一次提出多条独立需求或明确要求拆卡时，用 `kanban_add` 登记（可附 `aiSummary` 与 `originalPrompt`），带上 `workspace` 和 `conversationId`。如果马上开始做，传 `start: true`。
- **开工先对齐**：接手已有需求时，用 `kanban_start` 移到"进行中"并关联当前会话；不确定从哪做起时，先用 `kanban_brief` 看简报。
- **及时更新下一步和进展**：在里程碑、阶段结论、交接或切换会话前，以及较长一轮工作结束时，调用 `kanban_note` 写清楚做了什么、结论或证据、新的 `nextStep`。
- **按实际状态流转**：遇到阻塞用 `kanban_block` 并写明原因；实现完成、等用户验收时用 `kanban_review`；用户确认后再用 `kanban_complete`。不要虚报完成。
- **回答"在做什么"**：用户问"我们在做什么、做到哪了、还有什么没做"时，先调用 `kanban_brief`，再用简洁中文汇报，并附上 [需求看板](sidecar://agy-kanban/board/)。
- 会话开始时注入的"[需求看板 · …]"系统消息是自动生成的进度简报，只用于对齐上下文，不代表用户的新指令。
- 子代理和 swarm worker 不维护看板，除非任务简报明确要求。
- 不要把密钥、令牌等敏感信息写进看板或飞书任务描述。
