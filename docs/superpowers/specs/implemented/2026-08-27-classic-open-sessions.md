# 经典模式侧栏：统一打开会话语义

日期：2026-08-27

**状态：** 已实现——经典模式侧栏统一打开会话语义，落地于 merge commit `91f26c8`（tabs-mode open-session semantics），后续经典侧栏打磨见 `188a62f`。

## 目标与设计决策

经典模式用侧栏会话行来表示已打开的会话，不再加一条页签栏。查看历史会话会打开它并启动或接回 runtime；打开过的会话保持着色，直到关闭。侧栏仍保留历史列表、原有排序和展开方式。项目「…」里的新建入口已由 `689bcdf` 交付，沿用原入口。

以 Dr. Lin 拍板的「与多页签一致」为准，避免新增状态和规则：

- 关闭当前会话后，「最近」指 `closeTab` 定义的相邻顺序：先右邻，没有右邻再选左邻。顺序来自打开集合，不取历史列表顺序，也不记录最近访问顺序（MRU）。
- 多窗口的 `activeSessionId` 以最后一次**成功的 CAS 写入**为准。旧 revision 被拒绝时采纳胜出的文档，不重试覆盖；最后一次点击不一定是最后一次成功写入。
- 「只在关闭时移出打开集合」有一个窄例外：从未写入历史的空 provisional 可按多页签规则自动退休。它须已成功切走、仍空闲，并确认无历史；退休仍走 `close`。两种模式用同一份文档，不能对空 provisional 采用相反的保留规则。停止已有历史的 runtime 不触发退休。

## 模块与接线

| 文件 | 复用与经典模式改动 |
| --- | --- |
| `public/tabs/session-tab-store.js`、`session-tabs.js` | 原样复用 `createSessionTabStore`、`normalizeTabDoc`、`openTab`、`activateTab`、`closeTab`。用同一个 `ui.sessionTabs.project.{id}`（`revision`、`tabs`、`activeSessionId`）和 `ui.sessionTabs.lastWorkspace`。桌面仍通过现有 preferences 和 `transport.sessionTabsPut` 做 revision CAS；无管理能力的壳沿用按 host 隔离的 `localStorageTabBackend`。无迁移、无模式后缀。 |
| `public/tabs/session-tab-controller.js` | 复用 `enterWorkspace`、`openSession`、`activate`、`addSession`、`noteSessionFile`、`rebindSession`、`close`。一个前台 controller；非当前项目或 landing 的「关闭」只在点击时用同工厂建短命 controller，重新读该项目文档。`enterWorkspace` 增加后台进入时跳过 `saveLastWorkspaceId` 的内部参数，默认行为不变。后台 controller 的激活回调不启动 runtime，也不传 `onEmptyActive`；后继 id 只写入该项目文档。 |
| `public/app.js` | 从 `initSessionTabs` 拆出两种模式都要用的装配：store、controller、`refreshLiveInstances`、`runtimeStateFor` / `runtimeTargetFor` / `occupancyFor`、`renderTaskSurfaces` 的数据部分和 provisional 退休校验。现有 `handleSessionSelect` / `handleSessionSelectImpl` 继续负责路由，用 prepare → commit → adopt；上层接经典会话「打开」，下层供 controller 回调复用，避免回调重入「打开」。接通 `syncSessionTabsAfterAdoption` 和 `surfaceRestoreNotice`，继续复用 `session-run-restore.js`。只在多页签装配现有 bar、Open dialog 和 mirror/take-back。 |
| `public/sidebar/index.js`、`sidebar/build-session-item.js`、`sidebar/workspace-focus-sidebar.js` | `SessionSidebar.buildSessionItem` 与 Focus 的 `_buildSessionItem` 接收同一份只读行投影：是否打开、是否为当前查看、状态、是否能关闭。普通与 pinned 区共用，保留各自的行和缓存；搜索结果不接这份投影。`showSessionContextMenu` 通过回调触发关闭，不直接调用 daemon 或改文档。 |
| `public/tabs/task-status.js`、`session-tab-bar.js`、`public/style.css` | `taskStatus.sessionState` 仍是任务态的来源。复用 `STATUS_STATE`、`.chat-tab-status[data-state]`、`tabs.status.*` 标签和 12-06 配色；侧栏用同一个状态点，经典行移除旧 `::before` 反色灯。只给打开行加 tint，保留当前行的选中样式；不改变多页签 DOM 和交互。 |
| `public/tabs/project-tab-counts.js`、`public/sidebar-workspace-group.js`、`public/landing.js` | 复用 `createProjectTabCountsPublisher` / `findRowId` / `setTabsProjectMeta` 和现有徽标 DOM。让同一批已接受的 preferences 读结果也供经典侧栏投影打开集合；前台项目用 `controller.view()` 覆盖。landing 同样发布徽标和经典行投影，点击仍走原导航，在目标页认领已采用的 runtime。 |
| `public/tabs/chat-empty-state.js`、`public/app.js` | 复用 `onEmptyActive` → `showEmptyTabsProject` 的清屏和静态欢迎页路径。`createChatEmptyState` 的 Open/New 按钮留在多页签；经典不挂 tab bar 或附加按钮。 |

新增 glue 只负责连接已有模块：一个共享的只读项目快照供应点（沿用计数发布器的读结果）、行投影和侧栏操作回调。写入口只有 controller/store。后台项目关闭使用与前台相同的安全回调，不为展开的每个项目维护常驻 controller。运行时接线超过八个现有文件，原因是要同时覆盖入口、共享生命周期、行渲染和 landing；不新增服务、配置、RPC 或持久化字段。

```text
session-tab-store / 现有 preferences 枚举 ─→ controller.view / 非当前项目只读快照
runtime_instances + 任务事实/事件 ──────────→ taskStatus           │
                                                  └──────→ 行 tint / 灯 / 菜单、项目徽标
行选择或关闭 ─→ controller ─→ 既有 runtime 路由或 exact stop ─→ store
```

## 数据流

### 打开、新建与恢复

- **历史选择**：普通行、pinned 行以及搜索结果的选择都收敛到经典打开入口。按真实项目取 canonical registry id（不拿 `ws:` 显示 id 当 store 或 RPC key）；用已有打开记录的 `sessionId` 或历史行的 `id`，必要时按 `sessionFile` 命中同一条。等项目文档进入完成后调 `openSession({ sessionId, sessionFile, title })`，由 controller 激活；菜单、行 tint 和计数都以 returned view 为准。重复选择不新增记录。路由失败、取消或未真正 adopt 时沿用 controller 的不可用/回退处理，不把乐观的 `activeSessionId` 当成已查看，也不清未读。切项目的请求复用现有串行入口和项目校验，晚到结果不得覆盖新前台。
- **已采用的目标**：`newSession`、landing 导航、直达会话和已有的 adopt 路径，用 `syncSessionTabsAfterAdoption` 记入已成功采用的目标；没有记录就 `addSession`，已有记录用 `activate(id, { start: false })`，不重复 prepare 或 spawn。由 controller 发起的选择只提交一次集合操作；其 adopt 回调仍可核对身份、补文件和标题，不再开一遍。之后刷新 live instances 再投影状态。
- **Provisional**：成功 spawn 后用采用的 runtime id `addSession`，无文件时 `sessionFile` 留空；`setProvisionalSession` 的行 key 可以是 runtime id，但不能作为文件路径传 RPC。`handleMirrorSync` 等确认文件的入口复用 `attachSessionFile` / `noteSessionFile` 和 `sidebar.rebindProvisionalSession`；确认真实持久 id 时走 `rebindSession` / `rebindByFile`，已有同一文件的记录则合并，激活跟随新 id，行和计数不重复。切走后用现有 `retireProvisionalTabs`：有已宣告的路径须由 `sessionFilesStatus` 证明 `absent`，无宣告路径沿用现有候选规则；关闭前重查空闲、文件与 occupancy，`requireIdle` 守住竞态。切换失败、只停 runtime、状态不明或没有精确停止能力，均不按失败猜测退休。经典不再让 `handleSessionSelect` 无条件抹掉占位；只在安全关闭、身份收敛时收掉对应行。
- **启动和切模式**：沿用 route 优先、其次 `loadLastWorkspaceId()` 的恢复顺序；显式 route 已采用的目标走上一项。把 `resolveTabsProject` 与项目文档恢复用到经典；landing 冷启动复用 `restoreTabbedLaunch` 的项目选择与 `bindLandingProject`，经典走 workspace-only route，由 `app.js` 独自尝试恢复 active。项目进入只读一份文档；只激活恢复出的 active，不批量启动、不扫历史确认文件、没有 active 不自动建新会话。恢复跑完再刷新实例，并用 `surfaceRestoreNotice` 通知留下的运行结果。切模式不写转换后的文档，另一模式直接读取原集合。
- **恢复时文件已被删除**：真正激活才由现有路由报错，记录仍留在打开集合并计数。项目展开并拿到惰性列表后，给未匹配任何历史项的打开记录用缓存标题补行，允许点击重试或关闭；查重看完整缓存和当前 provisional，不看分页可见项。补行不意味着文件缺失，不写回历史缓存；匹配到真实行就不补。只有无可用前台时清旧对话并显示静态欢迎页，不把不可用误画为正在查看。文件不存在但 occupancy 确认无 runtime 时可以关闭；关闭不尝试删文件。无文件的旧 provisional 若既非当前有效目标、又没有可用文件，也复用不可用态，不把裸 id 传为路径或另起一个会话。

### 六态、着色和计数

`refreshLiveInstances` 复用 `runtimeInstances()`、实例身份（`workspaceId`、`sessionId`、`instanceId`，必要时用 `cwd` 归属项目）和 `backgroundSessionFiles.js` 的 runtime id ↔ file 对应。项目内先按 id、再按已确认文件匹配，禁止按标题匹配。`taskStatus` 吃共享的 snapshot、streaming 事件和 attention/任务事实；有 host facts 就以它为准，缺失时沿用已有事件回退。沿用 `waiting > failed > working > unread` 的优先级；读取失败沿用 `unknown`，不把它当作 idle 或 runtime 已退出。成功采用的前台才 `markViewed` / `confirmReadNow`。

| 状态 | 行上的显示条件 |
| --- | --- |
| `working` 蓝脉冲 | 已打开且投影为运行中；后台运行的打开行也会亮。 |
| `idle` 灰 | 只有当前真正采用、且已确认运行实例空闲的打开行；其他行不亮灰。 |
| `unread` 绿、`failed` 红、`waiting` 橙 | 沿用现有任务事实/attention，也显示在未打开的历史行上；点亮不代表打开。 |
| `unknown` 虚线圈 | 只出现在状态无法证实的打开行。 |
| 不显示灯 | 无可显示状态；已明确停止的打开行保留 tint、灯灭。无实例的延迟恢复行不冒充当前空闲。 |

运行事件、实例刷新、打开集合或当前会话改变后，更新同一个行投影。常量/样式沿用多页签；经典的打开标记、状态和是否可关闭要纳入普通与 pinned/Focus 行缓存签名，不能只在碰巧重建 DOM 时才更新。搜索结果行保持原状，但从搜索点开的历史仍进入打开集合。现有 `.project-task-dot` 继续用 12-06 汇总规则。

项目徽标取每项目 `tabs.length`，包含未启动的恢复项和已停但没关闭的会话。启动/registry 刷新以及 open、add、close、rebind 等集合变更后走同一个发布器；失败的枚举不清零，旧响应不覆盖已发布的新结果。桌面从 `preference.list` 取已存文档；remote 以同一 store 读取本 host 已知项目的本地文档供发布器使用，不读管理 RPC，也不挂历史总数。`ensureWorkspaceSessions` 保留展开时的惰性缓存和刷新；移除 `scheduleRegistryWarmup`、`countOnly` 分支和历史 `sessionCount` 的徽标消费。列表分页还是按历史行数算，与徽标无关。

### 关闭与停止

- `showSessionContextMenu` 的「关闭」对打开行显示，普通、pinned 和已打开的 provisional 使用同一判定；在已有右键/悬停菜单中不加另一个行按钮。无 exact-stop 能力（包括 remote）完全不渲染，controller 也拒绝。菜单资格与重命名权限分别判定，点击重新核对项目、成员身份和 capability，避免陈旧菜单操作错项。「删除」仍是原来的文件操作，关闭只停对应 runtime 并移出集合。
- `close` 先探 daemon `occupancy()`，绝不把 live snapshot 缺行当作已经停止。按点击时确认的项目和会话匹配占用；占用明确不存在时只移除文档项，有 idle 实例就用确认的 `workspaceId/sessionId/instanceId` 执行 `stopAgent({ …, requireIdle: true })`，成功后才移除。working、Closing、无可靠目标、occupancy 失败或 stop 被拒均保留集合并走现有提示。停、存储和视图更新沿用 controller 的项目/文档守卫及 CAS 冲突处理。
- 关闭后台会话不打断当前对话。关闭当前会话按相邻规则真正激活后继（不只换行高亮）。全关走 `onEmptyActive`：清聊天渲染、分页历史、导航索引和旧会话面板，取消当前行并禁止发送，显示本项目静态欢迎页；无后继时不 spawn。只在后台操作的项目选择规则仍写入该项目文档，但不改变本窗口的前台。后继激活失败沿用不可用/重试提示，不显示已关闭会话的对话。
- `stopWorkspace` / `runtime_stopped` 只刷新实例、状态和已停止提示，清掉已结束实例的 streaming，不调用 `close`。已打开的行仍有 tint、灯灭，徽标不减。点击该行走已有激活路径重开；即使旧路由目标仍残留相同 id，也不能命中「已在前台且健康」的短路。

## 测试计划

沿用现有 Vitest 夹具、jsdom 与 transport stub。下表中的断言由实施阶段补齐；规格交付不执行产品测试。

| 测试文件 | 验收断言 |
| --- | --- |
| `public/app-session-tabs-desktop.test.js` | 增加经典模式用例：点历史打开且只 adopt 一次，重复点不加项，跨项目晚到事件不串集合；保存后切换模式读到同一集合；启动只恢复 active，显式 route 优先；provisional 注册、附文件、rebind 不重复；失败选择不清未读；恢复缺文件保留可关闭项；关闭当前真实切到右邻/左邻，全关后旧对话和 composer 清空，不 spawn。多页签原断言保留。 |
| `public/tabs/session-tab-store.test.js`、`public/tabs/session-tab-controller.test.js` | 保留 CAS 旧 revision 输给胜出文档的断言，覆盖后台关闭不写 lastWorkspace、不启动后继；occupancy dormant、Closing、未知、精确 `requireIdle`、从 idle 变 busy 拒绝；空 provisional 安全关闭、切换失败/路径未知/无 capability 不退休。 |
| `public/sidebar/build-session-item.test.js`、`public/sidebar/streaming-unread-dots.test.js`、`public/tabs/task-status.test.js` | 用 `data-state` 与 tint 断言六态、优先级及 idle/unknown 的适用范围；非打开行仍显示三种 attention；已停止行不亮灯且保留 tint；同一状态刷新复用 DOM，状态变化更新正确行。 |
| `public/session-sidebar-pinned.test.js`、`public/sidebar/workspace-focus-sidebar.test.js`、`public/sidebar/search-entry-locate.test.js`、`public/sidebar/open-in-new-window.test.js` | pinned/Focus 与普通行用同一投影；搜索行不着色、不加关闭，点开仍记入；上下文菜单只在成员且可精确停止时显示「关闭」，与删除/重命名互不影响；菜单陈旧时不调用错误项目，原新窗口入口正常。 |
| `public/tabs/project-tab-counts.test.js`、`public/sidebar-workspace-group.test.js`、`public/landing-tabs-counts.test.js`、`public/sidebar/pagination.test.js` | 徽标取打开数、按 canonical id 映射；前台覆盖、后台与 landing 同源、remote 同 host 本地文档、失败与乱序不清空好结果；全关为零，不再发 `countOnly`；历史展开和分页结果不变。 |
| `public/sidebar/workspace-stop.test.js`、`public/app-session-stopped.test.js`、`public/tabs/session-run-restore.test.js`、`public/tabs/chat-empty-state.test.js` | stopWorkspace 后无集合写入，灯灭、tint 和徽标不变，点原行能重开；恢复通知仍区分中断/已完成；全关复用静态欢迎页，多页签空状态按钮不变。 |

实施验证：先用 `bun run test:focused <上表路径>` 跑相关测试，再跑 `bun run check` 和 `bun run test`；只用仓库的沙箱脚本。手验两种模式间往返、双窗口 CAS、remote 无「关闭」、停止后重开、全关后没有旧聊天，以及蓝脉冲/绿未读、tint、键盘访问和 pinned 行。实施时更新 `ARCHITECTURE.md` 的会话页签段，记录共享生命周期；本文只交设计。

## 非目标

- 不改 host、daemon wire contract、工作区或会话文件 RPC；`80a4a1f` / `0d865de` 的并行扫描与窄投影已共享，不再优化抓取。
- 不把 mirror/take-back、项目接管协议或多页签 UI 带入经典；不改多页签现有 UI、关闭顺序或 Open/New 布局。不做 MRU、active 冲突重放或新的窗口同步协议。
- 不改项目「…」的新建入口、历史排序、搜索结果呈现、删文件语义或已有项目汇总灯规则。不用历史重新推导打开集合。
- 不引入数据迁移。若撤回经典入口接线，保留现有文档；多页签仍能读取它，无需回写或清空数据。
