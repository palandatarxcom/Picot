# Runtime 明细、聊天 Context 与 Info：数据口径

**状态：** 已实现——Runtime 明细与 Context/Info 数据口径落地于 session-context-insights（`6f2f3e1`，合并 `1346684`），`public/ui/session-insights.js` 统一投影并服务聊天与 Info 汇总。

## 核实结果

Picot 锁定并内嵌 **Pi 1.10.0**（`scripts/pi-version.json:2`；本地二进制 `--version` 同值）。下文 `Pi/` 指相邻 `pi` 仓库的 `v1.10.0`（`23b38e60d3506a7fefc2b31db65e680f4d7a8350`），不是其工作树 HEAD。

| 要显示的量 | 已有证据与能承诺的口径 |
| --- | --- |
| **上次 API 用量** | 只把 provider 已报告并由 Pi 归一化的值称为实报。完成的 `message_end` 带权威消息；assistant `usage` 有 `input`、`output`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost`。常见适配器把缓存读取/写入与未缓存输入分列；按适配器语义，最近输入可显示为 `input + cacheRead + cacheWrite`，输出分列。`totalTokens` 走 provider 归一化口径，不当成纯输入。流式中途、缺报、失败后无有效回执不填 0；有失败回执也不拿来做当前占用。`cost` 是 Pi 按模型价格算的估计，不是账单；推理和图像输出字段若有，是 `output` 的子集，不是输入附件。〔1〕 |
| **当前 context 总量 / 上限** | RPC `get_session_stats.data.contextUsage` 已有 `tokens/contextWindow/percent`；`get_state` 有 model 元数据，没有这组用量。Pi 取当前投影上最近一条有效 assistant usage（原生 `totalTokens` 优先，否则四项求和，**含输出**），估算之后新增消息；没有有效锚点或后续上下文编辑让锚点失效时走估算。Compact 后没有新有效回复时，`tokens/percent` 明确为 `null`；模型或窗口不可得时省略对象。显示为「当前上下文 · Pi 估算 / 模型标称上限」，不是此次实际输入、下一请求的精确用量、可生成额度或剩余预算。切模型时旧请求也不能在新模型下当作实测。〔2〕 |
| **System prompt / tools schema** | SDK 能观察当前 prompt 与工具；1.10.0 的 system message 可含文本、命名 sections、`toolsAdded/toolsRemoved`，并能落入 JSONL，compact 也可留 system checkpoint。`context` 只看会话消息；`context_with_system` 含 system 消息及其中的工具变更，但仍是 Pi 侧投影。能确认文本/定义、数量或独立标注本地估计，**不能从现有回执得出它们各占多少 token**。当前启用工具表不等于每次已发 schema；tool result 归历史，不和 schema 双算。〔3〕 |
| **History / attachments** | 活跃 leaf 按 branch、compaction、context edit 投影；完整 transcript、Info tree 和下一请求活跃历史是三回事。可核实投影中有哪些消息/图像块，不能从消息条数、base64 大小、字符数换算真实 token。文本粘贴、`@` 取得的工具结果等一旦合并成普通文本，未保留来源的部分不能反向拆作附件；已知图像块也只有数量，provider 编码/降采样可能改变计量。Pi 自己的字符除以四（图片用固定占位）是启发式；不用字符比例去分摊实报 token，也不将分项估算按总量归一化。〔2、3、4〕 |

**为何不能可靠拆分：** 模型请求还要经过 `transformContext`、`convertToLlm` 与 provider 序列化。`before_provider_request` 能看到某些适配器的 `unknown` payload，还能被后续 handler 改写；`after_provider_response` 只给状态和头，覆盖受 provider/transport 限制。`provider_stream_event` 能观察该适配器已有的原始事件，不会补齐 provider 未报告的分项。Codex 连续调用还能用 `previous_response_id` 缩减发送内容。就算拿到完整 payload，也未拿到服务端的分项计数。旧 JSONL 可回看已有 usage、消息、工具变更、摘要、`tokensBefore`（当时估计）；不能补回最终请求、已丢的附件来源、服务端包装/隐含上下文或每请求分项。缓存用量是另一维，不能映射到某一类内容。〔1–4〕

## 三个入口

| 入口 | 推荐显示 | 数据边界 |
| --- | --- | --- |
| **Settings → Daemon → 所选 runtime 明细** | 保留现有身份、cwd、状态和停止操作；对可读的 Pi 实例增加「当前上下文」与采样时点，窗口未知或实例不可查时显示原因。不要加一个从 session 汇总伪造的「runtime 成本 / turns」。 | `daemon.status.agents` 来自运行中 registry，目前无模型/用量：`src-tauri/crates/picot-host/src/daemon/admin.rs:1113–1128,1379–1418`；详情 `public/settings/daemon-runtimes.js:71–92`。缺口是 **desktop admin 下只读查询所选实例**：按 `(workspaceId, sessionId, instanceId)` 重新解析并核验 live target，身份过期、已停或无能力就作废，不按 session ID 找替代进程。不把每行 RPC 挂在现有 5 秒轮询；只在详情打开/选中时读，复用同一在途读，离开后丢迟到结果。 |
| **聊天 composer → Context / Compact 弹窗** | 主数字用 Pi 当前估算/标称上限；单独一行标「上次 API 请求」及缓存、输出，能证实是同一活跃实例/模型才显示。System、工具定义、活跃历史、附件可简注「无分项 token 回执」；不画四段比例，不造「剩余」精确值。保留现有 Compact 行为和禁用条件；压缩进行中不冒充新值，成功后以 Pi `null`/新快照为准。 | 现弹窗用 `lastUsage.input + cacheRead` 和模型上限，漏了 cache write，且 `usage.input` 为 `0` 时不会更新，不能改名后继续当 context（`public/ui/context-viz.js:22–45,125–147`；`public/app.js:5158–5178,9974–9977,10360–10413,13080–13135`）。复用已有 stats 请求与 sessionFile 核验，在打开、下一次完成/compact、切模型或切会话时按需刷新；合并并发请求，不随流式片段刷新。旧回执不覆盖新的请求/实例。 |
| **Info panel → Session history 上方** | 一小块「此会话」，显示已有、口径明确的 session 累计用量和可得的 Pi 估计成本；累计覆盖该会话记录而非当前分支或 daemon 生命周期。旧会话仅展示本来可授权取得的指标，不能取得就标未知；不启动 runtime、不为填数扩展历史树。实时 context 留在聊天弹窗。 | Info 树已有独立轻量读取/历史回退，不含所有原始 usage，也不能从已加载页求整个 session 的累计（`public/info-panel.js:173–196`；`public/app.js:3034–3172`；`ARCHITECTURE.md:136–143`）。有 live Pi 时复用 `get_session_stats.tokens/cost`；历史仅在有**同口径**、可授权且完整的 session summary 时显示同一字段，不能在相同标签下用成本统计的另一套口径悄悄补值。分支/历史树照旧，不新增看板。 |

### 成本、turn 与权限

- **会话合计有两种口径。** Pi stats 扫本文件各分支 entries，包含 assistant、带 usage 的 tool result、compact/branch summary 和独立 `usage`；不递归合计子代理文件。Settings「使用量 → 成本统计」走 `session-breakdown`，按本机日历/会话筛选，递归真实子会话且排除 `subagent-artifacts/`；本仓库 parser 主要取 `message` 中的 usage，并有 faux 排除及模型归属。两者不承诺同值，也不拿全局统计给一条 live runtime 填成本。聊天 footer 显示传入的 assistant `usage.cost.total`，不能用一条 footer 代替整个界面 turn 的成本。依据：`Pi/packages/coding-agent/src/core/agent-session.ts:4424–4475`；`src-tauri/crates/picot-host/src/host_data.rs:2782–2910`、`cost_compat.rs:157–174,491–502,746–769`；`ARCHITECTURE.md:773–781`；`public/app.js:5138–5145`、`public/ui/message-renderer.js:759–763`。
- **三个计数不互换。** Pi 的 `turn_end` 跟一次 assistant 步骤及其工具结果，工具循环可有多步；`agent_end` 是低层 run 结束；Picot 聊天随 `agent_start/end` 管运行边界，Info 树按可见 user 节点折叠其 assistant 链和计算分支 turn。用户 turn、模型请求次数、JSONL message 条数不可互算；首版不新增 turns 指标。依据：`Pi/packages/agent/src/agent-loop.ts:216–299`；内嵌 `src-tauri/resources/pi/docs/sdk.md:88–96`；`public/app.js:4266–4298,4797–4870`；`public/session-tree.js:143–148,250–262,445`。
- **只过现有授权面。** 进程明细沿用本地 desktop admin/manager 租约；聊天沿用已有 runtime target 授权；历史沿用当前 workspace/session 授权的 Data 路由。只读镜像、浏览器或 relay 已能读历史，不代表能对 runtime 发命令或获得 daemon admin：没有现成读权限就不显示 live 字段，不能为此放宽 Compact、grant 或广播面。Picot 扩展当前的配置/能力/子代理等命令通过 `ctx.ui.notify` 回包，不是 context 遥测；已有 `get_session_stats` 可走 Pi RPC，无须让 bridge 转发原始 prompt/工具 schema/附件。依据：`ARCHITECTURE.md:64–86,136–143,260–289`；`src-tauri/crates/picot-host/src/host_server.rs:3348–3402,4103–4160,4281–4288`；`extensions/picot-bridge.ts:32–52,76–96,116–128`；`public/app.js:6189–6204,6285–6292,13116–13131`。
- **成本也包括读取开销。** Pi stats 响应小，但生成时扫描 entries、构建投影；同一个目标复用请求，仅在入口可见且有需要时读。大日志不因此取 `get_messages`、全树、原始 JSONL 或上传 prompt/附件；不把 payload 或正文写日志、持久化或广播。若实测大文件读取仍慢，保留「未获取」并另评估有界快照；不默加轮询、索引或模型依赖。依据：Pi stats/投影实现〔2、3〕；`src-tauri/crates/picot-host/src/pi_rpc_bridge.rs:303–343,379–394`。

## 待确认与验收

1. 建议第一版只给 Pi 总量估算和最近请求实报，四类构成只解释缺口。若 Dr. Lin 希望看到分项估算，先确认是否接受各自独立、不同 provider 不可直接比、无法计量可留空；再评估取数点和模型/成本，不预设离线模型或调用外部计数服务。
2. 建议历史会话无同口径摘要时先留空。若要求无 runtime 时也有累计值，先确认要 Pi 单文件口径还是成本页 `session-breakdown` 口径，以及是否值得新增有界只读聚合。另需确认 daemon 是否只在选中时采样（建议），或要求选中期间连续更新。
3. 后续实现验收：核对实报中仅缓存非零、无 usage、错误/中止、流式、compact 后无新回复、切模型/leaf/实例时的降级与竞态；确认 session 历史不串入 runtime、后台实例不会被唤醒、关闭详情不再查询、远程/只读不能越权；用大历史核对线上的帧内容、调用次数与延迟。Compact 既有行为和 Info 历史操作不得变。

## Pi 源码索引与本次验证

- 〔1〕`Pi/packages/ai/src/types.ts:485–508`；`packages/ai/src/models.ts:1289–1314`；`packages/ai/src/api/anthropic-messages.ts:866–872,998–1017`、`openai-responses-shared.ts:674–699`；内嵌 `src-tauri/resources/pi/docs/sdk.md:88–96`。
- 〔2〕`Pi/packages/coding-agent/src/core/agent-session.ts:4478–4521`、`core/compaction/compaction.ts:137–261,278–317`、`modes/rpc/rpc-mode.ts:466–481,611–613,681–682`；内嵌 `src-tauri/resources/pi/docs/rpc-commands.md:526–568`。
- 〔3〕`Pi/packages/ai/src/types.ts:593–609`；`packages/coding-agent/src/core/extensions/types.ts:391–395,925–974,1849–1852`、`core/sdk.ts:375–386`、`core/agent-session.ts:1250–1257`、`core/session-manager.ts:64–103,546–575`；`packages/agent/src/agent-loop.ts:396–416`；`packages/ai/src/api/openai-codex-responses.ts:1475–1505`。
- 〔4〕`public/app.js:5463–5469,5716–5718,5817–5819,5874–5876`；`Pi/packages/coding-agent/src/core/compaction/compaction.ts:278–317,886–887`。

本次用内嵌 Pi、临时 HOME 和合成 JSONL 做无模型请求的 RPC 验证：`get_state` 只读出 128,000 窗口；`get_session_stats` 读到合成的 `100 input + 30 cacheRead + 10 cacheWrite + 20 output = 160`，占 `0.125%`；同一历史加一条 compaction 后，`tokens/percent` 为 `null`，会话累计仍是 160。这个探针验证字段和压缩后的状态，不验证真实 provider 计费、多模态 token 或 Picot 端到端界面。
