# Context 分项估算与会话累计

**状态：** 已实现——Context 分项估算落地于 session-context-insights（`6f2f3e1`，合并 `1346684`），`public/ui/context-viz.js` 渲染 composer Context 浮层。与[原数据口径](2026-12-20-runtime-context-info-design.md)并读：本文补充聊天 Context 分项估算，并明确三个入口的累计用量。

## 从 session-observer 借什么

上游固定在 [`3b48e42`](https://github.com/radekwojpl2/session-observer/tree/3b48e42f5a3df463f2abbaaf4bb82b71ee49da8c)。`server/lib/agents/pi/context.js:42,224–234,273–285` 用 system、工具 JSON 和首个模型步之前的条目文本除以该步输入（`input + cacheRead + cacheWrite`）；只接受 1.5–8 字符/token。`server/dashboard/features/context/model.js:46–55` 无有效比例时用 4，并按长度换算。`server/dashboard/features/context/render/usage.js:19–36,67–72` 用末步输入减去各分项，把非负余数标为 Messages。

借用长度换算和缺省比例，不借用余数。上游先回放到当前 system/工具再拿首步校准，途中有变更或 compact 时可能错时；它也会裁剪展示文本、用 `[image]` 代替用户图片。指令文件留在 system 文本中，skills 可从同一 prompt 提取，再作为独立分项进入同一张图；名字列表亦不能证明额外内容实际发送过。分项之和超过末步输入时，把 Messages 截成零也不会消除重复（`context.js:65–93,98–113,139–165,206–234`；`usage.js:22–36`）。

## 当前 Context 怎么估

**主数字**沿用 Pi `get_session_stats.contextUsage`，标为「当前上下文 · Pi 估算 / 模型标称上限」。Pi 以活跃投影最近有效 usage 为锚点（含输出），再估后续消息，或退回自身启发式；该数字不代表下一次请求的输入。窗口、占用或比例缺失时只隐藏对应数值，不用分项填补。最近一次成功请求的 provider 实报另列，绑定同一实例、活跃路径和 provider/model，使用请求完成时间；输入按适配器语义含缓存输入，输出单列，缺报显示未知。

**分项**标为「当前投影 · 文本粗估」，从同一份已提交的 Pi 本地快照取得 system、当前启用的工具定义、活跃历史。Pi 1.10.0 的 RPC 没有分项；扩展 API 已提供 `ctx.getSystemPrompt()`、`getActiveTools()`/`getAllTools()` 和 `ctx.sessionManager.buildSessionProjection()`，可在 Pi 端按需算完，只回传数值、状态和身份。它们描述 Pi 侧投影；请求还会经过上下文钩子和 provider 转换，当前工具清单不保证等于实际发送的 schema。以下类别互斥：

| 类别 | 文本长度怎么算 |
| --- | --- |
| System | 当前完整 prompt 算一次。已嵌入的指令、记忆、skills 和工具提示可解释来源，不另加 token；历史中的 system 记录和 compact 的 system checkpoint 不另计。 |
| 工具定义 | 当前启用工具按名称映射到完整定义，每个工具只计一次。固定按 `{name, description, parameters}` 的紧凑 JSON 计数；MCP 工具归同一类。只拿到工具名，不把缺失的 schema 当空。 |
| 活跃历史 | 用 Pi 活跃 leaf 的投影。计入已纳入模型上下文的用户、助手和扩展文本、工具调用名与紧凑 JSON 参数、工具结果正文、Pi 保留的 compaction/branch 摘要；摘要替代省略的原文。跳过 usage、展示专用字段、未提交草稿和流式半条消息。无法确认透传的推理块和扩展块不计，标明未覆盖。 |
| 附件 | 能辨认的图片块只报个数、token 未知；不读 base64，也不用固定图片 token。文本附件有明确边界时归附件，并从历史扣除同一段；已混成普通文本就留在历史。没有可证来源时不声称没有文本附件。 |

对未裁剪的文本按 JS `String.length`（UTF-16 码元，与上游同口径）计数。同一分项先求和，再四舍五入 `长度 / 字符每 token`；缺省用 4，适合做量级提示，CJK、代码与 schema 的误差可能不同。可证为空显示 0；非空但舍入得零显示 `<1`；不可读或超出预算显示未知；仅覆盖部分时标明「仅已知文本」。

保留堆叠比例条，分母为可计量的已分类文本粗估合计，明确标注各比例仅在该合计内成立，不代表当前 Context 总量的占比。图片、不可读内容和 provider 隐含内容等未计量来源单独列出，其 token 占比标为未知；没有可计量文本时不画比例。不从 Pi 总量减出历史，不把分项合计当作实报、剩余预算或 compact 阈值。

**时间基准。** 每份快照记录采样时间，绑定工作区、会话文件、实例、provider/model 和活跃 leaf。同一 leaf 上的上下文编辑或 prompt/工具变更也使快照过期；这是校验条件，不假设现有 RPC 有 revision 字段。打开入口或已提交状态变化后刷新；切会话、切模型、切分支或 compact 时丢弃旧目标、旧版本响应。compact 完成后，分项可用新投影重算；Pi `tokens/percent` 在没有新有效回复时为 `null`，主数字仍显示未知。请求进行中可保留上一份带时间的已提交快照。

**校准。** 建议首版只用缺省 4。若 Dr. Lin 批准增加采样，只在该活跃路径 `provider/model` 的首个可配对纯文本成功请求上校准：请求前按同一算法对完整且未截断的快照求长度，完成后配对该请求非零实报输入（含缓存输入，不含输出）。只接受有限的 1.5–8；缺报、图片、请求改写或续传、无法确认同份快照等情况仍用 4。比例只在同一实例、活跃路径、模型及兼容的 prompt/工具快照内复用；切分支、compact、切模型或上下文配置变化即丢弃。只留内存中的长度和比例，不存内容；有校准也标「粗估」。不以今天的 prompt 除昨天的实报，不向 provider 发额外计数请求。

## 三个入口的会话累计

| 入口 | 累计与当前值 |
| --- | --- |
| Settings → Daemon → 所选 runtime 明细 | 显示该实例绑定的「会话累计 Token / 估计成本」；重启接续同一会话不清零。同屏的当前上下文独立标示。实例已停止、身份过期或无权查询时不找另一进程替代。 |
| 聊天 → Context / Compact | 显示该会话累计 Token / 估计成本，与当前上下文、最近请求、分项粗估分开；Compact 不清零。 |
| Info → Session history 上方 | 显示同名会话累计 Token / 估计成本；休眠会话仅在现有授权能取得同口径摘要时显示，否则未知。不启动 Pi，不用树的可见部分补值。 |

三处累计绑定会话，不按进程寿命、最近请求或当前分支计算。Pi 原生 `get_session_stats` 按单文件全部分支统计 assistant、带 usage 的工具结果、摘要和独立 usage；`tokens.total = input + output + cacheRead + cacheWrite`，`cost.total` 是 Pi 按价格计算的估计，不是账单。累计只覆盖已记录用量，缺报、无可用价格或无法读取时不把缺失值解释成免费或零 token。Settings「使用量 → 成本统计」使用 `session-breakdown` 的日期/会话筛选与独立 parser，递归真实子会话、排除 `subagent-artifacts/` 副本，不能静默作同名字段的回退。**待 Dr. Lin 确认三处累计是否纳入子代理，以及历史无同口径摘要时是否值得新增只读聚合。** 单文件 Pi stats 是现成候选，不视为已选范围；若选择含子代理，先定义归属、去重和缺失子会话状态。

## 读取边界与验收

- daemon 明细沿用 desktop admin/manager，聊天沿用已有 runtime target，历史沿用 workspace/session 只读授权。分项在 Pi 内计算；不传输或落盘 prompt、工具 schema、正文或附件，不新增原始请求捕获、遥测或权限。仅在入口可见时按需读，合并同目标在途请求；不逐行轮询、不随流式更新、不取全树或原始 JSONL。超出读取预算显示未知；大历史的延迟与预算待本地测量，另批采样和性能探针，不默认加索引或后台扫描。
- 实现验收：用合成文本验证 system 嵌入 skills/指令只计一次、工具定义与结果分开、附件拆分前后不双计、图片/缺失 schema 标未知。验证首请求未配对或异常比例退回 4；并测切模型/leaf、compact 无新回复、缓存输入、迟到响应和休眠会话。三处同口径数据一致，实例重启或 compact 不改变累计含义；用大历史和无权入口核对调用次数、延迟、响应不含原文。此处只列验收条件，尚未实现。

Pi 依据：内嵌版本见 `scripts/pi-version.json:2`，源码固定为 `v1.10.0`（`23b38e6`）。`packages/coding-agent/src/core/agent-session.ts:4424–4521`（累计与当前占用）；`core/extensions/types.ts:366,391–395,1849–1852,2174–2179`（扩展读取）；`core/session-manager.ts:212–223,245–262,469–575,1529–1538`（投影）；`core/messages.ts:157–198` 与 `packages/agent/src/agent-loop.ts:396–416`（后续转换）。Picot 依据：`public/app.js:13116–13136`（现有会话 stats 及身份校验）；[`ARCHITECTURE.md`](../../../../ARCHITECTURE.md) 的授权模型和 `773–781`（成本统计）。
