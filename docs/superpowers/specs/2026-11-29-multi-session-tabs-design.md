# 项目级多 Session 页签设计

**日期：** 2026-11-29

**状态：** 设计草案，待用户评审；产品已确认内容见 §2，架构建议见 §5–§12，实施阻塞见 §4。本文不授权实施、提交或数据迁移。

**原型：** [多 Session 页签 HTML](prototypes/2026-11-29-multi-session-tabs-prototype.html)。保留原文件；交互演示不等于实现契约。

## 1. 目标、术语与范围

用户按项目管理已打开的 Session，在多个任务之间切换，运行中的 Pi 不因切换而终止。重新启动 Picot 后恢复项目、页签集合和活动项，避免一次启动全部历史 runtime。

- **项目 / workspace**：现有注册工作区，身份为 host 分配的 `workspaceId`；目录显示名不能充当身份。
- **session group**：需求中的产品用词，指项目下会话归属分组。现有侧栏有按项目分组的渲染节点；本设计不据此新增用户可编辑 group、嵌套 group 或数据库 group 实体。若产品指独立分组能力，须补需求。
- **Session**：Pi JSONL 历史记录，持久身份来自文件 header 的 session ID，并与 workspace 关联。
- **页签 / tab**：用户“已打开”某 Session 的持久 UI 记录。打开不代表 runtime 已存在。
- **活动页签**：某项目保存的选中项。只有当前项目的活动页签是当前前台聊天。
- **runtime**：daemon 管理的一个 Pi RPC 进程。一进程驱动一个 Session；允许同项目多个进程。
- **存活 / live**：进程存在且 host 可寻址，包括 Ready、Idle、Working。**执行中 / busy**：正在跑回合或其他需确认的操作。两者不得混用。
- **恢复**拆成三件事：恢复页签显示；加载 Session 历史并启动新 runtime；重新连接仍存活的 runtime。前两项不代表恢复任务执行。

范围：过渡期界面选项、新模式项目侧栏、页签与 Open session 对话框、持久化和按需启动、精确关闭、恢复提示。继续使用 vanilla JS、现有聊天 container 与 v2 协议。

不做：新聊天渲染器、DOM 常驻所有页签、分屏、页签拖拽排序、固定页签、关闭全部、独立 Session 分组管理、Pi Durable、自动重发或续跑任务、外部终端恢复、daemon 生命周期重构。旧模式移除时间另定。

## 2. 已确认的产品契约

| 编号 | 已确认内容 |
| --- | --- |
| P1 | Settings 可选旧界面（session list，无 tab）或新界面；下次启动生效，当前运行不热切换。 |
| P2 | 新界面左侧只保留项目及其 session group 的目录和 Git 信息，不显示 Session 记录，不显示搜索框。 |
| P3 | 每项目独立页签集合；切项目保留已启动 runtime；tab 承载现有聊天 container。tab bar 提供 Open session / New session。 |
| P4 | Open session 只列当前项目未打开的历史 Session，支持搜索、load more、rename；删除需确认并物理删除 Session 文件。 |
| P5 | 项目没有已打开页签时显示空状态，提供打开历史和新建入口，不凭空创建任务。 |
| P6 | 关闭 tab 停止对应 runtime；运行中关闭先确认。切换 tab 不停止 runtime。关闭 tab 不停止 daemon。 |
| P7 | 页签集合、各项目活动项、退出时项目持久化到数据库。重启落回退出时项目及活动 Session；只启动该活动页签 runtime，其余页签仅恢复显示，激活时才启动。 |
| P8 | 切至其他项目恢复其页签显示，活动页签按激活规则启动；先前已经启动的后台 runtime 继续运行。 |
| P9 | 中断任务不自动续跑，界面明确提示；不能把正常完成、断线、重新连接误判成中断。Pi 1.7 的 OSC 7577 属 TUI 恢复，不提供 RPC 任务续跑。 |

需求未规定默认界面、同项目多窗口共享方式、关活动 tab 后选择哪个邻居等，见 §4。原型默认选中新模式不构成默认值决策。

## 3. 已核实现状与约束

以下为仓库事实，不是未来实现已完成的声明。引用行号以编写时工作树为准。

| 事实与证据 | 对设计的约束 |
| --- | --- |
| daemon 是唯一 host，持有 `MetadataStore` 和 `NativePiManager`；app 只做窗口/管理，`ARCHITECTURE.md:42-61` | 页签 DB 由 daemon 写，不让 app/WebView 直接打开 SQLite，不新增服务。 |
| 架构概览仍写“每 workspace 一个进程”，但 `public/workspace/actions.js:7-22` 明确并行 Session 各自新进程 | 多 Session runtime 基础已在，不能按概览误建“一项目只准一个 runtime”限制。实施时须修正文档概览。 |
| prepare 按持久 Session 查 exact live runtime；同 owner 或可重接 owner 复用，活着的其他 owner 走聚焦已有窗口，`host_control_dispatch.rs:1501-1582,2560-2627`（路径均位于 `src-tauri/crates/picot-host/src/`） | 恢复优先 exact reuse，禁止双写 Session、抢其他窗口 owner。不得用无 Session 参数的“随便找本项目 runtime”代替恢复活动项。 |
| `target_for_owner_in_workspace` 按 generation 和稳定次序选一个候选，`host_control_dispatch.rs:2630-2660` | 同项目多个 tab 后，关闭/重启/扩展交互等不能以此推断用户操作的 Session；须传 exact target。 |
| 工作区切换增加 generation，旧 runtime 保留；命令仍实时校验 owner/workspace/generation；普通事件可跨项目订阅，阻塞交互仅投给获准者，`ARCHITECTURE.md:246-267` | 后台继续运行不等于后台任意可写。新页签不能绕授权；后台审批不能误弹在另一 tab。 |
| `NativePiManager::stop` 先验证 exact target，锁内 closing 落碑，再停进程树并 wait/reap，失败保留进程登记证据，`native_pi_manager.rs:1151-1267` | tab close 复用单 runtime stop，不调用 workspace 批停或 daemon.stop。成功不能只依据请求 accepted 或 WS 断连。 |
| 添加/重新注册项目后当前入口强制新建主 Session，bucket 只接受 Pi `get_state.sessionFile`，`ARCHITECTURE.md:362-374`、`public/workspace/actions.js:120-161` | 与新模式空项目入口存在具体冲突，不能静默继续自动建 Session；见 Q2。禁止自行拼 bucket 或扫全局发现 bucket。 |
| 当前冷启动 landing、零派生；landing 与 workspace 使用不同模块图，`ARCHITECTURE.md:93-107` | 新模式启动恢复是明确行为变化；旧模式保持原启动路径。空项目需无 runtime 的 Registered workspace 绑定能力。 |
| `workspace_sessions` 扫单 bucket；完整扫描最多两个并发、单桶最多十个解析 worker，`ARCHITECTURE.md:376-380` | 新对话框不得退化为扫所有项目。计数未知不可显示成 0。 |
| `HostDataPlane::search_sessions` 关键词小于 2 字节返回空，最多 30 个结果，目录枚举遇满即返回，`host_data.rs:903-945` | 现有搜索不满足完整的搜索 load more。不能把超过 30 个的结果截掉后谎称到底，也不能直接当稳定排序分页。 |
| rename 追加带 id/parentId 的 `session_info`，不是改文件名，`host_data.rs:573-601` | 复用格式与 tip 链，不重写历史。 |
| rename host 验证 Registered owner、根目录和 header，但不绑定请求中的当前项目；delete 逐路径核验，运行列表仅筛当前 owner，`host_control_dispatch.rs:999-1116` | 新模式对话框需更窄项目校验、全 owner live 保护与并发准入，不能只靠按钮隐藏。 |
| delete 实际采用 `.picot-session-trash` 搬移，失败才 unlink，`host_data.rs:603-683`；测试锁定 trash-first，`:2912` | 新需求的永久删除必须有明确新语义；原样复用该函数不合格，也不能偷偷改变旧模式删除行为。 |
| rename 前端只阻止 active/streaming，delete 还阻止 live，`public/session-rename-delete-gating.test.js:1-3,110-123` | 保留旧模式回归；新模式对所有 live Session 的 rename 并发策略须评审，见 Q7。 |
| 草稿已有 DB 偏好命名空间 `composer.draft.v1.*`，100 条、每条 10000 JS 字符上限，`public/app/composer-draft-store.js:1-24,100-145`；切 Session 同步捕获草稿/附件，`public/app.js:4434-4444` | 不造第二套草稿存储；不能以原型内存 draft 取代现有保存与失败保护。tab 集合持久化不承诺超出现有草稿边界。 |
| 当前聊天有单个 `activeUiSessionFile` 和原地 adoption，`public/app.js:900,6281`；view cache 是 LRU 5 视图缓存，`public/app/session-view-cache.js:1-5` | tab 可是逻辑容器，共享当前前台的现有聊天 DOM；不需要恢复旧 spec 被暂缓的所有 DOM 常驻阶段。 |
| stopped banner 仅内存 Map，`public/app/session-stopped-banner.js:17-36`；Working 由 agent_start 设置，agent_end/agent_settled 清除，`native_pi_manager.rs:675-678` | 现有 banner 不能证明跨重启是否中断；需要保守的持久执行证据及 unknown 状态。 |
| SQLite public 写入 schema=3，接受至 6，Corp 表不能碰；ensure 采用 existence-based 扩展，`metadata_store.rs:15-26,216-235` | 页签迁移只能 additive/idempotent，不随意把 user_version 升到 7，不覆盖 Corp 表、不重建用户库。 |
| 当前 Pi pin 已为 1.7.0，`scripts/pi-version.json:2` | `process-evidence/2026-11-29-pi-1.7.0-impact.md:4-5` 中 pin=1.6.0 属旧评估快照，不能作为当前版本依据。 |

`ARCHITECTURE.md` 的 Session 删除授权在 `:347-349`；工程硬规则见 `docs/engineering-lessons.md:13-25`（真实 wire fixture）、`:41-63`（canonical containment/身份）、`:75-85`（逐请求授权）。记忆只作线索，以上均复读现行材料；本文不复制本地记忆叙事为新规则。

## 4. 待评审问题与实施闸门

**本节均未拍板。后文遇到这些问题时仅给条件设计。** 已向主会话确认：没有补充产品决定；session group 不预设新数据库实体。

| 问题 | 推荐与理由 | 替代与影响 | 谁决定 / 阻塞范围 |
| --- | --- | --- | --- |
| Q1 同项目多窗口的 tab 集合与 active 是否共享？重启恢复几个窗口？ | 集合和活动项按可恢复的窗口 scope 分区，再按 workspace 分区；沿用一个 Session 单可写 owner，冲突聚焦持有窗口。避免窗口 A 关闭窗口 B 的任务。 | 全局共享集合、窗口独立 active，或只允许新模式单主窗口。前者要定义关闭广播/争用；后者不能默默禁掉现有多窗口入口。 | 产品确认、架构复核；阻塞持久化主键、恢复与 close 的最终接口。 |
| Q2 新模式添加/重新注册项目是否只注册、不创建 Session？ | 注册后显示空项目；New session 才启动 Pi。已有 bucket 可读历史，无 bucket 显示“历史位置尚未登记”，不伪装无历史。符合空状态且不制造任务。 | 沿用自动新建，空状态只在关最后一个 tab 时出现。与 P5 的“空项目不自动创建”解释有差异，须用户明确接受；无 bucket 的历史发现也不能另造扫描。 | 产品确认；阻塞注册/Open Folder 入口、新模式无 runtime workspace 绑定。 |
| Q3 daemon 尚在，重开 app 的“只启动活动 tab”是否仅限制新 spawn？ | 仅限制新 spawn。后台原进程继续，不为恢复 UI 停任何 live task；前台 exact reattach，后台可只订阅事件。 | 严格只保留一个 live runtime 会杀现存后台任务，与 P8 冲突，不推荐；若提出此方向须重新确认产品要求。 | 产品确认；阻塞退出/重开矩阵的最终断言，禁止实施前停现有任务。 |
| Q4 过渡期缺省界面、首次进入新模式如何播种？ | 缺键保留 classic；首次 tabs 不自动导入全历史，有显式当前 Session 时只纳入该项，否则空集合。 | 默认 tabs 或从旧路由/窗口导入需明确范围；不能把原型 checked 当决定。 | 产品确认；阻塞发布默认与首次迁移验收。 |
| Q5 关闭活动 tab 后激活谁？ | 按原索引选择右邻、无右邻选左邻。已确认仅任务运行中关闭需确认，空闲页签直接关闭；状态不确定时先查询，无法判断时保守确认。 | 可按最近使用顺序选择；原型的 running 把所有已激活 runtime 混为一种状态，不能作为执行状态依据。 | 产品确认邻居选择；阻塞 close 后焦点定稿。 |
| Q6 搜索字段、短词、排序与分页大小 | 建议标题/首条消息及消息正文，大小写不敏感，非空短词也能搜；按最新活动降序、session ID/path 稳定打破平局；默认 20 条。与既有正文搜索能力衔接。 | 只标题/摘要更省 IO；沿用最短 2 字节必须清晰提示，中文单字与英文单字行为不同。原型每批 4 条仅演示。 | 产品确认；阻塞搜索语义和性能验收阈值。 |
| Q7 未打开但另窗口/外部 runtime 正持有文件，rename 如何处理？ | 新对话框对 Picot 管理的任何 live Session 禁 rename/delete；避免 JSONL tip 并发写。物理删除始终拒绝 live。 | idle live rename 可经持有 runtime 原生入口完成，需真实 RPC 验证；若仍 host append，必须证明不会与 Pi 写入竞争。外部 Pi 无法完整识别，须告知限制。 | 产品确认 rename 限制，架构确认并发方案；阻塞变更操作。 |
| Q8 当前选中页签启动失败/文件失效，重启是否自动换另一项？ | 保留该 tab 为显式错误/不可用，不自动打开另一任务；用户手动重试、关闭或选择其他项。 | 自动选邻居可能多起用户未选任务，也会掩盖路径不可达。 | 产品确认；阻塞失效活动项最终 UX。 |

实现计划必须等相关闸门得到决定。允许继续评审本稿、编写非实施性的验证材料；不得把“推荐”改写为用户已确认。

## 5. 推荐架构与边界

最小路径：页签管理显式“已打开集合”，切换继续使用现有聊天 adoption；host 负责持久化与 exact runtime 生命周期。无需给每个 tab 新建 WebView 或全套聊天 DOM。

```text
Settings / 项目侧栏 / tab bar / Open session
                       |
           TabWorkspaceController（新增职责）
             /          |           \
      当前聊天 adoption  |      历史对话框状态
                        v
                 现有 v2 transport
                        |
            daemon TabState + 历史操作入口
                  /                 \
        MetadataStore            NativePiManager
        页签/恢复证据             exact runtime
                                    |
                              Pi RPC / JSONL
```

### 5.1 模块职责与影响面

| 模块或现有边界 | 预期职责 |
| --- | --- |
| `public/app.js`、`public/landing.js` | 只协调入口、boot mode、当前聊天 adoption；不把 tab 状态机继续堆入 app.js。 |
| 新增独立页签控制/展示模块（文件名实施计划再定） | 项目页签投影、异步激活令牌、关闭状态、持久化快照消费；DOM 不做持久权威。 |
| `public/sidebar/index.js` 与项目分组渲染 | classic 原样；tabs 用项目级投影，不创建 Session 行与搜索输入/快捷搜索入口，不启动旧侧栏历史搜索和计数预热。 |
| `public/workspace/actions.js`、聊天 adoption/transport | 新建仍起独立 runtime；选择 tab 走 exact Session；空项目无 Session 的绑定路径单列。 |
| `public/preferences-client.js`、现有 Settings | 保存模式选择、显示当前模式和下次启动模式；沿用保存状态与 i18n 习惯。 |
| `public/app/composer-draft-store.js` 等会话 UI 状态 | 复用草稿与 identity 迁移、滚动和队列隔离；不与 tab 元数据混写。 |
| `host_control_dispatch.rs`、`host_server.rs`、`host_router.rs` | 新 v2 操作的参数、授权与返回契约；保留旧 op 行为。 |
| `metadata_store.rs` | 页签集合、恢复位置、执行证据的事务读写与 additive migration。 |
| `native_pi_manager.rs`、`runtime_coordinator.rs` | exact prepare/stop、全 owner live 检查、生命周期事件与执行证据；不改变 daemon stop 规则。 |
| `host_data.rs` | 单项目历史列举/搜索、正确 rename、专用永久删除；不开放任意路径删除。 |
| `public/locales/{en,zh,ja,es}.json` | 模式、状态、错误、确认与中断提示；沿用现有四语言，不能只加中文。 |

涉及超过八个文件、前后端多个模块；仍属于一个新模式设计，没有新增进程、第三方服务、凭据、依赖包或环境变量。具体新增文件和执行步骤留给英文 implementation plan。

### 5.2 界面模式在一次 app 启动内固定

建议 DB preference `ui.chatInterface = classic | tabs`，为下次 app 启动意图。app attach 后取得一次有效值并固定成 launch mode；所有新开/重载窗口沿用同一次 app 启动的 mode。读取失败不得在窗口间各自猜值；显示可重试错误，缺键默认等待 Q4 决定。

Settings 写 DB 成功后才显示“下次启动生效”；失败保留旧选择并提示。改变该 preference 不重建 DOM、不关闭 tab、不 stop/restart daemon。只重启 daemon、窗口刷新或隐藏后重开不算重新启动 app；daemon 继续存在而 app 重开，则重新采样设置。

不能直接复用“先 apply 当前界面再异步写 DB”的 render preference helper（`public/preferences-client.js:59-76`）。两模式共享 runtime 层，classic 不读写 tabs 集合，也不清空它。切回 tabs 可读取上次 tabs 状态，失效项按 §10 处理。

### 5.3 项目侧栏与现有聊天

- 展示注册项目的目录标识、显示路径和 Git 状态；不新增 group CRUD。Git 无仓库/探测失败时显示无仓库或不可用，不把失败渲染成干净。
- 项目切换先完成现有草稿/附件与临时交互离开保护，再 commit workspace generation；失败保留原项目与前台。
- 当前项目非活动 tab 只保留逻辑状态。聊天 container 沿用消息、composer、工具、审批、widget、文件/terminal 面板现有能力。
- 不复制全局 DOM ID，不同时挂载多份发送器，不因 tab 再渲染重复监听 native New Session 菜单。
- 新模式 New session、原生菜单和快捷键必须收敛同一个创建流程；旧模式保持现有入口。
- tab 表示 live/未启动/执行中/失败时须有文字或可访问标签，不能只靠颜色。active 与 runtime Working 是两个独立标志。
- 右侧文件与 Git/terminal 保持当前项目作用域；切换 tab 不应因错误复用 target 把 terminal 命令发给另一 Session。

## 6. 数据模型与持久化建议

本节为架构提案；`scopeKey` 的含义受 Q1 阻塞，不能先用临时 owner ID 顶替。

### 6.1 权威与身份

| 数据 | 权威 |
| --- | --- |
| 工作区、canonical root、session bucket | 现有 workspace registry / Pi 返回值 |
| 会话内容、名称、parentSession/树 | Pi JSONL；DB 不镜像正文或自造历史目录 |
| 打开集合、顺序、项目 active、退出位置 | daemon 的 SQLite |
| runtime 是否 live、busy、exact identity | NativePiManager + coordinator 的当前观测 |
| 草稿、模型/thinking UI profile | 现有独立存储；沿用 identity 和容量边界 |
| 搜索页、tab DOM、加载态 | 可丢弃内存投影，不能作授权来源 |

历史 tab 的持久 key 用 `(workspaceId, sessionId)`；文件路径可作 host 验证后的定位 hint，不是独立身份。每次载入验证 canonical root、bucket 归属与 header ID，错误 hint 不得指向别的 Session。若同项目出现重复 header ID/多个冲突文件，显示冲突并拒绝写入，不任意选一份。

新建尚未取得 Pi 正式 ID 时只有内存 pending tab（`clientOperationId`），不能把 `session-<uuid>` provisional 身份当成已验证历史文件。prepare/get_state 完成后原子换正式身份，同步沿用现有 composer identity 迁移。失败不伪造历史 tab。

### 6.2 最小持久结构（建议）

建议新增以下三个职责明确的表；不建 Session 内容索引，不建 group 表。

1. `workspace_tab_sets`
   - 主键 `(scope_key, workspace_id)`；`format_version`、`revision`、`active_session_id nullable`、`tabs_json`、`updated_at`。
   - `tabs_json` 有序元素：`{sessionId, sessionFileHint?}`。标题从历史派生，不维护第二个名称权威。无需求不添加 pinned、MRU、drag position。
   - active 非空时必须属于 tabs；空集合 active 必须为 null；Session key 不重复；结构及长度在 host 验证。
2. `tab_navigation_state`
   - 主键 `scope_key`；`last_workspace_id nullable`、`revision`、`updated_at`。
   - 与一次激活涉及的 tab set active 在同一 SQLite 事务提交。不能在退出最后一刻才保存；正常交互成功即 write-through，退出只 flush 已有请求。
3. `session_execution_checkpoints`
   - 主键 `(workspace_id, session_id)`；`runtime_instance_id`、`daemon_epoch`、`observation`、`observed_sequence`、`observed_at`、可选 host 已观测停止原因。
   - `observation` 为 `working_observed | settled_observed | stopped_while_working | uncertain`。只保存 host 已知事实，不持久化“任务完成”推论，不存 prompt、工具参数或 token。
   - 不以窗口 scope 为主键，防止同一 runtime 的多个订阅者互相覆盖执行事实。新 runtime 的证据不能被旧 instance 的迟到事件覆盖。

`ui.chatInterface` 继续用现有 preferences 表，无需单独表。具体表名、格式版本、JSON 尺寸上限由实施计划根据 Q1 和既有 transport 限制定稿；上限必须显式拒绝，不可静默截断已打开集合。原型没有容量承诺。

选择每项目一个带 revision 的有序集合，原因是 tab 数通常小，集合与 active 能一次提交；不需要给每个 tab 写多条排序行。执行证据单独一表，原因是“关闭/删 tab”不能抹掉对进程中断的历史观测。

拒绝把 tabs 放 cookie/localStorage：origin 会随 daemon 重启变化，且不足以原子保存活动项。拒绝开放任意 `preference.set` 改 tabs：绕过 Session 验证、revision 与所有权检查。恢复元数据必须走专用 host 方法。

### 6.3 并发写与事务

- 每次修改携带 `expectedRevision` 和 `clientOperationId`；host 使用事务核验 revision、去重并返回新快照。冲突返回 `state_conflict` 与最新 revision，不执行陈旧列表的覆盖写。
- 按 `(scope, workspace)` 合并串行 UI 操作；不要在 blur、tab change 和 shutdown 各写一份迟到全量快照。
- 切项目时，源草稿保存先完成；目标 active 与 last workspace 提交成功后才标记恢复位置成功。启动失败仍可显示用户已选中的失败 tab，不能把失败说成新 runtime 已就绪。
- SQLite 事务不跨 Pi 启动、网络等待或进程 wait/reap。准备、持久化和展示分阶段，失败保留真实状态，见 §9。
- DB 成功但前端丢回复时用 operation ID 查询/重试同一操作；不能把 New session 当普通查询反复执行，造成重复文件。

## 7. 状态机

### 7.1 页签与 runtime 分离

```text
历史未打开 --Open--> 打开的 Dormant tab
New session --> PendingCreate --> Ready/Idle
                      \--> CreateFailed（不伪造历史）
Dormant --激活、无 live--> Starting --> Ready/Idle <--> Working
                         \--> StartFailed
Dormant --激活、有 live--> Reattaching --> Ready/Idle 或 Working
Ready/Idle/Working --切换 tab/project--> 相同 runtime 状态（只失去前台）
Ready/Idle/Working --host EOF/crash--> Stopped/Crashed
打开项 --Close--> CloseChecking --> [Confirming] --> Closing --> Closed
                                               \--> CloseFailed
```

- Dormant 不代表暂停中的 Pi；它没有新启动进程，也没有自动续跑资格。
- Ready/Idle 仍是 live，关闭必须停止进程；空闲页签直接关闭，执行中才确认。原型 `runtime=running` 不能代表真实 Working。
- StartFailed/Stopped/Crashed 保留 tab 与历史，显示重试入口；重试只重新加载 Session，不自动发送旧 prompt。
- 切换到未启动 tab 才创建 runtime；打开 Open 对话框、搜索、显示后台 tab、进入 Settings 不得激活其他页签。
- 重复点击同一正在 Starting 的 tab 合并到同一个 prepare；切走期间启动完成只更新对应 tab，不抢前台。

### 7.2 前台激活状态

`Stable -> Leaving -> Preparing -> Committing -> Adopting -> Stable`。每次前台请求有单调 `activationToken`；响应应用时同时核对 token、workspace、Session 和 instance。A→B→C 的 B 迟到回复不能把 C 改回 B。

离开保护失败停在原前台。prepare 完成后取消不能误杀已复用 live runtime；仅新建且未接纳的 provisional runtime 走现有取消清理契约。已经成功打开并持久化的后台 tab runtime 继续存在。

同项目多个 tab 激活不以 workspace generation 唯一定位当前 Session。跨项目保留旧进程，但新 generation 下只有获准 target 可发送命令。所有后台事件按完整身份归属，关闭后的旧帧不能重建 tab。

## 8. 关键用户流程

### 8.1 新模式启动 / app 重开

1. app 按现有流程确保 daemon，取得 launch mode。classic 走现有 landing，不因新增表改变旧模式启动。
2. tabs 读取当前恢复 scope 的 last workspace、各项目有序集合和 active；先画页签，不为全部集合调用 prepare。
3. last workspace 不存在或不可达时展示带原因的项目/恢复错误；不得删除 Session 文件或清空所有 tab。是否自动换项受 Q8 决定。
4. 当前项目为空集合时进入空状态，不创建 Pi。其他项目即使保存 active 也不启动。
5. 有活动项时先查 exact live：同 owner/可重接 owner 则 reattach；另一 live owner 按已有 focus 流程，不抢占也不复制进程。没有 live 才 `--session` 启动活动 Session。
6. 非活动 tab 只显示 Dormant；未来用户激活才启动。Q3 推荐下，已经活着的后台进程不停止、不重复启动，按需重建事件订阅。
7. 取快照并完成 config-readiness 后才允许发送。加载历史不自动 prompt、不清空待确认的发送状态、不自动重放 steering/follow-up。
8. 对已知中断或无法确定上一执行结果的 Session 展示 §10 文案；仍存活且 Working 的 runtime 展示真实执行中，不称为“已恢复续跑”。

### 8.2 切项目 / 切 tab

- 保存源 Session 草稿并跑现有离开保护；不把当前 tab 的草稿写入目标 Session。
- 切项目先读取该项目自己的集合，恢复其 active；空项目不挑任意历史顶上。注册上下文需要无 Session commit，不能借启动占位 Pi 获取授权。
- 复用/启动目标活动项，走已有 in-place adoption。跨项目要重新绑定 terminal/Git generation；关闭前台/后台事件订阅与停止进程严格分开。
- 源 runtime 继续，来源事件只能更新来源状态。后台审批保留在正确 Session 的交互队列或显示定位提示，不能在新前台自动代答。
- 切换中失败保留源 runtime、草稿和已保存目标 tab；显示哪一步失败，不能无限 spinner。若 commit 已成功，按 host 权威重新拉当前绑定，而非本地假装回滚 owner。

### 8.3 New session

为当前项目调用现有 force-new prepare，不能对现有进程发送 `new_session` 替换其他 tab 的任务。生成一次 client operation ID，PendingCreate 防重入；取得正式 ID/文件位置后纳入集合并激活。

若 Pi 成功创建但 DB 保存失败，展示“Session 已创建，页签位置未保存”，保留当前会话与手工重试，不删除新 JSONL。是否回收仅属于未接纳 provisional 的进程由已有取消规则决定，不能删除用户已输入内容。空项目第一次创建后，bucket 仍只由 Pi 返回值登记。

fork/clone 或其他现有入口改变 Session 身份时，tabs 必须消费同一个身份迁移结果，校验旧→新映射并更新集合；不得让 tab 标签仍指旧 Session 而发送器已指新 Session。具体入口维持现有语义，不额外发明“自动保留双 tab”。

### 8.4 Open session

- 打开时固定捕获 workspace、scope、revision 和对话框 request token。对话框属于该项目，不能在其打开期间偷偷把 rename/delete 靶子换成新项目。
- 建议项目切换或授权代数变化时关闭对话框、撤销待执行动作；已成功提交的 host 操作按原项目收尾，不把成功消息应用到新列表。
- 显示当前项目历史减去该 scope 已打开集合；Open 同一 Session 的并发请求去重并激活现有 tab。另一 owner live 的历史可显示“在另一窗口运行”，点击聚焦；不得创建第二写者。
- 分开呈现：无历史、全已打开、无搜索匹配、读取失败、bucket 未登记。读取失败不能伪装成无历史。
- load more 继续相同查询，不重置已有结果和滚动。加载中禁重复请求；搜索词变化使旧页和旧响应失效。

**分页建议：** daemon 使用有界、短期 query handle，快照按 §4 Q6 的稳定顺序固定候选 Session key；返回 `{items, nextCursor, queryRevision}`。cursor 绑定 owner/scope、workspace、查询条件、排序与排除集合版本。打开/关闭/rename/delete 改变候选时使对应 query 失效；前端刷新并按 Session key 去重。过期明确返回 `query_expired`，保留已显示页，允许刷新。扫描仍复用单 bucket 读取与 host-wide permit，不持 DB 锁扫描 JSONL，不缓存正文副本到 DB。缓存上限、TTL 和性能目标在 Q6 后进实施计划。

现有完整 `workspace_sessions` 可复用解析器，不把“前端 slice 已拿到全量”写成真正减少扫描 IO。非空搜索必须能翻过旧实现的 30 条限制；是否采用快照句柄，或较简单的每次重扫稳定 keyset，需按实测数据定稿，不能保留无界快照。两者都不得增加全局历史扫描。

### 8.5 Rename / 永久删除

**Rename：** 打开名称输入对话框；复用 trim、1–200 Unicode scalar 字符校验（host 现行标准），不让 JS UTF-16 长度悄悄改变限制。成功追加完整 `session_info` 树条目，保留正文与 parent 链；只在 host 成功后更新标题/重搜排序。失败保留输入及原标题。并发写策略等 Q7；不能仅靠前端“此列表未打开”推断文件无人使用。

**永久删除：** 确认列出 Session 名称、当前项目及“永久删除会话文件，无法撤销；不会删除项目文件”。取消不产生写操作；确认后执行单文件专用 permanent 模式，不调用 trash-first 当作完成。

host 依次校验请求上下文、session ID/path/header/cwd、项目归属、仍未打开且无任何 owner live、未被另一 prepare 保留。与 prepare/start 共享按 Session 的 mutation 准入，防止检查后又启动；unlink 前再核验文件身份，路径替换则拒绝，不跟随新 symlink 删除别处。复用现有生命周期 admission 思路，不在全局 admission 锁内做长扫描。

unlink 成功后清理关联 tab 元数据/草稿/profile 缓存与搜索结果。DB 清理失败要显示“文件已删除，界面状态清理失败”，下次读时做失效修复；不能声称文件仍在、不能重建空文件“回滚”。文件本来已被外部删除时返回独立 `already_missing`，不伪造实际 unlink 次数。禁止递归删除项目、bucket、父/子 Session 文件；不能因 parentSession 关系级联删除。

旧模式删除继续保持原契约。推荐新模式使用新的明确永久删除操作，复用校验/清理内部 helper；不增加公开通用文件删除接口。即使调用者绕过确认 UI，host 也必须执行全部身份与 live 保护。用户确认 token 如使用，需绑定 exact Session 和当前 revision，不能把 UI 确认当授权。

### 8.6 Close tab

1. 捕获 `(scope, workspace, sessionId, instanceId, generation)` 和当前 revision，先保存该 Session 未发送草稿/附件；关闭不等于删除历史或删除草稿。
2. 查询 host 权威状态。无 live 直接移除集合；idle live 直接停止，busy 先确认并明确任务将中断。状态无法判断时保守确认；取消不改变集合、active、runtime。
3. 确认后重新校验 exact runtime。期间换 instance 或 owner 则返回 `target_changed`，刷新重新确认；不能停止替代进程。期间从 idle 变 Working 且先前未覆盖中断风险时须再次确认。
4. 标记 Closing、禁该 tab 发送/重复关闭。host 拒绝后续新命令，调用 exact stop 并等待完成。**不发 workspace_close，不发 daemon.stop。**
5. 已确认 stop 成功后事务移除 tab、更新 active/last location；只激活 Q5 选定的下一项。无项时空状态，不自动创建。
6. stop 失败保留 tab，显示“停止未确认”，重新查权威进程状态；不能把 WS 断开当停止成功。stop 成功但 DB 失败保留“已停止，关闭位置未保存”，允许只重试持久化，不重新 spawn 原 runtime。
7. 关闭非活动 tab 不改变活动项。关闭后台 tab 必须能按原 workspace 精确定位，但不为此越权复用当前 generation。需专用 desktop owner 控制入口核验该 scope 的持有关系；若需放宽当前绑定限制，必须经安全评审，不新增后台任意 runtime command 权限。

进程关闭与 DB 事务无法跨进程原子提交，按上述顺序优先保证“不显示已关、实际仍运行”。崩溃窗口可能留下已停止但仍显示的 tab，重开后按 Dormant/中断证据展示，不自动重发任务。

## 9. 建议接口与授权契约

以下是逻辑接口提案，不表示这些 op 已存在。最终 wire 名称与 scope 由 Q1 定稿后写入 Plan。新能力仅接现有 v2 data/broker control，不新增 `/api/*`，不把管理面暴露到 relay。

| 逻辑接口 | 输入核心 | 返回核心 / 要求 |
| --- | --- | --- |
| LoadTabWorkspace | 恢复 scope、workspaceId | `{revision, tabs, activeSessionId, lastWorkspaceId}`；不触发 prepare/spawn。scope 从调用 owner 的可恢复窗口绑定推导，不信客户端自报所有权。 |
| ApplyTabMutation | workspaceId、expectedRevision、operationId、open/activate/remove 意图 | 新权威快照；校验 Session 所属项目。Close live 不允许靠直接 remove 绕过 stop。 |
| ActivateTab | workspaceId、sessionId、fileHint、activationToken | 复用现有 prepare/commit/adopt，返回 exact target 或 focusedExisting；UI token 不构成权限。 |
| BindEmptyWorkspace | workspaceId、预期 generation | Registered workspace 的新 generation，无 Session/无 spawn；Git/目录作用域仍经现有验证。受 Q2 阻塞。 |
| QueryUnopenedSessions | workspaceId、query、cursor、tabRevision | items/nextCursor/queryRevision；host 过滤已打开，客户端再防迟到和去重。 |
| RenameUnopenedSession | workspaceId、sessionId、validated file hint、name、expected revision | 成功名称/Session identity；身份、live、项目与 tip 并发复核。 |
| DeleteUnopenedSessionPermanently | workspaceId、sessionId、validated file hint、operationId、expected revision | `deleted | already_missing | rejected`，逐项错误；不返回任意路径访问能力。 |
| CloseTab | workspaceId、sessionId、expected target、expected revision、确认上下文、operationId | `stopped_and_removed | already_closed | target_changed | stop_unconfirmed | persistence_failed`；复用 exact stop。 |

准入规则：desktop owner capability、当前 attachment 存活、Registered 项目绑定（空项目也能拥有合法 Registered 绑定）、逐请求 generation 复核。跨项目 close 只认该 scope 实际持有的 tab/runtime；另一 live owner 必须拒绝。列表可沿用现有 desktop 列注册项目权限，但变更面必须核验捕获项目和实际路径一致。错误不得泄露外国 owner 资源是否存在。

现有 remote device、remote host、多窗口接口不因新增 tabs 自动获得 host 管理权限。新模式是否延伸到 remote host 是另一个产品范围；本稿只约束本机 host，不将 host 外的相同 workspace/session ID 合并。当前代码包含这些边界，实施时要保留旧入口，不默默改变其他客户端模式。

## 10. 中断判断与用户提示

### 10.1 证据等级

| host 可证事实 | UI 表述 | 禁止行为 |
| --- | --- | --- |
| exact runtime 仍 live，快照为 Working | “任务仍在运行，已重新连接。” | 不称为中断，不重复 prompt。 |
| host 明确观测执行中并因用户确认停止/崩溃结束，未观测 settle | “上次运行在执行中停止；不会自动续跑。请检查结果后手动发送下一步。” | 不声称外部副作用已回滚，不自动继续工具。 |
| 有 working_observed，但 daemon epoch 已换或终止期间证据不完整 | “上次运行结果无法确认，可能已中断；不会自动续跑。请检查历史和文件后决定下一步。” | 不把“未写入结束标志”当成确定中断。 |
| 已观测 settle，或没有历史执行证据 | 正常历史，不贴确定中断标签；若因无证据无法满足恢复提示，明确“已加载历史；未自动恢复任务执行”。 | 不从最后消息是 user/toolCall、JSONL mtime、tab 存在推断中断，也不把 settle 称为任务目标已完成。 |
| 只有连接断开，进程状态未知 | “连接已断开，任务状态待确认。” | 不清零为已停止，不自动新建进程。 |

执行证据由 host 生命周期事件更新，绑定 instance/daemon epoch/sequence；不以 DOM spinner、侧栏绿点、前端计时器或原型标记作为依据。checkpoint 写失败时降级 uncertain 并记录脱敏警告，不允许“旧 settled”掩盖新一轮未知执行；读到旧 instance 证据须与 current live 快照重新对账。任何仅靠异步 checkpoint 的机制都无法证明 SIGKILL 前最后一帧状态，必须保留 unknown 分支。

可沿用 stopped banner 样式，但跨重启证据不能存只在内存的 Map。用户显式发送新消息可开始新任务；恢复动作本身不触发 prompt、abort、steer、follow-up、模型工具执行或旧待发队列重放。某工具是否已经改文件/提交等副作用仅凭 Session 结束状态无法确定，提示用户检查结果。

### 10.2 Pi 1.7 OSC 7577 边界

当前 pin 是 1.7.0。相邻 Pi 源 `packages/coding-agent/src/modes/interactive/program-resume-reporter.ts:8-13` 说明该 reporter 给支持 OSC 7577 的终端报告“下次重开命令”，terminal token 只在 interactive mode 构造 reporter（`interactive-mode.ts:665,733`）。该相邻源码为核对材料，不是 Picot 新依赖；仓库内影响报告也记录了此边界（`docs/superpowers/specs/process-evidence/2026-11-29-pi-1.7.0-impact.md:26,44`）。

Picot 以 `--mode rpc` 管理 Pi。加载 `--session` 恢复历史，不恢复被打断的模型请求/工具执行；不得向 RPC 注入 `OSC7577_TOKEN` 或假设内嵌终端能接管聊天任务。无自动续跑开关，不升级 Pi、不增加 Durable 服务。

## 11. 失败、迁移与回退

| 场景 | 必须行为 |
| --- | --- |
| DB 写失败/忙/断连 | 当前 UI 标注未保存，保留用户内容；同 operation ID 重试。不能自动清空集合或新建第二 Session。 |
| 新 runtime 启动失败、模型/信任交互未完成 | 保留选中 tab 的错误/等待态，提供重试/跳转原有配置；不能把未 ready 的 composer 开放发送。 |
| Session 文件损坏、header 不匹配、重复 ID | tab 保留不可用，禁止写/删错文件；显示简洁错误及安全重试/关闭入口，不自动删除原 JSONL。 |
| 项目目录或 session bucket 暂不可达 | 显示不可达/未知，保留恢复记录。未知不等于 0，不根据一次 I/O 失败清历史。 |
| 原有 workspace.list prune 移除了失效 registry row | 不重建项目目录或反向删除 Session；保留恢复元数据的诊断证据，如何重新注册后关联由 Q2 决定，不能按显示名拼接新 ID。 |
| 项目仅从列表移除 | 延续非破坏语义，不停 runtime、不删 Session；tabs 元数据隐藏/保留与重新注册行为须随 Q2 定稿。 |
| 磁盘文件已删、UI/DB 仍引用 | 显式 unavailable/already_missing；清理引用须可解释且不误删其他 Session。 |
| 搜索/rename/delete 响应迟到 | 核对 dialog/query/workspace/revision token，只更新原 Session 缓存；不应用到当前另一个项目。 |
| daemon 重启或版本替换 | 旧 exact target 全失效，清 live 投影、重拉 DB；恢复活动项走本稿按需启动，保留现有 daemon restart 确认，不能意外恢复全部任务。 |
| 数据库损坏 | 沿用当前 quarantine/报错机制；不为 tabs 新增“删库重建”兜底，不触碰 Pi sessions/项目文件。 |

### 11.1 Additive 迁移

- 在 `MetadataStore` 的受支持 schema 各分支补 existence-based ensure，使用事务建新表/索引；保留 public schema stamp 与 Corp 4–6 表。新表结构版本单独管理，遇更高不认识格式拒绝写，不以空集合覆盖。
- 老数据库首次读取返回“无 tabs 状态”；不扫描所有历史来播种，不迁移不可信 sidebar cookie 为权威。首次 tabs 的规则等 Q4。
- 不复活 `session_sidebar_visibility`，不迁移旧 trash 文件，不对 Session JSONL 改格式，不改 Pi bucket 名称。
- migration 中断应回滚表操作；之后重试幂等。数据库备份如实施需要必须使用 SQLite 一致性备份方式，不能在线裸拷含 WAL 的单文件，不能把备份写入仓库或日志。
- generic reset/偏好重置必须明确是否涵盖 tabs 表，并测试不越过 Session/项目数据边界。重置范围属于现有产品行为，不因加表静默删除文件。

### 11.2 回退

用户切 classic 并重开 app 即可退回旧交互。tabs 表可留存，旧模式忽略；不要求删库、不清 JSONL、不停 daemon。旧二进制对 additive 表的读取兼容需要实测，不能只因 user_version 未升就宣称支持降级。

永久删除无法通过界面回退复原；任何备份是否存在不能作保证。取消确认能避免删除，成功 unlink 后无 undo。新模式不得承诺系统回收站恢复。

## 12. 安全、并发与用户数据保护

- **信任边界**：WebView 输入、file hint、cursor、scope、revision、确认结果均不可信。host 逐请求核验 capability、owner、当前 generation、workspace 与 exact runtime。
- **路径**：canonicalize 后按组件 `strip_prefix` 检查 session root/bucket/header cwd；拒绝兄弟前缀、`..`、symlink 越界、错误扩展名、跨项目冒用、替换后的文件身份。运行保护双方路径同样 canonicalize。
- **生命周期并发**：Open/prepare/rename/delete/Close 同 Session 必须有明确线性化点。单纯“先查询 live，再异步 unlink”不安全；mutation 保留与 runtime admission 对齐，但不持全局锁等慢 I/O。具体锁图在实施计划和 code review 明写，沿用 `ARCHITECTURE.md:382-396` 既有 admission 顺序，不引入反向嵌套。
- **进程身份**：停止按完整 target，含 instance、owner/generation。PID 只由现有进程监管使用，不允许前端提交 PID；进程登记不确定时保留证据，不靠 PID 数字误杀复用进程。
- **全 owner 保护**：未在本窗口打开不意味着可删除。列举全 daemon 的 live Session、防止其他窗口持有同文件；旧 delete 的 owner-filter 不能复制到永久删除实现。外部独立 Pi 或任意同用户进程修改文件不在 daemon 完整掌控内，不能承诺 OS 级跨进程文件锁隔离；删除确认应告知勿同时用外部 Pi 编辑，必要时拒绝变化中的文件。
- **幂等与断线**：只重试带 operation ID 的状态查询或已记录动作。新建/删除结果未知须先查，不自动重发副作用。页签 UI 操作不能变成“自动重试 prompt”。
- **内容保护**：名称、摘要、错误信息用 textContent/现有安全渲染；不将 Session 正文、prompt、凭据和完整文件路径写日志。错误保留可诊断 code，用户路径显示沿用现有归一化；显示归一化不回写身份。
- **弹窗与 pane**：Open、rename、delete、close 确认纳入全窗覆盖层互斥；关闭时恢复合理焦点。不得让 child webview 盖住确认框；沿用 `ARCHITECTURE.md:642-657` 的 pane 隐藏/恢复约束。
- **可访问性**：tablist/tab/tabpanel 关联、aria-selected、单一可聚焦活动 tab、方向键/Home/End、关闭按钮独立标签；modal 约束焦点、Esc 取消、退出回到发起控件。破坏确认默认不聚焦危险按钮的建议需与项目现有规范核对，不照抄原型焦点策略。
- **测试数据**：全部用临时 workspace/session/data/config roots，不读写真实用户 `.pi` 或正式 SQLite。不启动用户 runtime 验证设计，不清理原型。安全 sandbox 启不来即停止测试，不退回裸 Vitest。

## 13. 原型映射与演示边界

| 原型位置 | 可作为设计参考 | 不纳入已确认需求 |
| --- | --- | --- |
| `:500-523` Settings | 两种界面选择、下次启动提示 | tabs 默认 checked；不落盘的示例设置逻辑。 |
| `:669-723` 项目列表 | 目录/Git 信息、切项目恢复 active | 固定项目、Git 分支/改动数据、tab 数量徽标。 |
| `:724-770` 页签 | 选中、关闭独立按钮、可访问标签 | `activateTab` 直接把 runtime 字符串改为 running；不能映射为真实进程状态。 |
| `:772-855` 聊天 | 布局、输入区域位置 | 固定消息、示例回复、发送只 toast、内存草稿；真实实现复用现有完整聊天 container。 |
| `:882-908` 新建/关闭 | 新建激活、关闭确认、空状态演示 | 内存 new-N ID；所有 activated 都称运行；邻居选择算法尚待 Q5。 |
| `:909-1036` Open/搜索/rename/delete | 未打开历史、搜索和 load more 入口、二次确认 | 每页 4 条、只搜 title+preview、直接内存改名/删除、无错误/权限与并发处理。 |
| 底部 startup/runtime 说明 | 区分页签显示恢复与按需启动的解释 | “已激活”不等于任务执行中；不能据原型消除 uncertain 分支。 |

布局与主要交互按原型评审；真实数据、授权、保存失败、Working/Idle 和永久删除均以本文产品契约及已确认后续决策为准。

## 14. 验收与测试矩阵

以下是**未来实施验收要求，尚未执行**。Q1–Q8 对应项在产品决策后补最终预期，不能以“基本可用”代替。

| 编号 | 场景与可检查结果 | 测试层 |
| --- | --- | --- |
| A1 | 改模式写成功、当前 UI 不变；app 重开生效；daemon restart/窗口 reload/新窗口不热切换；写失败显示原值及错误 | preference/controller 单测 + app 手工 |
| A2 | classic 保持 Session list、无 tab；旧搜索、rename、trash-first delete、原生 New Session 行为不回归 | 现有前端/host 回归 |
| A3 | tabs 侧栏无 Session DOM 与搜索框；只项目目录/Git；Git 失败不冒充干净；不再为旧侧栏全项目历史预热 | DOM + transport 调用计数 |
| A4 | 项目 A/B 各有不同集合与 active；切 A→B→A 不串状态，A 的 runtime PID/instance 不变 | controller + 真 Pi 集成 |
| A5 | 同项目 X→Y，不 stop X；后台消息/审批不落入 Y；草稿、附件、队列、滚动按 Session 隔离 | adoption 集成 + 手工 |
| A6 | Open 排除全部已打开项，包括 Dormant；同 ID 并发 open 只一个 tab/runtime；另一 live owner 聚焦不抢占 | host + controller + 多窗口 |
| A7 | 搜索分页覆盖超过 30 个匹配；结果稳定去重；load more 连续；改词/改项目的迟到响应不污染；短词行为按 Q6 | parser/query/controller |
| A8 | rename 1/200/201 字符、空白、Unicode、错误 tip、文件变更/live 竞争；恢复 Pi 历史链完整 | host 文件夹具 + 真 Pi |
| A9 | 永久删需确认，取消零写入；成功原 JSONL 消失且无新 trash；项目/父子 Session 保留；DB 清理失败不声称可恢复 | 临时 FS 集成 |
| A10 | 删除拒绝任意路径、兄弟前缀、symlink、跨项目 header、替换身份、其他 owner live、prepare 并发、旧 generation；逐项明确拒绝 | 安全回归 + race barrier |
| A11 | 关闭 live tab 确认/取消，Working 风险明确；只停 exact runtime，daemon PID 与其他 tab runtime 不变 | stop controller + 真 Pi |
| A12 | 关闭 Dormant/非活动/最后一项；active 选择按 Q5，最后一项显示空态且无 spawn；stop 未确认保留 tab | controller + 手工 |
| A13 | close 与 activation/rebind/crash/new instance 竞争；target_changed 不杀新进程；stop 成功 DB 失败只重试元数据 | host admission/race + controller |
| A14 | 正常退出且 daemon 停止：重开恢复退出项目/全部 tab 顺序/active，只新增一个 active Pi；激活 Dormant 才新增 Pi | 隔离 data roots 真 app |
| A15 | 切其他项目才按其 active 新起一个；已起后台 PID 不变；只有空项目不启动；Q2 注册入口最终规则成立 | 真 app / Pi |
| A16 | keepRunningAfterQuit、app SIGKILL：重开先 exact reattach；Q3 推荐获准后所有已有后台 PID 保留，无重复 spawn | 真 app / daemon |
| A17 | 区分正常 settle、Working 时 stop/crash、旧 checkpoint、daemon kill、单纯 WS 断连、无记录；提示对应证据等级；所有恢复路径 prompt/steer/follow-up 发送数为 0 | 状态机 + 真帧 fixture + 手工 |
| A18 | 空库、public v3、Corp v4–6、迁移失败重开、未知更高格式、旧二进制回读；无 Session/项目文件变化 | metadata migration + 安全快照 |
| A19 | 缺失/损坏文件、未挂载目录、bucket unknown、DB busy、spawn timeout、query expiry 均有可见错误、不清用户内容、不换错任务 | 故障注入 |
| A20 | 多窗口恢复 scope、共享或独立 tab、close 权限完全符合 Q1；同名不同 host ID 不串联 | owner/host 隔离集成 |
| A21 | tab 键盘导航、关闭焦点、modal Esc/焦点恢复、窄窗 overflow、pane 覆盖层和四语言 | DOM 可访问性 + 真 WebView 手工 |
| A22 | 历史 10 倍数据量时单桶扫描有界、短期 query 有界、慢扫描不持 DB/全局 admission 锁；性能预算在 Q6 后量化 | 大量临时 fixture / 基准 |

### 14.1 可复用测试与命令

已读测试可作为回归落点：

- `public/app-cross-workspace-inplace.test.js`：原地 adoption 与 runtime 契约。
- `public/session-rename-delete-gating.test.js`：active/streaming/live 的不同门禁。
- `src-tauri/crates/picot-host/src/host_data.rs` 内 `delete_session_batch_trashes_protects_running_and_rejects_outside_paths`、`append_session_info_name_*`：旧模式删除和 rename 树结构。
- `src-tauri/crates/picot-host/src/native_pi_manager.rs` 的 `stop_first_closing_but_registered_rejects_admission_and_rebind`（`:2717`）：停止/重绑竞争。
- `src-tauri/crates/picot-host/tests/window_detach_reattach_real_pi.rs:423-440`：同 PID/instance 重接基础。
- `metadata_store.rs:1367-1426` 等 Corp 兼容测试：新增 ensure 的回归依据。

实施时先对新增行为写红测，再改代码跑绿。按仓库安全入口执行：

```sh
bun run test:focused public/app-cross-workspace-inplace.test.js public/session-rename-delete-gating.test.js
bun run check
bun run test
bun run check:rust
```

真实 Pi、daemon 和 WebView 验收使用隔离根目录与正确构建来源；不得运行用户工作区任务。wire fixture 必须取自真实 RPC 帧，不能按照拟实现代码自造证据。若改动扩展才额外跑 `bun run build:extensions`。源码/单测通过不能代替 A11、A14–A17、A21 的真进程与 GUI 验收。

## 15. 文档核验记录与交付限制

编写前读取主工作树 `.memory/MEMORY.md`、`AGENTS.md`、架构相关章节、engineering lessons、原型、上述前后端实现及测试；核对当前 pin 和 Pi reporter 源码。任务中途按指示转入 `.worktrees/multi-tab-v7`：目标树与主树 HEAD 相同，逐字节比对 19 份关键依据均相同，并在目标树重查 pin、schema、prepare/rename/delete 与搜索上限。目标 worktree 无 `.memory/MEMORY.md`，不新建或复制记忆；旧记忆只作线索，不作为当前架构证据。OSC 7577 额外用本机 Pi 仓库 `v1.7.0` tag 对照，未执行 Pi。

采用 think 的证据/取舍框架与 writing-plans 的模块边界检查，输出保持中文 design spec，不生成英文执行 Plan。按 writing-clearly-and-concisely、humanizer-zh 做文字自审。

这里只做静态核对：未跑应用、未启动 Pi/daemon、未执行测试、未执行迁移、未修改架构或源代码、未提交。目标 worktree 已有未提交 HTML 原型保留。切换指令到达前主树已写草稿，收到指令后未再改主树；该草稿留待主会话处理，交付以目标 worktree 文件为准。实施前需用户评审本稿，回答 §4 的阻塞问题，再编写英文实施计划；不可把这份草案标成已实施或验收通过。
