# 项目级多 Session 页签设计

**日期：** 2026-11-29

**状态：** 用户已委派实施（2026-11-29）；§2 是已确认产品契约，§4 记录已确认决定。实施只改工作区，不提交、不迁移、不对真实用户数据做破坏操作；§12 记录实施与验证证据。

**原型：** [多 Session 页签 HTML](prototypes/2026-11-29-multi-session-tabs-prototype.html)。本次不修改；示例状态、默认值和内存操作不构成实现契约。

## 1. 首版：沿用 Session/runtime，替换入口

多页签不是一套新的进程生命周期系统。现有侧栏 Session 列表改为 **Open session 对话框**；用户选择历史时，仍走现有 **prepare → commit → adopt**，启动该 Session 的 Pi，或接回 exact live runtime。tab 记录已打开项，提供切换与关闭；不是每个 tab 新造一个聊天应用。

**用户主动 Open 后立即激活并启动/接回；只有恢复后尚未激活的 tab 才懒启动。** 切 tab、切项目不停止后台 runtime；关闭调用现有设置→守护进程的单 runtime stop。daemon restart 继续用现有设置确认与 app-managed replacement 流程。

术语：

- 项目是现有注册 workspace，以 host 分配的 `workspaceId` 标识，不按目录显示名合并。
- Session 是 Pi JSONL 历史，以 `(workspaceId, header sessionId)` 标识；路径是经 host 校验的定位信息。
- tab 是 Session 的持久 UI 打开记录；恢复显示不等于进程已启动。
- live 表示 runtime 存活；busy 表示执行中或现有规则认定需中断确认的操作。Idle 也是 live，但关闭不要求 busy 确认。
- session group 沿用现有项目分组展示含义，不新增可编辑 group、嵌套 group 或 group 表。

首版增加：模式设置、项目级 tab 集合与恢复位置、Open 对话框及必要历史接口适配。复用 vanilla JS、现有聊天 container、v2 transport、MetadataStore、NativePiManager。

不做：新聊天渲染器、每 tab 常驻 DOM/WebView、分屏、排序/固定/关闭全部、通用 lifecycle manager、通用操作日志/事务补偿平台、自动续跑/重发、Pi Durable、外部终端恢复、daemon 生命周期重构、新依赖或服务。旧界面保留。

## 2. 已确认产品契约

| 编号 | 内容 |
| --- | --- |
| P1 | Settings 选择旧界面（session list，无 tab）或新界面；下次 app 启动生效，不热切换。 |
| P2 | 新界面左侧栏只保留项目及其目录信息，不显示 Session 行或搜索框。目录对所有项目显示；**所有项目（包括当前项目）均不显示 Git 信息或 Git 行**，不新增按项目的 Git 读取面。项目名称旁显示未关闭的页签数，包括已恢复但未启动的页签；当前项目以背景高亮。点击项目切换项目，不改变 folder 图标的开合状态。**File/Git 面板仍跟随当前项目**，不因左侧栏隐藏 Git 信息而移除或改变作用域；Session Info 跟随活动页签及其 session file，无活动页签时显示空状态。 |
| P3 | 每项目独立 tab 集合与活动项；tab 使用现有聊天 container。tab bar 提供 Open session / New session。状态灯沿用现有 Session 状态语义和样式，按各 Session 状态独立更新；选中状态只由页签背景表示，不改变状态灯。 |
| P4 | Open 为模态对话框，打开时不可操作背景，包括左侧项目列表；只列当前项目未打开的历史，支持标题搜索、load more、rename、delete。Rename 与 Delete 使用各自的模态对话框；删除需确认并物理永久删除该 Session 文件。 |
| P5 | 添加项目或进入没有已打开 tab 的项目时，项目保持激活，聊天区显示静态空状态，提供 Open session / New session 两个按钮，不自动创建 Session。当前项目的最后一个 tab 关闭后也显示此静态状态；项目仍在侧栏，页签数为 0。 |
| P6 | 切 tab/项目，后台继续；空闲页签悬停状态图标显示关闭按钮，关闭停止对应 runtime。任务执行中不显示关闭按钮；关闭 tab 不停止 daemon，不删除 Session。 |
| P7 | 数据库保存 tab 集合、顺序、各项目 active 和退出时项目；重开恢复退出时激活的项目及其活动 Session。该项目无打开页签时，保持项目激活并显示静态空状态，不启动 Session。无 live 时仅启动当前活动项，其余恢复项激活才启动。 |
| P7a | 多页签模式下，没有已添加项目时冷启动显示 landing 页面；所有项目没有打开页签并不等于没有项目，不能因此跳转 landing。 |
| P7b | 关闭当前项目成功后，从关闭前的侧栏顺序选择下一项目；没有下一项目则选择上一项目。恢复目标项目的页签和 active；没有页签时显示静态空状态。没有剩余项目时显示 landing。关闭非当前项目不改变当前项目。 |
| P8 | 切其他项目恢复其集合和 active；需要时启动该 active，先前已启动的后台 runtime 继续。daemon 尚存时重开优先接回，不为满足“仅启动活动项”杀掉后台任务。 |
| P9 | 中断任务不自动续跑，并明确提示；不把正常结束、断线、接回仍运行进程误判为中断。Pi 1.7 OSC 7577 不提供 RPC 任务续跑。 |

P7 的“仅启动”限制新增 spawn，不限制原有存活进程数量。P5 不应重新包装成“是否允许空项目”的待决问题；现有注册后自动建 Session 的入口需适配新模式。项目移除、app 退出与 daemon 是否退出保持现有独立设置，不因 tab close 改变。

### 2.1 项目与会话场景（2026-12-03 修订）

以下为目标契约；§12 中较早的实现和测试记录只反映当时状态，不代表本次修订已经实现或验收。§12 中侧栏显示当前项目 Git 信息的旧记录保留作历史证据，现行要求以 P2、A3、A24 为准。

1. **添加无历史的项目：** 项目成为当前项目并高亮，页签数为 0，显示静态空状态。Open 显示无历史；New 创建并激活独立 Session 页签，取得 Session ID 和文件路径后持久化。
2. **添加有历史的项目：** 项目成为当前项目并高亮，页签数为 0，同样显示静态空状态。添加时查找并登记已有 Pi session 目录；历史不会自动打开。Open 列出当前项目尚未打开的历史，选择后打开并激活页签；New 创建独立 Session，不覆盖历史。打开或新建的页签及对应 Session 文件路径持久化。
3. **切换项目：** 高亮、File 与 Git 面板跟随当前项目；左侧栏所有项目均不显示 Git 信息。恢复目标项目已保存的页签和 active，没有页签则显示静态空状态。切换不列举或遍历历史 Session 文件；侧栏数字是未关闭页签数，不是历史会话数。
4. **关闭当前项目最后一个页签：** 页签数变为 0，项目仍激活，聊天区显示静态空状态。关闭页签不删除历史文件。
5. **关闭项目：** 关闭该项目所有页签并移出项目列表，保留历史 Session 文件。关闭当前项目后按 P7b 激活相邻项目；关闭非当前项目不切换。关闭失败时不应呈现成功的项目移除状态。
6. **退出后重新启动：** 只要仍有已添加项目，恢复退出前激活的项目；有打开页签则恢复其集合及 active，没有页签则显示该项目静态空状态。关闭所有页签不等于关闭项目。
7. **关闭所有项目后重新启动：** 显示 landing，侧栏无项目；重新添加项目时仍可通过 Open 查看保留的历史。

Open 应区分可确认的无历史与读取不完整或失败；不能把未知状态显示为无历史，也不能静默遗漏已有历史。

## 3. 源码依据与必须补齐的差距

以下是静态源码证据，不是实现或运行验收。Rust 文件未写全路径时均位于 `src-tauri/crates/picot-host/src/`。

| 现状 / 证据 | 首版处理 |
| --- | --- |
| daemon 唯一持有 MetadataStore/NativePiManager，`ARCHITECTURE.md:42-61`；并行 Session 已各自起进程，`public/workspace/actions.js:7-22` | 不重建 runtime 模型，不给 app/WebView 开 SQLite。架构概览中“每 workspace 一个进程”应在实施时修正。 |
| prepare 已 exact 查找并复用/接回，另一 live owner 走 focus，`host_control_dispatch.rs:1501-1582,2560-2627` | Open 与恢复沿用，不双写同一 Session，不抢 owner。 |
| workspace 候选选择不是指定 Session，`host_control_dispatch.rs:2630-2660` | 不能用“本项目任意 runtime”实现 tab 激活/关闭。 |
| Settings 仅 Working 确认；stop 后 refresh 权威状态，`public/settings/daemon-section.js:305-352` | tab close 复用管理 transport 与错误处理；页签执行中不显示关闭按钮，Settings 保持原有确认停止行为。 |
| `daemon_agent_stop` 转发三元组到 `agent.stop`，`src-tauri/src/daemon_client/commands.rs:150-183`；admin lease 校验、exact triple 匹配后调用 stop，`daemon/admin.rs:1127-1168` | `(workspaceId, sessionId, instanceId)` 精确停止；这是既有受信管理面，不是放宽 runtime command 的 owner/generation。 |
| stop 验证 target、closing 落碑、停进程树并 wait/reap，失败留证，`native_pi_manager.rs:1151-1267` | 复用真实完成结果；WS 断开或 accepted 不能代替停止成功。 |
| daemon restart 已由 app replacement 事务处理，`src-tauri/src/daemon_client/commands.rs:140-147`；Settings 先 refresh 再确认受影响进程，`public/settings/daemon-section.js:365-379` | 保留现有 restart；不让 tab 系统接管全局重启。 |
| generation 切换保留进程；事件与命令授权分开，`ARCHITECTURE.md:246-267` | 后台继续不等于后台任意可写；沿用授权和审批路由。 |
| 新注册入口自动建主 Session，bucket 只信 Pi `get_state.sessionFile`，`public/workspace/actions.js:120-161`、`ARCHITECTURE.md:362-374` | tabs 模式注册/选择空项目需无 spawn 的 Registered 绑定。~~无 bucket 显示“历史位置尚未登记”，不扫全局、不冒称无历史~~ → 2026-12-02 追加：`workspace.add` 时按 Pi 编码公式 + session header cwd 证据认领磁盘上已存在的 Pi session 目录并登记 bucket（§12.9），不启动探测 runtime、不枚举全局 sessions root、只按目录名不认领；无法证明时仍显示“历史位置尚未登记”，不冒称无历史；classic 不变。 |
| 冷启动 landing 与 workspace 模块图不同，`ARCHITECTURE.md:93-107` | tabs 启动恢复需接入现有启动路径，不是假设加 tab DOM 就完成。 |
| `workspace_sessions` 单 bucket 有并发上限，`ARCHITECTURE.md:376-380`；旧 search 少于 2 字节空结果、最多 30 条，`host_data.rs:903-945` | 复用单桶解析/扫描限制；Open 搜索 load more 必须消除 30 条截断，不能宣称旧 search 已满足。 |
| rename append `session_info`，`host_data.rs:573-601`；前端 `renameSession/startRename` 查 `.session-item/.session-title`，`public/sidebar/index.js:1724-1758` | 复用数据操作与名称校验；Open 需自己的输入/行适配，不能无改动调用旧 sidebar 行方法。 |
| 删除确认由 Sidebar 管理，`public/sidebar/index.js:409-443`；旧 host delete 按路径核验、live 列表只筛当前 owner，`host_control_dispatch.rs:999-1116` | 复用确认交互约定，不依赖不存在的 sidebar 行/实例状态；新操作补当前项目及全 daemon live 校验。 |
| 删除是 `.picot-session-trash` 搬移优先，失败才 unlink，`host_data.rs:603-683`；测试锁定 trash-first，`:2912` | **旧实现不满足物理永久删除。** 新模式需明确 permanent 操作；不得只改文案，也不偷偷改变 classic 删除。 |
| 已有 DB 草稿及身份迁移，`public/app/composer-draft-store.js:1-24,100-145`；切换捕获草稿/附件，`public/app.js:4434-4444` | 不增加第二套草稿存储，不承诺超出现有容量。 |
| 单个 `activeUiSessionFile`、原地 adoption，`public/app.js:900,6281`；LRU 5 视图，`public/app/session-view-cache.js:1-5` | 只加逻辑 tab 与当前前台投影，不常驻所有聊天 DOM。 |
| stopped banner 是内存 Map，`public/app/session-stopped-banner.js:17-36`；host 观测 agent_start/end/settled，`native_pi_manager.rs:675-678` | banner 不能证明跨重启中断；需要小范围运行观测记录及 unknown 降级，不推导任务目标完成。 |
| public schema=3、接受至 6，existence-based ensure，`metadata_store.rs:15-26,216-235` | additive/idempotent 扩展，不升到 7、不碰 Corp 表。 |
| 当前 pin 1.7.0，`scripts/pi-version.json:2` | 旧影响报告中的 1.6.0 快照不是当前 pin；本功能不升级 Pi。 |

## 4. 仍需人拍板的事项

以下仅为建议，不是已确认范围。不得借此改变 §2。主会话交用户/军师确认，英文实施 Plan 再固定对应接口和预期。

| 问题 | 建议 | 影响 |
| --- | --- | --- |
| ~~Q1~~ 已拍板（2026-12-03） | 多窗口共享同一套项目页签；同一 Session 已由其他窗口持有时聚焦该窗口，不重复启动 runtime。重启后恢复 **1 个窗口**。 | 多窗口变更共享同一集合，恢复、聚焦和关闭广播需验证；不推断每个窗口独立集合。 |
| ~~Q2~~ 已拍板（2026-11-29） | 缺键默认 tabs，旧界面始终 landing；新模式只恢复已保存集合，**不导入当前 session**，无需迁移当前 Session。 | 首次运行即空集合。 |
| ~~Q3~~ 已拍板（2026-11-29） | 关闭 active 选右邻，无右邻选左邻；关闭最后一项显示静态空状态。 | 焦点与下一次激活，已实现。 |
| ~~Q4~~ 已拍板（2026-11-29） | **搜索仅标题**（不搜正文/首消息正文），非空词即搜，按 mtime 降序 + Session key 稳定打平，每批 20 条。 | 查询语义，已实现。 |
| ~~Q5~~ 已拍板（2026-12-03） | 已打开、有 runtime 的 Session 可以通过 Pi 自身的 rename 改名，保持经典模式能力；不能因 live 一律禁止 rename。多页签中已打开的 Session 目前没有改名入口；页签右键菜单及其改名、关闭等操作留待后续讨论，不纳入本次需求。 | 验证 Pi rename 路径及名称同步；永久删除仍不得删除 live Session。 |
| ~~Q6~~ 已拍板（2026-11-29，2026-12-02 修订） | 页面组进入时核对已记录 session 文件：~~只有列举成功且明确不存在才自动删除失效 tab~~ → **作废**。2026-12-02 Dr. Lin 裁决：切换与恢复直接读数据库里已保存的 `sessionId`/`sessionFile`，不预检文件是否存在、不列举项目历史（该列举会等整桶扫描，是切换卡顿根因）。session 文件被删除、路径缺失或读取失败时保留 tab、打开时显示明确错误，数据库记录只有用户手动关闭该 tab 才移除。项目移除后再注册：tab 集合不迁移，但重新注册时按 §12.9 认领磁盘上既有的 Pi session 目录，历史本身可直接列出并打开。 | 已实现“不核对、不删记录、手动关闭才删”；重新注册的历史关联由 §12.9 解决（tab 集合仍不迁移）。 |
| Q7 远程多页签的能力边界（Dr. Lin 2026-11-29 已裁决，非实现者自选） | 首版远程页签：**可查看、打开、切换**；**不提供关闭 ×**，也不保留任何可调用的关闭路径；**暂缓**远程 stop runtime、rename、永久删除、数据库持久化；不新增远程权限。远程 tab 集合是本 shell 的本地 UI 状态（按 host 隔离的本地存储），**不是数据库持久化**，浏览器存储清理后恢复位置会丢失。 | 实现必须在 API 层拒绝关闭（不只隐藏按钮），Open 不渲染 rename/delete，重开远程页签不承诺恢复；桌面端完整功能不受影响。 |

不用再问：是否后台继续、是否只恢复活动项新增 spawn、是否删除必须永久、是否空项目不造任务。这些已确认。未知 busy 状态应先重查，无法确认则暂不执行并提供重试，不把全部 idle close 改为确认。

## 5. 最小技术边界

```text
项目侧栏 / tab bar / Open 对话框
               |
       项目 tab 状态与 UI 投影
         /                   \
现有 prepare→commit→adopt     现有 daemon_agent_stop
         |                   → agent.stop → exact stop
         v
现有聊天 container / v2 transport
         |
daemon：MetadataStore 保存 tab/位置；现有历史数据操作
```

- `public/app.js` / `public/landing.js` 只协调启动与 adoption；独立小模块承载 tab UI/集合，不把新逻辑全堆进 app.js。
- `public/sidebar/index.js` 新模式只渲染项目、目录及页签数，所有项目均不渲染 Git 信息，不创建 Session 行、搜索输入或旧侧栏历史预热。File/Git 面板仍跟随当前项目；classic 路径保留。
- `public/workspace/actions.js` 复用新建/切换流程，补无 runtime 的空项目绑定。New、原生菜单、快捷键走同一入口。
- Settings/`public/preferences-client.js` 保存启动模式；沿用 DB 与保存错误提示，不用立即 apply 的 helper 热切换。
- `metadata_store.rs` 保存 tab 与恢复位置；历史 query、rename/permanent delete 在现有 host 数据/控制边界内适配。exact stop 和 restart 不另建一套。
- Open 的行、名称输入与确认适配现有交互规范；只在确有共用逻辑时抽取小 helper，不为复用 sidebar 行创建隐藏假侧栏。
- 草稿、附件、滚动、队列、模型/thinking profile、审批、widgets、files/terminal 继续依赖现有聊天能力；新 tab 不能把目标 Session 与发送器身份拆开。
- 沿用四语言 `public/locales/{en,zh,ja,es}.json`、覆盖层互斥及 pane 隐藏/恢复。tab 与 modal 支持键盘、aria、焦点返回，不只靠颜色表意。

实施预计超过八个文件，但不等于新增八套子系统。具体文件拆分由英文 Plan 列清。

### 5.1 模式固定在一次 app 启动内

建议偏好键 `ui.chatInterface = classic | tabs`。app attach 后读取并固定 launch mode；同次 app 的新窗口/reload 沿用，不各自重读后热切。app 真正重开重新采样；只 restart daemon 不算重启 app。

Settings 不显示“下次启动生效”提示；保存失败保留原值并显示错误。缺键默认 tabs；改变模式下次启动生效。classic 不读写/清空 tabs 集合；切回 tabs 可恢复旧集合。改变模式不 stop runtime 或 daemon。

### 5.2 只持久化功能需要的数据

daemon 的 SQLite 保存：

1. 每 `(scope, workspaceId)` 的有序 `[{sessionId, sessionFileHint?}]`、`activeSessionId` 和 revision。
2. 每 scope 的 last workspace；与相应 active 在短 SQLite 事务提交。交互成功即保存，不只在退出写一次。
3. 为中断提示保存最小 per-Session 运行观测：runtime instance、最后已观测 working/settled/执行中停止及原因。仅记录 host 事实；不存 prompt、正文、工具参数，不建完整事件日志或独立 lifecycle 服务。记录如何接入既有事件处理、写失败如何降级由 Plan 明确并测试。

多窗口共享项目页签集合；active 必须属于集合，key 唯一。host 验证格式/归属，上限明确拒绝，不能静默截断。名称与内容来自 JSONL，不在 tab 表制造第二权威；草稿继续现有 DB namespace。

新建正式身份取得前仅内存 pending；取得 Pi session ID/file 后纳入集合并复用 identity 迁移。历史载入校验 bucket、header ID/cwd 与项目；重复 ID 冲突显式报错，不任取文件。

UI 串行提交该集合变更，revision 拒绝旧快照覆盖，冲突拉新状态。多窗口共享集合，不提前建设通用幂等/补偿平台。DB 事务不跨 spawn、扫描或 wait/reap；结果未知先查询，不盲目重复 New、unlink 或 stop。

## 6. 主要流程

### 6.1 启动与激活

1. 确保现有 daemon，读取 launch mode；classic 保持原 landing。
2. tabs 读取退出时的项目与集合，恢复当前项目并显示 tab。只有当前项目 active 进入既有 prepare→commit→adopt；空集合显示当前项目的静态空状态，不 spawn。没有已添加项目才显示 landing。其他项目的 active 也不因读取而启动。
3. exact runtime 存活则接回；另一 owner 正持有则走已有 focus，不抢占/重复 spawn。无 live 时按 `--session` 启动当前 active。
4. 已存在的后台 runtime 保留。恢复的其他 tab 激活时才 prepare；正常用户从 Open 选择则马上 prepare，不先留一个等待第二次点击的 Dormant tab。
5. 快照/config-readiness 完成才允许发送；恢复不重放 prompt、steering、follow-up 或待发队列。

切 tab/项目先跑现有离开保护，捕获草稿/附件。异步结果核对激活 token、workspace、Session、instance，A→B→C 的 B 迟到结果不能抢 C 前台。仅取消现有契约允许取消的新 provisional runtime，不能误杀复用进程。

切项目沿用 generation commit；无 tab 项目也需合法 Registered 绑定，不靠起占位 Pi 授权。失败保留来源内容；若 host 已 commit，以 host 快照对账，不能只在 DOM 假回滚。后台事件只更新原 Session，审批不得误投新 tab；terminal/Git 保持当前项目作用域。

### 6.2 New / Open

New 复用 force-new prepare，每次独立进程，不给原 runtime 发 `new_session` 替换其他 tab。pending 防重入；创建成功但 tab 保存失败，保留当前会话并提示“Session 已创建，页签位置未保存”，不删 JSONL。fork/clone 身份变化沿用现有身份迁移并更新 tab，不能标签与发送器分离。

Open 捕获项目与请求 token；切项目/授权变化时关闭或废弃旧请求。列表为当前项目历史减已打开集合，包含过滤恢复但未启动的项。重复 Open 同 ID 激活已有 tab，不重复启动。区分无历史、全已打开、无匹配、读取失败、bucket 未登记。

Open 是真正的模态对话框：背景不可点击或获得键盘焦点；打开时焦点进入搜索框，关闭后返回触发按钮。Rename 和 Delete 的子对话框同样阻止操作其后的界面；取消不修改数据。对话框以示例原型为布局参考，远程模式沿用 §6.6 的能力限制。

**已定分页：** 搜索只比对标题（有 name 用 name，否则首条消息首行），每批 20 条，可越过旧 search 的 30 条截断；实现复用单 bucket 全量列举后在客户端过滤分页。

**最小分页建议：** 复用单 bucket 列举/解析，按 Q4 排序过滤后返回稳定 key cursor 与下一页；列表变化时允许显式刷新，以 Session key 去重。非空搜索同样可翻过第 30 条，不能直接包装旧 search 截断结果。先接受每次查询重新扫描单桶的成本，不先建正文索引或短期 query 服务；不宣称分页已减少扫描 IO。若隔离 fixture 实测不满足交互预算，再拿测量数据决定缓存/索引，不先承诺无数据的时延。

load more 不重置已有页/滚动；查询变化废弃迟到结果，加载中防重复请求。排序字段被 rename/外部写入改变时刷新，不承诺并发变化下的跨页快照一致性；测试静态数据下完整覆盖及动态数据下可刷新、不重复展示。

### 6.3 Rename / 物理永久删除

Rename 从 Open 的每条记录进入独立对话框，显示输入和错误；复用 host 名称校验与既有 Pi rename 路径；trim、1–200 Unicode scalar 字符，不把 JS UTF-16 长度当同一标准。成功后更新标题/重查，失败保留输入。live Session 允许通过 Pi 自身 rename；不可因“不在本窗口 tab 集合”就直接修改运行中的 Session 文件。已打开页签的改名入口不在本次范围。

永久删除确认显示 Session、当前项目与“永久删除会话文件，无法撤销；不会删除项目文件”。取消零写入。新模式明确 permanent host 操作，实际 unlink，不创建 `.picot-session-trash`；classic 仍 trash-first。

host 验证 desktop 授权、捕获项目、canonical bucket/path、header ID/cwd、仍未打开且全 daemon 无 live。与现有 prepare/start 准入协调同一 Session 的删除/rename，防止检查后 daemon 又启动；不增加通用 lifecycle 锁系统，不持全局锁等待慢扫描。unlink 前核验文件身份，替换/symlink 越界拒绝。相关锁顺序在 Plan 对照 `ARCHITECTURE.md:382-396` 写清。

只删除该文件，不递归项目/bucket、不级联 parent/child Session。成功后失效搜索和关联缓存；DB/草稿引用清理失败明确“文件已删除，状态清理失败”，不假装回滚文件。外部已删返回 already_missing。断线不确定先刷新/核查，不自动重复破坏操作。

### 6.4 Close tab：复用设置→守护进程单 runtime stop

1. 捕获 tab 与 exact runtime 三元组，保存现有草稿/附件；关闭不是删除历史。
2. 重查 runtime 状态：无 live 直接移除 tab；idle live 不确认；busy 不提供关闭按钮。状态未知时显示不可关闭或重试，不凭空宣称已停。
3. 执行前复核 instance 与 busy 状态；target 换代则刷新，不改用 workspace 候选。已变 busy 则不关闭。
4. 复用 `daemon_agent_stop({workspaceId, sessionId, instanceId})` → admin `agent.stop` → `NativePiManager::stop`，Closing 防重复操作。**不发 workspace 批停或 daemon.stop，不新建 CloseRuntime 服务。** 管理面保留 caller/lease 校验；普通 runtime 命令仍按 owner/workspace/generation 授权。
5. stop 成功才保存移除 tab/新 active。关闭后台项不改 active；关闭 active 后按 Q3 选择下一项，无项空状态。失败保留 tab 并 refresh；stop 已成功但 DB 失败，只重试保存，不重新起进程。

现有 stop 的确认是 UI 层，不是 daemon 原子“仅非 busy 可停”条件。最后一次状态检查与 stop 之间仍可能进入 busy；首版复用现有 Settings 语义，不宣称消除该窗口。测试复核可见变化、换 instance 不误杀。若军师要求对该并发窗口也提供原子保证，应明确评审一个 exact-stop 的窄条件参数，不能借此引入通用 lifecycle 系统或默认给所有关闭加确认。

### 6.5 Daemon restart 与退出

tab close 后 daemon 常驻；app 退出是否保留 daemon 沿用现有 keepRunningAfterQuit。daemon 活着时重开优先 exact reattach；daemon 已停则仅恢复当前 active 新 spawn。设置中的 daemon restart 仍先确认影响的全部 runtime，再走 app replacement；tabs 只使旧 live 投影失效、重拉状态和按需 adopt，不自行并行重建全部 runtime。

### 6.6 远程多页签（Dr. Lin 2026-11-29 裁决的能力边界）

远程连接使用多页签界面，但动作集合受已确认边界限制，不为该功能扩大管理面，也不以“隐藏入口”冒充能力：

| 动作 | 远程首版 |
| --- | --- |
| 侧栏项目（不显示 Git 信息）、tab 栏、空状态 | 可用（导航面 + data 面）；File/Git 面板仍跟随当前项目。 |
| 查看历史列表、搜索、load more、打开、切换 | 可用（`workspace_sessions` 等只读面）。 |
| 运行状态图标 | 依据 `runtime_instances` 与 data 面 `agent_start/agent_end`；读不到时显示 unknown，不显示“未运行”。 |
| 关闭 tab（含 ×） | **不提供**：bar 不渲染 ×，`sessionTabController.close()` 对无 exact-stop 能力的连接直接拒绝并提示，UI 与 API 双层一致。 |
| rename / 永久删除 | **不渲染、不可调用**（均为管理面 op）。 |
| tab 集合持久化 | 本地 UI 状态，按 host 隔离的本地存储；**不是 DB 持久化**，不承诺跨设备/清理后恢复。 |
| 停止远程 runtime | 暂缓，需另行评审授权面。 |

后续若恢复远程关闭/破坏性操作，必须先有获批的授权契约（device scope、单 exact runtime、审计），不得复用本机 Tauri admin 通道。

## 7. 中断证据与极端故障降级

| 可证事实/故障 | 行为 |
| --- | --- |
| exact live 且 Working | “任务仍在运行，已重新连接。”不重发、不称为中断。 |
| host 观测 Working 时明确 stop/crash，未观测 settle | 提示上次执行中停止、不会自动续跑；请检查历史/文件再手动发送，不声称副作用已回滚。 |
| 只有旧 working 记录、daemon 异常退出、记录写入失败 | “上次运行结果无法确认，可能已中断；不会自动续跑。”不伪造确定中断。 |
| 观测 settled 或无历史证据 | 不贴确定中断标签；无证据时说明“已加载历史，未自动恢复任务执行”。settled 不是用户目标已完成。 |
| 仅 WS 断开 | “连接已断开，任务状态待确认。”不认定停止、不立刻另起同 Session。 |
| DB busy/断连/写失败 | 标注未保存、保留内容，恢复连接后重读对账；不清集合、不重复 New。 |
| stop 成功、DB 未保存或 app 此时崩溃 | 可留下已停止但仍显示的 tab；重开依实际 runtime 恢复/按需启动，不承诺关闭与 SQLite 跨进程原子。 |
| unlink 成功、DB 未清理或 app 此时崩溃 | 显示 unavailable/already_missing 并修复引用，不重建空 JSONL、不重复删其他文件。 |
| 文件损坏/重复 ID/header 不符、路径被替换 | tab 显示不可用，禁止写错文件；保留原数据供用户检查。 |
| 目录离线、bucket unknown、registry prune | 保留 tab 恢复记录并说明不可达；未知不是 0，不按一次 I/O 失败清历史，不重建目录。重新注册的历史关联已由 §12.9 的 add 时检测解决；tab 集合本身仍不迁移。 |
| DB 损坏或未知格式 | 沿用现有 quarantine/报错，不加删库重建兜底；未知格式拒绝覆盖，不触碰 Session/项目。 |

SIGKILL、断电、磁盘故障下不能保证最后一帧运行观测已落库；保留 unknown 是合理降级，不新建同步事件日志来追求不可证的“准确续跑”。新一轮 runtime 不能被旧 instance 的 settled 记录覆盖；当前 live 快照优先，记录异常应显示未知，而非沿用旧“已完成”。

当前 Pi pin 1.7.0；Picot 用 RPC，加载 `--session` 只恢复历史。OSC 7577 是 interactive TUI 的终端重开报告，不恢复 RPC 模型请求或工具。依据：`docs/superpowers/specs/process-evidence/2026-11-29-pi-1.7.0-impact.md:26,44`；不注入 OSC token，不新增自动续跑开关。

## 8. 风险边界与取舍

没有事故样本或概率测量，本稿不写“百万分之一”“几乎不会”等概率。风险按影响和现有边界处理，不按想象发生率扩建系统。

- **真实数据风险：** 新永久删除不可撤销，旧 trash-first 不能冒充；删除/prepare 并发、路径身份及全 daemon live 保护必须补测试，不能以简化为由略过。
- **外部进程边界：** daemon 可协调自己管理的 runtime，不能完整识别任意外部 Pi/同用户程序的并发修改。删除确认提示勿同时在外部 Pi 编辑；文件正在变化则拒绝。不能承诺 OS 级跨进程隔离或安全擦除、备份清除。
- **已有 stop 窗口：** UI 确认与 stop 非原子，见 §6.4。exact instance 避免误杀替代进程，不等于确保 busy 状态不变。交军师复审，不捏造已验证结论。
- **持久化与进程不是一个事务：** 接受“进程已停但 tab 仍在”“文件已删但引用仍在”的可诊断残留，不自动复原副作用。保留数据优先于漂亮但虚假的成功 UI。
- **性能边界：** 首版单桶重扫有成本，搜索仍可能解析大量正文；分页只限制返回量。不新增全局扫描、不无界缓存，不凭空承诺延迟。若真实需求数据使其不可用，再据基准调整。
- **兼容边界：** 两种模式共用 runtime 与 JSONL；新模式改入口与新增数据，不重写旧模式删除、草稿、授权或退出行为。

WebView 参数、cursor、scope、路径和确认结果不可信，host 逐请求授权。路径用 canonicalize/组件级 containment；标题摘要安全渲染，不记正文/凭据日志。管理面不暴露给 relay/remote device。跨 host 的同 ID 不合并；远程新模式扩展不在本稿首版范围，不删除现有远程入口。

## 9. 迁移、回退与原型一致性

- MetadataStore 用 additive/existence-based ensure，事务幂等，保持 public schema stamp 与 Corp 4–6 表；不重建用户库、不裸拷在线 WAL 数据库。
- 老库无 tabs 记录按 Q2 首次规则处理，不扫描全部历史播种，不迁移旧 trash，不恢复旧 sidebar cookie 为权威。
- 重置偏好不应因新增表暗中删 Session；是否清 tab 元数据需沿用/明确现有重置范围。
- 切 classic 并重开 app 可退回旧交互；tabs 数据留存，JSONL 不改格式。旧二进制回读 additive 表仍需实测，不能只凭 user_version 未升宣称可降级。
- 永久删除无 undo、无保证备份；回退界面不能找回已 unlink 文件。

原型用于核对 Settings、项目侧栏、tab、静态空状态和模态 Open/Rename/Delete 的布局与交互。原型使用内存示例数据，每页 4 条仅为演示；实际搜索仅匹配标题，每页数量见 §6.2。执行中的 tab 不显示关闭按钮；切换 tab 不改变其他 tab 的状态灯。恢复项懒启动，用户主动 Open 即启动或接回。旧 sidebar 的编辑和删除必须适配到新对话框。

## 10. 实施验收：保留前次评审残留项

以下均为**未来实施要求，未执行、未通过**。不以本次文档修订关闭军师的源码/运行验收项；Q1–Q6 对应预期待确认。保留 A 编号供复审定位。

| 编号 | 可检查结果 | 验证层 |
| --- | --- | --- |
| A1 | 模式保存成功/失败，当前不热切；app 重开生效，reload/新窗口/daemon restart 不自行变模式 | preference/controller + 真 app |
| A2 | classic Session list、搜索、rename、trash-first delete、New 原生入口不回归 | 现有前端/host 回归 |
| A3 | tabs 左侧栏无 Session 行/搜索；所有项目均不显示 Git 信息或 Git 行（包括当前项目，以及 Git 有数据、无数据或读取失败时）；项目显示目录和包含未启动恢复项的打开页签数，当前项目背景高亮；点击不切换文件夹图标 | DOM/调用计数 |
| A4 | A→B→A 项目独立集合/active；已起 runtime PID/instance 不变 | controller + 真 Pi |
| A5 | 同项目 X→Y 不 stop X；后台事件/审批不落 Y；草稿、附件、队列、滚动正确隔离，迟到激活不抢前台 | adoption 集成/手工 |
| A6 | Open 排除包括 Dormant 的已打开项；用户选择即启动/接回；并发同 ID 不重复 tab/runtime；其他 owner 聚焦不抢占 | host/controller/多窗口 |
| A7 | 超过 30 个搜索匹配可 load more；静态集完整且去重；动态变化可刷新；短词按 Q4，旧 query/project 响应不污染 | query/controller |
| A8 | Open 及 Rename/Delete 子对话框均为模态，背景不能操作；rename 不依赖 sidebar DOM；1/200/201 Unicode scalar、空白、tip/live 竞争；JSONL 链正确 | DOM/FS + 真 Pi |
| A9 | 删除确认取消零写；永久操作使原 JSONL 消失且无新 trash，保留项目/父子 Session；旧模式仍 trash-first | 临时 FS 集成 |
| A10 | 删除拒绝越界/兄弟前缀/symlink/跨项目 header/替换身份/全 owner live/prepare 竞争/陈旧授权；失败明确，不伪造成功 | 安全/race barrier |
| A11 | idle close 无确认、busy 不显示关闭按钮；只停对应 instance，daemon 与其他 runtime PID 不变 | controller + 真 Pi |
| A12 | Dormant/后台/最后 tab 关闭，active 按 Q3；空状态无 spawn；stop 未确认保留 tab | controller/手工 |
| A13 | close 与 rebind/crash/new instance 竞争不误杀；stop 成功 DB 失败只重试元数据；记录 §6.4 UI→stop 剩余窗口，不伪称原子保证 | admin/stop race + controller |
| A14 | daemon 已退出后重开：恢复退出项目、tab 顺序、active；只新起当前 active；其他恢复项激活才起 | 隔离根真 app/Pi |
| A15 | 切项目才起其 active，已起后台不变；注册/选择无 tab 项目为空，不偷偷起主 Session；无 bucket 正确提示 | 真 app/Pi |
| A16 | keepRunningAfterQuit / app SIGKILL 后重开 exact reattach；既有后台 PID 保留，不重复 spawn；restart 仍沿现有确认流程 | 真 app/daemon |
| A17 | 区分 settle、Working stop/crash、旧记录/写失败、daemon kill、纯断线、无记录；按证据提示；全部恢复路径 prompt/steer/follow-up 发送数为 0 | 真帧 fixture/故障注入/手工 |
| A18 | 空库、public v3、Corp v4–6、迁移失败重开、未知格式、旧二进制回读；用户文件无变化 | metadata/隔离快照 |
| A19 | 缺失/损坏文件、离线目录、bucket unknown、DB busy、spawn 失败、stop/unlink 后断线有可见降级；不清用户内容、不自动换错任务 | 故障注入 |
| A20 | 多窗口 scope/恢复/close 权限与 Q1 一致；remote/host 身份不串；管理 stop 不被普通 runtime command 替代 | owner/admin/host 隔离 |
| A21 | tab 键盘与焦点、modal Esc/焦点返回、窄窗 overflow、pane 覆盖、四语言 | DOM + 真 WebView |
| A22 | 用基准规模与 10 倍 fixture 实测单桶扫描/正文搜索耗时及内存；不持 DB/全局 admission 锁慢扫描；记录可接受预算后复审，不预报未测性能 | 临时 fixture/基准 |
| A23 | 无页签项目的静态页面提供 Open/New 两个按钮；切换页签不改变其他 Session 的执行/未读状态灯 | DOM + 真 WebView |
| A24 | 项目行显示真实目录；切换项目后左侧栏所有项目仍无 Git 信息或 Git 行，File/Git 面板跟随新的当前项目，Git 面板无数据或失败不显示干净；项目行计数为该项目未关闭页签数（含恢复未启动项）；点击项目不改文件夹图标开合 | DOM/调用计数 |

### 10.1 可复用测试与命令

- `public/app-cross-workspace-inplace.test.js`：prepare/adoption 与跨项目保活。
- `public/session-rename-delete-gating.test.js`、`public/session-sidebar-rename.test.js`：旧门禁与 sidebar DOM 依赖回归。
- `src-tauri/crates/picot-host/tests/admin_ws.rs:1705-1807`：unknown triple 不动进程、exact agent.stop 基础。
- `src-tauri/crates/picot-host/tests/window_detach_reattach_real_pi.rs:423-440`：同 PID/instance 接回。
- `host_data.rs` 的 `delete_session_batch_trashes_protects_running_and_rejects_outside_paths`、`append_session_info_name_*`：旧删除与 rename 格式。
- `native_pi_manager.rs` 的 `stop_first_closing_but_registered_rejects_admission_and_rebind`、`metadata_store.rs` 的 Corp 兼容测试：复用停机顺序/迁移边界。

实施先写新增行为红测，再改代码跑绿；以下是将来命令，不是本次已运行结果：

```sh
bun run test:focused public/app-cross-workspace-inplace.test.js public/session-rename-delete-gating.test.js public/session-sidebar-rename.test.js
bun run check
bun run test
bun run check:rust
```

测试使用临时 workspace/session/data/config roots，不读写真实用户 `.pi`/SQLite、不启动用户任务。Vitest 仅经 sandbox 安全入口；sandbox 不可用则停止。wire fixture 来自真实帧，不据拟实现自造。单测不能替代 A11/A14–A17/A21 真进程与 GUI 验收。

## 11. 本次修订核验与交付限制

本次按 think 做范围/取舍核对，按 writing-plans 检查职责、影响面和验收闭环；只修订中文 Spec，不生成英文 Plan。重读现有 Spec、项目规范、架构授权/工程教训，以及 Settings stop、app 管理转发、daemon admin stop 与 sidebar rename/confirm 实现；§3 其他引用沿用前稿源码证据，不声称本轮全部重新逐行验证。

本轮重点删除：通用 tab/runtime 生命周期系统倾向、另造后台 close 权限入口、Open 后仍等二次激活的错误语义、已确认需求被重复列为产品闸门、未经测量的风险概率/性能结论。保留：必要 DB 恢复、永久删除与 sidebar 适配差距、并发准入、真实故障降级和未执行验收。

未运行 app、Pi、daemon、产品测试或迁移。未改产品代码、原型、架构文件；未提交。文档静态一致性与 `git diff --check` 结果由本次交付记录给出；功能是否正确仍待实施证据。主会话交军师复审，处理 §4 产品问题与 §6.4 剩余 stop 窗口后，再形成获批设计与英文实施 Plan。

## 12. 实施记录（2026-11-29）

本节保留各轮当时的实现与验证记录。与 §2、§2.1 的 2026-12-03 修订冲突时，以 §2 和 §2.1 为准；特别是零页签重启与关闭项目后的落点，旧测试通过不代表新契约已实现。

本轮在工作区内实施首版，未提交、未推送、未启动真 app/Pi 验收。已落地：

| 部分 | 位置 | 证据 |
| --- | --- | --- |
| 启动模式采样（同次应用启动保持一致，缺键 tabs；桌面读 DB 偏好，远程读本机存储） | `public/app/chat-interface-mode.js` | 针对性测试 |
| Settings 模式选择（只写偏好，失败回退并提示；远程写本机存储） | `public/settings/chat-interface-mode-select.js` + `index.html` | 6 测试 |
| 项目 tab 集合持久化（revision、冲突读回、preferences/localStorage 两后端） | `public/tabs/session-tab-store.js` | 12 测试 |
| open/activate/close 规则（右邻→左邻→空状态）+ `trustedSessionList`（列举可信才判"不存在"） | `public/tabs/session-tabs.js` | 16 测试 |
| tab bar（名称 + 运行状态图标；working 无关闭控件；空状态 Open/New） | `public/tabs/session-tab-bar.js` | 11 测试 |
| Open 对话框（排除已打开、仅标题搜索、每批 20 越 30 条、rename、确认后永久删除、五种空/错状态、远程只读） | `public/tabs/open-session-dialog.js` | 14 测试 |
| 远程承载：`preference.*`/rename/delete 属管理面永拒 → 模式与 tab 集合用本机存储；`workspace.list`/`runtime_instances` 属导航面（可读），故远程能显示项目、tab 与真实运行状态 | `public/app.js`、`session-tab-store.js` | 见上（store 12 测试含 localStorage 后端） |
| 运行状态：tab 图标取 `runtime_instances` 的 streaming，并叠加 data 面 `agent_start/agent_end` 驱动的 `sidebar.isStreaming`；`agent_start/agent_end/agent_settled`、`runtime_stopped/crashed`、`runtime_started` 都触发重绘。关闭时**重新判定**状态，所以即使圆点暂时滞后，执行中 tab 仍会走确认而不是被误关 | `public/app.js`、`public/tabs/session-tab-bar.js` | bar 11 测试 |
| 协调层（进入核对、仅启动 active、exact stop、busy 确认、未知拒绝、远程降级、revision 冲突、项目切换） | `public/tabs/session-tab-controller.js` | 21 测试 |
| 宿主永久删除 op（全 daemon live 保护、canonical/containment/symlink/非 .jsonl 拒绝、不建 trash） | `host_control_dispatch.rs` `session_delete_permanent`、`host_data.rs` `delete_session_permanent` | Rust 单测 `delete_session_permanent_unlinks_without_trash_and_protects_identity` |
| tabs 模式侧栏（无 Session 行、无历史预热、无搜索框；classic 不回归） | `public/sidebar/index.js`（`tabsMode` 守卫）、`public/style.css`、`public/app.js` | `sidebar-tabs-mode.test.js` 5 测试 |
| 重启恢复：current project 的集合与 active 启动，其余只显示；路由尚未进入项目时回落到退出时记录的项目，但只显示不 spawn（保持冷启动零派生不变量） | `public/app.js`、`session-tab-controller.js` | controller 21 测试 + store 12 测试 |

与本文的偏差（按最小变更取舍）：

1. tab 集合存在既有 `preferences` 表（`ui.sessionTabs.project.<workspaceId>`、`ui.sessionTabs.lastWorkspace`），未新增表；revision 存于文档内。原因：additive、无迁移风险，且 `pref_get/set` 已是既有授权面。§5.2 的“新表”被此取代。
2. §5.2 第 3 条（per-Session 运行观测记录）与 §7 的中断提示本轮未实现；状态无法确认时按 unknown 保守处理（保持 tab、不宣称已停）。P9 的“明确提示上次中断”仍是缺口。
   - 已知残留：圆点在“后台 runtime 由其他窗口改变”时可能滞后到下一次 tab 交互；关闭路径重新判定，安全语义不受影响。
3. 当时多窗口 scope（Q1）、其他 owner live 时 rename（Q5）尚待定；两项已由 §4 的 2026-12-03 决定取代。远程能力边界按 Q7 的 Dr. Lin 裁决实现（不提供关闭/rename/删除/DB 持久化，不新增权限），这属于已确认的暂缓项，不计为已完成能力。
4. 未做：A5/A11/A14–A17/A21 的真 app/Pi/GUI 验收；`bun run check:rust` 需先 `bun run build:daemon:sidecar` 生成 gitignored 预构建产物。
5. 启动装配（`initSessionTabs`）只有 classic 路径被 app 级测试覆盖；tabs 挂载/恢复的端到端行为依赖真 app 验收（A14/A21）。

本轮已运行：`bun run test:focused public/app/chat-interface-mode.test.js public/settings/chat-interface-mode-select.test.js public/tabs/ public/sidebar-tabs-mode.test.js` → 8 文件 / 96 测试通过；`bun run test` → 250 文件 / 3293 测试全绿；`bun run check` → 0 error（1 条 `style.css:2795` 既有 warning）；`bun run check:rust` → 通过（先跑过 `bun run build:daemon:sidecar`）；`cargo test -p picot-host --lib delete_session` → 2 passed。

### 12.1 评审 F1–F19 处置（2026-11-29 第二轮）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| F1 新会话可被永久删除 | 已修 | host：保护改用 `with_live_session_files` 的**已验证文件**；前端：Open 同时按 file path 排除，`rebindSession` + 列举迁移把 provisional runtime id 换成持久 header id |
| F2 删除未与 prepare/start 协调 | 部分修（残留已记录） | 存活快照与 unlink 共用 runtime `admission`；任一 live runtime 文件不可证 ⇒ 整批拒绝（`indeterminate`）。残留：`spawn` 不取 admission，新 spawn 仍可能落在窗口内 |
| F3 busy 可关闭 / 状态未知 | 已修 | busy 直接拒绝（不再“确认后关闭”）；读列表失败 ⇒ `unknown` ⇒ 拒绝；事件驱动重绘 |
| F4 远程关闭不停止 | 按 Dr. Lin 暂缓 | 远程不渲染 ×，且 `close()` API 层拒绝；见 §4 Q7 |
| F5 远程 rename/删除 | 按 Dr. Lin 暂缓 | 远程不渲染入口；见 §6.6 |
| F6 冷启动不进 tabs 恢复链 | **未解决** | landing owner 是 Temporary，`preference.*`/`workspace.list` 均被拒，读不到 launch mode；需获批的 landing 读面或由 app 进程注入模式 |
| F7 关闭 active 不切聊天 | 已修 | 关闭后 activate 邻项；无邻项走 `onEmptyActive`，真空状态 + 禁用发送 |
| F8 项目切换/Open 项目串台 | 已修 | Open 每次取 controller 当前 project；侧栏项目进入钩子恢复该项目集合（不 spawn） |
| F9 列表缺席 ≠ 文件不存在 | 已修 | 新 `session_files_status`：仅 NotFound 判 `absent`，其余 `unknown` 保留并标不可用；有证明面时列表不得决定删除 |
| F10 revision 非原子 | 已修 | `MetadataStore::pref_update` 原子读改写 + `session_tabs_put` CAS；读失败阻断写入 |
| F11 远程持久化未落 DB | 按 Dr. Lin 暂缓 | 本地存储按 host 隔离，明确标注不是 DB 持久化 |
| F12 mobile 走旧单进程流程 | 部分修 | tabs 一律走统一多 runtime 路径；仅无 tabs UI 时保留旧回退，无 app 级测试 |
| F13 激活失败被吞 | 已修 | `activationReached` 校验 routing target，未 adoptive 即报错；不可用 tab 点击即重试 |
| F14 Open 迟到响应串台 | 已修 | dialog generation + workspace 捕获，迟到结果丢弃 |
| F15 跨重启中断提示 | **未解决** | 需持久运行观测与 unknown 降级；本轮未实现 |
| F16 拒删显示成功 | 已修 | `deleteOutcome` 严格读 `deleted/running/errors/indeterminate`，失败保留行 |
| F17 焦点/滚动丢失 | 已修 | chrome 常驻 + 行按 key 复用；输入与列表节点不再重建 |
| F18 侧栏缓存/pinned | 已修 | 模式切换清 row cache；pinned 项目组不再被提前 return 吞掉 |
| F19 模式仅单 document 缓存 | 已修 | applied-mode session cookie 把采样固定在一次 app 启动内 |

本轮验证：`bun run test`（在最后一批装配改动前）250 文件 / 3319 测试通过；最终装配后 `bun run test:focused public/app-startup.test.js public/tabs/ public/sidebar-tabs-mode.test.js public/app/chat-interface-mode.test.js public/settings/chat-interface-mode-select.test.js` → 9 文件 / 146 测试通过；`bun run check` → 0 error（2 条既有 warning）；`bun run check:rust` → clippy(-D warnings)+fmt 通过；Rust 定向测试 delete_session(3)、session_file_states(1)、pref_update(1)、live_session_files_guard(1) 全绿。

### 12.2 用户可见多页签 UI 修复（2026-11-29 第三轮）

Dr. Lin 逐项委派，只改用户可见 UI，不动 daemon 安全架构。每项先写失败测试再实现，逐项跑绿。

| 项 | 结果 | 位置 | 证据 |
| --- | --- | --- | --- |
| 1 聊天区静态空状态 + 零页签冷启动仍 landing | 已实现 | 新 `public/tabs/chat-empty-state.js`、`index.html#tabs-empty-state`、`app.js`（`tabs-empty-project` 隐藏消息区与输入区）、`style.css` | `public/tabs/chat-empty-state.test.js` 5 测试；`landing.test.js` 断言“所有项目零页签时仍是 landing” |
| 2 Open 及 Rename/Delete 真模态 | 已实现 | `public/tabs/open-session-dialog.js` 改为三个原生 `<dialog>`；`public/settings/skills-modal.js` 增加 `nest` 分层（父模态保持 inert） | `open-session-dialog.test.js` 30 测试（背景含侧栏 inert、Esc 关闭并回焦触发按钮、Tab 循环、背板点击、Rename/Delete 各自模态、取消零写入、远程不渲染入口）；`skills-modal.test.js` 7 测试 |
| 3 页签状态灯按 Session 独立 | 已实现 | `session-tabs.js#tabStatuses`、`session-tab-bar.js`（`statusBySessionId`）、`style.css`（streaming 绿 / unread 蓝 / idle 无灯；× 覆盖状态图标，仅非执行中渲染） | `session-tabs.test.js` 4 测试 + `session-tab-bar.test.js`（切换活动页签不改其他灯、working 无 ×、unread 可关） |
| 4 项目行目录/Git、当前高亮、计数、静态文件夹图标 | 已实现 | `sidebar-workspace-group.js`（`entryOnly/current/metaPath/gitLabel`）、`sidebar/index.js`（`setTabsProjectMeta`、签名含计数/高亮/Git）、`app.js`（计数来自 tab 集合枚举，Git 来自真实 `gitPanel.snapshot`） | `sidebar-tabs-mode.test.js` 4 新增测试（目录、计数含恢复项、当前高亮+Git、点击不翻转图标） |

**已裁决偏差（Dr. Lin 2026-11-29）**：侧栏每个项目显示真实目录；Git 状态只显示当前项目，其他项目不渲染 Git 行，不新增按项目的 git 读取面（`workspace.list` 不携带分支，`git_status` 仅覆盖当前 workspace）。原型同步为同一行为。

本轮验证：`bun run test:focused public/tabs/ public/landing.test.js public/sidebar-tabs-mode.test.js public/settings/skills-modal.test.js public/app-startup.test.js` → 11 文件 / 205 测试通过；`bun run test` → 253 文件 / 3390 测试通过；`bun run check` → 0 error（1 条既有 `subagents-field` warning）；未改 Rust，未跑 `bun run check:rust`；未启动真 app/Pi/WebView，原生 `showModal` 顶层级、`inert` 背景的实际指针/键盘行为仍需 GUI 验收（A8/A21）。

### 12.3 Dr. Lin 实测四项修复（2026-11-29 第四轮）

只改用户可见行为与关闭判定的根因，不动已确认设计。每项先写失败测试再改代码。

| 项 | 根因 | 修复 | 证据 |
| --- | --- | --- | --- |
| 1 打开页签后静态空状态与历史同时显示（上半空状态、下半消息） | `.chat-empty-state` 声明了 `display: flex`，作者样式压过 UA 的 `[hidden] { display: none }`，`setVisible(false)` 设的 `hidden` 属性从未生效 | `style.css` 补 `.chat-empty-state[hidden] { display: none; }`（与 `.settings-row[hidden]` 等既有三处同型） | `chat-empty-state.test.js` 新增 CSS 契约测试（jsdom 不算样式，断真实 `style.css`）；`app-session-tabs-desktop.test.js`「空状态让位给打开的会话」「关闭最后一个页签回到空状态」 |
| 2 关闭页签无效且 runtime 未关闭 | daemon 的非忙条件 `require_idle_locked` 只接受 `RuntimeState::Idle`；spawn 后尚未跑过 turn 的 runtime 是 `Ready`，于是「打开但没发过消息」的 tab 关闭被 daemon 拒绝（`runtime is not idle`），tab 保留、进程常驻 | `require_idle_locked` 把 `Ready` 与 `Idle` 一同视为非忙；`Working`、已接受未开始的 turn、未知/非 live 仍拒绝（§6.4 语义不变） | Rust 红测 `a_spawned_runtime_without_any_turn_is_closable_by_the_non_busy_path`（修前 `Err("runtime is not idle; refusing to stop it")`，修后过）；既有 `a_working_runtime_rejects_the_non_busy_stop…`、`an_accepted_prompt_blocks…`、`an_idle_runtime_is_closable…` 仍绿 |
| 3 切换页签时 session name 有时变成「未命名」 | 标题只存在内存 Map；`noteTitle(id, "")` 与列举回填都会用空标题覆盖已知名称（侧栏缓存里 live 行的空标题即触发），`enterWorkspace` 每次进入都清空标题 | `noteTitle` 忽略空值；列举回填只在非空时写入；同项目重入保留已解析标题 | `session-tab-controller.test.js` 两个新用例；`app-session-tabs-desktop.test.js`「activating a tab keeps that tab's session name」（A→B→A） |
| 4 Open 对话框的 rename/delete 应像原型那样是两个按钮 | 行内是两个无边框纯文字按钮、无逐行可访问名，读起来像一段文字/一个控件；原型是铅笔 + 垃圾桶两个 `.icon-button`（`aria-label` 带会话名） | 改为 `createIcon` 的两个图标按钮（`pencil` / `trash-2`），逐行 `aria-label`/`title` 取 `tabs.renameActionFor` / `tabs.deleteActionFor`（四语言新增两键），rename 后随标题刷新；CSS 改为 30px 图标按钮并带 hover 边框 | `open-session-dialog.test.js` 新增「两个独立按钮 + 逐行名称 + 图标」与「rename 后两个标签同步刷新」，两项在旧实现上红、新实现绿 |

本轮验证：`bun run test:focused public/tabs/ public/app-session-tabs-desktop.test.js public/app-mobile-tabs.test.js public/sidebar-tabs-mode.test.js public/app-startup.test.js public/landing.test.js public/settings/skills-modal.test.js public/app-cross-workspace-inplace.test.js public/session-rename-delete-gating.test.js public/session-sidebar-rename.test.js` → 16 文件 / 254 测试通过；`bun run test` → 254 文件 / 3401 测试通过；`bun run check` → 0 error（1 条既有 `subagents-field` warning），design check 通过；`bun run check:rust` → clippy(-D warnings)+fmt 通过。未启动真 app/Pi/WebView：关闭一个「打开但未发过消息」的 tab 的整链（`daemon_agent_stop` → `agent.stop` → `stop_if_idle` → 进程退出）仍需 GUI 验收。左栏点击项目进入页面的问题已由 Dr. Lin 确认消失，本轮不另行改动。

### 12.4 Dr. Lin 2026-11-30 五项（第五轮）

用户可见项，均在既有结构内实现，未改已确认的接口与数据模型。

| 项 | 结果 | 位置 | 证据 |
| --- | --- | --- | --- |
| 真实 runtime 关闭 | 非忙条件同时接受 `Ready`（spawn 后未跑过 turn）与 `Idle`；`Working`、已接受未开始的 turn、未知/非 live 仍拒绝 | `native_pi_manager.rs` `require_idle_locked` | Rust `a_spawned_runtime_without_any_turn_is_closable_by_the_non_busy_path` 与既有拒绝用例 |
| 项目页签计数 | 项目行计数取该项目未关闭页签集合（含恢复未启动项），当前项目高亮、目录与 Git 行保持原判据 | `sidebar/index.js`（`setTabsProjectMeta`）、`app.js`（`projectTabCounts`） | `sidebar-tabs-mode.test.js` 4 项 |
| 无页签 landing 风格页面 | 聊天区静态页复用 landing 的 logo/口号/wordmark 结构，给 Open 与 New 两个入口；零页签冷启动仍是 landing | `tabs/chat-empty-state.js`、`app.js`、`style.css` | `chat-empty-state.test.js` 6 项、`landing.test.js` |
| Open session 上次更新时间 | 行内显示该会话自己记录的时间（`mtime`/`timestamp`），缺失即不渲染，不从别的字段推断 | `tabs/open-session-dialog.js` `formatTime` | `open-session-dialog.test.js` 时间列用例 |
| 页签状态灯新配色 | 运行中蓝、已结束未读绿、最终失败红、等待用户黄（**配色已于 §12.5 修订为 running 绿 / 完成未读 蓝，颜色映射以 §12.5 为准**）；idle/启动中/未知不点灯；选中只改底色不点灯，激活即清除该会话的未读与待查看标记；`agent_end` 带 `willRetry` 不写“已结束”，settle 才写；`aborted` 不算失败 | `tabs/session-tabs.js` `tabStatuses`、`tabs/session-tab-bar.js`、`sidebar/index.js`（`attentionFor`/`setAttention`/`clearAttention`/`markRead`）、`sidebar/build-session-item.js`、`app.js`（`noteRunSettled`、`runErroredFiles`）、`style.css` | `session-tabs.test.js`、`session-tab-bar.test.js`、`streaming-unread-dots.test.js`、`app-session-tabs-desktop.test.js`（真实 socket 事件流：重试间隙不误报、失败红/用户中断不红、后台请求黄直到打开、关闭空闲页签精确停 runtime） |

本轮验证：`bun run test:focused public/tabs public/app-session-tabs-desktop.test.js public/sidebar-tabs-mode.test.js public/app-mobile-tabs.test.js public/sidebar/streaming-unread-dots.test.js public/landing.test.js` → 12 文件 / 217 测试通过；`bun run test` → 254 文件 / 3417 测试通过；`bun run check` → 0 error 0 warning（删除 `style.css` 原有无效 `biome-ignore` 注释后），design check 通过；`bun run check:rust` → `cargo check` 与 `cargo clippy -D warnings` 通过，`relay_control_transport` 串行门 15 项通过，`cargo test --workspace` 第二次全绿（第一次 `relay_e2e::remote_terminal_runs_real_pty_in_the_device_workspace` 在并行扫描下抛 `socket closed before text frame`，单独跑两次均通过），`cargo fmt --check` 通过。`relay_client_degradation::a_fifth_client_times_out_inside_the_permit_wait_and_the_next_one_connects` 在 3 次重跑中 2 次失败，且在未改动的 `HEAD` 工作树上同样失败（临时 worktree 验证），判定为既有环境相关不稳定测试，与本轮改动无关。未启动真 app/Pi/WebView：A11/A14–A17/A21 的 GUI 验收与 `daemon_agent_stop` 全链仍需手工确认。

### 12.5 Dr. Lin 2026-11-30 第六轮（七项 UI/Git/冲突修复 + 关闭项目）

tabs 模式的用户可见项与一个新 host 操作。经典模式的「移除列表」「停止运行」「删除所有主会话」语义全部保留。

| 项 | 根因 / 决定 | 修复位置 | 证据 |
| --- | --- | --- | --- |
| tabs 工具栏右对齐 | tabs 模式隐藏了搜索框，`.sidebar-actions` 原先紧跟其后、左对齐浮在中间 | `style.css`（`body.chat-interface-tabs .sidebar-actions { margin-left: auto }`） | `sidebar-tabs-mode.test.js`「工具栏贴右边」「工具栏仍是经典同一元素」 |
| 零打开页签显示关闭文件夹 | tabs 行不折叠，但文件夹图标原先恒为打开态 | `sidebar-workspace-group.js`：`collapsed` 只由该项目未关闭页签数决定（`sessionCount === 0`），点击仍是「进入项目」而非折叠 | `sidebar-tabs-mode.test.js`「点击项目进入不翻转文件夹」「图标跟随页签数」 |
| 项目「+」提示新建会话 | tabs 模式的「+」创建一个页签，文案却仍是「新建聊天」 | `sidebar/index.js`：`newChatTitleKey` = `sidebar.newSessionIn`（tabs）/ `sidebar.newChat`（经典）；四语言新增 `sidebar.newSessionIn` | `sidebar-tabs-mode.test.js`「tabs 用 New session」「经典保留 New chat」 |
| 项目菜单：关闭项目，去掉批量删主会话 | tabs 模式的「删除所有主会话」会在页签仍打开时删历史 | `sidebar/index.js` `showWorkspaceContextMenu`：tabs 模式给 `sidebar.closeProject`（`x` 图标）+ 既有「从列表移除」，不再给批量删除；经典模式不变 | `sidebar-tabs-mode.test.js` 菜单两项用例（tabs 有 Close project / 无 Delete all main sessions，反之亦然） |
| 项目 tooltip = 名称 + 完整路径 | tabs 行只显示名称与缩短路径，悬停也只有路径 | `sidebar-workspace-group.js`：tabs 行 `title = 名称 + 换行 + 完整路径`，经典行保持纯路径 | `sidebar-tabs-mode.test.js`「悬停显示名称与完整目录」+ 经典对照 |
| 状态灯：running 绿、完成未读蓝、仅 active idle 静态环 | 上一版把 running 画成蓝、未读画成绿，与 Dr. Lin 修订语义相反；idle 无任何标记，看不出「你在这里」 | `style.css`：`.session-item.streaming` 与 `.chat-tab-status[data-state="working"]` 一律绿（`--success`），`.session-item.unread` / `[data-state="unread"]` 一律蓝（`#3b82f6`）；`.chat-tab-item.active .chat-tab-status[data-state="idle"]` 画 `--accent` 上边的静态环（无 animation），inactive idle 仍不点灯。运行且未读时绿优先（cascade 顺序未变） | `session-tab-bar.test.js`「仅 active idle 带环」「tabs 灯与经典行同色、两状态不同色」、`session-tabs.test.js`「running/unread/已读 idle 三态互不混用」「读过后由 unread 落回 idle」、`streaming-unread-dots.test.js` 颜色断言已按新语义翻转 |
| Open session「加载更多」居中无下划线 | 原为带边框的按钮块，靠左 | `style.css`：`.tabs-open-more` 居中、`border: none`、`text-decoration: none`、保留 `:focus-visible` 环；仍是真实 `<button>`，Enter/Space 与焦点环不丢 | `open-session-dialog.test.js`「加载更多仍是真实按钮 + CSS 契约」 |
| 侧栏刷新丢 Git 行 | `#refresh-sessions-btn` 只调 `sidebar.refresh()`；项目行 Git 文案读 `gitPanel.snapshot`，从不重新查询，刷新后行上什么都不剩 | `app.js`：tabs 模式下刷新后触发既有 `gitPanel.refresh()`（当前项目才查），响应沿用 `git_status → setSnapshot → onStatus` 更新侧栏 | `app-session-tabs-desktop.test.js`「刷新保留当前项目 Git 行」（点击真实按钮 → 断言发过 `git_status` 且行仍在） |
| A→B→A 误报「已在另一窗口修改」 | 一次切换合法持久化两次（adoption 链再显示该会话未 await），第二次带着 adoption 前的 revision 被 CAS 拒绝，单窗口也报跨窗口冲突 | `tabs/session-tab-controller.js`：`persist` 串行化（`persistChain`），每次写用上一次返回的 revision；项目已切换则丢弃排队写 | `session-tab-controller.test.js`「adoption 重激活不误报冲突」（真实 CAS store 形状） |
| 关闭项目（新 op `project_close`） | 「关项目」既不是 `workspace.remove`（只删列表）也不是 `workspace_close`（只停 runtime 保留行）：要停掉该项目全部 runtime（含 Side Chat）→ 清页签 DB 记录 → 移出列表，且保留历史文件 | 见下 | 见下 |

关闭项目的执行顺序（`host_control_dispatch.rs` → `workspace_controls::handle_project_close`）：

1. `require_native_owner`：远程/设备一律拒绝（`relay_navigation_admission.rs` 的拒绝矩阵新增 `project_close`）。
2. 项目必须在 registry 内，否则 `workspace_not_found`，不动任何记录。
3. `NativePiManager::stop_workspace_verified`：按 workspace id 精确停该项目所有 runtime（多窗口同项目、Side Chat 同 id），逐个要求「停止完成」，再复查该项目已无 runtime；任一不被证明即整次失败并列出原因，记录一行不动（无假成功），已停的不会自动重启。
4. 单事务 `MetadataStore::close_project_records`：删 `ui.sessionTabs.project.<id>`；仅当 `ui.sessionTabs.lastWorkspace` 仍指向该项目才删；删 registry row。历史 JSONL、项目目录、其他项目记录不动。重复关闭返回 `removed: false`（终态相同，不算失败）。
5. 广播 `registry_changed(removed)`；`EphemeralHub::forget_workspace` 释放该项目 Side Chat 的 render state、目标路由与配额租约（否则死实例仍可被寻址且占住 owner quota）。
6. 当时的 UI 实现：菜单「关闭项目」→ 确认框（说明会停所有页签与 Side Chat、历史保留；有 streaming 时加一句「会丢弃未完成回合」）→ 成功后本窗口清页签投影/聊天面并回 landing；其他窗口确认项目不在列表后也回 landing（读失败保持原地，不猜）。**此回 landing 行为已由 P7b 和 §2.1 修订；换相邻项目已实现，证据见 §12.10（真 app/GUI 验收仍未做）。** Quick Chat 不新增任何持久化与项目归属。

（第 3 步的实现曾追加一个跨窗口的 `ProjectClose` 准入 guard，按 Dr. Lin 2026-12-01 决定已撤销，见 §12.6。）

本轮验证：`bun run test:focused public/tabs/ public/sidebar-tabs-mode.test.js public/app-session-tabs-desktop.test.js public/sidebar/workspace-registry.test.js public/side-chat-manager.test.js public/sidebar/streaming-unread-dots.test.js public/app-mobile-tabs.test.js public/landing.test.js` → 14 文件 / 291 测试通过；`bun run test` → 254 文件 / 3439 测试通过；`bun run check` → 0 error（biome + design check 通过）；`cargo check` / `cargo clippy --workspace --all-targets -D warnings` / `cargo fmt --all --check` 通过；`cargo test --workspace` 全绿（picot-host lib 780 项，含本轮新增 `close_project_records` 2 项、`project_close` 2 项、`ensure_tab_workspace_open` 1 项、`stop_workspace_verified` 2 项、`forget_workspace` 1 项）。两项已知不稳定（与本轮改动无关，同代码重跑结果不同）：`relay_client_degradation::a_fifth_client_times_out_inside_the_permit_wait_and_the_next_one_connects`（本轮 4 次重跑 1 过 3 败，§12.4 已记录为既有环境相关）；`native_pi_manager::writer_fail_crashes_and_marks_in_flight_indeterminate`（并行 workspace 扫描中失败 1 次，单独跑 3/3 与随后的全 lib 扫描 2/2 均通过）。**未启动真 app/Pi/WebView**：关闭项目后本窗口与其他窗口回 landing、Side Chat 面板消失、刷新后 Git 行保持、active idle 静态环观感，仍需 GUI 手工验收。

### 12.6 Dr. Lin 2026-12-01 第七轮（按批准简化 + 两个实际缺陷）

Dr. Lin 裁决：停止为跨窗口严格并发做过度设计，复用现有 stop 与列表移除路径；接受跨窗口同时操作不保证原子性；只撤销本轮为此新加的宿主协调代码，保留其余改动与用户工作。关闭失败仍不得假报成功。

| 项 | 决定 / 根因 | 位置 | 证据 |
| --- | --- | --- | --- |
| 撤销项目关闭的跨窗口准入 | 删除 `ProjectClose` guard、`closed_workspaces`、`begin_project_close`、`mark_workspace_open`、`ensure_workspace_open`，及 spawn / `register_in_memory` 里的 workspace 闭锁检查；`workspace.add` 不再「重开」项目。关闭项目回到：注册校验 → `stop_workspace_verified`（逐个 `stop` 要求证明 + 复查该项目已无 runtime + 未证明 teardown 重试）→ 释放该项目 Side Chat 的 hub 记录与配额 → 单事务删页签记录/last-workspace 指针/registry row。任一步失败即返回 `project_close_incomplete` / 原错误，记录一行不动 | `native_pi_manager.rs`、`workspace_controls.rs`、`host_control_dispatch.rs` | `stop_workspace_verified` 3 项（含 poisoned registry、未证明 teardown 重试）、`project_close` 4 项、`close_project_records` 2 项、`ensure_tab_workspace_open` 1 项、`forget_workspace` 1 项 |
| 接受的非原子性（遗留风险） | 关闭项目与其他窗口的注册、新 spawn、导航 commit 不串行化：关闭只保证「它检查到并停掉的 runtime 已证明停止」。关闭与另一窗口新 spawn 相撞时，新 runtime 可能留在已删记录的项目下；`workspace_transition_commit` 的运行时分支仍把目标 workspace 查询失败读作 `None` 并继续 commit | 同上、`host_control_dispatch.rs` | 无（本轮明确不修，记为已知限制） |
| 激活跨 await 生命周期崩溃（报告已复现） | `activate()` 在 `activateSession` 返回后读已释放文档 → `TypeError: Cannot read properties of null (reading 'unavailable')`；`reconcile()`（host 存在性/会话列表）与 `close()`（occupancy、stop、persist）同形。修法：每个 await 之后只用本次调用开始时捕获的文档（`current?.doc !== loaded.doc` 即丢弃答复），项目已 forget 则静默返回空视图，不再写、不再通知 | `tabs/session-tab-controller.js`（`dropProvenAbsentTabs`、`migrateAndRelinkFromListing`、`activate`、`close`） | `session-tab-controller.test.js` 新增 4 项（activate 成功/失败、occupancy、文件存在性），修复前 4/4 按报告原文崩溃 |
| 进程树后代存活被当成「已证明终止」 | `process_tree::terminate` 在直接子进程收到 SIGTERM 退出时立即 `Ok(true)`，同组后代仍存活也算成功，随后 `reap_process_tree` 释放文件 claim。改为：SIGTERM 宽限 → 组仍非空则 SIGKILL 升级 → 空组（或并回 `termination_is_confirmed`）才算确认；不确认即让 `stop` 报错并保留 runtime 供重试 | `process_tree.rs` | `process_tree::tests::terminate_kills_a_descendant_that_ignores_sigterm`（真实 `sh` 后代忽略 SIGTERM，修复前失败、修复后 5/5 稳定通过） |

本轮验证：`bun run test:focused public/tabs/ public/sidebar-tabs-mode.test.js public/app-session-tabs-desktop.test.js public/sidebar/workspace-registry.test.js public/side-chat-manager.test.js public/sidebar/streaming-unread-dots.test.js public/app-mobile-tabs.test.js public/landing.test.js` → 14 文件 / 300 测试通过；`bun run test` → 254 文件 / 3448 测试通过（首次全量有 1 项 `public/app-remote-session-route.test.js:879` bootstrap 计数失败，单跑 3/3、复跑全量 3448/3448 通过，判定为并行负载下的既有不稳定）；`bun run check` → 0 error（biome + design check 通过）。`cargo test -p picot-host --lib` → 785 passed / 8 ignored；`cargo test -p picot-host`（全部 target）全绿；`cargo check -p picot-host --all-targets`、`cargo check -p picot --all-targets` 通过；`cargo fmt --all --check` 通过；`cargo clippy -p picot-host --lib -- -D warnings` 通过。`cargo clippy -p picot-host --tests` 在本轮未触碰的两个测试文件上失败（`relay_real_relay_e2e.rs:323` result_large_err、`relay_e2e.rs:1787` redundant reference），`cargo check --workspace --all-targets` 被既有 `target/debug/build/picot-daemon` 文件/目录冲突阻断，两者都与本轮改动无关，属既有工具链/构建产物问题。**未启动真 app/Pi/WebView**：关闭项目后本窗口与其他窗口回 landing、Side Chat 面板消失、刷新后 Git 行保持、active idle 静态环观感，仍需 GUI 手工验收。

### 12.7 Dr. Lin 2026-12-02 第八轮（切换/恢复不再扫描历史）

根因：进入项目的 `verifySessions: true` 触发 reconcile → `workspace_sessions`，要等整桶历史扫描；页签切换因此随项目历史规模变慢。确认的替代契约：**切换与恢复只读数据库里已保存的 `sessionId`/`sessionFile`**，不预检文件、不列举历史；文件丢失时保留页签并给出明确错误，记录只有用户手动关闭才删除。

| 项 | 结果 | 位置 | 证据 |
| --- | --- | --- | --- |
| 进入项目不再列举历史 / 不核对文件存在 | `reconcile`、`dropProvenAbsentTabs`、`migrateAndRelinkFromListing`、`trustedSessionList` 与 `listSessions`/`filesStatus` 依赖整体删除；`enterWorkspace({workspaceId, cwd, startActive})` 只做一次 `loadProject`，没改动就不写库 | `public/tabs/session-tab-controller.js`、`public/tabs/session-tabs.js`、`public/app.js`（3 处 `verifySessions` 与依赖接线）、`public/app/transport.js`（`sessionFilesStatus` 移除） | controller 新增「entry 只 load：`seen === ["load"]`」「恢复两条记录不写库」；app 级 `switching projects never reads the project's session history` 断言 `workspace_sessions`/`session_files_status` 帧数为 0 |
| 标题改为文档里的显示缓存 | `[{sessionId, sessionFile?, title?}]`；`view()` 取内存 Map → 文档 `title` 的回退；`noteTitle` 在标题变化时写一次；adoption rebind 携带标题；Open 选中的标题随 `openTab` 落文档 | `session-tabs.js`、`session-tab-store.js`（复用 `normalizeTabState`）、`session-tab-controller.js` | `session-tabs.test.js` 4 项、store 1 项、controller「有标题/无标题/学习一次只写一次/重入保留」4 项 |
| 缺文件保留 + 明确错误 + 手动关闭才删 | 打开失败的 tab 记 `unavailable` 并提示 `tabs.notice.activateFailed:<原因>`，聊天区同时显示 `errors.failedToSwitchSession`；失败不写库 | `session-tab-controller.js`（activate 失败分支）、`app.js` | controller「restore failure keeps the record」；app 级 `a restored tab whose file is gone is kept until the user closes it`（修复前该测试红：boot 就发出 `session_tabs_put` 删记录） |
| 临时 id ↔ 持久 id | 唯一改写者是 adoption 期按文件 rebind；文档与打开动作按 `sessionFile` 去重（重复记录塌成一条，active 跟随保留项），避免取消扫描后旧记录出现两份同一文件 | `session-tabs.js`（`normalizeTabState`/`openTab`）、controller `rebindSession` 用 spread 保留标题 | `session-tabs.test.js`「one session file is one tab」「opening a file that is already open does not duplicate it」、controller「entry 不改写 provisional id」「rebind 携带标题」 |
| 不再产生空写 | `apply` 只在不同状态时置 `dirty`，`persist()` 无脏数据直接返回：重复点当前 tab、标题未变、失败重试都不再写库、不再推进 revision | `session-tab-controller.js` | controller「a newly learned title is written to the record once」「failure 不写库」；既有 `A→B→A 不误报冲突` 用例仍绿 |

本轮验证：`bun run test:focused public/tabs/ public/app-session-tabs-desktop.test.js public/app-mobile-tabs.test.js public/sidebar-tabs-mode.test.js public/landing.test.js public/app-startup.test.js public/app-cross-workspace-inplace.test.js public/session-sidebar-registry-id.test.js public/side-chat-manager.test.js` → 16 文件 / 321 测试通过；`bun run test` → 256 文件 / 3486 测试通过；`bun run check` → 0 error（biome + design check 通过）。红测证据：实现前直接跑两个新增 app 级用例，分别以 `workspace_sessions` 有 2 帧、boot 即发 `session_tabs_put` 失败；tabs 单测 11 项在实现前红。未改 Rust；`session_files_status` host op 仍在（前端已无调用者），删除它属独立清理，本轮不动。未启动真 app/Pi/WebView：切换/恢复的真实体感（A14/A15）仍需 GUI 验收。

### 12.8 Dr. Lin 2026-12-02 第九轮（添加项目不再启动 session）

现场：关闭全部项目（回 landing）→ 添加 `datarx-picot-ext` → 聊天区自动出现一个新 session → 之后 Open 该项目任一既有历史，报 `runtime identity for this session is unverified; retry`，重试仍打不开。

根因（一条因果链，非两个独立缺陷）：`addProjectViaPicker` 在载入注册表后无条件调用 `onRegisterWorkspace`（landing `handleRegisterWorkspace` / app `handleRegisteredWorkspace` 都直接 `forceNewSession` 起主 Session）。新 spawn 的 runtime 启动时没有 session 文件，`session_file_for` 只认"磁盘上确实存在的已验证文件"，因此在 Pi 回写 JSONL 之前该 runtime 属于"无法证明文件"；此时带 `sessionPath` 的 prepare 命中 `plan_prepare_reuse` 的 fail-closed 分支（`PrepareReuse::Unproven`），返回上面那句错误。守卫本身正确（并发第二写入者的唯一防线），不绕过、不改 Rust。

| 项 | 结果 | 位置 | 证据 |
| --- | --- | --- | --- |
| 添加项目 = 注册空项目（tabs） | 侧栏在 tabs 模式不再走「注册即建主 Session」入口，改走项目入口 `onTabProjectEnter`：先 `refresh()` 让行存在（Open 依赖行找项目），再用 `{...workspace, path}` 进入该项目；classic 分支原样保留 | `public/sidebar/index.js`（`addProjectViaPicker`） | `public/sidebar-tabs-mode.test.js`「adding a project enters it empty instead of starting its first session」（修复前红：`onRegisterWorkspace` 被调用）、「classic mode still registers through the spawn seam」 |
| 进入即静态页，无 runtime | landing 已是 `bindOnly` 绑定 + workspace-only 路由；app 侧沿用 `bindWorkspaceWithoutRuntime` + 空状态（B5，未改） | `public/landing.js`、`public/app.js` | `public/app-session-tabs-desktop.test.js`「adding a project in tabs mode enters it empty and starts no session」（修复前红：出现 `forceNewSession:true`、无 `bindOnly` 帧）、`public/landing.test.js`「registering a project at the tabbed landing binds it and starts no session」 |
| Open 既有历史可用、标题与内容对 | 不再有不被证明的 runtime，prepare 走 `sessionPath` spawn；对话框按**已注册项目**的历史列举（行已刷新，故不会串到上一个项目）；标题来自 Open 选中项落库，正文来自 adoption 的 runtime snapshot | `public/app.js`（未改，路径验证） | 同文件「the project just added opens its existing session with its name and history」：断言 `sessionPath=/sessions/w2-b1.jsonl`、`forceNewSession:false`、tab 标题 `Beta session`、`#messages` 含 snapshot 两条正文、对话框只列该项目一条 |

本轮验证：`bun run test:focused public/tabs/ public/sidebar-tabs-mode.test.js public/app-session-tabs-desktop.test.js public/sidebar/workspace-registry.test.js public/landing.test.js public/app-cross-workspace-inplace.test.js public/app-mobile-tabs.test.js public/session-sidebar-registry-id.test.js public/side-chat-manager.test.js` → 16 文件 / 351 测试通过；`bun run test` → 256 文件 / 3496 测试通过；`bun run check` → 0 error。未改 Rust（宿主 fail-closed 守卫按设计工作），未启动真 app/Pi/WebView：landing 添加项目 → 静态空页 → Open 既有 session 的现场观感仍需 GUI 验收。已知限制：任何刚 spawn 的 runtime（含 `+ New session` 后的那一刻）在其 JSONL 落盘前同样属于"文件未证明"，此时打开同项目其他历史仍会得到同一句可重试错误——这是守卫的既有语义，本轮不处理。

### 12.9 Dr. Lin 2026-12-02 第十轮（多目录历史登记与一致性修复，D2）

现场（接 §12.8）：tabs 模式添加一个已有 Pi 历史的项目 → 聊天区静态空页（正确），但 Open 只能显示「会话历史位置尚未登记」，既有历史打不开。根因不在前端：`session_bucket` 只有 Pi `get_state.sessionFile` 一个写入者，而 tabs 模式添加项目不 spawn，于是该列永远是 NULL，`workspace_sessions` 没有目录可读。

**被否决的两版草案（保留以免回退）**：①「按目录名编码认领 + 每目录只读 8 条 header」——第 9 个文件会被静默漏掉；②「目录名枚举无命中即写 0=无历史」——名字枚举不构成证据（别名拼写不可枚举），会假报无历史。

| 项 | 结果 | 位置 | 证据 |
| --- | --- | --- | --- |
| 完整逐文件归属扫描 | 遍历 session root 每个目录、每个 `.jsonl` 首行 header，`cwd` canonicalize 等于本项目才认领；上限 4096 目录 / 20000 文件，触达即 `complete:false` | `host_data.rs` `discover_workspace_session_dirs`、`directory_holds_workspace_sessions` | 别名目录（名字推不出来）被发现、双目录都登记并合并、无采样 |
| 三态历史语义 | 扫描完成且零命中 → 写 Pi 公式名 → 读取报 **0**（已证明无历史）；集合为空 → `sessionCount: null`（未登记）；不可读/上限 → **不写任何登记** + `complete:false` → UI 显示「可能不完整」 | `host_data.rs`、`open-session-dialog.js`（`incomplete` 空态 + 常驻警告）、四语言 `tabs.openIncomplete` / `tabs.openEmpty.incomplete` | 「completed scan without history reports zero」「unreadable file makes discovery incomplete and records nothing」「incomplete scan warns even when rows did load」 |
| 多目录存储（原列格式不动） | `session_bucket` 语义/格式不变；新增增量表 `workspace_session_dirs`；Pi 报告与发现都**追加**，移除/prune/关闭项目在各自事务内级联删除 | `metadata_store.rs` | 追加不丢别名、三处级联 |
| 多目录读取 + 逐文件 cwd 校验 | 列表/计数/搜索/按 id/按路径都跨集合；计数不再信任目录项列表（碰撞目录里他人文件不计入）；按 id 与按路径先证 header cwd | `host_data.rs`；`host_server.rs` 数据帧新增 `dirNames`/`historyIncomplete` | 「a second owned directory is searchable and openable」「foreign session in a shared directory is not readable」；既有计数期望 6→5 的修正即为隔离漏洞修复 |
| 重复 id 显式冲突 | 同一 id 在两个目录 → 列表/计数整次失败（`HostDataError`），按 id 读取报 "exists in more than one history directory"，不取第一个 | `host_data.rs` `session_file_lookup`/`duplicate_or_missing` | 「a duplicate session id is a conflict not a guess」 |
| session root 一致性 | 新增 `pi_launch::resolve_pi_sessions_root()`（读 `PI_CODING_AGENT_DIR`，非空优先，回落 HOME/USERPROFILE，**不建目录**）；`HostServer::start`、`runtime_instances`（2 处）、改名/删除/永久删除/状态（4 处）、spawn 后写 bucket、add 时发现全部改用它 | `pi_launch.rs`、`host_server.rs`、`host_control_dispatch.rs`、`host_data.rs` | 「sessions root follows the agent dir Pi receives」（含「解析不创建目录」断言） |
| Open 时按需全面发现 | 新原生专属控制面 `workspace.history_discover`（走既有 `workspace.*` 原生门禁，远端天然拒绝），`spawn_blocking` 执行，完成后广播 `session_bucket_recorded` | `host_control_dispatch.rs`、`public/app/transport.js`、`public/app.js` | 桌面壳 Open 先 discover 后 list；远端不调用且显示「可能不完整」，不扩远端权限 |
| 切换项目不扫描 | `enterWorkspace` 未新增任何调用 | 无改动 | §12.7 的 app 级断言（切项目 `workspace_sessions` 帧数 0）仍绿 |
| 错误分类（验收补齐） | `NotFound`（全新 session root 未创建、目录/文件扫描期间被删）＝竞态/全新安装 → 跳过、不降级，全新根即「已证明无历史」；权限/I-O、`readdir` 逐项错误、header 不可解析、触达上限 → `complete:false` 且不写登记。所有 `filter_map(Result::ok)` 静默吞错已删除；记录目录不可读时计数返回 unknown 而不是"少算一个目录后仍报数字"；`.jsonl` 越出所属目录的符号链接跳过 | `host_data.rs` `entry_error_is_race`/`probe_session_header`/`session_dir_inventory` | 「a missing session root is completed empty history」「an unreadable session root is incomplete」「a vanished entry during the scan is skipped」「an unreadable subdirectory is incomplete」「count mode separates vanished files from unreadable ones」「a symlinked session file escaping the directory is never listed」 |

**已知限制（事实，不宣称完全兼容）**

1. 旧客户端只读 `session_bucket`：多目录项目对它们只呈现主目录那一份。新表对旧版本无副作用、无数据丢失，但**不是完整兼容**。
2. 「已证明无历史」以「扫描完整」为前提：扫描期间新建的目录、超出上限的 root、不可读目录都会降级为「可能不完整」，不会降级成 0。
3. 远端没有扫描面：只能读已登记目录，空结果一律提示「可能不完整」。
4. 计数改为逐文件首行校验后，classic 侧栏计数预热比原来的 readdir 计数更重（同一工作区通常一个目录、数十文件）；tabs 模式不请求计数，不受影响。未做性能基准测量，不承诺具体时延。
5. 未启动真 app/Pi/WebView：添加项目 → Open 列出既有历史 → 打开的真机链路仍需 GUI 验收（沿用 §12.8 未验收项）。

本轮验证：`cargo test -p picot-host --lib` → 801 passed / 0 failed / 8 ignored；`cargo clippy -p picot-host --lib -D warnings`、`cargo fmt --all --check`、`cargo check -p picot --all-targets` 通过；`bun run test:focused public/tabs/ public/app-session-tabs-desktop.test.js public/sidebar-tabs-mode.test.js public/i18n-keys-completeness.test.js public/sidebar/workspace-registry.test.js` → 302 passed。红测证据见各条「证据」列对应的用例名（实现前红、实现后绿）。

### 12.10 Dr. Lin 2026-12-03 静态审查第 4、5、6 项（第十一轮）

只改这三项的已确认契约（P7a、P7b、P6/§6.4）；OAuth、Git 行、live rename、名称同步、跨项目重复 ID 与多窗口共享不在本轮授权内，未动。每项先写红测再改代码。

| 项 | 根因 | 修复位置 | 证据 |
| --- | --- | --- | --- |
| 4 重启时仍有已添加项目但当前项目零页签，却回到 landing | `startTabbedLanding` 用「任何项目是否有已保存页签」决定要不要进入 workspace 壳：零页签即 `return false` 留在 landing，即使注册表里还有项目；`restoreTabbedLaunch` 在记录的项目没有 active sessionFile 时也直接留在 landing | `public/landing.js`：先读注册表，**只有空注册表（或读不到且无已保存页签）才 landing**；`restoreTabbedLaunch(rows)` 解析记录项目 → 有 active sessionFile 走既有 prepare/commit/navigate，没有则 `bindLandingProject()`（`bindOnly` 绑定 + workspace-only 路由）；记录项目已不存在时降级到剩余项目并给出 `tabs.restoreUnavailable` | `public/landing.test.js`：新增「a restored project with no open tab shows its static page, not the landing」「a recorded project that no longer exists restores a remaining one empty」「an unreadable registry keeps the landing instead of guessing a project」，改写「tabs mode with no saved tabs restores the registered project empty」「a different project's saved tabs are not started for the empty current project」「both modes read the same registered project list」「a failed preference read never guesses a session to start」「an unlocatable active record is not replaced by another tab」。实现前 5 项红（零页签留在 landing / 不进入项目），实现后 36/36 绿 |
| 5 关闭当前项目后一律回 landing | `onProjectClosed` 不带项目信息，`leaveClosedTabsProject` 只判断「当前项目还在不在注册表」然后无条件回 landing；P7b 的相邻项目规则从未实现 | `public/app.js`：项目入口抽成 `enterTabsProject()`（侧栏点击与相邻项目共用同一串行链）；`leaveClosedTabsProject(closedWorkspace, sidebarOrder)` 在关闭前捕获侧栏顺序，取**下一项目，无下一个取上一个**，目标项目恢复自己的页签与 active、无页签走 `bindOnly` 静态空页；没有剩余项目才 landing；`closedWorkspace` 不是当前项目、注册表读失败、或注册表答复到达时当前项目已切换，都保持原地。广播路径在 `removeProjectRow` **之前**捕获顺序 | `public/app-session-tabs-desktop.test.js`：新增「closing this window's project opens the next project in the sidebar order」「with no project after it, the previous project takes over」「closing another project from this window keeps the current project」「a failed registry read during the close leaves the window where it is」「a close answer that lands after the user switched projects is dropped」；原「a named close … sends it back to landing」改名并在无剩余项目时仍断言回 landing。实现前「下一项目」「上一项目」两项红（回到 landing / 不切项目），实现后 34/34 绿。测试缝新增 `__picotSidebar.projects()` / `closeProject()` 与 `workspace.list` 的 gate |
| 6 working 页签仍显示关闭按钮，busy 时走确认后仍然停 | 页签条只按 `canClose`（连接能力）渲染 ×，不看运行状态；关闭路径在 working 时弹确认框并照常停进程，等于「确认即可中断」 | `public/tabs/session-tab-bar.js`：`working` 状态不渲染关闭控件（状态灯保留）；`public/tabs/session-tab-controller.js`：working（含 occupancy 复查时才变 busy）一律拒绝关闭并提示 `tabs.notice.busyNotClosable`，不再调用 `confirmStopWorking`（依赖与 `app.js` 接线一并删除，Settings 自己的确认行为不变）；unknown 仍拒绝并提示重试 | `public/tabs/session-tab-bar.test.js`「a working tab shows the running status and no close control」「a non-active working tab also offers no close control」；`public/tabs/session-tab-controller.test.js`「a busy tab refuses to close at the operation boundary」「a runtime that turns busy behind the occupancy probe is refused」，并把原 confirm 竞态用例改成 occupancy 迟到答复的竞态用例。实现前 4 项红，实现后 73/73 绿 |

本轮验证：`bun run test:focused public/tabs/ public/landing.test.js public/app-session-tabs-desktop.test.js public/app-mobile-tabs.test.js public/sidebar-tabs-mode.test.js public/app-startup.test.js public/app-cross-workspace-inplace.test.js public/i18n-keys-completeness.test.js public/session-rename-delete-gating.test.js public/session-sidebar-rename.test.js public/side-chat-manager.test.js` → 18 文件 / 374 测试通过；`bun run test` → 256 文件 / 3501 测试通过；`bun run check` → 0 error（biome + design check 通过）。未改 Rust，未跑 `bun run check:rust`。

已知限制：

1. 未启动真 app/Pi/WebView：零页签重启进入项目静态页（A14）、关闭项目后换相邻项目、working 页签无 × 的观感仍需 GUI 验收（A11/A12/A14/A21）。
2. 「关闭前侧栏顺序」取自本窗口当时的行序；不携带 `workspaceId` 的旧式 `registry_changed` 事件仍走全量刷新，顺序回落到刷新后的行序（取第一项），不保证等于关闭前顺序。
3. 关闭与另一窗口的新 spawn 之间的既有非原子窗口不变（§12.6 已记录）；本轮不新增跨窗口协调。
4. unknown 状态仍只拒绝并提示重试，没有「重查后放行」的自动重试入口（与 §6.4 一致）。

#### 12.10.1 复核补修（同一轮第 4–6 项范围）

| 复核问题 | 修复 | 证据 |
| --- | --- | --- |
| 第 5 项的相邻项目只取 order 中紧邻的那一个：该邻项在注册表返回前也被关掉时，即使还有别的项目也直接回 landing，违背「只有无剩余项目才 landing」 | `leaveClosedTabsProject` 改为**候选扫描**：先按关闭前顺序向下取第一个仍在注册表里的项目，再向上取第一个，两侧都没有时取只出现在最新注册表里的项目（本窗口从未显示过的项目仍是项目）；只有候选耗尽才 landing。候选去重，每次尝试前/后都核对「用户是否已切走」 | `public/app-session-tabs-desktop.test.js` 新增「a vanished neighbour hands the window to the next surviving project below」（A 关闭、B 同时消失、C 尚存）、「with nothing below, a vanished neighbour hands it to the next survivor above」（顺序 C,B,A；A 关闭且 B 消失 → C）、「a survivor only the newest registry knows about is taken instead of landing」。实现前 3 项红（全部停在关闭项目原路由），实现后 38/38 绿 |
| `enterTabsProject` 忽略 `bindWorkspaceWithoutRuntime` 的失败：空项目绑定被 host 拒绝时仍设 `tabsEmptyState`、清空聊天区并画静态页，等于假装切换成功 | `enterTabsProject` 解析「是否真的切过去了」：有 active 页签即成功；空项目则以 `bindOnly` 绑定的真实结果为准。绑定失败时丢弃页签投影（`showTabsLanding`）、显示 `errors.failedToSwitchSession` 原因并回 landing，不再呈现属于「无项目」的空聊天 | 新增「an empty-project binding the host refuses is reported, not presented as entered」：绑定被拒后**没有**该项目的 workspace-only 路由、页签投影被清空、错误文案可见；测试夹具加 `failBindOnly` 开关，并让 `bindOnly` 应答按 targetCwd 返回对应项目（此前恒回 W1） |

本轮验证（补修）：`bun run test:focused public/tabs/ public/landing.test.js public/app-session-tabs-desktop.test.js` → 10 文件 / 253 测试通过；`bun run test:focused public/app-mobile-tabs.test.js public/sidebar-tabs-mode.test.js public/app-startup.test.js public/app-cross-workspace-inplace.test.js public/i18n-keys-completeness.test.js public/session-rename-delete-gating.test.js public/session-sidebar-rename.test.js public/side-chat-manager.test.js` → 8 文件 / 125 测试通过；`bun run check` → 0 error。首次 `bun run test` 有 5 项失败（`app-mobile-tabs`、`app-session-switch-questionnaire` 两项、`app-session-tabs-desktop` 的「closing an idle tab…」、`sidebar/workspace-registry` 的 mirror rebind），这 4 个文件单独跑 58/58 与 38/38 通过，紧接着的第二次全量 `bun run test` → 256 文件 / 3505 测试全绿，判定为并行负载下的既有不稳定，与本次改动无关；首次失败记录保留以免把它当成已修。

追加已知限制：

5. 候选扫描逐个尝试意味着先失败的候选也可能已经起过 runtime（`controller.enter` 的 active 激活），失败后不回收该 runtime，与 §6.4「进程与持久化不是一个事务」一致，未新增回收逻辑。
6. `bindOnly` 失败后回 landing 依赖页面导航；纯 jsdom 测试只能断言路由未变、页签投影被清空与错误文案，真实观感仍需 GUI 验收。

#### 12.10.2 复核补修之二（同一轮第 4–6 项范围）

| 复核问题 | 修复 | 证据 |
| --- | --- | --- |
| `enterTabsProject` 的 `bindOnly` 失败无条件 `showTabsLanding`：普通 A→B 切换中 B 绑定失败会清空 A 并跳 landing，违反 §6.1「失败保留来源内容」 | `enterTabsProject(workspace, {restoreSource})` 按来源区分失败处理：**有来源**（侧栏点击的普通切换）→ 报告原因、把页签投影退回来源项目（`restoreTabsProjection`，`startActive:false` 只显示、不 spawn，前台会话与转录未被清空）、**不导航**；**无来源**（关闭流程）→ 不动投影，由调用方继续下一个候选或收尾 | `public/app-session-tabs-desktop.test.js`「a refused binding keeps the project the window was already showing」：绑定被拒后页签仍是 `s1,s2`、`s1` 仍 active、不出现 `tabs-empty-project`、路由不变、没有导航到 `/`。实现前红（页签被清空为 `[]`） |
| `leaveClosedTabsProject` 在调用 `enterTabsProject` 之前就把 `tabsProjectRegistryId` 设成候选，失败后 `!== leaving` 误判成"用户已切走"而停止候选扫描 | `enterTabsProject` 不再提前改 `tabsProjectRegistryId`：先捕获来源 id，`entry.enter` 解析后才置为目标；失败时恢复成来源（`previous`）。关闭流程（`restoreSource:false`）失败后 id 回到 `leaving`，循环里的"用户切走"守卫因此只对真正的用户切换生效 | 新「a refused neighbour binding hands the close to the next candidate」：A 关闭、B 是相邻但绑定被拒、C 仍存在 → 窗口落在 C（实现前停在 A 的路由，红） |
| 所有候选都失败但注册表仍有项目时，直接回 landing 等于谎称"没有项目" | 候选耗尽后分两种收尾：`rows` 为空 → `showTabsLanding()`（确实没有项目）；`rows` 非空 → `dropTabsProjection({navigate:false})` 丢掉已关项目的投影 + 显示 `errors.failedToSwitchSession`（含最后尝试的项目路径），**不导航**，其余项目行仍可点击 | 新「when every candidate refuses, the window stays instead of landing」：没有任何去 `/` 的导航、页签清空、错误可见、剩余项目行仍在（实现前红：导航到 `/`） |
| host 已 commit 时以实际状态对账 | `bindWorkspaceWithoutRuntime` 改为返回 `{ok, committed}`：commit 调用成功后即 `committed = true`。`enterTabsProject` 在 `ok=false, committed=true` 时按"窗口确实在该项目上"处理（显示空页 + 报本地后续失败），不回退来源、不跳 landing；`committed=false` 才走保留来源/继续候选 | 代码路径已实现并加注释；**无自动化覆盖**（见限制 7） |

本轮验证：`bun run test:focused public/app-session-tabs-desktop.test.js` → 修前 3 failed / 37 passed（页签被清空、扫描停止、导航到 `/`），修后 **40/40 通过**；`bun run test:focused public/tabs/ public/landing.test.js public/app-session-tabs-desktop.test.js` → 10 文件 / 255 通过；`bun run test:focused`（mobile / sidebar-tabs-mode / startup / cross-workspace / i18n / rename-delete gating / sidebar-rename / side-chat / workspace-registry）→ 9 文件 / 164 通过；`bun run check` → 0 error；`bun run test` → 256 文件 / 3507 测试通过。未改 Rust、未提交、未新增暂存。

追加已知限制：

7. `committed=true` 分支（host 已 commit、本地后续步骤抛错）无自动化测试：要在 commit 之后注入一次本地异常，只能加仅测试用的生产开关或依赖脆弱的 DOM 移除故障注入，两者都不划算。该分支的判据是 host 的真实 commit 结果（不是推断），但未被运行覆盖，需 GUI/故障注入验收。
8. 普通切换失败时"A 的页签投影"靠重新读一次 A 的已存文档恢复；若该次读取也失败（DB busy），投影可能停在目标项目的空集上，错误文案仍会提示切换失败。属于既有"DB busy 标注未保存"的降级范围，本轮不加第二次重试。
