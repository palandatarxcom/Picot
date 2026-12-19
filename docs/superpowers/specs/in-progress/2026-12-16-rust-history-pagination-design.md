# 主聊天磁盘历史真分页设计

**日期：** 2026-12-16
**状态：** 已实施（2026-12-16 补齐真实内嵌 Pi 1.10.0 隔离 smoke 与镜像游标回归；暂留 in-progress 待归档复核）
**基线：** `bb75b80`（Rust 方案 1、初始 5 turn 已合入）
**范围：** 主聊天磁盘历史分页、实时尾部拼接、Info 定位与搜索的按页扩展

## 1. 目标与边界

- 主聊天打开大 JSONL 时，Rust 不再读取、解析整份文件来构造首屏；按需读取最近几轮，向上滚再读更早页。
- 保留现有自动启动 Pi 的行为，不增加「继续会话」操作。Pi 启动时读取整份 JSONL 建立自身会话上下文索引是上游行为；本设计不消除这项成本，只消除 Picot 显示链路上的全量读取、解析、传输和 DOM 压力。
- 保留 gate 两个按钮（载入更早历史、载入全部历史）和 96 px 上滚自动加载；初始目标 5 个 turn，滚动每页目标 2 个 turn。
- 配对设备的分页读取限定到当前绑定的 device view workspace/generation。
- 第一版不建持久索引、不改 JSONL、不迁移 v1 会话、不改 Task Debugger/导出、不增加依赖。

## 2. 数据契约

在 `/v2/ws` 数据面新增专用分页 op（例如 `read_session_messages_page`），不得放入全局配置 op 白名单；旧 `read_session_messages` 契约保留。

请求：

- `workspaceId`、`sessionId`（Pi 持久化 session ID）
- 首次读取可选 `sessionFile` hint；更早方向续页使用 host 签发的不透明 `before` 游标，更新方向续页使用 `after` 游标；`before`/`after`/`sessionFile`/`entryId` 互相约束（不同方向游标互斥）
- `maxTurns`（服务端夹取）与 `maxBytes`（回包预算，含信封/游标/标记）
- 可选 `entryId` 定位模式（目标附近一页）
- 不信任前端给出的 leaf 选择；live 模式由 host 从已授权 runtime 取得 Pi 叶

响应：

- `entries`：已选祖先路径上的原始可渲染条目，按旧→新排列，保留原始 entry ID、role、toolCallId 关联
- `turns`：turn 范围与锚点（供渲染/定位；不跨页拆普通 turn）
- `before`/`after`：更早/更新方向的下一页游标或 `null`
- `hasMore`/`hasNewer`：是否还有更早/更新可分页 turn；扫描未完成用单独的进行中状态，不返回猜的总数
- `omitted`：页内内容省略/预览标记，与「还有更早历史」分开
- 分支快照身份：runtime/file identity、live branch generation、leaf ID（明确区分未知、null、已知 ID）
- 明确错误：不存在、版本不支持、链损坏、游标失效、取消

## 3. Rust 磁盘反向读取

1. 首行限长校验文件头、持久化 ID、workspace containment；路径 hint 只作为首次定位线索，确认后绑定同一个打开的文件句柄，续页不允许换文件。
2. 从文件尾部按固定大小块反向扫 LF，记录行字节范围；只流式提取 `id`、`parentId`、`type`、role、tool 关联所需小字段及 offset。大 `content`、图片 base64 不进入 `String`/`Value`；必要时跳过字段或使用受限投影。
3. 活跃链从 Pi live leaf 开始，沿 `parentId` 向前；走过 `compaction`、`branch_summary`、`context_edit` 等节点但只做父链连接，不把 `firstKeptEntryId` 或 compact 当历史页边界。
4. turn 定义沿用前端：真实 `user` 节点到下一个 `user` 之前为一次 turn；工具结果与助手重试归同一 turn。页边界必须对齐 turn，不拆普通 turn；工具结果只按同 turn 内 `toolCallId` 配对，不从别页/别支配对。
5. 按 `maxTurns + maxBytes` 原子装页；已有 turn 放不下就留待下一页。单个 turn 自身超预算时消费该 turn并返回明确预览（保留定位 ID/角色/必要锚点、图片占位、长文本截断，不发送半截 base64）。
6. `maxBytes` 按完整 UTF-8 编码响应精确计量，出站沿用单次序列化校验。固定扫描上界并支持从上次位置单调推进，不从 EOF 重扫每一页。大量工作放入有界 blocking 路径；块间检查取消与截止时间，迟到回包丢弃。若一次扫描超过等待上限，返回带进度的续点并明确状态，不能假装 EOF 或反复从同一 offset 重试。
7. 容错：只承诺受支持的 Pi 追加格式。完整合法末行可接纳，半行不能当叶或祖先；稳定损坏尾要明确标记。缺父、环、非法前向引用、重复已见 ID、所需节点损坏返回损坏/不完整错误，不发出可继续的正常游标；v1 无父链会话显式不支持真分页。

## 4. 分支叶与 Pi 实时流

- 冷读磁盘叶规则改为与 Pi 一致的「最后一条有效非 header 节点」，不是最后一条物理 `message`。live 分支只接受 Pi 提供且 host 绑定到 runtime/file 的叶；区分未知、明确为 null 的空分支、已知 ID。叶未知时显示定位状态/明确错误，不猜磁盘尾。
- 复用内嵌 `picot-bridge` 的 `ctx.sessionManager.getLeafId()` 与 `session_start`/`session_tree`；`navigate_tree` 成功回包携带切换后的叶。host 提供只读叶锚点给 owner 和已获准镜像；镜像不发 prompt、不获得命令权。
- 主聊天状态分成「已确认磁盘页」与「可丢弃的 live 活动 turn 投影」。先订阅，再取得同实例/文件/分支代的叶与恢复分界；host 在可证明的持久化检查点更新分界，期间有界缓冲事件。
- live 活动 turn 结束、发生序列缺口或重同步时，按新检查点重取磁盘尾页并替换重叠活动 turn；只按真实稳定 entry ID 去重，不用裸事件或文本内容冒充已提交消息。无共同检查点显式重同步。
- Resume/Edit 只在成功且未取消的确认上切换分支代；Fork/Clone/Switch/New 按新文件身份重置；接管只换授权，镜像跟随同一 live 分支。不再用全量 `get_messages`/`get_entries` 覆盖或兜底主聊天分页。

## 5. 游标与授权

- 游标是 daemon 内存中的随机不透明令牌，设有配额与 TTL；绑定连接主体、workspace generation、持久化文件身份、文件版本、live 分支代、已提交 EOF、下一个期望父 ID 与扫描位置。
- 每次分页请求在排队前、获得 permit 后、回包前都从当前注册状态复核主体/workspace/generation；桌面取当前 owner binding，不用 hello 旧代；配对设备绑定当前 device view 的 workspace/generation（本次已确认方案 A）；镜像额外复核只读 runtime 身份。断线宽限不延长游标权限。
- 路径 hint 仅首次定位；确认后按同一文件句柄校验 regular file、bucket containment、限长 header、持久化 ID、canonical cwd。文件出现外部追加、截断、替换或可观测改写时旧游标失效，显式重取；不承诺检测不可观测的同长度改写。

## 6. 前端配合

- 历史状态维护每会话的 cursor、hasMore、loading、分支代、已加载页；初始请求 `maxTurns = 5`，滚动/「载入更早历史」请求 `maxTurns = 2`，服务端字节预算可返回更少 turn。
- 保留 96px 触发与补偿锚点；页到达后决定短视口是否续页，单请求在途；错误、空进度、stale 响应停止自动循环；程序滚动回声不触发请求。
- 不再从前端数组计算精确剩余 turn 数；gate 显示可加载状态而非「载入更早历史（73）」这类未扫描总数。两个按钮保留，供内容未撑满视口、键盘和无障碍用户使用。
- 「载入全部历史」串行逐页请求并分帧挂载，可取消；回包按 session/file/instance/分支代、UI generation、请求 cursor 校验，A→B→A 丢弃旧包。旧页只 prepend，更新导航 registry，不重跑整段渲染清空/状态条/Todo/问卷/触底副作用。
- Info 使用同一分页/定位能力，点击未加载活跃条目按真实 entryId 定位目标附近一页；非活跃分支只提示不切分支。显式打开/刷新 Info 在现代 host（`historyPaging`）走 `read_session_tree_meta` 流式元数据树：按块扫描 JSONL，只投影 id/parentId/type/role/错误/图片/首行预览（≤200 字符）、Pi 叶锚点与截断/损坏标记，巨型 content/base64 不进入 String/Value，8 MiB 信封预算下锁定活跃祖先链并原子截断非活跃分支；不再首发 `get_entries`，失败明确报错且不伪造空态、不回退 `read_session_tree` 全量树；隐藏 Info 仍不请求；旧 host 保留旧路径；Task Analysis 历史重建在分页 host 延迟至其对话框打开。侧栏搜索补充真实 entryId；后台运行灯订阅只取状态，隐藏 Info 不再自动拉全量树/全量 transcript。
- 搜索/导出/Task Debugger 不走分页主聊天路径的行为保持不变。
- 搜索定位补齐（2026-12-16 实现）：`search_sessions` 改为有界流式 JSONL 文本提取（不解析整行 `Value`、不物化图片 base64，字段乱序/转义/UTF-8/CRLF/跨块与损坏行容错沿用旧语义），结果与每个命中项向后兼容新增真实 `entryId`，每会话 3 条与全局 30 条限制不变；sidebar 结果保留并传递 `entryId`，分页 host 下待会话采纳与初始页完成后再以 `entryId` locate 目标页并滚动对应 turn，stale/切换会话丢弃，非活动/不存在/失败明确提示且不伪造空态，旧 host 保持旧路径；搜索失败以四语 `sidebar.searchFailed` 提示并清除过期结果行。

## 7. 验收

- 纯 Rust reader 以完整父链/turn oracle 对照逐页结果；覆盖 compact、旧叶、空分支、分支、工具关联、无用户前缀、转义/UTF-8/CRLF、完整/半截末行、缺父/环/重复、上限边界。
- 176 MiB 合成夹具：无需读取的巨行位于前缀时不触碰；必经巨行时线性工作量、物化内存与最大行无关、回包 ≤ 预算；记录读字节/最大缓冲/物化量。
- Host 路由、句柄、取消、权限切换、设备 view generation、撤权、镜像、并发上限测试；前端 gate/scroll/load-all/stale 包/Info/搜索/短视口测试。
- 实际 Pi 1.10.0 interleave：`message_end` 尚未落盘、Resume/Edit 不写盘、Fork/Clone 换文件、镜像接管、重连 sequence gap；断言无漏/重/旧分支闪回且无全量 snapshot 兜底。
- 验证命令：`bun run check:rust`、聚焦前端用例、`bun run check`、`bun run test`；涉及扩展桥接时补 `bun run build:extensions`。


## 8. 真实 Pi 1.10.0 隔离验证与补记（2026-12-16）

- 隔离 smoke：`scripts/smoke-pi-rpc-interleave.js`（执行 `bun run scripts/smoke-pi-rpc-interleave.js`）在独立临时 HOME、agent dir、workspace、session dir、TMPDIR 与仅监听 127.0.0.1 的假模型服务下启动真实内嵌 Pi 1.10.0 `--mode rpc` 和构建后的 `picot-bridge.mjs`，未读取或修改真实用户会话/凭据、未发外部网络请求。实测：常规消息 `message_end` 扩展处理器被调用时对应 entry 尚未落盘；`turn_end` 扩展事件与桥接 marker 的 `messageEntryId`/`toolResultEntryIds`/`checkpointLeafId` 与最终 JSONL 一致（工具轮与最终回答轮均验证）。Resume/Edit 取消不写盘、不移动叶；成功导航到首个无父 user 移动至显式 `null` 叶且不写盘。同进程 Fork/Clone/Switch/New 均更换 `sessionFile`/`sessionId` 并重算叶；Fork 空分支与 New 在文件尚未创建时叶为启动 `thinking_level_change`（Pi 1.10 新会话会先追加 `model_change`/`thinking_level_change`，旧会话首次打开可能追加 `thinking_level_change`，每轮首次运行可能追加 `system` 快照条目）；这些非 message 节点随祖先链进入分页 `entries`，渲染层只消费 `type:"message"`。
- Host 联合验证：`host_server::tests::native_smoke_real_pi_interleave_host_anchor_mirror`（`#[ignore]`、`#[cfg(unix)]`）通过既有 host harness 使用真实 Pi 的 `session_start`/`session_tree` 锚点：分页跟随 live 叶、`navigate_tree` 后 branch generation 递增使旧游标 `invalid_cursor`、显式 null 叶页返回空 entries、镜像订阅只读；镜像接管只换授权，同文件同分支的锚点不变、已加载页不重置。修复：同 runtime 上 desktop↔mirror 角色互换保留游标可用（`cursor_principal_matches`），不同 owner/generation/设备/runtime 实例仍失效；回归 `session_page_service::tests::page_service_takeover_role_swap_keeps_cursor_for_same_runtime`。
- 残留验证口径：重连 `event_sequence_gap` 目前由 host 事件缺口帧与 `HistoryPageState.applyLiveEvent` 单测覆盖，未在真实 Pi socket 上强制制造广播滞后；host 联合测试只驱动导航/分页不调用模型，常规 turn 时序由隔离 RPC smoke 的 loopback 假模型覆盖。上游 Pi 启动仍会读取整份会话文件并在启动/首轮写入上述状态条目，属保留的上游成本与行为。
- 本次实际运行：`bun run scripts/smoke-pi-rpc-interleave.js`、`cargo test --manifest-path src-tauri/Cargo.toml -p picot-host --lib session_page_service::tests`、`cargo test --manifest-path src-tauri/Cargo.toml -p picot-host --lib native_smoke_real_pi_interleave_host_anchor_mirror -- --ignored --nocapture`；其余检查见任务报告。

## 9. 会话阈值分流与 legacy truncated 自动升级（2026-12-18）

- **阈值与宿主路由**：`SESSION_PAGING_THRESHOLD_BYTES = 16 * 1024 * 1024`（16 MiB）；规范 `.jsonl` 文件大小 `<= 16 MiB` 走 legacy，`> 16 MiB` 走 paged。本机用户会话扫描 722 个文件中 715 个 <= 16 MiB、7 个 > 16 MiB（最大 48.52 MiB，P98 10.57 MiB、P99 14.47 MiB、P99.5 27.1 MiB），故默认 99% 会话保持旧路径，仅巨型会话分页。`workspace_target_prepare` 与 `runtime_snapshot` 发布 `historyMode` 与 `sessionBytes`；legacy `runtime_snapshot` 沿用 `get_messages` 并把 `messages` 放入 `state.messages`（桥帧超限时降级有界磁盘 transcript），paged 快照只返回 lifecycle/pi 元数据、绝不调用 `get_messages`。`read_session_messages` 的 8 MiB 预算截断仍以 `truncated: true` 报告，`read_session_tree`（`view:"info"`）的 8 MiB 树预算截断以 `tree.truncated: true` 报告。
- **前端分流**：`historyMode` 逐会话由 host prepare/snapshot 决定并写入 `historyModes`；旧 host 无 `historyPaging` 能力位仍走 legacy 旧路径（包括旧 truncated 行为）。legacy 会话保持执行原「主聊天 `fetchDiskHistory` + 本地五轮 gate + 完整导航栏 + Info `get_entries`/`read_session_tree`」；paged 会话保持最小双向滚动分页（初始 5 turns、older/newer 各 2 turns、无 prefetch cache/顶部横幅、`read_session_tree_meta` 轻量树与 `entryId` locate；定位旧页后向上滚动按 `before` 加载更早页、向下滚动按 `after` 增量追加更新页直至最新，浮动下箭头回最新页）。
- **legacy truncated 自动升级**：现代 host 当前前台会话若为 `historyMode === "legacy"`，主聊天 `read_session_messages` 返回 `truncated: true`，或 Info `read_session_tree` 返回 `tree.truncated === true`（含旧磁盘树截断）时，自动将该会话升级为 paged：不再把 legacy 截断结果作为最终状态（不渲染截断 disk tail / 截断 Info 树、不显示「部分历史内容未加载」假提示），清 `diskHistory`，记住 paged override，调用一次 `loadPagedHistory` 初始页；Info 可见时经 `read_session_tree_meta` 重载轻量元数据树。升级后主聊天显示最新页、Info 显示完整轻量树、点击历史 `entryId` 走 paged locate、下箭头回最新页行为保留。
- **幂等与身份隔离**：升级按冻结前台身份（workspace/session/instance/file/seq）判断；两条 truncated 来源并发（disk + Info）只升级一次并只发一个 paged 初始请求。override 以 workspace + session/persistent id + 已确认文件为键（同 session id 不同 workspace/file 不继承），在当前文档生命周期内粘性优先于后续 host prepare/snapshot 的 legacy 标注；切走再切回同一持久会话仍走 paged，不发起第二次 legacy 读取。升级后迟到的 legacy `runtime_snapshot`（仍带 `messages`）被忽略，不覆盖/重建分页历史、不重跑本地 gate；迟到/切换会话/A→B→A/文件不匹配的 truncated 不升级，失败/stale 不留下半 legacy 半 paged 状态。paged 轻量树自身的 `truncated`/`damage` 仍按现有语义显示部分历史提示，不重复升级。
- **测试**：Rust 边界覆盖 `host_data::history_mode_tests`（16 MiB 整点 legacy、+1 paged）、`host_control_dispatch::prepare_history_mode_tests`、`host_server` 快照 legacy/paged 分流与 `read_session_messages` 截断响应；jsdom 覆盖 `public/app-legacy-history-mode.test.js`（小 legacy 全路径不升级）与 `public/app-legacy-history-upgrade.test.js`（Info/disk 截断升级、并发去重、切换与 A→B→A stale 丢弃、文件身份隔离、切走再切回粘性、迟到 legacy 快照忽略、paged meta 截断保留提示）。
