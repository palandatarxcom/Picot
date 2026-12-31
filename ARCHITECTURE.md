# Picot 架构（Native Runtime 迁移后）

> 本文档描述 native runtime 迁移完成后的架构。
> 迁移历史与决策记录见 `docs/superpowers/specs/2026-08-27-native-runtime-migration-design.md`。
> Phase 1（daemon 化）已落地：**daemon 独立进程是唯一运行形态**（开发期的进程内模式及其环境开关已在 T12 删除，无双轨）。设计来源见 `docs/superpowers/specs/implemented/2026-09-20-persistent-daemon-relay-design.md` §3.1-§3.3、§4.4，实施记录见 `docs/superpowers/plans/2026-10-15-picot-daemon-phase1.md`。

## 一句话概览

Picot 是一个 Tauri 桌面应用，为每个工作区派生一个 headless `pi` 进程（`--mode rpc`），经 Rust 宿主进程（HostServer）管理生命周期、授权和数据面，前端 WebView 经 v2 WebSocket 协议与运行时通信；Phase 1 起宿主栈承载于独立进程 `picot-daemon`，app 退化为它的本地管理客户端（见「进程模型」）。

## 进程模型

> **Phase 1（macOS-first，已落地）** —— 本章是**现行实现契约**（不是目标态）：宿主栈只存在于 `picot-daemon` 进程，app 进程内没有 host 状态，也没有可切的进程内模式（T12 删除了 embedded 路径与环境开关）。实施计划见 `docs/superpowers/plans/2026-10-15-picot-daemon-phase1.md`，设计来源见 `docs/superpowers/specs/implemented/2026-09-20-persistent-daemon-relay-design.md` §3.1-§3.3、§4.4。

```text
┌───────────────────────────────────────────────────────┐
│  picot（Tauri app，进程 1）                           │
│  窗口 / 菜单 / 对话框 / 更新器 / 退出策略             │
│  WebView（窗口内容，加载 daemon origin）              │
│  admin 客户端 + 导航镜像                              │
│  child webview（browser pane）                        │
└──────────────────────────┬────────────────────────────┘
                           │  loopback 数据面 HTTP/WS（页面 origin）
                           │  loopback admin WS（manager lease + epoch）
┌──────────────────────────▼────────────────────────────┐
│  picot-daemon（纯 tokio，进程 2）                     │
│  HostServer（axum，loopback）                         │
│    /v2/ws / /v2/bootstrap / WebView 静态资源          │
│    /workspaces/:wid/:sid / /api/*（compat）           │
│  NativePiManager / MetadataStore（唯一 SQLite 写者）  │
│  RemoteAuth / EphemeralRegistry / SkillSourceRegistry │
│  GitService / TerminalManager / admin RPC             │
└──────────────────────────┬────────────────────────────┘
                           │ stdin/stdout RPC（每 workspace 一个）
┌──────────────────────────▼────────────────────────────┐
│  pi --mode rpc（进程 3-N，每 live session 一个）      │
│  --extension picot-bridge.mjs                         │
│  子进程注册表按 daemon pid 分文件                     │
└───────────────────────────────────────────────────────┘
```

### 四个进程角色

1. **picot（Tauri app 进程）**：窗口与菜单、系统对话框、更新器、child webview（browser pane）、设置界面、退出策略、daemon 管理器（只读探测 / detached spawn / 版本与 build 身份比对 / attach）、admin 客户端及其导航镜像与 app-surface 执行器。只保留与 Tauri 强耦合的关注点；不再承载 host 栈，也不再是 SQLite 写者。原生菜单装在 macOS（系统菜单栏）与 Windows（窗口内菜单栏：File/Edit/Window/Help）；Windows 的 New Session 不绑 Ctrl+T——Webview 自处理该键，避免双派发——Linux 不装菜单（维持 upstream 行为）。
   菜单标题与 Picot 自有条目（New Window/New Session/Add a Project）跟随 Settings 语言（`ui.locale`）：WebView 在启动初始化与每次 `setLocale` 后把已解析 locale（en/zh/ja/es，含 system 解析结果）推给 app 进程的 `set_menu_locale` 命令，app 重建菜单并按焦点窗口所有者绑定重算 New Session 启用状态；预置项（Close/Undo/Redo/Cut/Copy/Paste/Select All/Minimize/Maximize 或 Zoom/About/Services/Hide/Hide Others/Quit/Fullscreen）同样跟随：仍由各自 predefined 构造器创建（原生 selector/快捷键不变），仅把语言标签作为自定义文本传入（`&` 为 Windows 助记符、macOS 由 muda 剥除；About/Hide/Quit 以 `{app}` 插值 app 名）。菜单语言没有第二个配置源——不写 app 私有文件、不进 SQLite。
2. **picot-daemon（纯 tokio 进程）**：host 栈全部——`HostServer`（axum 的 HTTP/WS 路由与 WebView 静态资源服务）、`NativePiManager`、`MetadataStore`（**唯一 SQLite 写者**）、`RemoteAuth`、`EphemeralRegistry`、`SkillSourceRegistry`、`GitService`、`TerminalManager`，外加仅 `127.0.0.1` 的 admin RPC（manager lease + attachment epoch）。capability 签发与 owner 记录是 daemon 侧的授权权威；pi 子进程由 daemon 监管（`child_supervision` 注册表按 daemon pid 分文件）。它只依赖共享库 `picot-host`，而该库在 Cargo 层零 Tauri 依赖（guard 脚本持续强制，见「Phase 1 不变量」）——这条边界是 daemon 能独立运行的前提。
3. **WebView**：窗口内容仍是既有前端，加载 daemon 的 host origin（`WebviewUrl::External`）；数据面 HTTP/WS 协议、静态资源 `/v/<fingerprint>/` 版本化与 no-store 语义不变。origin 会随 daemon 重启变化，跨重启的落位由 app 侧的受控导航迁移承担（见下节）。
4. **pi 子进程（Bun standalone，每 live session 一个）**：headless `--mode rpc`，加载 `picot-bridge.mjs`。宿主是 daemon：关窗或 app 挂掉都不再终止它，只有显式停止动作或 daemon 自身退出才停。

### 边界与通道

| 通道 | 端点 / 载体 | 认证 | 用途 |
| --- | --- | --- | --- |
| **host 数据面** | daemon host origin 的 `/v2/ws`（含 `/v2/*`、静态资源与 `/api/*` 兼容面） | desktop capability（owner + generation，既有语义） | WebView 与 runtime 的全部常规通信；不因 daemon 化改变 |
| **admin WS** | daemon 的第二个 listener，`127.0.0.1:0`（**永不放 LAN**），`GET /admin` 升级 | 实例文件中的高熵 `adminToken`（32 随机字节 base64url） | 管理面：`daemon.status` / `daemon.stop` / `agent.stop`（按 workspaceId+sessionId+instanceId 三元组**精确**停单个 runtime，无 workspace 级批量；拦截留 UI 层，与 `daemon.stop` 同语义）/ `agent.insights`（同三元组只读当前上下文估算与会话累计，需 manager lease；只回传安全字段）/ owner 生命周期（含 `owner.close_request`：关窗确认经数据面下发 WebView）/ app-surface 转发 / 导航镜像事件；同一时刻只有一个 live manager（lease） |
| **app-surface 转发** | admin WS 内的 `app_surface_request` / `surface_response`（`surface_progress` 回流进度） | 同 admin 通道 | 必须由 app 执行的能力：开工作区窗口、原生对话框（选目录/选图）、导出目标、更新器、devtools、relaunch、关窗批准与取消、菜单状态重算、browser pane 操作；5s **空闲**超时（任一 `surface_progress` 续期）→ 类型化 `app_surface_unavailable`；等人工的原生对话框（选目录 / 选图 / 导出目标）由 app 每 2s 发一次 `surface_progress` 续期，其余 op 保持 5s 静默即失败 |
| **导航镜像** | admin WS：attach 时的全量快照（owner/label/origin/generation/session 路由）+ 带 `epoch`/`generation` 的 `navigation_permit` / `permit_revoked` / `owner_binding_changed` | 同 admin 通道 | daemon 是授权权威（owner 记录、pending 导航许可）；app 持有 Tauri 的同步 `on_navigation` 委托，按镜像判定；许可事件需 ack，断连即 fail-closed |
| **app 私有状态** | `app_config_dir/picot-daemon-settings.json`（0600、原子写） | 仅 app 进程读写 | 退出策略 `keepRunningAfterQuit`；daemon 不感知此值，也不进 SQLite |

管理面与数据面是**通道级隔离**：admin RPC 不属于任何 principal 的权限面，也不对任何 transport（含 Phase 2 relay）开放；数据面权限跟 principal 走、不跟 transport 走（§4.4）。

资源与数据归属：`MetadataStore` 由 daemon 独占（workspace registry + preferences），app 只经 loopback HTTP/WS 与之交互，不共享文件句柄；内嵌 Pi 资源（`src-tauri/resources/pi/`）由 daemon 复用同一份，不重复打包；WebView 静态资源由 daemon 的 `HostServer` 提供。

### daemon 生命周期

| 用户动作 | daemon 行为 |
| --- | --- |
| 关闭窗口 | **先确认，再 detach**：app 拦 `CloseRequested`，经 admin `owner.close_request` 让 daemon 在数据面向**该 owner 的 WebView** 推 `window_close_request`；WebView 的关窗协调器跑自己的风险/归属确认（未落盘输入、活终端、Side Chat 丢弃…），结果经数据面 `window_close_approve` / `window_close_cancel` 回到 app-surface 完成落定。降级路径（不消失）：daemon 不可达、owner 无 WebView（`undeliverable`）、协调器不响应（30s `timeout`）→ app 走原生对话框。确认通过后才是 **detach**：撤该 owner 的 capability 与窗口绑定，owner-scoped ephemeral 进程显式终止、temp 目录清理、terminal/git/关窗批准/skill 归属回收；**常驻 workspace/session runtime 照跑**（`detach_owner`）。再次打开窗口或工作区按 rebind 复用同一 runtime（新 owner + 新 generation） |
| sidebar 侧栏工作区菜单 →「停止运行」（**只有活 runtime 行才出现**；确认弹窗列出工作区与该工作区的运行状态，含「有回合正在跑」的提示） | 数据面 `workspace_close {workspaceId}`：只停该工作区名下的 runtime（进程组终止并 reap、child registry 条目落清），registry row 保留，窗口随后就是既有的 stopped-session 状态（host 发布 `runtime_stopped`，绿点与队列 pill 随进程消失）。当前工作区也允许停（与「从列表移除」不同）。`workspace.remove` 不做这件事，保持纯列表移除 |
| ⌘Q 退出（`keepRunningAfterQuit=false`，默认） | 优雅停止：`daemon.stop` 返回 **accepted**，app 再阻塞等到**确认进程真的退出**（pid + 进程启动时间身份校验，超时后 SIGTERM→SIGKILL 升级）；RPC 断连本身不算完成 |
| ⌘Q 退出（`keepRunningAfterQuit=true`） | daemon 与 agent 存活；重开 app 接回现场（含运行中的 turn） |
| 设置 → Restart daemon | app 管理的**替换事务**：确认弹窗列出正在跑的 agent → `daemon.stop` + 确认旧实例已退出 → 只 spawn 一个替代实例 → 等 ready 并取得 lease → 重建每个窗口的 capability 与绑定 → 把每个 WebView 受控迁移到新 origin（一次性导航许可；允许受控重载）→ **session 路由视图降级为 landing**（重启排空全部 runtime，旧 session 路由只会指向死 runtime），其余路由原样恢复。事务在 daemon 换代成功后即返回：窗口迁移逐窗异步，单窗 destroy 或重建任一步失败、label 5s 内不释放 → 该窗先**显式释放本窗的迁移绑定**（`owner.detach`；label 唯一性不放宽，registry 仍拒绝已被占用的 label）再铸 landing owner，在 landing 路由重开并提示（`?migration=landed`），既不阻塞 `daemon_restart` 调用方，也不丢窗；landing 也开不出来则记为 Lost，由零窗兜底再试一次 landing（此时没有窗口会拿不到下一次退出请求）。保存窗口几何是 best-effort：失败只告警，**不**触发降级。上一代迁移批次仍在途时，新一次重启在任何动作之前被**可重试地拒绝**（前端 `restartFailed` 显示原因，旧批次结束后重试即成功），避免两代迁移任务在同一个 label 上重叠 |
| app 被 SIGKILL / 崩溃 | admin 连接断开即标记该 attachment 死亡（短宽限）：撤其 capability、释放其窗口 label、执行与 detach 相同的归属回收；常驻 runtime 不动。重开 app 为这些 owner 重新签发，session-prepare 把「死 attachment 或已 detach 的 owner」名下的 runtime **原子 rebind** 到新 owner + generation；活 attachment 拥有的 runtime 永不被抢 |

启动序（管理权在 app）：只读探测（实例文件 + 实例一致性校验 + `kill(pid,0)` + `GET /health`，**从不打开 admin 连接**）→ 未运行则 detached spawn（独立进程组，不进任何 kill-on-exit 名单）→ 等 ready（15s 超时，错误带 daemon 日志路径）→ 版本或 `buildId` 不匹配则**先取得 lease 再 stop、再重拉**（取不到 lease 就不动别人的 daemon）→ attach（`admin_hello` 取得 manager lease，第二个 live manager 被拒，在位者不受影响）。

- **实例文件**：`<data_dir>/picot-daemon.json` — `{pid, processStartTime, hostOrigin, adminOrigin, adminToken, startedAt, version, buildId, manager{pid, processStartTime, startedAt, appVersion, buildId}}`。只由 daemon 写（tmp+rename 原子，临时文件以 0600 **创建**、父目录 0700）；token 不进日志与错误文本；adoption 是 daemon 授权的动作（hello → 授权 → daemon 重写文件），app 绝不改写该文件。身份校验统一用 pid + 进程启动时间（与「子进程注册表与孤儿清扫」同一纪律）。
- **单实例**：`<data_dir>/picot-daemon.lock` 文件锁；重复启动立即退出并复用现有实例。已有存活 manager 时第二个 app 收 `BlockedByOtherApp` 并退出，**绝不踢掉在位 manager**。
- **端口与 origin**：数据面与 admin 均临时分配（bind 0），daemon ready 后把两个 origin 写入实例文件；app 读到 origin 才造窗与连接。
- **退出与信号**：daemon 自身安装 SIGTERM/SIGINT/SIGHUP 处理，5s 宽限；超时不清理子进程注册表，交给下一次 daemon 的 `sweep_orphans` 收拾。app 侧同样捕获 SIGTERM/SIGINT/SIGHUP（SIGKILL 不可捕获），三条信号与 ⌘Q 走**同一条**退出流程（见下）：`=false` 停 daemon 并确认进程真的退出，`=true` 只断连接；信号路径的宽限是 20s（覆盖 waiter 的 10s 判定 + 两次 2s 升级），超时仍退出且保留子进程注册表。
- **daemon 二进制与开发链**：sidecar 随 .app 打包（`Contents/MacOS/picot-daemon`，详见「macOS-first」）。dev 链路：`bun run dev` 与 `tauri.conf.json` 的 `beforeDevCommand` 都会先 `bun run build:daemon`（两处重复是有意的：Tauri 只在直接 CLI 调用时跑 hook，见 `scripts/build.sh` 的 `run_prebuild` 说明）。启动路径只有一条：app 经 `DaemonManager::ensure()`（探测 / 版本与 buildId 比对 / detached spawn / attach）拿到 daemon——开发期曾存在的进程内模式（及其环境开关）已在 T12 删除，启动路径不存在第二条。
- **退出策略（T8 已落地）**：`keepRunningAfterQuit` 存在 app 私有文件 `app_config_dir/picot-daemon-settings.json`（0600、原子写；缺失或损坏 → warn + false，不阻塞启动），app 进程独占读写，daemon 不感知；改值只写文件，不触发 daemon 任何动作（spec §3.2.2）。退出流程由 `RunEvent::ExitRequested`、`RunEvent::Exit` 与 SIGTERM/SIGINT/SIGHUP 三个入口驱动，**同一份流程且幂等**（进程级状态机，重复触发只 drain 一次）：`keepRunningAfterQuit=false`（默认）→ `daemon.stop`（**accepted**）→ 等 `ExitWaiter` 按 pid + 进程启动时间**确认**退出（10s 判定，超时 SIGTERM→SIGKILL，RPC 断连不算完成）→ 未确认时保留孤儿证据（app 绝不删 instance file，日志给出 daemon 日志路径）；`true` → 只断 admin 连接，daemon 与 agent 存活。
- **「正在停止」splash 的可达性（T8 实测事实）**：`RunEvent::ExitRequested` 只在「全部窗口关闭」或显式 `app.exit()` 时到达，splash 只在这条路径可见。macOS 的 ⌘Q 是 muda 预置 Quit 项的 nil-target `terminate:` 选择器 → AppKit 直接终止 app，tauri 只收到 `RunEvent::Exit`（tao `applicationWillTerminate` → `LoopDestroyed`），因此 ⌘Q 路径**无法**先画 splash；两条路径跑的是同一份退出流程，行为一致，只是 ⌘Q 没有视觉反馈（T13 手工矩阵据此断言）。
- **手工清理入口（崩溃/强杀后的运维兜底）**：daemon 与 app 的进程组分离（`process_group(0)`），`kill -9 Picot` 后 daemon 按设计存活，app 下次启动会按 version/buildId 探测并替换它。需要人手停掉时，发行包内附带清理脚本：macOS 为 `Picot.app/Contents/Resources/cleanup-picot-daemon.command`（可双击，亦可用 `--dry-run` 只查看），Windows 为与 `Picot.exe` 同级的 `cleanup-picot-daemon.bat`（调 `.ps1`）。两者都读 `<data_dir>/picot-daemon.json` 的 `pid`，**先证明该 pid 仍属 `picot-daemon`**（PID 复用即拒绝并保持文件不变），默认交互确认；先请求优雅退出、超时才对 daemon 自己的进程组强制终止，确认进程消失后才删 instance/lock；`picot-daemon.log` 始终保留，脚本也从不读取或打印 `admin_token`。Windows 发布版现在也打包 daemon sidecar（`bundle.externalBin` 写在平台子配置 `src-tauri/tauri.windows.conf.json`），故脚本在缺失 instance file 时如实报告「无需清理」。
- **macOS-first（Phase 1 出身）**：sidecar 打包最初只覆盖 macOS（arm64/x64 DMG）；Windows 发布版同样打包 daemon sidecar（`bundle.externalBin` 写在平台子配置，macOS 为 `src-tauri/tauri.macos.conf.json`、Windows 为 `src-tauri/tauri.windows.conf.json`），由 `scripts/build-daemon-sidecar.sh` 按目标三元组构建并暂存（Windows 可执行文件带 `.exe` 后缀）。**daemon sidecar（T11）**：`bundle.externalBin` 写在 `src-tauri/tauri.macos.conf.json`（平台子配置，仅 macOS 构建会 merge），因为 Windows/Linux 的 bundler 会按各自的 target-triple 找同名文件，写进基础 `tauri.conf.json` 会直接让它们构建失败；三元组文件 `src-tauri/binaries/picot-daemon-<triple>`（已 gitignore）由 `scripts/build-daemon-sidecar.sh` / `./scripts/build.sh mac-*` / `beforeBuildCommand` 产出，bundler 复制进 `Picot.app/Contents/MacOS/` 时去掉三元组后缀——正是 app release 分支 `resolve_daemon_binary` 解析的路径。该文件也是 app 包 `build.rs` 每次 cargo 调用的前置条件（缺失即报 `resource path ... doesn't exist`），与 `resources/pi` 同类。

- **版本同步**：Picot app、`picot-host` 与 `picot-daemon` 的 package version 保持一致；`scripts/release.sh` 同步更新 Cargo manifests、`package.json`、`tauri.conf.json` 与两份 lockfile。daemon 身份校验会比较 app 与 daemon 的版本及共享 buildId。
### Phase 1 不变量

1. **零数据面 Tauri command**：WebView 的生产路径全部走 `/v2/ws` 与 HTTP；`invoke_handler` 里唯一的 command 是 daemon 管理三件套（`daemon_status` / `daemon_set_keep_running` / `daemon_restart`），每条都在 `permissions/default.toml` 显式声明，并校验调用窗口 label 属于 app 自己的窗口账本——不依赖 `windows:["*"]` / `core:default` 之类通配。
2. **关窗 = detach**：窗口销毁不再直调 `stop_for_owner` / `stop_for_window_destroy`；停某个工作区 runtime 需要显式动作（sidebar 工作区菜单的「停止运行」→ 数据面 `workspace_close`，有活 runtime 时先确认）。`workspace.remove` 保持**纯列表移除**语义：行消失，agent 照跑。
3. **loopback-only**：`HostServer` 与 admin listener 一律只绑 `127.0.0.1`，**与持久化偏好无关**（旧 `mobile.lanAccessEnabled` 行即使残留也被忽略）；LAN 移动访问由 Phase 2 relay 取代（§4.4），daemon 永不监听 LAN 与公网。

## 启动流程（native runtime）

```rust
// main.rs: setup_daemon_runtime
// daemon 是唯一宿主：app 经 DaemonManager::ensure() 得到进程，
// 连它的 admin listener，再无进程内分支。
```

1. 启动恒进 native 路径（历史上的 `PICOT_RUNTIME=native` 构建门禁已不存在）；app 先确保 daemon 存在，再打开 landing 窗口
2. **冷启动进 landing**：不注册默认工作区、不预创建 session、不派生 Pi 进程，registry 在启动期零改动（2026-09-03「冷启动一律以 ~/.pi/tmp 为 workspace」决策已废弃）。冷启动仍零派生；landing 配置面（Models/MCP/高级配置/软件包技能/advisor）按需懒派生 bridge 服务 runtime（`NativeRuntimeType::Config`：sessionless+toolless，cwd `~/.pi/tmp`，不注册工作区，global-only，经 `ephemeral_command` 通道定址，transition commit sweep 一并回收——见 `2026-09-18-landing-bridge-runtime-design.md` v2）。该 runtime 的扩展集是固定的：spawn 传 `--no-extensions`（跳过全部发现式/配置式/内置扩展），再显式 `--extension` 加载 picot-bridge 与四个 builtin（`builtin:mcp`、`builtin:llama.cpp`、`builtin:codemode`、`builtin:tool-search`），用户包一律不加载，配置面语义与完整加载逐一比对相等（catalog/OAuth 能力/skills inventory/MCP 列表/扩展设置读写）；因此任何由扩展注册的 Pi flag（如 pi-lens 的 `--no-lens`）都不可用于该 runtime。owner 以 `TemporaryKind::Landing` 创建（label `native-landing`；canonical home 仅作 owner 记录占位，永不为 workspace 身份、scope 或授权输入）
3. `NativePiManager` + `HostServer`（loopback:0 绑定）与 host 栈其余状态全部在 `picot-daemon` 内构造（`DaemonState::start`），app 只做探测 / spawn / attach
4. 打开 landing 窗口加载 `{origin}/`；WebView 在 bootstrap 期分叉加载 `landing.js`（仅构造 transport、sidebar 四 seam、transition controller、landing notice 与 landing 版 Quick Chat，不建任何 chat-lifecycle 对象）。首次进入工作区必为跨工作区原地切换（prepare → commit → navigate，overlay 换屏）；workspace 的 `same`/`cross` 分类按 owner 的 Registered 绑定派生，Landing owner 永不 same（即使占位 home 本身是已注册工作区）
5. landing owner 首次 commit 后重绑为 Registered owner；窗口销毁清理、New Session 菜单状态与 Cmd+N 派发一律按 owner 注册表记录判定，不按 label 前缀（label 终身不变，非状态信号）
6. workspace 权威性为 Registered-only：Git、terminal、文件/数据 scope、项目级 config/skills 与 Side Chat 拒绝 Landing/Temporary owner；Quick Chat 是唯一 landing 例外（自带一次性 temp cwd，显式准入路径单独测试）
7. 用户自 landing 经 sidebar 进入工作区：session 行选择 / 工作区 `+ New Chat`（零会话工作区唯一入口）/ 添加项目后导航 / Focus 四条 seam 全部路由到 `enterWorkspace`
8. **macOS 触控板三击兼容层**：`public/bootstrap-entry.js` 在 native 启动时安装 `public/ui/macos-tap-click.js`——针对 WebKit Bug 219670，仅在输入框聚焦且同一按钮的鼠标事件时间戳明确倒序时补发点击，不改动正常鼠标与键盘输入。上游修复 WebKit/WebKit#76581 尚未合并；受支持的 macOS 均包含该修复后移除此兼容层。

## 网络路径

| 路径 | 协议 | 授权 | 用途 |
| --- | --- | --- | --- |
| `/` | HTTP GET | desktop capability init script（owner 感知由 `/v2/ws` hello 承担） | native 冷启动 landing 页；非 native 浏览器行为不变 |
| `/v2/ws` | WebSocket v2 | desktop capability（hello 握手） | 前端 ↔ 运行时通信 |
| `/v2/bootstrap` | HTTP GET | desktop capability（header） | 获取 RuntimeTarget |
| `/workspaces/:wid/:sid` | HTTP GET | 路由参数校验 + bootstrap 鉴权 | existing shell 入口 |
| `/api/*` | HTTP GET/POST | desktop capability（`x-picot-desktop-capability` header） | 兼容路由（owner-aware） |
| `/health` | HTTP GET | 无 | 宿主存活探针 |
| `/v2/session-export/:token` | HTTP GET | 一次性令牌（owner + generation 绑定） | 会话导出流 |
| `/v2/paste-offload` | HTTP POST | desktop capability | ≥4 MiB paste 卸载 |
| `/v2/auth/exchange` | HTTP POST | 配对令牌（5 分钟 TTL，一次性） | pairing token → device token |
| `/v2/mobile/status` | HTTP GET | device token（Bearer） | 配对设备只读状态（v1 仅 liveness） |
| `/pair.html` | HTTP GET | 无（pairing 前唯一 surface） | 手机配对页 |

### 入站帧验证契约

`transport_limits.rs` 对入站帧按业务类别设逻辑上限（区别于 16 MiB 的 WS 物理帧上限）：
runtime command 8 MiB、data request 256 KiB、host request 256 KiB。runtime command 上限
以完整 WS 帧序列化字节为准（`host_router::validate_runtime_request`），超限返回
`command_too_large`；前端将其映射为「消息过大」提示并原样保留 composer 文本与附件。
多图 prompt 的图片以 base64 内联在命令里，这是该上限按 MiB 而非 KiB 设定的原因。
调整上限时必须同步评估：物理帧上限（16 MiB）、内嵌 Pi 的 RPC 帧上限（16 MiB）、
以及 Pi 自身的图片输入预算（默认单图 4.5 MiB 编码后）。

Info panel 的旧磁盘回退（`read_session_tree` 带 `view: "info"`，仅旧 host/Task Debugger 路径）单独受 8 MiB 序列化快照预算约束（独立常量，数值同主聊天 transcript 预算）：预算内原样返回；超预算先锁定 leafId 及全部可达祖先（含隐藏条目），剩余预算从最新往回按整组保留非活跃条目——候选与其回连锁定链的全部未保留祖先（含隐藏条目与 JSON 分隔符）一起计费，整组放不下即停，绝不返回断链或伪造根节点；祖先链本身超预算时只保留行渲染预览字段，仍超限则返回明确错误。不带 `view` 的请求（Task Debugger）响应不变。截断快照（`truncated: true`）在面板显示「部分历史内容未加载」、省略可能不完整的分支轮数且不提供 Resume（局部树的末端不是真实分支叶子）；下一次全量刷新清除截断标记。已确认会话文件时回退只读该文件（`sessionFile` 锁定 + Pi 持久会话 ID 校验文件头，不匹配明确报错、不悄悄换文件，路由运行时 ID 永不充当文件头 ID）。
Info 轻量元数据树（`read_session_tree_meta` 数据 op，2026-12-16 Info 缺口补齐）：仅走 `data_request`，不进 host/config op 白名单；旧 `read_session_tree`（含 `view:"info"`）与 Task Debugger 契约不变。授权、阻塞许可（2 并发）、连接取消、文件句柄校验与分页 op 相同：桌面用 owner registry 当前绑定与 generation，配对设备绑定当前 device view workspace/generation，镜像校验只读 runtime 集合；每次在排队前、取许可后、回包前复核，`sessionFile` hint 仍严格校验（不匹配 `session_file_mismatch`，不回落换文件）；`open_session_file_validated` 固定同一打开句柄（regular `.jsonl`、bucket containment、限长 256 KiB 首行头、持久化 ID 与 canonical cwd），扫描后复核路径 inode 与句柄版本（变化报 `session_file_changed`）。叶由 host 的 `RuntimeLeafResolver` 解析：live runtime 只接受与已校验文件/持久 sessionId 匹配的 Pi 叶锚点，未知一律 `leaf_unknown` 不猜磁盘尾；冷读用 reader 的 last valid non-header 叶。流式元数据扫描按 64 KiB 前向块读取，只提取 id/parentId/type/role/stopReason、首行文本预览（≤200 字符，与面板 `firstLine` 一致）与图片标记，巨型 content/base64 经计数跳过不进入 `String`/`Value`；字段顺序任意，支持转义/UTF-8/CRLF/跨块文本块拼接；完整合法末行（无 LF）可接纳，半行尾不作节点/叶并以 `truncated: true` + `damage:{kind:"truncated_tail",offset}` 明确标记；v1 无父链、缺父、前向引用、环、重复 ID、终止行损坏分别显式 `unsupported_v1`/`broken_chain`/`node_damaged`，不发假树。响应条目投影仍按 8 MiB 完整信封预算（`maxBytes` 可夹取）原子装树：锁定活跃祖先链（含隐藏节点），剩余预算从最新往回整组保留非活跃条目（互不拆链）；`truncated: true` 表示预算截断或跳过损坏尾。前端 `refreshInfoTree` 在 `hello_ack.capabilities.historyPaging` 为真时只调用该 op，不再首发 `get_entries`，失败明确清行并显示 `infoPanel.historyLoadFailed`、不伪造空态、不回落全量树；隐藏 Info 仍不请求；旧 host 无能力位保留旧 `get_entries`/`read_session_tree` 路径；Task Analysis 的历史重建在分页 host 上延迟到其对话框打开时，打开 Info 不产生 `get_entries` 全量调用。
主聊天磁盘 transcript（`read_session_messages`）同受 8 MiB 预算：从最新往回保留，最新一条即使单独超预算也以显式预览返回（图片数据省略为文本占位、长字符串截断并标记，保留 role/entryId），不再把整条原文塞进回复撞 16 MiB 帧上限；条目大小按结构计数（不构造序列化副本），出站帧仍在 `outbound_message` 做一次精确序列化即校验。会话文件身份校验（prepare 的 `persisted_session_id_for_workspace`、路径 hint 的 `session_file_path_by_path`）只读首行 header 的 id/cwd（canonical containment 不变），不再全文件扫描。transcript/tree 读取在 `spawn_blocking` 执行。Pi 回包超过桥帧上限时，桥立即以 `frame exceeded` 错误完成对应 pending 请求（reader 在换行处重同步，后续请求不受影响；id 无法归因时失败全部 pending）；快照的 `get_messages` 因此失败时降级到有界磁盘 transcript，Info 沿既有路径回退磁盘预算快照并记住该会话跳过 live 全量请求。
主聊天磁盘历史真分页（`read_session_messages_page` 数据 op，2026-12-16 Task 2）的现行契约：仅走 `data_request`，不进 host/config op 白名单；旧 `read_session_messages`、Task Debugger/导出与 v1 会话契约不变。请求模式为 initial（可选不可信 `sessionFile` hint，校验失败明确报 `session_file_mismatch`，不回落换文件）、`before`（更早）或 `after`（更新）游标、`entryId` locate（未加载活跃条目定位一页，非活跃/不存在分别 `entry_not_active`/`entry_not_found`），`before`/`after`/`sessionFile`/`entryId` 互相约束（不同方向游标互斥）。服务端夹取 `maxTurns`：initial/locate 5、ordinary before/after 2（未完成 initial/locate/游标扫描续点保持原模式预算）；`maxBytes` 上限 8 MiB，按含 host 信封的完整序列化帧精确计量（`budget_too_small` 明确拒绝，不出半帧）。游标为 daemon 内存随机 32 字节 hex 不透明令牌，配额 512 + TTL 600 秒，单次消费（重放/过期/错主体一律 `invalid_cursor`）；绑定 principal、workspace generation、持久化文件身份与版本/committed EOF、live runtime/branch 占位代、下一期望父 ID 与单调扫描偏移。首次确认后固定同一打开文件句柄（regular `.jsonl`、工作区 bucket containment、限长 256 KiB 首行头、持久化 ID 与 canonical cwd），后续页不换文件；追加、截断、替换或可观测改写以 `cursor_file_changed` 失效。每次请求在排队前、取得阻塞许可后、回包前复核当前授权：桌面取 owner registry 当前绑定与 generation（非 hello 旧快照），配对设备取当前 device view 的 workspace/generation（本次方案 A，仅该分页 op 收紧），被接管窗口须仍在 runtime 的只读 mirror 集合且实例稳定；撤权/切换/接管变化返回 `unauthorized_target` 或使游标失效。扫描/物化在专用 2 并发 blocking 信号量上执行（`spawn_blocking`，许可随任务释放）；连接断开（取消标志+watch）或 2 秒截止时块间中止并丢弃迟到回包；超时返回 `status: "in_progress"`、`hasMore: null` 与续点游标，不伪装 EOF、不回到同一偏移重试。live runtime 绑定但尚无 Task 3 Pi 叶锚点时返回 `leaf_unknown`，不猜磁盘尾；不引入全量 `get_messages`/`get_entries` 兜底。响应携带 `before`/`after` 与 `hasMore`/`hasNewer`；窗口保留 turn 锚点以支持连续的双向分页，前端定位旧页后可向上滚动加载更早页、向下滚动加载更新页直至最新。
Pi 权威叶锚点与持久化检查点（2026-12-16 Task 3 前半）：`picot-bridge` 扩展监听 `session_start`/`session_tree`/`turn_end`/`agent_end`/`agent_settled`/`session_compact`，经内部 `__picotLeaf` notify 标记上报叶（`leafId` 缺失=unknown、`null`=显式空分支、字符串=known）、`sessionFile`/`sessionId` 与 `turn_end` 的持久化 `messageEntryId`/`toolResultEntryIds`。host event pump 消费该标记、不转发原始 notify，按 exact runtime instance 更新内存锚点：`session_tree` 递增 branch generation，sessionFile/sessionId 变化（Fork/Clone/Switch/New 含同进程）重置 generation/文件身份，`turn_end` 记录已落盘 checkpoint；随后以清理后的 `session_leaf` runtime_event 广播（只读叶元数据，owner 与已获准只读 mirror 订阅者都能看到，不含命令权）。`read_session_messages_page` 的 live resolver 只接受与已校验打开文件及持久 sessionId 匹配的锚点，缺失/不匹配一律 `leaf_unknown`，冷读磁盘叶仅用于无 live runtime；`picot-config navigate_tree` 成功回包附带 `leafId`/`leafState`。Pi 1.10.0 源码核对：常规消息 `message_end` 事件早于 `appendMessage` 持久化，故不以其作 entryId 依据；`turn_end` 扩展事件带 Pi 已解析的持久化 entry ID（`_dispatchTurnEndBoundary`），是当前可证明的持久化检查点。主聊天前端两层模型（订阅先行、有限缓冲、resync 替换 live 活动 turn、只用稳定 entry ID 去重）与移除 `get_messages`/`get_entries` 全量兜底已由 Task 4 前端改造落地。
Task 3/4 接线现行状态（2026-12-16）：`runtime_snapshot` 不再调用 `get_messages` 或携带 transcript（只保留 lifecycle/pi 元数据）；主聊天在 `hello_ack.capabilities.historyPaging` 为真时统一通过 `read_session_messages_page` 加载/翻页（初始 5、older 2，`status:"in_progress"` 按 `retryMode` 续扫并由 host cursor 夹取），gate 改为服务端分页按钮（诚实 loading/load older 文案、四语 key `messages.loadingOlderHistory`）并保留 96px 自动上滚、滚动锚点补偿与程序滚动回声抑制；旧 host 无能力位时保留旧路径兼容。older 页到达走独立增量 prepend（只渲染新页 turn 并插入 gate/首个 turn 之前，保持旧 DOM 节点、锚点补偿、turnRegistry 顺序与 same-turn 去重；不再整页重建）；主聊天 `session_leaf` 事件驱动分支/文件重置与校验点尾页重取（首个可用叶锚点、`session_tree` 分支切换与 `event_sequence_gap` 立即重取；普通 turn_end/agent_end/agent_settled checkpoint 在 agent 运行期间仅保留待对账标记，到权威 `agent_settled` 关闭 live turn 后、排下一条 follow-up 前合并为一次尾页重取；跨入新一轮运行的在途重取按 loadToken 作废并重新挂起；历史工具卡不触发 scrollToBottom，仅实时工具卡跟随底部），原始 live 事件进入 `HistoryPageState` 有界缓冲，`session_tree` 不再触发 snapshot 全量重同步；Info 点击未加载 entry 走分页 op `entryId` locate 并滚动，非活动分支仅提示（`infoPanel.entryNotOnActiveBranch`）；Info 显式打开/刷新走 `read_session_tree_meta` 轻量树（见上文），隐藏时不请求，Task Analysis 历史重建延迟到其对话框打开。live 活动尾与磁盘页采用 `resync` 尾页重取并按稳定 entryId 合并（见下文补记）。
checkpoint 或事件断序后，`HistoryPageState` 只在新尾页和旧窗口的后缀按 entry ID 连续重叠时保留旧前缀与其 `before`。游标失效或窗口不相接时，以确认的新尾页重建窗口。分页去重后即使没有新条目，只要游标仍在推进就允许继续翻页。`omitted` 表示已载入的内容有省略，聊天单独提示；`hasMore` 只表示还有更早的页。Info 与导航栏都通过主转录区 `#messages` 定位。未装配的分页条目按 entry ID 请求 locate；续扫始终保留目标，较新的点击、返回最新或会话身份变化会使旧请求失效。搜索定位补齐（2026-12-16）：`search_sessions` 改为有界流式 JSONL 文本扫描（64 KiB 块；字段乱序、转义/UTF-8/CRLF/跨块、图片 base64 与非文本块跳过、缺失/损坏行按旧语义跳过，不构造整行 String 或 `serde_json::Value`，176 MiB 合成探针最大缓冲 64 KiB），搜索结果及每个 match 兼容新增真实 `entryId`（保留 `role`/`snippet`/`sessionId`/`sessionName`/`firstMessage`/`fileName` 等字段；每会话 3 条与全局 30 条限制沿用）；sidebar 搜索结果保留并传递 `entryId`，分页 host 点击后待会话采纳与初始分页完成后通过 `read_session_messages_page` 的 `entryId` locate 目标页并滚动对应 turn（已加载命中不重复请求；非活动/不存在/加载失败复用 Info locate 提示且不伪造空结果；stale 或切换会话丢弃待定位；旧 host 走旧历史路径不触发分页 locate），搜索本身失败显示四语 `sidebar.searchFailed` 并清除过期结果行。真实内嵌 Pi 1.10.0 隔离 interleave smoke 已验证（2026-12-16）：`scripts/smoke-pi-rpc-interleave.js` 在独立临时 HOME/agent/workspace/session/TMPDIR 与 127.0.0.1 假模型服务下启动真实 Pi 1.10.0 `--mode rpc` 和构建后的 `picot-bridge.mjs`，用进程内 probe 扩展证实常规 `message_end` 处理器运行时对应 entry 尚未落盘、`turn_end` 扩展事件的 `messageEntryId`/`toolResultEntryIds`/`checkpointLeafId` 与磁盘 JSONL 一致；Resume/Edit 取消不写盘不动叶、成功按目标移动叶（首个无父 user 得到显式 `leafId: null`）且不写盘；同进程 Fork/Clone/Switch/New 更换 `sessionFile`/`sessionId` 并更新叶（Pi 1.10 打开未迁移会话会先追加启动 `thinking_level_change`，首轮前追加 `system` 快照条目；二者作为链节点进入分页 `entries`，渲染层忽略非 message 条目）；`host_server::tests::native_smoke_real_pi_interleave_host_anchor_mirror`（`#[ignore]`）用同一真实 Pi 锚点验证 host 分页、branch generation 游标失效、显式 null 空页与只读 mirror 联合场景。接管只换授权：同一 runtime 上 desktop↔mirror 角色互换保留既有游标（`cursor_principal_matches`），不同 owner/generation/设备/runtime 实例仍 `invalid_cursor`；镜像接管后同文件同分支的锚点与已加载页不重置。
会话历史阈值分流与 legacy 截断自动升级（2026-12-18，取代上文「historyPaging 为真时统一走 paged / 快照永不携带 transcript」的旧接线口径）：host 以会话 `.jsonl` 规范文件大小决定 `historyMode`（`SESSION_PAGING_THRESHOLD_BYTES = 16 * 1024 * 1024`；`<= 16 MiB` 走 legacy，`> 16 MiB` 走 paged；本机 722 个会话中 715 个走 legacy、7 个走 paged）。`workspace_target_prepare`/`runtime_snapshot` 返回 `historyMode` 与 `sessionBytes`；legacy 快照沿用 `get_messages`（失败降级有界磁盘 transcript）并把 `messages` 放入 `state.messages`，paged 快照只给 lifecycle/pi 元数据且绝不调用 `get_messages`；主聊天 legacy 走原 `fetchDiskHistory`/本地五轮 gate/完整导航栏与 Info 旧 `get_entries`/`read_session_tree` 路径，paged 走 `read_session_messages_page` 单向最小分页（无 prefetch/双向/顶部横幅）与 `read_session_tree_meta` 轻量树。前端对 `hello_ack.capabilities.historyPaging` 为真的现代 host 增加 per-session paged override：legacy 主聊天 `read_session_messages`、Info `read_session_tree` 或 Pi 回包超限后降级的 `runtime_snapshot` 返回 `truncated: true` 时，前端按冻结身份（workspace/session/instance/file/seq）幂等升级该会话为 paged：记住 override（键含 workspace + session/persistent id + 已确认文件，隔离同 id 异 workspace/file）、清 legacy 缓存、调用一次 `loadPagedHistory` 初始页（5 turns），Info 可见时经 `read_session_tree_meta` 重载轻量树，替换 legacy 截断树。多个 truncated 来源并发只升级一次、只发一个 paged 初始请求；迟到/切换会话/A→B→A/文件不匹配的 truncated 不升级。override 在本文档生命周期内粘性优先于后续 host prepare/snapshot 的 legacy 标注，切走再切回同一持久会话仍走 paged 且不发起第二次 legacy 读取；升级后迟到的 legacy 快照（仍带 `messages`）被忽略，不覆盖分页历史、不重建旧内容、不重跑本地 gate。paged 轻量树自身的 `truncated`/`damage` 仍显示部分历史提示；旧 host 无 `historyPaging` 能力位保留原旧路径/truncated 语义不变。
导航栏的会话级历史索引与已装配的 turn 锚点分开。Legacy 从完整转录建索引，分页模式用 `read_session_navigation` 读取活跃分支的用户 entry ID 与首行预览，不加载原文。每个分片请求都沿用轻量树的授权、文件校验、权威叶与帧预算；续页的 `version` 绑定文件版本、运行实例和分支。WebView 完整收到同一版本后才更新导航栏，切换会话、关闭会话、新建会话或切换分支会使旧索引失效。Info 的轻量树仍独立报告截断或损坏，不用导航索引代替分支树。
历史刷新在途（live `get_entries` 或文件回退未完成）时，历史区显示四语本地化加载提示（`infoPanel.loadingHistory`，`role="status"`，不带百分比）：尚无树时不显示空态，同会话刷新保留已有行，切换会话在采纳时刻（不等快照）先清除上个会话的树、选中、展开与文件栏归属；加载与失败状态由刷新序号+前台身份守卫收尾，过期响应不改新请求的状态。双源失败不是空历史：清行并以四语 `infoPanel.historyLoadFailed`（`role="alert"`）提示加载失败（沿用面板刷新按钮重试，成功刷新后撤下提示）；「还没有消息」仅用于成功读到的空历史（含已确认新会话）。深树（数万节点）一律迭代投影（后序单趟计算分支计数/末位助手、显式栈遍历、定位父链访问保护），8 MiB 以下同样不耗尽调用栈；加载切换不销毁已渲染行节点，面板内焦点在重绘后按 entry/branch 恢复（`preventScroll`），面板外焦点不抢。
跨会话迟到操作一律按冻结身份裁决：Resume/Edit/Fork 与磁盘历史在发起时冻结 {workspaceId, sessionId, instanceId, 已确认 session file, 前台访问序号}，桥接确认与读回均复验；采纳新路由/实例或同实例确认新文件即递增序号失效（含 A→B→A），失效操作不改界面、不发命令。已接受的显式导航按原 runtime/file 保留「磁盘 tip 尚未代表 live leaf」标记，读回以 Pi live leaf 为准直至同分支新消息落盘，根前空路径（`leafId: null`）同样有效。历史折叠 gate 的监听、续批与定位回调绑定创建时 gate/control 并在清屏/显示 Welcome 之前统一拆除；揭示补偿的实际夹取落点记为程序滚动（scroll owner 按事件戳归属），补偿回声不触发第二次自动揭示。

### 兼容路由的唯一实现规则

`/api/*` 兼容条目是**冻结集合**：只允许继续服务已在 host 内实现的路由，不再新增 handler。
需要新能力时一律接 v2 面（`data_request` 数据 op 或 `broker_control` 控制 op），由
`host_router` 的 `current_registered_context` 做代数复核；在 HTTP 侧另写一份 handler 会
造成两份契约（已发生过的错位见 `docs/superpowers/specs/2026-08-30-p8-deletion-proof-audit.md`）。

已被 native 取代或 scope 移除的入口保留显式失败，避免静默 fallback：

| 状态 | 条目 | 响应 |
| --- | --- | --- |
| 退役（D8） | `/api/rpc` | `410 Gone` + `Deprecation: true` + 匿名 client-class 计数 |
| 已有 v2 等价 op | `/api/files/content` `/api/files/raw` `/api/file-mentions` `/api/paste-offload` `/api/open` `/api/git-branch` | `410 Gone`（`api_gone`）；前端改走 `file_read`/`file_raw`/`file_mentions`/`/v2/paste-offload`/`open_in_app` |
| scope 移除（P5/P6） | `/api/models-config` `/api/agent-config` `/api/agents-md` `/api/append-system-md` `/api/chat-config` `/api/chat-telegram/{op}` `/api/skill-install-{links,scan}` `/api/super-agent/{projects,tasks}` `/api/lan-qr` | `410 Gone`（`api_gone`） |

删除前置条件不变：D10 Stage 2+ 遥测需显示这些条目在两个稳定 release 周期内零命中。

**LAN 边界（Phase 1）**：`HostServer` 与 admin listener 一律只绑 `127.0.0.1`（loopback-only），**与任何持久化偏好无关**——旧的「设置 → Mobile Access」（`mobile.lanAccessEnabled`）已随 Phase 1 移除，残留偏好行被忽略、不生效。配对与 device token 机制（`RemoteAuth`、`/v2/auth/exchange`、`/pair.html`）保留在 host 侧，但在 loopback-only 下没有远程可达路径：它们是 Phase 2 relay 复用的既有资产（§4.4）。远程访问一律走 daemon **出站** relay + E2EE（见「远程访问」章节），daemon 永不监听 LAN 与公网。**落地细节（T6）**：设置页的 Mobile Access 卡片与 `public/settings/mobile-access.js` 一并删除；`mobile_access_info` 恒返回 `enabled:false` + 空 `lanUrls`（`enabled` 是事实陈述而非开关），因此工具栏「Open on Mobile」QR 入口（`public/lan-qr.js`）恒隐；`mobile_pairing_create` 不再有 LAN 偏好门禁（它由 desktop owner 授权，token 在 relay 到来前无可达路径）。回归测试：`src-tauri/crates/picot-host/tests/daemon_boot.rs` 以旧偏好 `mobile.lanAccessEnabled=true` 启动，断言 host 与 admin **双** listener 的绑定地址均为 loopback 且非 loopback 地址不可达。

## 远程访问（relay 出站 + E2EE + 配对）

> Phase 2 已落地（spec `docs/superpowers/specs/not-started/2026-10-17-relay-phase2-pair-device-design.md`，母 spec `implemented/2026-09-20-persistent-daemon-relay-design.md` §2/§4）：daemon **出站**连公司 relay，配对设备经 E2EE 数据面以 owner 同权操作数据面；管理面与 admin 通道永不经 relay 开放。本章是现行实现契约。

### 模块归属

relay 全部代码在共享库 `picot-host` 的 `src/relay/`，由 `DaemonState` 持有（`RelayController`）并按持久化偏好拉起。归属理由：E2EE 解密后的帧必须喂进 `host_server` 的会话管线，同进程注入零跨进程协议；零 Tauri 守卫（`scripts/check-daemon-no-tauri.js`）自动覆盖新模块。会话管线入口已泛型化（`run_session`，axum upgrade 路径与 relay 适配器共用同一管线），模块划分照母 spec §4.1：

| 模块 | 职责 |
| --- | --- |
| `relay/e2ee.rs` | daemon identity（Curve25519 keypair + serverId；load-or-create 在 store 互斥锁内完成、并发首建唯一；损坏行拒绝启动、绝不静默重键）、NaCl box（RustCrypto `crypto_box`，与 Paseo tweetnacl wire 兼容：密文文本帧 = `base64(nonce[24] ‖ ciphertext)`）、握手帧与拒收面（全零共享密钥、低阶/全零公钥、错误长度、非规范 base64、截断、篡改——一律断连，不进会话管线） |
| `relay/pairing.rs` | offer 编解码（Paseo v2 schema + `pairingToken` 加法扩展，一扫码完成信任锚+认证）、`#offer=` fragment URL、endpoint 常量与 env 覆盖 |
| `relay/transport.rs` | control/data socket 与生命周期：重连退避 `min(30s, 1s×尝试次数)`、ping 10s / 30s stale 强断、8s control ready 超时、10s 握手超时、`sync` 对账（relay 推全量 connectionIds，daemon 补开缺失 data socket、关多余）、容量边界 |
| `relay/controller.rs` | 生命周期门面：`relay.enabled` 持久化（先铸 identity 再落 flag）、transport 启停、状态视图、offer 铸造 |
| `relay/smoke_client.rs` + `examples/relay-smoke-client.rs` | 一次性 CLI 冒烟客户端（offer→E2EE→配对→数据面探针），不进产品路径 |

### 出站方向（唯一新增网络面）

daemon→relay 出站：一条 control socket（`wss://<endpoint>/ws?serverId=…&role=server&v=2`）+ 每 client 一条独立 data socket。relay 只是密文转发器，**不受信**；daemon 不新增任何入站监听——host 与 admin 双 listener 仍硬锁 `127.0.0.1`，LAN/公网监听永不出现。TLS 用 native-tls（复用 reqwest 既有栈，无第二套 TLS 实现）：标准服务器证书链 + 主机名（SNI）校验，信任锚 = 系统信任库，不自定义根、传输层不做 TOFU；`PICOT_RELAY_TLS=0` 是连本地 mock relay 的 dev 覆盖。传输层 TLS 只挡被动嗅探与错误连接，应用层信任锚是配对 offer 里的 daemon 公钥。endpoint 默认常量 `paseo.021521.xyz:443`，`PICOT_RELAY_ENDPOINT` 覆盖（dev/自建），UI 只做开关与 Pair Device、不做 endpoint 编辑。

### E2EE 边界

- **握手前零处理**：data socket 在 `e2ee_hello`（客户端临时公钥）→ `e2ee_ready` 完成前，任何帧不进会话管线（丢弃并断开）。
- **每连接独立共享密钥**：X25519 ECDH（daemon 私钥 × 该客户端连接的临时公钥），连接间互不复用。
- **私钥隔离**：identity 与 `relay.enabled` 存 SQLite `relay.*` **保留命名空间**——公共 `pref_get/pref_set/pref_delete/pref_list` 对 `relay.` 前缀一律拒绝、list 结果过滤（与 `runtime.*` 同款守卫）；专用内部接口仅供 host 内部调用，不经任何 RPC 暴露。私钥不进日志（redacted Debug）与任何返回面。
- **relay 可重放/乱序/丢弃密文帧**：NaCl box 无序号，v1 不做反重放窗口（与 Paseo 同级，已接受风险）：重放 pairing hello 无效（token 一次性）、重放 runtime_request 重复执行一次命令、重放事件帧是冗余渲染。E2EE 保证机密性与完整性，不保证新鲜度。

### 连接身份与准入矩阵（Gate B）

三 ID 不混用：hello 的 `clientId` 是声明 ID（客户端自报，只作展示/日志）；relay 分配的 `connectionId` 是路由 ID（transport 层「connectionId ↔ 会话任务」映射）；host 分配的内部连接 ID（`relay:<uuid>`）是 `HostRouter` 注册键——重连即新 ID，同名声明不覆盖、旧连接清理不误删新连接。relay 会话只接受 `clientType:"remote"` 的 hello：relay 通道上的 desktop hello 一律拒绝（本地 owner 通道只可能是 loopback，带本地 capability 也算伪造）。

**device principal**：pairingToken 铸造时记录铸 token 的 desktop owner，exchange 消费时把 owner 写进 device token 记录——一枚 deviceToken 天然归属一个 owner，不需要运行时猜。准入与 desktop 落同一份纯判定（`host_router::admits`，principal class × request face），不打旁路补丁：

| 面 | desktop owner | remote device principal |
| --- | --- | --- |
| runtime_subscribe / runtime_request / snapshot / capabilities | 现状 | 放行：owner 绑定 + 该 owner 现注册（**registry 逐帧复读**：owner 注销/代数切换即失效）+ live runtime 归属匹配 |
| data_request（owner 全局面 + workspace 绑定面） | 现状 | 同 desktop 规则；workspace 绑定面按 owner 当前注册工作区比对 frame 的 `workspaceId`（同一复读） |
| host_request / host_control（管理面） | 现状 | **永拒 `forbidden_class`**——通道级隔离，与 owner 绑定无关，对 Remote class 是永久拒绝 |
| admin RPC 与 Pair Device ops | 仅 app 进程（loopback admin channel） | 永不可达：admin listener 只绑 `127.0.0.1`，relay ops 经 Tauri command + 窗口账本校验转发，不经数据面 |

资源回收：remote 会话是订阅者/请求方，不拥有 runtime 进程；断开走既有 disconnect 清理（订阅、写任务、pending 帧）。**不冒充 Desktop**：不借 desktop hello 类型、不造 capability 绕过。

### 生命周期与撤销

- `relay.enabled` 持久（保留命名空间），默认 false、显式启用；daemon 启动序按 flag 自动拉起 transport（同一 identity 跨重启不变，keypair 不轮换——轮换语义 = 全部设备重新配对）。enable 先铸 identity 再落 flag：损坏的 identity 行让 enable 失败、存量状态不动，修复路径 = 手动删键。disable 只做本地 close（不等网络）并**清空全部未兑换 pairing token，已配对 device token 不撤**。
- 配对凭据六状态：**minted**（新铸 5 分钟一次性 pairingToken 嵌 offer，先作废上一枚未兑换）/ **used**（exchange 成功即一次性移除）/ **expired**（`now > expires_at` 拒绝，与清理同界）/ **superseded**（再次生成 offer 即作废旧 token）/ **relay 关闭**（清未兑换、不撤已配对）/ **离开页面**（停轮询，token 按 TTL 自然过期）。offer URL 前缀 `https://picot.021521.xyz/#offer=<base64url>`（占位域名，格式与未来客户端兼容，已过期凭据不复活）。
- **撤销即踢**：`relay.revoke_device {deviceId}` admin op = 关闭该 device 全部现存 remote 连接（device→活跃会话注册；relay 与 loopback remote 一致处理）+ 删 DB token；后续 hello 因 DB 校验自然拒绝，不做轮询复核。
- 配置面四 ops：`relay.status` / `relay.set_enabled` / `relay.offer` / `relay.revoke_device`，全部走 admin 通道（Tauri command 转发，调用窗口须在 app 窗口账本内；offer 铸给该窗口的 owner）。pairingToken 与既有 LAN 配对（`RemoteAuth`、`POST /v2/auth/exchange`）共享同一池与同一授权面——relay 侧是 hello 内嵌 exchange（`hello_ack` 附铸出的 deviceToken 回传），HTTP 端点原样服务 loopback。

### 容量边界（公网不可信入口，契约在 `transport_limits.rs`）

relay 数据面绕开 axum 入口的物理帧上限，各上限统一进契约；溢出语义统一：**任何上限触发只关当事连接，本地会话与 control 连接不受影响**：

| 维度 | 上限 | 溢出行为 |
| --- | --- | --- |
| control 帧尺寸 | `RELAY_CONTROL_FRAME_BYTES` 64 KiB | 断 control 连接，按退避重连 |
| data 帧密文文本 | `RELAY_DATA_FRAME_TEXT_BYTES`（明文 ≤ `WS_PHYSICAL_FRAME_BYTES`，base64 ×4/3 膨胀计入） | 关该 data 连接 |
| data 连接总数 | 计入 `MAX_CLIENTS`（256） | 既有 `client_limit` 拒绝新连接 |
| 并发 E2EE 握手 | `E2EE_HANDSHAKE_PERMITS` 4（信号量）+ 10s 握手超时 | 超限/超时关该连接 |
| 每连接出站队列 | `OUTBOUND_QUEUE_CAPACITY` 64（**有界队列取代无界 writer**，慢消费者不拖垮 daemon 内存） | 满即关该连接，丢弃未发帧 |
| sync 列表长度 | connectionIds ≤ `MAX_CLIENTS` | 超限断 control（协议异常） |

备份/恢复语义：metadata DB 备份会把 identity 私钥与 device tokens 一并带走——恢复到新机器 = **信任锚迁移**（旧配对关系保留），不是静默生成新 key；旧机器若仍以同一 serverId 连 relay，两台 daemon 竞争（行为依 relay 服务端语义），用户自行保证旧机停用；备份文件按敏感凭据对待。

### Phase 2.5 目标设计：桌面多 host 客户端（未实现）

> **本节是目标设计，不是现行事实。** 口径来自 spec `docs/superpowers/specs/in-progress/2026-10-19-relay-phase2-5-desktop-host-client-design.md`（修订 2）与 plan Draft 3；实现落在 `daemon-phase1` 分支，T11 验收通过时本节才翻转为现行事实。在此之前代码里没有这些模块与帧字段，本节读作约束，不是描述。

- **归属**：远程 host 的 E2EE 通道与 per-host loopback 桥都在 **app 进程**（Tauri 壳）内，不进本机 daemon——客户端会话生死跟 UI 走，本机 daemon 仍只服务本机工作区。新增 `picot-host::relay::{client_role, host_bridge, host_store, host_tofu}` 与 `src-tauri/src/host_client/`；前端帧协议零改动，连接管理层把 wsUrl 从页面 origin 切到该 host 的桥 origin（端口统一 `/v2/ws`）。本机 daemon 停止时远程 host 不可用（UI 本身由本机静态资源承载），不做无本机 daemon 的纯远程模式。
- **数据面边界（2026-10-23，Dr. Lin 拍板 A）**：已配对设备的数据面是**整台主机**——可读写任意已注册 workspace 的会话与文件，不按窗口 owner 的当前绑定收窄。runtime 面仍硬校验 `live.owner_id == 配对 owner`（token 铸造时盖章，来自服务端而非 wire）。单用户 daemon 下不存在跨人越权，牺牲的是窗口/设备级隔离；若将来多用户或多租户，必须重新引入 workspace 归属校验。
- **device view（契约 1）**：每个已配对设备在 daemon 侧持有独立视图状态（当前 workspace + 会话绑定 + generation，存 `relay.device_view.<deviceId>`），与窗口 owner registry **完全正交**；远程导航只操作 device view，绝不触碰窗口 owner 的绑定、navigation permit 与 `focusedExisting` 语义。视图随设备存活，不随宿主窗口 detach 消亡（D1）；daemon 重启后设备免重新配对、按磁盘会话重开——恢复的是会话，不是运行中的 turn。
- **D2 动作矩阵**：按真实 handler 逐项分支，不是只改 `admits()` 分类——路由层直查点（`host_router.rs` 直查、`host_server.rs` HostControl gate）同属改动面。

| 面 | 远程 device | 口径 |
| --- | --- | --- |
| 数据面：runtime 订阅/请求/快照、文件、聊天、steer | 放行 | 授权对象改为 device view（原为窗口 owner + generation 复读） |
| 导航：`workspace.list`、`workspace_target_prepare/commit/cancel`、打开会话 | 放行 | 全部走 device view 分支；并发 prepare/commit 按 generation 拒绝旧请求并显式报错 |
| Git（`git.*`） | 放行（`git_pull` 除外：仅本机已认证桌面窗口） | 归入导航面，cwd 按请求参数校验（同现状）；`git_pull` 属管理面，只操作本机注册工作区，不向配对设备开放 |
| terminal（`terminal_command`） | 放行，需 approved binding | 新 device 分支：先按 §3 绑定契约校验（页面 workspaceId + generation 对一次 device view 快照，sessionId/instanceId 为捕获的 canonical target），root 取自同一快照，再经 exact-runtime admission 守卫后同步 dispatch；cwd 是 device view 的 workspace 根 |
| 工作区创建/删除/停止、设置类、admin（`daemon.status`/`stop`/`restart`） | 永拒 | Desktop-only 不变 |

- **桥的调用方认证（per-window grant，2026-11-10 实现）**：桥在读取凭据、改写 hello、拨号 relay 之前要求每窗 grant。`host_grant` 命令复用注入 `WebviewWindow` 的 caller 校验取真实窗口身份，为该窗口当前的 `(窗口, host)` 绑定铸造 32 字节随机秘密（`bg1_` + 43 个 base64url 字符，共 47 字符；仅内存；重发即原子替换旧秘密），`host_status` 只广告 `bridgeGrantVersion: 1` 与 `wsUrl`。前端经该专用命令按需取得秘密，只放进首个 hello 的 `bridgeGrant` 字段——不进 URL、cookie、localStorage/sessionStorage、日志或上游帧。桥按 grant 找到**本桥实例**上登记的绑定记录，并要求该记录未撤销、host 相符，且 HTTP Origin 与铸造时捕获的**页面 origin** 逐字段相等（scheme、规范化主机名、有效端口；loopback 别名不互通；userinfo、非根路径、查询/片段、非 http(s) 一律拒绝）。拒绝发生在任何副作用之前：零凭据读取、零 hello 改写、零 relay 拨号、零 slot 附着。窗口关闭、切 host、host 删除与 app 退出同步作废：绑定记录置 `issuable=false`、删除秘密、并取消该绑定拥有的全部 proxy；异步清理按绑定身份（`Arc` 指针相等）而非 label，因此同 label 重开的窗口不会被迟到清理误删。桥仍剥除调用方提交的 `desktopCapability`、`deviceToken`、`pairingToken`、`deviceId` 与 `bridgeGrant`，再注入桥持有的凭据；此描述不改变远程 daemon 的设备认证。
  边界如实记录：socket 证明的是「持有该 bearer」，不是物理来源窗口；被替换或作废之前，有效 bearer 可被重放（Grant 不是单次使用，也没有定时过期）；本机同用户进程若窃取到有效 grant 且能伪造精确 Origin，仍可冒充该窗口——精确 Origin 不能弥补 bearer 被盗。旧前端/新桥（无 grant 的 hello）被关闭；新前端/旧桥（`host_status` 无 `bridgeGrantVersion`）不建 socket、不回落 Origin-only、也不自动降级到本机。桌面生命周期回调次序的证据待补：本节的验证来自库级测试，未在真实桌面窗口上逐项复验。
  桥与窗口的参考计数不变；proxy 结束时**只有当其 relay 会话尚未 hello 过（或已换成新一代会话）**才保留该会话供重拨复用，否则连会话一起停——daemon 会话只应答一次 hello，保留已 hello 的会话会让 WebView 重连收到 `invalid_frame` 并陷入重连循环。
- **hello_ack 净化（契约 3）**：配对模式下远端 `hello_ack` 携带新铸 deviceToken——桥解析该帧、接管持久化，向 WebView 只转发**剔除 `deviceToken` 后**的 ack；持久化失败则关连接并把配对状态置 `PairingFailed`（重开新 offer 才能再配对，不静默丢 token，也不假装成功）。普通模式 ack 不含凭据，原样转发；其余业务帧不解析、双向透传。本机 desktopCapability 绝不出本机，deviceToken 只在 Rust 侧出现（日志走既有 token redaction）。
- **wire 白名单（§12 已点头；2026-11-03 增补 terminal binding）**：既有帧一律不改；新增仅限三项——（3）`hello_ack.capabilities.terminalBindingVersion: 1`（整数修订号，additive；只在服务端对每一条 Remote 终端命令执行完整 §3 契约时宣告，桥净化后仍保留；缺失/字符串/布尔/未知值一律不可用，老客户端忽略）——另两项是`workspace.bootstrap` 受限 op（由 HTTP 盘点定名单方法、固定 schema，长度/超时沿 `transport_limits`，**禁止任意 URL 代理**）、`hello_ack.capabilities` 对象（additive，前端据此放行管理面；老客户端忽略）。其余扩展须先改 spec。
  **一处已批准的例外（2026-12-03，Dr. Lin 拍板）**：`terminal_ack` 的 payload 增加了必填 `deliveryEpoch` 字段。它不是新增帧型，是既有帧的字段扩展，且**不新增能力位**——旧客户端不会收到任何告知，只会在自己的 ACK 被拒后看到该终端停更（详见「终端恢复契约」的已知边界）。之所以不加缺省兼容：缺省 epoch 会让一个无权释放信用的旧投影释放当前 delivery 的信用。
- **HTTP 面处置（契约 2）**：relay 通道只隧道 WS 会话帧，没有 HTTP 承接协议，本地加代理路由也不会让远端 handler 可达——因此**不做通用 HTTP 代理**，前端每个相对 HTTP 调用逐项三选一：映射到既有/新增受限 WS op、远程模式显式禁用、显式保持本机（静态资源）。清盘与逐项处置见 `docs/superpowers/specs/process-evidence/2026-10-19-relay-phase2-5-http-inventory.md`（文档留存，不再有守卫测试）。
- **切换 = 页面级重载（契约 4）**：host 参数在**窗口 URL** 上，切换即导航 + 整页重载，模块闭包、投影、pending、在途请求随旧页面消亡；草稿与 keyed cache 按 host 命名空间存 localStorage 跨重载保留；切前 flush 复用既有 quit 前 flush 机制。桥**按 host 共享、按窗口引用计数**：同一 host 多窗口共享一个桥，桥上每条 proxy 连接 = 一条独立 relay 会话；最后一个窗口离开才停桥。同 host 双窗口共享同一个 device view。
- **host_store 威胁边界**：`app_config_dir/picot-hosts.json`（0600，tmp+rename 原子替换，写失败保旧文件）存 HostProfile 与 deviceToken。服务端只存 token hash，这里存的是**明文 bearer token**——泄露后果**重于**服务端库，本机同用户任意进程可读；本期接受，macOS Keychain 留作后续加固。此文件同时是 TOFU 信任基线，**损坏不回退默认值**：保留原文件、阻塞覆盖性保存、UI 要求重新配对或手动恢复。本机删 host 只删本地 profile+token，远端设备记录仍在（撤销是远端 owner 的动作）。
- **已知行为：设备 git 事件回放到 pairing owner 的窗口**（架构狮 F-08）。设备的 git 操作经 `send_owner_event(owner, …)` 推给配对时记录的 owner，因此本机同一 owner 的窗口会看到设备发起的 git 事件——同一个 principal，不构成越权，但会与本机 git 面板串扰。按 principal 定向属后续优化，本期记为已知行为；若将来出现第二个 device principal 共享 owner 的场景，须改为按连接定向。
- **失败态语义**：`PairingFailed`（配对本身被拒，token 已消费）与 `CredentialInvalid`（已配对设备被撤销）是两个独立终态：前者停用该次 pairingToken、等新 offer 顶替；后者清本地 token、停桥并落回 `offline`。桥在两层重连中都不重放应用层 hello。

## 授权模型

### 窗口 Owner 注册

```text
WindowOwnerRegistry
  ├── create_owner_with_workspace(label, root, origin, wid) → (OwnerId, capability)
  ├── authenticate(capability) → Option<OwnerId>
  ├── owner_current_workspace(owner) → OwnerWorkspaceSnapshot
  │     Registered { wid, root, generation }
  │     Temporary { kind }
  │     NoWorkspace
  └── validate_workspace_transition_generation(owner, gen)
```

- **capability** 是 32 字节 URL-safe 随机值，仅发放给 desktop 窗口
- **generation** 是单调递增的工作区代数——workspace transition 递增，旧代授权/操作/令牌全部失效；旧代 runtime 进程保留存活（upstream 语义：跨工作区切换不中断运行中的 turn），但因 wid/generation 失配被授权闸门拒之门外，返回原工作区时由 prepare rebind 到新代复用
- 远程设备经 `/v2/auth/exchange` 配对获得 device token（非 capability）

### 多窗口控制归属（接管 / 镜像 / 夺回）

设计：`docs/superpowers/specs/2026-12-10-multi-window-control-redesign-design.md`。

- **控制权 = 窗口 owner**：同一 (workspace, session) 任一时刻只有**一个**可写窗口（单写者），runtime 始终由 daemon 拥有，不随窗口。
- **接管（take-over）**：`workspace_target_prepare`（tabs 的项目级、classic 的会话级）与 Open 对话框的 `open_workspace` 走同一条语义——被**存活**窗口持有时，请求窗口成为控制者：`take_over_runtime_owner` 在同一个 admission 里把 owner 与 generation 一起迁移，并把被顶替的 owner 记入该 **workspace 的镜像集合**（项目级：覆盖该项目下所有 runtime，含接管后新 spawn 的）；随后广播 `project_control_changed {workspaceId, sessionId, fromOwner, toOwner}`。runtime **不停止、不重启**，进行中的 turn 继续。
- **镜像（只读）**：被顶替的窗口转为该项目的只读镜像——`authorize_mirror_subscription` 只为 workspace 镜像成员放行订阅面（订阅 / 快照 / 事件流）；命令面（`prompt`、`extension_ui_response`、`terminal_command`）仍由 `authorize_target` 的 owner + generation 校验拒绝，`dialog_response_allowed` 不变。镜像会看到内容，但改不动。**清理缺口（后续项）**：成员清理挂在 `stop_for_owner`，真实 `WindowOwnerRegistry::revoke_owner` 链路尚未调用它——被销毁但未撤销 owner 的镜像窗口会留存成员资格到下次接管；仅影响只读快照面，命令面不受影响。
- **夺回（take back）**：镜像窗口再次选中该项目即重新走同一条 prepare 路径 = 一次接管，控制权与镜像身份随控制权互换（最近一次打开/选中获胜）。
- **镜像页签实时同步**：持有窗每次成功写入页签集（`session_tabs_put` applied）后广播 `project_tabs_changed {workspaceId, tabs, activeSessionId}`，payload 直接携带文档内容。镜像窗只在**该项目是本地镜像**时用自己的页签组照抄该集合（新增/关闭/哪一个是持有窗的活动页签）；不 adopt runtime、不 prepare、不写回，非镜像窗口忽略。冲突写入（未 applied）不广播。
- **无可接管对象的拒绝**：legacy/anonymous runtime（无 owner 可迁移）仍拒绝并给出可重试错误；该路径与「重绑失败」「打开窗口失败」一样撤销刚 mint 的窗口 owner，把 label 释放回注册表。
- **窗口 label 无固定上限**：同一工作区的前四个窗口沿用 `native-workspace-<wid>` 及 `-2`/`-3`/`-4`，其后继续递增，使第 5 个及之后的窗口同样进入接管体系。

### 运行时事件可见性

任何已认证 desktop owner 可订阅任意 live runtime 的**事件流**（跨工作区侧栏绿/蓝点的数据源）；`runtime_request` 命令面仍要求 owner+workspace+generation 全匹配。阻塞型 `extension_ui_request`（select/confirm/input/editor）仅投递给 `authorize_target` 通过的订阅者，其余订阅者（以及 pending replay）不接收；`setWidget`/`notify` 等非阻塞 UI 事件与普通事件一样按订阅投递。

### Ephemeral 帧契约（Side/Quick Chat，2026-09-30 定契约）

native hub（`host_ephemeral.rs`）向 owner 投递两类 WS 帧，**均为顶层 type、不套信封**：①`ephemeral_event`（`payload` = Pi 原始会话事件帧，如 `{type:"message_start",…}`；`runtimeSequence` 由 hub 的 `EphemeralRenderState` 单调编号，与 `ephemeral_snapshot.runtimeSequenceWatermark` 同源）；②`ephemeral_snapshot`（快照字段平铺在帧顶层，含 `requestId`）。前端 `EphemeralChatRuntime.applySequencedEvent/_reduce` 按此契约消费；`{type:"event",event}` 与 payload 内嵌快照是已废弃的 Node-broker 形状，仅为兼容保留。快照的 `thinkingLevel` 只能来自 `get_state`（advisor 恢复发生在 RPC 就绪前、不发事件），`forward_command` 的快照分支必须回填。快照另携带 `turns`（turn 分组投影：`turn_start`/`turn_end` 为界，user/toolCallId 序列/assistant 归属开 turn，工具状态单源存于 `tools`、按 id 内联进各 turn）——前端按主聊天 turn 架构（`ui/turn.js` 的 process rail）渲染；无 `turns` 的旧快照走平铺回退。

### 数据面 containment

`HostDataPlane` 强制所有文件**读写**操作限制在注册工作区根目录内：

- `safe_join(root, relative_path)` — canonicalize + symlink 检查
- `strip_prefix` 包含性（分隔符安全，兄弟前缀拒绝）
- atomic write + mtime conflict 检测

### 工作区文件变更（2026-09-23 Files 面板树）

Files 面板的新建、重命名、删除走**同一条** host 控制数据面（`file_write` 的邻居），
不新增通用 shell 或任意路径 API：

| operation | 输入 | 成功结果 | 行为 |
| --- | --- | --- | --- |
| `file_create` | `parentPath`、`name`、`kind`、`idempotencyKey` | `path`、`kind` | 新建空文件或空目录；目标必须不存在 |
| `file_rename` | `path`、`name`、`idempotencyKey` | `path` | 同父目录内改名；只接受 basename |
| `file_delete` | `path`、`idempotencyKey` | `deletedPath` | 删除文件或**空目录** |

不变量：

- 门禁与 `file_write` 一致：Registered desktop owner + workspace + generation，
  走 `operation_scope(context, "workspace-files")` 与 mutation registry；
  **不接 LAN、relay、browser child webview 或 Pi runtime 直连**
- 路径解析走 canonicalize + `strip_prefix`；拒绝绝对路径、`..`、NUL、空名、
  含分隔符的 name、跨 workspace path。`parentPath` 的 `"."` 就是 workspace root
- `file_create` 用独占创建（`create_new`，unix mode 0600），**绝不覆盖**
- `file_delete` 只 `remove_dir`，非空目录返回 `directory_not_empty`：
  **不递归、不回收站、不 undo**——这是安全边界，不是待补的缺口
- 成功响应只含 workspace 相对路径；错误响应只含 host 自撰文案，不回显绝对路径
  或 OS error
- 前端全程 workspace 相对：树键、`list_files` 参数、`parentPath` 同一套拼写

### 列举可达性（mount / share 抖动）

`list_files` 是唯一区分「暂时不可达」与「已删除」的数据面 op。workspace root
或其子目录的 transient I/O（`ENOENT`、`ENOTCONN`、`ESTALE`、`EIO`、host-down）
返回 `temporarily_unavailable`，而不是 `file_access_failed` / `not_a_directory`：
语义是「刚刚还在，现在不在」——外接卷未挂载、网络 share 掉线——**永不作为删除
信号**。

WebView 侧契约（spec 2026-09-23 §6.2）：保留 listing cache、expanded 状态与已打开
的预览 tab，只显示 stale + 重试；只有同一 workspace root **连续 3 次** root
listing 失败（计数仅在内存，任何一次 list 成功归零）才丢弃该 workspace 的 cache
与持久化展开状态。变更类 op 的 ENOENT 仍返回 `file_not_found`——只有树持有
「一次误判就丢弃」的缓存。

### Files 面板树契约

- 只请求 root；展开某目录时才请求该目录，listing 缓存在内存直到显式刷新
- 展开状态按 canonical workspace root 存浏览器 `localStorage`（不落 DB），
  写入与恢复共用深度上限 5（root 为深度 0）
- 隐藏项过滤在渲染层：host 始终返回全量 listing，切换显示隐藏不产生 I/O
- 变更成功后只失效受影响的父目录 listing，不做全树 reload

**列举 ≠ 读写（2026-09-19 @ 提及宽根）：** `file_mentions` 的**搜索列举**可按
用户前缀越出 workspace（desktop capability 专属 op；spec
`2026-09-19-file-mention-paths-design.md` 显式接受——与 Pi TUI 同机同用户语义
一致），而文件**读写** containment 完全不变。列举的搜索根按 query 前缀分级，
host 是唯一权威（WebView 只提交镜像声明供全等校验，不符即 `invalid_mention_query`）：

| 前缀 | 搜索根 | 声明 `{kind, value}` |
| --- | --- | --- |
| `@foo`、`@src/foo`、`@./foo` | 注册 workspace root | `{workspace, ""}` |
| `@../foo`（可多级，封底于根） | workspace 祖先目录 | `{absolute, 爬升路径}` |
| `@~/foo` | host 进程用户 home（`~` 仅 host 展开） | `{home, "~"}` |
| `@/foo`（仅 POSIX） | 文件系统根 | `{absolute, "/"}` |
| `@C:/foo`（Windows） | 盘符根（2s 可达性探测） | `{drive, "C:/"}` |
| `@//server/share/foo`（Windows） | UNC 共享根（2s 探测） | `{unc, "//server/share"}` |

词中 `..` 一律拒绝；递归下钻不越出声明的搜索根；预算（visited 10k / collected
200 / 返回 20 / 500ms / 深度 4）照抄 upstream 纪律。宽根 walk 在
`spawn_blocking` 中执行，不占异步 worker。

### Session 删除授权（per-path）

`session_delete_batch` control op 采用 Desktop+owner 身份门禁（`require_native_owner`）加逐路径校验，不依赖 owner 当前的 workspace 绑定：每个 path 必须存在于 `~/.pi/agent/sessions`、是可解析 header 的 `.jsonl`，且 header 记录的 cwd canonicalize 后命中注册 workspace root；运行中 session 另由 running 列表保护。这与 `workspace_sessions` data 路由的授权模型对齐：landing owner（无 workspace 绑定）能列出已注册 workspace 的 session，也就能删除它们；授权边界是 desktop owner capability，不是 workspace 绑定。被拒路径必须进入响应的 `errors` 数组而非静默丢弃——前端把「不在 errors 中」视为已删除，静默丢弃会伪造成功并让 session 在 refresh 后复活。删除执行同一准入契约：每个已授权路径先在共享 `AdmissionState` 锁下取排他预留（`session_management::reserve_paths`），再取一次全 daemon 保护快照，持有预留直至删除完成；保护未知（`unresolved` 非空）整批拒写（逐项入 `errors`）、快照受保护的路径不删并报入 `running`，`deleted`/`errors`/`running` 逐项契约与 trash 优先语义不变。

### Settings → 会话管理（全库盘点、改名与归档）

`session_management_*` control ops（`catalog` / `rename` / `archive_preview` / `archive`）覆盖 session store 里所有可识别的项目，包括未在 Picot registry 注册、项目目录已移动或已删除的项目。授权模型是 **session store 边界**，不是 workspace 绑定：`require_native_owner` 之后，每个 path 必须 canonicalize 到 `~/.pi/agent/sessions` 之下、不在 `archive/` 或 `.picot-session-trash/` 之内、并且 header 可解析；前端传入的任意路径不构成授权，registry 也不参与判定。因此本页能处理 `session_delete_batch` 拒绝的「cwd 已消失」项目，而删除语义（trash 优先、失败可能永久删除）不被复用。

发现与授权共用 `SessionScope`（默认 session store + 已配置的 pi-subagents 子会话根）：catalog、改名、转录、handoff 与归档全部走同一 scope，配置根内的会话因此**可被管理**而不只是可列出；每次遍历都用 canonical 路径核对所属根，符号链接指向根外时跳过，且**先校验目录再 `read_dir`**——越界目录连枚举都不会发生（目录与文件都不跟随）。归档时配置根内的文件移入同一归档根下的 `archive/external/<根标识>/...`，不覆盖、不回滚。

发现规则（`session_management::scan`）：按 bucket 目录枚举顶层 `*.jsonl` 为主会话；子会话只认 `--project--/<父会话文件名>/<runId>/run-0/*.jsonl` 且 header `parentSession` 与实际父文件一致这两条同时成立的情况。普通 fork 位于 bucket 顶层、也带 `parentSession`，因此不算子会话、不参与级联；父链不可确认的记录保留为孤立会话。归档/废纸篓/`subagent-artifacts` 目录在盘点时排除，`pi-subagents` 的全局 `defaultSessionDir` 与单次调用 `sessionDir` 目前不参与发现（页面须说明可能存在未发现的子会话）。项目归属取 header 的 `cwd`，不取 bucket 名；项目目录状态独立探测并区分 `missing`（NotFound）、`denied`（PermissionDenied）和 `error`，不借用 registry 清理结果。

最后活动时间取文件里最后一条 user/assistant 消息的 `timestamp`（缺失时用 `message.timestamp` 毫秒值），没有消息时间时回退 header 创建时间；两者都没有即「时间未知」，不进入时间筛选。文件 mtime 不参与。

catalog 为每条 `ManagedSession` 附带 `sizeBytes`（已授权路径的 `fs::metadata` 字节数；文件消失或不可读为 `null`，页面不得显示成 `0`）。

保护与执行：受保护集合 = daemon 当前所有运行中 runtime 的 session 文件（不限 owner）+ 所有窗口 owner mirror 快照里的当前 session + handoff 生成中的会话；`rename` 与 `archive` 在真正写 append / 移动之前重新计算该集合，不复用页面加载时的状态。主会话组按原子处理：任一已发现子会话受保护则整组跳过并报 `group_protected`。并发准入是双向的，不再只是「写前重检」：`rename`/`archive` 取**排他**预留（`Reservation`），`open_workspace`/`workspace_target_prepare` 在带 `sessionPath` 时取**共享**打开登记（`Admission::begin_open`，同一会话可被多个窗口同时打开），并在整个准备（spawn → runtime 注册）期间持有。检查与登记在**同一把锁**下完成（`AdmissionState`），不存在「检查后释放锁再登记」的窗口；并发回归测试用生产函数做双线程对撞。归档执行顺序固定为「先预留整组候选（请求项 + 其可信子会话）→ 再取保护快照 → 再移动」（`archive_with_admission`）：打开若在中间完成，预留会先失败并让整组跳过；改名同样是「先预留再取快照」。侧栏旧入口 `session_rename` 与 `session_delete_batch` 同样走此契约（同一把锁、同一快照函数），不再绕过准入：`rename` 在已授权路径上先预留再快照、未知或受保护即拒写；`delete_batch` 逐路径分区（预留失败或保护未知入 `errors`、快照受保护入 `running`），其余路径的 trash 删除语义不变。catalog、archive_preview 与 archive 的扫描/快照/移动在既有 `spawn_blocking` 边界执行（预约→快照→移动顺序不变），不占异步 worker；本机隔离 fixture（200 文件×21 行、debug 构建）扫描约 56 ms，仅为量级记录，非性能承诺，不据此引入缓存或索引。保护身份不可解析时**拒绝操作**而不是略过：`Protection.unresolved` 非空即返回错误并在页面提示，因为缺失记录不是安全证明（side/quick chat 与无 workspace 的 config runtime 不是 store 文件，按定义排除）。仍存在的外部未知量只有「其他 Pi 进程是否打开该文件」，页面照旧声明。

归档移动是非覆盖的 `hard_link` + `remove_file` 到 `<sessions>/archive/<bucket>/<相对路径>`，保留项目与子代理层级：目标已存在（`EEXIST`）和跨设备移动都按项报错，不回退到复制后删除、不回滚已移动的文件、不改写 JSONL 伪造关联。移动后自底向上清理空目录（停在 store root）。归档目录除本页外还必须在所有常规扫描中排除：`cost_compat::scan_compat_cost_dashboard` 的递归用量扫描在 store root 层跳过 `archive/` 与 `.picot-session-trash/`，否则归档会话会继续计入用量。

### Settings → 会话管理 → handoff（移交）

`session_handoff_generate` 用**独立的一次性内嵌 Pi 调用**生成「要移交的上下文」，不向源会话 runtime 发任务、不改源历史、不读工作区内容。模型**看不到源文件路径**，通用 `read` 工具禁用：宿主把一个 Pi 扩展（`session_handoff::HANDOFF_READ_EXTENSION`）写入临时文件并以显式 `--extension` 加载，同时传 `--no-builtin-tools --tools read_handoff_segment --no-mcp --no-session --no-extensions --no-skills --no-prompt-templates --no-context-files`，使 `read`/`bash` 等内置工具整体不可用。唯一工具 `read_handoff_segment` 只接受分页参数（offset/limit），源文件由可信宿主代码在子进程 env（`PICOT_HANDOFF_SOURCE`）中绑定，模型没有任何参数能选别的文件——提示词约束不作为安全边界。cwd 取源会话项目目录（不存在时用临时目录）；历史按段分页（默认 2000 行、单次上限 10000 行，模型按工具回报续页直至文件末尾），不整段塞进单条 prompt，也没有本地总历史上限。隔离实测（临时 HOME/agent/项目，不动真实凭据）：探针扩展在 `session_start` dump 的 active/all tools 仅剩绑定工具（对照组去掉 flag 后 `read`/`bash`/`edit`/`write` 均活跃），直调 execute 传入 `path` 参数仍只读绑定文件；再以本地 mock OpenAI 兼容端点做真实模型往返，provider 收到的 tools 声明仅 `read_handoff_segment`，模型按 offset 续页完整读至末尾并正常返回最终文本。

模型是 Pi 持久配置的默认模型，且**显式**传 `--model provider/model`：默认模型不可用时 Pi 会报错，而不是静默换用另一个可用模型（无默认配置、默认模型不在 `pi --list-models` 中都会直接报错提示先去配置）。**上下文判断完全交给 Pi/provider，本机不设任何历史长度上限**：Pi 没有精确 token 计数接口（其 `contextUsage` / `estimatedTokensAfter` 文档自述为估算），本地阈值既可能拦下本来能生成的历史，也可能被误读成"真实超限"。

**错误通道依赖 JSON 事件流而非退出码**：调用使用 `--mode json`，宿主按 JSONL 解析 `message_end`（`stopReason: "error"` + `errorMessage`）与 `error` 事件。实测 provider 不可达时 Pi **仍以 0 退出且 stderr 为空**，只有事件流带真实原因，因此退出码/stderr 只能作为兜底（stderr 超 64 KiB 时错误信息标注 `[error output truncated at 64 KiB]`；JSON 流超 8 MiB 时报错不返回半截内容）。返回的转录文字逐条完整，只有详情视图按 20k 字符/条缩短并显式报告缩短条数（`truncatedMessages`），页面同时显示旧消息省略与长消息缩短两条提示。

生成期间该会话在**与打开/改名/归档同一把准入锁**（`AdmissionState.handoffs`）里登记：handoff 启动时若该会话正被改名/归档预留则明确拒绝，反过来 `Reservation::acquire` 在 handoff in-flight 时也拒绝（两侧都有交错与并发回归测试）；`rename`/`archive` 的写前保护快照同样包含 in-flight handoff。生成期间页面禁止关闭对话框（禁用 Esc、关闭按钮与背景点击，离开页面也不关闭），结束后恢复。

`session_handoff_save` 不接收路径：DOM 侧只传内容与建议文件名，路径由 **Tauri app 层的原生保存对话框**选出并在同一处写盘（`AppSurface::save_text_file`，默认实现返回「不可用」，因此 daemon-only 运行时有明确错误）。这样前端无法把它变成任意路径写入 RPC。取消返回 `null`，编辑内容仍留在对话框里。

`session_handoff_new_session` 以最小方案实现「在原项目后台创建新会话」：cwd 设为源会话 header 的 `cwd`，用 `session_handoff::create_session`（同一次性调用，但**不传** `--no-session`）让 Pi 在项目 bucket 里持久化一个正常会话文件，首条用户消息即编辑后的上下文；不打开页签、不新增无窗口 owner runtime 归属机制。已用隔离 HOME/临时项目目录实测：非交互 `-p` 默认会把 session 写入 `~/.pi/agent/sessions/--<cwd>--/`，header `cwd` 为项目目录；无可用凭据时 Pi 在创建 session 之前即拒绝（无文件产生）。新会话按确切身份绑定此调用：`--mode json` 事件流首行即本次运行的 session 头，宿主捕获其 `id`（`parse_json_run`；非零退出同样保留身份），再在 scope 的 bucket 层按 id + header cwd 唯一定位（`find_session_file_by_id`，有界的自有首行解析，不受 sidebar 解析对短文件的抑制影响——正是「已创建但首条消息失败」的形态）。零个或多个匹配都诚实报「无法确定归属」，绝不把同项目仅出现的一个文件当作本次产物，也不改存储布局；创建成功但首条消息失败时同时返回 `sessionFile` 与 `error`，页面必须告知「已创建」，否则用户会重复操作。项目目录不可用时该输出在 UI 禁用并在宿主侧再次拒绝。隔离验证（临时 HOME + 临时项目 + 本地 mock OpenAI 兼容端点，不动真实凭据）覆盖三条事实：成功运行时 session 文件落在 `--<cwd>--` bucket、header `cwd` 为项目目录且只含一条携带交接内容的用户消息；每次运行独立新建 session（不会隐含 `--continue`）；端点拒绝连接时（`--mode json`）进程以 0 退出、事件流带 `stopReason: "error"`，但 session 文件已存在——这正是必须回报「已创建但首条消息失败」的场景（`create_session` 也走 JSON 事件流判定失败并保留身份；本轮 mock 隔离实测头 id 与落盘文件名 id 一致）。

## 运行时生命周期

```text
spawn → Starting → Ready → Working ↔ Idle → Stopped
                ↘ Crashed（EOF/child-exit/writer-fail/frame-fatal）
                ↘ Suspended（resume → Starting with new generation）
```

`runtime_instances` exposes each resolvable live runtime's `streaming` flag from this state machine: only `Working` is true. The event pump sets `Working` on `agent_start`, and clears it through `Idle` on `agent_end` or `agent_settled`. After every successful main-runtime spawn, host sends owner-scoped `runtime_started`; WebView refreshes its live-runtime subscription set idempotently, subscribes only new instance IDs, requests snapshots, and initializes a green sidebar dot from `streaming`. A subscribed `runtime_stopped` always clears that dot. This preserves live transcript continuation after a JSONL-fast-path page return even when that page missed `agent_start`. In the window still holding that session, `runtime_stopped`/`runtime_crashed` additionally enters the in-place stopped state (B′): streaming UI clears, a banner names the state, and the composer is disabled until a fresh `runtime_started` — a send cannot respawn a dead runtime (the host rejects `runtime_request` for a non-live target with `unauthorized_target`; reopening the session is the revival path).

### 工作区会话目录
### 工作区会话目录

Pi 进程内部会将 canonical workspace path 映射到确定性 session bucket（例如 `~/.pi/agent/sessions/--<canonical-path-with-separators-folded-to-dash>--`）：

```text
~/.pi/agent/sessions/--<canonical-path-with-separators-folded-to-dash>--
```

workspace 注册时，Picot 用一次**完整的逐文件归属扫描**登记该项目在磁盘上已经拥有的 Pi session 目录（`HostDataPlane::discover_workspace_session_dirs`，Dr. Lin 2026-12-02）：遍历 session root 的每个目录、每个 `.jsonl` 的**首行 header**，header 的 `cwd` canonicalize 后等于本项目 canonical path 的目录才算本项目所有——目录名/编码本身从不作证据（`--<分隔符折叠为 '-' 的 cwd>--` 有碰撞：`/a/b-c` 与 `/a/b/c` 同名；别名拼写如 `/tmp/x` vs `/private/tmp/x`、符号链接祖先，Pi 与 Picot 各自词法编码，只能靠 header 认出）。扫描上限 4096 目录 / 20000 文件。**错误分类是显式的**：`NotFound`（session root 尚未创建、目录/文件在扫描期间被并发删除）属于竞态或全新安装，跳过且不降级——全新根目录即「已证明无历史」；权限/I-O 失败、`readdir` 逐项错误、首行不可解析、触达上限返回 `complete: false`（`entries.filter_map(Result::ok)` 这类静默吞错不允许）；`.jsonl` 若是越出所属目录的符号链接则跳过（不是本项目历史）。**归属与完整性是两件事**（Dr. Lin 2026-12-04 复测）：已被某个 header 证明属于本项目的目录，即使同目录存在坏头也照样登记、照样列出并可打开——判据仍是逐文件 header，既不退回按目录名认领，也不会把别的项目的历史算进来（目录里只有别的项目 session 时依旧不认领）；未证明归属的目录不登记。完整性独立表达：任何坏头都让 `complete: false`，调用方必须显示「可能不完整」，即使列表里已经有部分行。扫描完成且确实没有任何目录属于本项目时，才写入 Pi 公式名（该目录可能尚不存在），读取路径据此报告 0 session——这是「已证明无历史」，与「未登记」不是同一状态；未完成的扫描本身不写任何东西，所以「未知」不会被固化成 0。读取侧同样分三态：解析成功但 cwd 不是本项目＝别的项目（完整答案），首行无法解析＝无法证明（以 `historyIncomplete` 上报，绝不静默跳过），解析成功且 cwd 命中＝本项目。发现只在 `workspace.add`（注册后）触发；Open 对话框只读取已登记桶（未登记桶的项目由 Settings 会话管理页承担，原生壳的 `workspace.history_discover` 已删除）；**切换项目不触发任何 session 目录读取**（`enterWorkspace` 只读数据库里已保存的 tab 记录）。`session_bucket` 保持原单列格式与 Pi 权威语义（`get_state.data.sessionFile` 可覆盖它），多目录集合存放在增量表 `workspace_session_dirs(workspace_id, dir_name, discovered_at)`：两次写入都是**追加**（Pi 报告自己的目录时不会丢已发现的别名目录），项目移除、prune、关闭项目在各自事务内级联删除该集合。读取侧 `session_dirs_for_workspace` 返回「主列 ∪ 表行」中仍存在、名字合法、realpath 仍在 session root 内的目录；列表/计数/搜索/按 id/按路径/删除/改名都跨这个集合，并且**每个文件都校验 header cwd**（碰撞目录不能泄漏别的项目）。同一 session id 出现在两个目录是**显式冲突**：列表与计数整次失败、按 id 读取拒绝，绝不静默取一个。历史位置未登记（集合为空）时 `sessionCount: null` 且 Open 显示「未登记」；集合已登记但目录不存在才是 0。旧客户端只读 `session_bucket`，因此多目录项目对它们**只呈现主目录那一份**——这是兼容性事实，不是「完全兼容」。

**无效文件处理**（2026-12-04 修订，覆盖上段中坏头导致不完整的描述）：无法解析或不符合 Session header 格式的文件直接跳过，不列入历史，也不使扫描不完整。文件、目录的权限或 I/O 错误仍报告不完整；不能将不可读取误判为无效文件或空历史。`workspace_sessions` 的计数仅反映已登记的目录集合。

**页签名称恢复**：`session_tabs_put` 持久化页签显示名称。旧记录缺少名称时，进入项目后异步通过 `read_saved_session_title` 仅读取对应记录的 Session 文件，校验当前 workspace、目录 containment、header ID 与 cwd 后恢复；不扫描整个历史目录，不因读取失败删除页签或阻塞切换。名称是显示缓存，Session 文件仍为来源。

**session root 解析**：Pi 的 agent root 由 `PI_CODING_AGENT_DIR`（非空优先）或 `$HOME/.pi/agent` 决定并以同名环境变量传给子进程；host 侧所有 session 读写（数据面 `HostServer::start`、`runtime_instances`、改名/删除/状态、spawn 后写 bucket、发现扫描）统一走 `pi_launch::resolve_pi_sessions_root()`，它读同一份配置但**不创建目录**。此前 12 处硬编码 `~/.pi/agent/sessions`，一旦设置 `PI_CODING_AGENT_DIR`，Pi 写到一处、Picot 读另一处，历史整体不可见。

注册成功后，当前窗口必须先通过 owner-bound 的 `workspace_target_prepare(forceNewSession: true)` 创建一个新的主 Pi runtime，再 commit transition 并导航到该 session。目标页面首屏会先渲染 route 对应的 provisional session，避免 bucket 尚未写回时显示空行；`get_state.data.sessionFile` 仍是唯一可改写已登记值的权威来源；检测只在列为 NULL 时写入（`set_workspace_session_bucket_detected` 带 `session_bucket IS NULL` 条件），Pi 报告的写入（`set_workspace_session_bucket_from_pi`）可覆盖检测值，两者不会互相覆盖或回退。已知边界：注册项只持久化一个 `session_bucket` 列，因此同一项目若真的存在两个已验证的历史目录（canonical 拼写与 `/private` 别名各一份），检测不猜其中一个，保持未登记并记 warning——要让两份历史同时可读需改成多桶，属未决设计，不在当前实现范围内。检测不做全局 sessions root 的目录名枚举。bucket 写回有两条路径：每次正式 spawn（`workspace_target_prepare`、`workspace_open`、`restart_runtime`）成功后，host 会起一个 detached 任务直接向新 runtime 发送 `get_state` 并写回 bucket——Pi 在 session 创建时就分配持久化文件路径，因此 spawn 后首个 `get_state` 即携带它，landing 添加项目后无需任何 WebView 动作即可完成登记（否则冷启动会话计数会因快照时机错失新会话而归零）；正常 runtime 的 `runtime_snapshot_request` 代理路径仍是兜底。不再启动无 owner 的探测进程。已有 registry row 再次 register 也创建新 session。临时 session 必须先绑定正式 session id，再保存 Pi 返回的 bucket。SQLite 只持久化 workspace registry（`workspace_id`、canonical path、display/pin/open 状态和 Pi 返回的 `session_bucket`）及 preferences；不持久化 session visibility、subagent classification 或 session-count cache，也不再创建或保留废弃的 `session_sidebar_visibility` 表。浏览器 cookie 中的 sidebar/navigation cache 只是跨路由首屏加速，可能过期或丢失，不能作为权限、workspace 身份或 session 列表的权威来源。bucket 列尚未写回表示 session 数未知（wire 上 `sessionCount: null`，侧栏渲染 `—` 并在下次 refresh 重查）；已写回但 bucket 目录不存在才表示 0 session。两者都不移除 workspace，但必须区分：侧栏把任何数字当作权威计数并不再重查，未写回时报 0 会把「尚未登记」永久显示成空工作区；首次加载 registry 时，`workspace.list` 检查每个 canonical path 是否仍为目录，只删除已消失的 registry row，不删除物理目录或 session 文件。

**Windows canonical path 显示约定**：Rust `canonicalize` 在 Windows 返回 `\\?\` verbatim 前缀；registry 以该形式存储 `canonical_path` 并作为身份键（lookup 侧同样传 `canonicalize` 输出，幂等注册依赖字节相等，勿只改存储侧）。所有面向用户的路径显示统一经 `public/workspace/path-utils.js` 的 `normalizeLocalPath` 剥前缀（workspace 指示器、package skills 路径、文件浏览器）；交给 Pi/Bun 的路径由 host 侧 `pi_launch::strip_verbatim_prefix` 处理。显示层归一化只影响渲染，不回写 registry、不参与身份比较。

除 bucket 外，host 还按 runtime instance 缓存最近一次 `get_state` 的 `sessionFile`（canonical、限定在 session root 内、`.jsonl`），供 `runtime_instance_summaries` O(1) 读取而不重扫 bucket。该缓存只在写入时传入的 `(workspaceId, sessionId)` 与 live entry 当前一致时落盘：instance id 被重建/复用、session 身份已变时，旧探测的延迟回写被拒绝；比较刻意不含 workspace generation——正常 transition 会 bump 它而 entry 与所缓存的文件仍然有效。`fork`/`clone`/`switch_session`/`new_session` 会在原地替换 active session 且响应不含 `sessionFile`，host 仅在操作 freshly `Accepted` 时（不重放 `duplicate_pending`/`duplicate_completed`，以免重放竞态写入旧值并省去多余 Pi 往返）补发一次 `get_state` 刷新该缓存。

Sidebar session discovery follows Pi `/resume`: one registered workspace bucket is enumerated. The `workspace_sessions` full-read path parses JSONL files concurrently (up to 10 workers per bucket; at most two such scans host-wide). `workspace_sessions(countOnly: true)` only reads directory entries and returns the exact `.jsonl` file count without parsing contents; a full read returns the exact count of successfully parsed sessions. Each valid session is retained; `parentSession` is used only to build cross-file parent/child relationships, not to hide or classify sessions. `pi-subagents_launch_metadata` no longer has a special visibility rule: Normal, Focus, search, list, and workspace batch deletion treat that file as an ordinary session. Search reads each candidate JSONL in one streaming pass.

Normal and Focus share `public/sidebar/session-tree-model.js`: missing parents and malformed cycles are promoted/broken without dropping files, then flattened with Pi-style branch prefixes. Normal shows five sessions initially per expanded workspace and adds ten per request; Focus uses the same five/ten pagination. Normal loads registry history lazily on expansion; Focus ensures the selected workspace history when entered. Session selection is not a registry data refresh, and no selection reloads the WebView: same- and cross-workspace selections both adopt the prepared runtime in place (`history.pushState`, routing rebind, runtime re-subscribe, snapshot). Cross-workspace adoption additionally rebinds the terminal/Git clients to the commit reply's `workspaceGeneration` — the `owner_bootstrap` greet fires once per socket — and settles/releases the ephemeral interaction locks around the commit. The spawn entries (`+ New Session`, project-tile new chat, workspace registration, Open Folder) share the same in-place tail through `workspace/actions.js`'s `adoptPrepared`; only the landing→workspace first entry still navigates (landing boots a different module graph). `focusWorkspaceId` is carried only when the target canonical cwd matches the focused workspace and is removed for cross-workspace or unknown adoption.

已知实现边界：host-wide 的两个完整扫描 permit 当前只包住 `workspace_sessions`；兼容/独立的 `list_sessions` 与 `search_sessions` 仍各自 `spawn_blocking`，不共享该上限。sidebar 的 registry count warmup 由 WebView 对所有 registry rows 并行发起，冷启动通过 `requestIdleCallback({ timeout: 800 })` 调度，空闲不足时也会在该上限到期后执行。它们是性能债务，不是 session 数据一致性或授权依据；若扩大 workspace 数量或搜索频率，应先将这些路径纳入统一 scan scheduler，再提高任何并发上限。

### 运行时准入守卫（terminal admission，2026-11-03 Dr. Lin 拍板）

Remote 终端命令的「精确 runtime 仍然存活」不是一次查询，而是一段与生命周期转换共享的线性化区间。`NativePiManager::with_live_terminal_target(expected, dispatch)` 持 `admission` 锁完成三件事，并在同一把锁内同步执行 `TerminalManager::dispatch`：

- `closing` 墓碑命中（`stop` 的 admission-closing 步骤在同一把锁内落碑）→ 拒绝；
- 注册表里的 exact target 必须与 `expected` 全字段相等（workspace/session/instance/generation/owner，owner 由服务端盖章）；
- coordinator 观测状态不得是 `Crashed`/`Stopped`（崩溃路径在同一把锁内改状态）。

锁图是「`admission` 在外层，内部锁分段取用、逐段释放」：`admission → closing`（取完释放）→ `admission → runtimes → target`（取完释放）→ `admission → coordinator`（取完释放）。`with_live_terminal_target` 不同时持有多把内部锁；`stop` 的 tombstone 落碑与 crash 路径的 Crashed 迁移都先取 `admission`，因此不存在「检查后再 dispatch」的窗口，也不引入 `closing → coordinator` 嵌套（既有 `request` 是 `coordinator → closing`，反向嵌套会被禁止）。持 `admission` 期间只调用不再自行取锁的私有实现（`mark_crashed`、`remove_closed_runtime`），入口方法自己取锁后再委托给它们，因此不存在持守卫递归取 `admission` 的路径。

同一临界区覆盖全部身份变更，不只是 dispatch 与 stop：owner 重绑（`rebind_runtime_owner`）、generation 重绑（`rebind_owner_generation`）、session 重绑（`bind_session_id`）都在 `admission` 内先核对旧身份、再拒绝 closing 墓碑、再改 coordinator、再 mirror runtimes；`stop` 在 `admission` 内重新验证 exact identity 后才落碑（验证与落碑之间身份被重绑则拒绝该 stop）；crash/exit 路径（`crash_and_remove`）在一次 `admission` 内读取注册表当前身份、完成 Crashed 迁移并按该 exact target removal——身份捕获、crash 与 removal 不再是三个各自取锁的步骤，因此重绑要么发生在捕获之前（崩溃归给重绑后的身份），要么发生在 removal 之后（找不到可复活的对象），不存在「crash 与 removal 都被拒、死 runtime 留在 registry 里」的窗口。event pump 用注册表当前身份归属退出而不是 spawn 时的陈旧 target。先后语义只有两种：守卫先赢 → 同步 dispatch 在 stop 关闭准入前跑完，重绑要等它；closing/crash/removal 先赢 → 之后所有命令在 dispatch 之前被拒（即使 registry 仍在、`runtime_stopped` 事件尚未送达），且该 target 不能被重绑复活。

已知边界（不是缺口）：保证起点是宿主观测到的 closing/removal，不是物理进程死亡的瞬间；已准入的字节/PTY 输出不会被撤销，`stop` 也不杀死已存在的 PTY；完整 PTY 进程执行不被序列化；diagnostics 类进程崩溃与宿主检测之间仍有间隙。PTY 输入为限时写（每个 terminal 一个 writer 线程 + 有界队列，超时是显式失败而不是静默丢弃），因此「子进程不读 stdin」不会把 `admission` 无限期占住——但注入到内核缓冲的字节仍可能在守卫释放后才被读出，这是同一「不撤销已准入字节」边界的表现。状态 IO / spawn 仍发生在守卫内（`terminal_create` 在 `with_live_terminal_target` 的闭包里同步 spawn 并持久化，`HostServer` 整段 dispatch 都在守卫内执行），因此本设计**不证明**端到端时限；给出的是 PTY 输入的有界等待，不是整个 dispatch 的有界时长。

前端对已失效 epoch 的迟到响应一律丢弃：`TerminalClient` 以「最近一次失效时的 requestId 上限」（单调 id 边界，非无界 map）作为统一 epoch 门，普通成功、失败与 list 响应都在进入 `app.js` 处理前校验，input/ack 同样落在这个边界内。`Attaching` 只放行受控初始 list，用户命令（xterm 键盘、面板控件）要等权威 list 应用后才开放。


### 终端恢复契约（terminal recovery，2026-12-03 Dr. Lin 拍板）

终端面板的恢复语义在本节定义。它改的是「什么算已消费」与「checkpoint 携带什么」，不改变 PTY 所有权、owner 分区或授权边界。

**已消费 = 已被 xterm 解析，不等于已被投递。** 前端每 tab 维护两个水位：`lastDeliveredSequence`（字节已接受进渲染 FIFO，同步推进）与 `lastParsedSequence`（xterm `write` 的完成回调已触发）。只有后者才允许发 `terminal_ack`，也只有后者能作为 checkpoint 的 watermark。若两者混同，宿主会按「已消费」裁掉 journal，而快照里还没有那些字节——跨工作区返回后这段输出永久丢失。

**checkpoint 是四元组，原子校验。** `terminal_checkpoint` 携带 `{terminalId, generation, watermark, snapshotBase64, cols, rows}`；宿主只接受一次全部成员都合法的元组（尺寸为 `1..=65535` 整数），任何一项非法都整条拒绝，既有 checkpoint、journal 与水位原样不动。快照、watermark 与 cols/rows 必须在同一个同步回合内读取，不允许「等一个写 Promise 结束后在别处再序列化」。

**几何决定回放保真。** SerializeAddon 明确要求「写回与序列化时相同尺寸的终端」。因此恢复顺序是：先 resize 到存档尺寸 → reset → 写快照 → 解析回调完成 → 再 resize 到实测尺寸。存档尺寸期间的 resize **不得**发给 PTY（否则 shell 按错误尺寸重排）；实测尺寸在容器不可测量时延后到激活时再应用。宿主从不由当前 PTY 尺寸反推存档尺寸。

**解析后的 ACK 只释放传输信用，不删恢复历史。** 宿主按 delivery epoch 记账：每次 `terminal_list` 开一个新 epoch 并只返回首个 ≤32 KiB 窗口；`terminal_ack` 校验 epoch 与批次边界后释放信用并立即 pump 下一窗。journal 的唯一无损回收路径是**被接受的 checkpoint**。ACK 的响应体指标读作「释放并 pump 之后」的运输状态（`unackedBytes` 含刚 pump 出去的在途字节，`pendingBytes` 为已回收的挂起量，`ackLagSequences` 为序列差而非字节差）。

**回压有两个可测信号，不用浏览器上行缓冲。** `WebSocket.bufferedAmount` 量的是浏览器上行待发数据，不能判断下行终端输出是否堵塞。可用的是：宿主侧待发送字节数（超过 256 KiB 阈值）与前端 ACK 落后量（已解析 vs 已投递的序列差）。窗口饱和时宿主合并待发批次并下发一次 `terminal_journal_resync`；owner 广播积压被丢弃时，宿主下发一次 owner 局部的通配 resync 帧——它不带任何 terminal 身份（terminalId/generation/deliveryEpoch 均缺席），页面据此重列自己授权的工作区，因此一个工作区丢帧不会泄漏到另一个。

**checkpoint 序列化经过一个受控适配器。** `@xterm/addon-serialize` 0.14 会丢满行后的光标列，也不导出光标可见性、光标样式与鼠标编码模式；这些状态只存在于 xterm 私有 core 服务里。适配器 `public/terminal-serializer.js` 是读取这些私有字段的**唯一**位置，私有布局不认识时抛 `unsupported terminal serializer internals` 而不是产出损坏快照。依赖 pin 在 `@xterm/xterm` 6.0.0 与 `@xterm/addon-serialize` 0.14.0；升级必须先重跑该适配器的 round-trip 夹具矩阵。注意本仓库的私有字段名是 `coreMouseService`，与 Paseo 的 `mouseStateService` 不同——不可照抄他处实现。

**已知边界（Dr. Lin 2026-12-03 接受，非缺陷）。** `terminal_ack` 现在必填 `deliveryEpoch`，这是对既有帧的字段扩展。daemon 是独立进程且可以比 app 活得久，因此「新 daemon + 旧页面 JS」是可达状态：旧页面发的 ACK 没有 epoch 字段 → 宿主拒绝 → 该页面的这个终端**停止更新**（PTY 仍在运行，宿主仍保留 journal）。恢复方式是页面重载或重新 list。这条边界被明确接受，不做缺省 epoch 兼容——缺省 epoch 会让旧页面释放它无权释放的信用。据此，`hello_ack.capabilities.terminalBindingVersion` 之外没有新增能力位；旧客户端不被告知，它只会看到该终端停更。
### 子进程注册表与孤儿清扫

pi runtime 的存活不依赖 Picot 的 teardown：`pi` 在 stdin EOF 时退出，但卡死的 runtime 读不到 EOF，而 Picot 被 SIGKILL/崩溃时根本不会执行清理。因此每次 spawn 成功后，host 把 `{pid, 启动时间}` 写入 `~/.pi/picot-runtimes/<supervisor-pid>.json`（`child_supervision.rs`），正常 stop 时删除对应条目、全部清空时删除文件。启动时 `sweep_orphans()` 扫描该目录：supervisor 进程已不存在且条目 pid 仍存活、且 OS 报告的启动时间与登记值一致的条目，才按进程组 `SIGKILL`，随后删除该注册表文件——启动时间是必需的身份校验，避免 pid 复用后误杀无关进程。SIGTERM/SIGINT/SIGHUP 另有信号兜底（`RunEvent::Ready` 时安装），走与正常退出相同的 `stop_for_app_exit()` + 清注册表路径；SIGKILL 无法捕获，正是清扫要覆盖的场景。进程组/Job Object 的终止语义仍由 `process_tree.rs` 负责，本注册表不重复实现。

### 操作注册表（OperationRegistry）

- 逻辑 scope `(owner, workspace, session, generation)`
- 幂等键去重：`accepted_pending` / `duplicate_pending` / `duplicate_completed`
- crash/restart → Pending → Indeterminate（不可重放）
- 聊天终止（主聊天 + Quick/Side Chat）：宿主确认 owner/workspace/session/instance 与运行中操作 scope（每实例最近受理操作）后，向 Pi 发送原生 `{ "type": "abort" }`。Pi 0.85.1 的 `agent_start`/`turn_start` 与命令响应均不携带 `turnId`（实测 + rpc-commands.md），turn-bound abort 机制（turnId 事件绑定、显式 turnId 校验）已整体移除；若未来 Pi 上报 turnId，按 `pi-upgrade-impact` 流程基于新文档重新设计，不复活旧实现。

## 内嵌 Pi 版本与升级

内嵌二进制（`src-tauri/resources/pi/`）是 Picot 启动的唯一 Pi runtime，不依赖、
不探测用户安装的 `pi`。版本由 `scripts/pi-version.json` 唯一锁定：版本号 +
六平台 sha256（取自官方 SHA256SUMS 资产）。`bun run fetch:pi`
（`scripts/fetch-pi-binary.js`）按 pin 下载 release `pi-<platform>.tar.gz`、
校验 sha256、flatten 后落到 gitignored 的 `src-tauri/resources/pi/`（本地构建
产物，永不提交）。

升级流程（评估与动作分离）：

1. 上游新版本先由 `.agents/skills/pi-upgrade-impact` 出影响报告，不动 pin；
2. Dr. Lin 确认后按 `.agents/skills/upgrade-embedded-pi` 执行：改 pin →
   `bun run fetch:pi` → `bun run smoke:pi-rpc` 对照
   `tests/fixtures/pi-rpc/<version>/` 契约 → `bun run check` / `bun run test` /
   `bun run check:rust` 与 `bun run dev` 冒烟；
3. 提交仅 pin + RPC 契约 fixture（+ 经评估的必要小改），永不提交
   `src-tauri/resources/pi/`。

除 `version` 字段外的任何 RPC 契约漂移必须逐项解释后才可合入。1.0.2 → 1.0.4
（2026-10-06）实测结论：release tar 命名与内部布局同 1.0.2 逐项一致；上游安装
方式变化（managed installer、npm 区不再 pin 依赖）只影响用户侧 `~/.pi/agent`
布局，不影响 Picot fetch/布局/运行三层；1.0.3 Azure provider 改名
`azure-openai-responses` → `azure`，`extensions/picot-config.ts` 保留旧串映射
兼容、`public/settings/models-page.js` 图标 alias 新旧并存。完整分析见
`docs/superpowers/specs/process-evidence/2026-10-06-pi-1.0.4-impact.md`。

## 会话页签（tabbed 接口，2026-11-29 设计）

Settings 的 `ui.chatInterface` = `classic | tabs` 决定**下次启动**的会话界面；本窗口在 attach 时采样一次并固定（`public/app/chat-interface-mode.js`），保存偏好不热切换，也不 stop 任何 runtime。启动回退语义：缺键或读取失败都按 `normalizeChatInterface` 落到 tabs。

Settings → 外观的下拉框（工作区与 landing 共用一个 controller）把「无值」和「读取失败」分开：DB 拒绝回答时**不显示** tabs 冒充已保存值，改显示「未知」占位 + 读取失败提示（`role="status"`，两种语言键在 4 个 locale 全覆盖）、同时禁用控件以阻止误写，下次打开设置重试；读取成功才回填保存值并清掉错误。工作区入口打开设置时重读一次（初始化那次读早于握手，拿不到 DB），landing 入口同理在 `openLandingSettings` 重读。

- 持久化：tabs 集合按 workspace 存于 `preferences` 表的 `ui.sessionTabs.project.<workspaceId>`（有序 `[{sessionId, sessionFile?, title?}]` + `activeSessionId` + `revision`）与 `ui.sessionTabs.lastWorkspace`；写入带 revision 比较，冲突时读回已存版本而不是覆盖。桌面经 `preference.*` 控制面；远程/浏览器 shell 无 host_control，改用本机 `localStorage`，文档结构相同。`title` 只是**显示缓存**（Dr. Lin 2026-12-02）：session 文件仍是名称权威，rename 永远写 JSONL 的 `session_info`；缓存由 Open 选中的标题、激活后取得的标题刷新，只在真的变化时写一次。旧记录没有 `title` 就显示「未命名」，不从别处猜。
- 一个 session 文件就是一个 tab：文档规范化和打开动作都按 `sessionFile` 去重（同一文件的 provisional runtime id 与持久 header id 只能存在一条），被丢弃的记录若是 active，active 跟随保留的那条。临时 id → 持久 id 的唯一改写者是 adoption 期的按文件 rebind（`rebindSession`），进入项目不再改写记录。成功 adoption 返回的精确 runtime 三元组可用于确认按文件选择的会话，避免把临时 ID 换成持久 ID 误判为切换失败；失败时保留原选中页签，跨项目恢复失败则回到来源项目。
- Pi 的 `session_info_changed` 事件按事件所属 workspace、session 和已知文件更新侧栏及对应页签显示缓存；后台项目的页签缓存采用 revision 比较写入，冲突时重读重试，不更改其他会话。名称仍以 Pi 写入的 session 文件为准。
- 生命周期不新增系统：打开走既有 `prepare → commit → adopt`（`handleSessionSelect`），关闭复用 Settings 的 exact-runtime stop（Tauri `daemon_agent_stop` → admin `agent.stop`）。**进入/恢复项目只读数据库里已保存的 `sessionId`/`sessionFile`**：不列举项目历史（`workspace_sessions`）、不预检文件是否存在（`session_files_status`）、不扫描完整历史，也不因此写库——切换与恢复不等历史 IO。session 文件被删除、路径缺失或读取失败时，tab 保留、打开时显示明确错误并标记为不可用，**数据库记录只有用户手动关闭该 tab 才移除**（自动删除失效 tab 的旧行为已作废）。
- 空会话（尚未产生历史）的页签随切换关闭（Dr. Lin 2026-12-06）：**Pi 会在新会话写好 JSONL 之前就预告 `sessionFile`，所以“有路径”不等于“有历史”**。判定改用既有桌面专属 `session_files_status`（`present/absent/unknown`，原生 owner + 注册项目鉴权，未新增权限）：只有 host 明确回答 `absent`（或该页签从未收到任何路径）才视为空会话；`present`、`unknown`、读取失败、或该 run 正在执行（`runtimeBySessionId()==="working"` / `sidebar.isStreaming`）一律保留。关闭走既有 tab close 生命周期（exact-runtime stop + occupancy 复查），且在**关闭前重新核对**一次存在性与忙碌状态（检查-关闭并发：期间出现历史或开始运行则不关）；无关闭能力或 close 被拒保留。同项目切换必须真正到达目标（`activationReached` 且目标 tab 未 `unavailable`）才处理，失败/取消不处理；跨项目切换在进入目标项目前处理来源项目的空页签。这条路径只做**有界的单次存在性查询**，**不列举历史**（§12.7 的 `workspace_sessions` 零调用保持）。未发送的输入/附件直接丢弃、不弹确认；classic 的 provisional 行机制不变。
- 关闭规则：无 live 只删记录；idle 直接停 exact triple；working 的页签**不渲染关闭按钮**，且关闭在操作边界重新判定状态后仍为 working 就拒绝（提示 `tabs.notice.busyNotClosable`），不弹确认、不中断任务；状态无法确认（列表读失败、实例无法证明）时保持 tab 并提示重试。关闭活动 tab 选右邻，无右邻选左邻，最后一项关闭后显示静态空状态。
- 页签关闭与 Settings 共用精确停止命令 `daemon_agent_stop`。页签先复查 occupancy 与运行状态，再传 `requireIdle: true`；daemon 的 `stop_if_idle` 在关闭 runtime admission 的同一把锁内复查状态。已经执行中的任务、已受理但尚未开始的任务都不会被页签关闭中断。Settings 不传 `requireIdle`，用户确认后仍可停止执行中的任务。停止成功后移除页签，保留 session 文件供重新打开。
- 远程（Dr. Lin 2026-11-29 裁决的暂缓边界）：远程 device principal 被 host_control 通道级永拒。远程 tabs 可查看、打开、切换；**不提供关闭 ×，也不保留可调用的关闭路径**（`sessionTabController.close()` 对无 exact-stop 能力的连接直接拒绝），rename / 永久删除不渲染，远程 stop runtime、DB 持久化均暂缓。远程 tab 集合是本 shell 的本地 UI 状态（按 host 隔离的本地存储），不是数据库持久化。管理面不因该功能对 relay 开放；恢复这些能力需先有获批的授权契约。
- 路由先行（Dr. Lin 2026-12-04 复测）：`bindWorkspaceWithoutRuntime` 在 commit 之后**先**把客户端路由（`wsClient.setRoutingContext`）切到新项目，再刷新文件树与预览恢复。数据面 op 按 owner **当前绑定**授权（`owner_currently_registered_to`），先发的 `list_files` 会带着刚离开的项目 id 被拒为 `unauthorized_target`，表现为「首次打开文件面板失败、再点一次正常」。host 侧授权不变，这里只是不让客户端去问已经离开的项目。
- 空项目页恢复（`/workspaces/<id>`，无 session 段）：该文档没有 runtime target，也没有自己的 transition，因此由 `applyWorkspaceForeground` 按 registry 行同步前台路径、工具条路径、侧栏高亮、文件树与 Git 面板；**不重新 bind、不创建 session**。它与空项目绑定的 commit 后处理共用同一段同步，重载页面因此不再落到「有项目、无路径、无高亮」的半渲染态。
- 空项目绑定（B5）：`workspace_target_prepare` 的 `bindOnly:true` 只为窗口建立 Registered 绑定，**不 spawn、不造占位 Session**；它与 `sessionPath`/`forceNewSession` 互斥。提交走 `WindowOwnerRegistry::commit_pending_navigation`，在同一个 registry 临界区内核对 permit、generation、pending 有效期/未消费、prepare 时捕获的来源代次；`WorkspaceOnly` 必须带 permit，旧式纯数字 commit 不得消费它，旧式 cancel 同样被拒。提交边界仍在 metadata 锁内复核项目仍已注册，失败即拒绝，不回退成 Temporary。
- 「添加项目」在 tabs 模式是**注册一个空项目**，不是开一个任务：侧栏走项目入口（`onTabProjectEnter` → `bindOnly` 绑定 + 只有 workspace 段的路由，聊天区显示静态空页），不调用 classic「注册即建主 Session」入口；classic 保持原行为。这样该项目下不会存在"无法证明写哪个 JSONL"的新 runtime，Open 既有历史不会被迁移守卫（`PrepareReuse::Unproven`）拒绝。
- 迁移票据（B2，已实现核心）：`fork`/`clone`/`switch_session`/`new_session` 在 `request_scoped_receipt` 内于**发出 RPC 前**（admission 内）开启票据 `{instance_id, file_epoch, operation_id}` 并标记可能已派发；RPC 有终态后用 `get_state` 探测文件，再在 admission 内校验票据代次/身份/未 Closing 后原子提交 claim；任何 RPC 错误、探测失败、票据过期或文件冲突都保持 Unknown（fail closed，不自动重发、不自动杀进程）。Unknown 期间：显式历史 spawn、rename、带 sessionPath 的 prepare 全部拒绝。**永久删除不因 Unknown 冻结**：`session_delete_permanent` 的守卫名单只含 host 已验证的 live 文件与全部 claim（claim 存活到进程树确认死亡，含 closing），按 session id 反查路径与未决迁移都不再是拒绝依据（按 id 找到文件不等于该 runtime 持有它）；`HostDataPlane::delete_session_permanent` 的 indeterminate 参数仍在，控制面固定传 `false`。**已接受的暴露**：claim 登记前的窗口内，删除恰好命中该路径会漏过（与 rename 同类）。窗口包括：`switch_session` 的秒级确认窗口；`fork`/`clone`/`new_session` 的确认后登记窗口（RPC 或探测失败时窗口可能长期存在）；无显式历史路径的新启动依赖异步 `get_state` 登记，登记前文件不受名单保护。后续加固项：`request_scoped_receipt` 的 `validate_command` 覆盖、migration 记录 workspace 并随 stop 清理。守卫覆盖：桌面与 device 的显式历史打开、`session_rename`、永久删除（已验证文件 + 全部 claim）、显式历史 `spawn`。legacy `request()` 与 `request_scoped_receipt()` 共用同一执行器（`send_with_file_identity_guard`），没有无票据的 fork/clone 入口。**未覆盖**：`note_session_file`/snapshot 回写的代次戳（目前只在提交点校验，旧 probe 依靠票据代次在提交时被拒）、Session 导航提交仍用旧式校验。
- 关闭项目（`project_close`）是全窗同步的局部变更，不是一次全量重载：host 停止该项目全部 runtime、在一个事务里删掉它的 tab 记录 / lastWorkspace 指针 / registry 行，广播 `registry_changed {reason:"removed", workspaceId:<registry uuid>}`。发起窗口与收到广播的窗口（workspace 页与 landing 页都算）都只删**那一行**（行、history 缓存、折叠状态与该项目的 tab 计数），行的 DOM 节点、计数和折叠状态对其它项目保持不变；只有当被关闭项目就是本窗口所属项目时，才按 host 注册表复核后换项目：**在关闭前的侧栏顺序里向下找第一个仍存在的项目，其次向上找**（相邻项目可能同时被别的窗口关掉），两侧都没有时取只存在于最新注册表里的项目（`app.js` `leaveClosedTabsProject`）；目标项目恢复自己的页签与 active，没有页签则走 `bindOnly` 空项目绑定显示静态空页。**只有确实没有剩余项目才回 landing**。关闭其它项目不动本窗口的当前项目；注册表读失败或用户在此期间已切到别的项目则保持原地。空项目的 `bindOnly` 绑定被 host 拒绝时不呈现"已进入该项目"的空聊天，且按来源区分：**普通切换失败保留来源项目**（§6.1，回到来源的页签投影、前台内容不动、不导航）；**关闭流程没有来源可回**，失败则继续尝试下一个候选，全部失败时丢弃页签投影并显示原因、**不回 landing**（注册表里还有项目，landing 等于谎称没有）。host 已 commit（`bindWorkspaceWithoutRuntime` 返回 `{ok, committed}`）时按实际状态对账：窗口确实在该项目上，只报本地后续失败，不回退到来源。不带 `workspaceId` 的旧式事件仍走原来的全量 `sidebar.refresh()` 语义。
- 每项目 tab 计数由两侧壳共用同一个投影发布（`public/tabs/project-tab-counts.js`）：把 `ui.sessionTabs.project.<registry uuid>` 的集合长度翻译成**行 id**（`ws:<uuid>`）后一次写入 sidebar。**landing 也必须发布**——它画的是同一批行，但本页没有 workspace tab 控制器，不发布就整屏读 0（关掉当前项目回 landing 后其它项目计数归零的现场根因）。发布带"最新读胜出"序号：先发出、后返回的读不会覆盖已落地的新数字；读失败不发布任何东西（失败不等于"没有项目有 tab"）。`setTabsProjectMeta` 只在计数真的变化时重绘，行缓存仍按行签名复用，因此未变项目不换 DOM 节点、不丢 hover/折叠/滚动。
- 任务状态只有一个投影（`public/tabs/task-status.js`，经典与多页签共用）：页签灯、项目行汇总、主工具条读同一份结果，优先级 **等待答复/授权 > 失败待查看 > 执行中 > 结束未读**；当前空闲页签一枚实心灰灯，其它空闲页签无灯，启动中/无法确认一律 `unknown`。事实来自运行事件（`agent_start`/`agent_end`/`agent_settled`/`extension_ui_request`/`tool_execution_end`/`runtime_stopped`/`runtime_crashed`）、`runtime_instances` 快照与本窗口的已读水位，**不扫描历史、不为算状态启动 runtime**。等待灯只由实际答复（`extension_ui_response` 发出）或权威取消（tool 结束 / runtime 停止 / abort 结算）解除，激活/聚焦/切换都不清。会话级终态**只有 `agent_settled`**（随包 Pi `docs/json.md`：`agent_end` 仅 `messages`+`willRetry`，`aborted` 只在 settle）：`agent_end` 与重试间隙不产生版本，abort 不产生版本且保留旧结果，结算同时取消该 run 的待答对话框。host 的单一事实账本（`NativePiManager` 的 `task_facts` 互斥量）为每会话保存 `pending`、`running`、`outcome`、`resultEpoch`、`viewedEpoch`、`failedEpoch` 与全局 `sequence`，同锁读写；`runtime_instances` 回复带 `taskFacts[]`（含已停止会话）、`taskIncarnation`、`taskSequence`，事实变化广播 `session_task_fact`（`broadcast_desktop_event`，只到桌面窗口）。**已读规则（Dr. Lin 2026-12-05，spec §2.2.5）**：切到会话即已查看。`session_task_viewed {incarnation, workspaceId, sessionId, resultEpoch}` 是桌面原生专属控制面，只接受同 incarnation、已有事实且 `0 < resultEpoch <= 当前 resultEpoch` 的确认，在事实锁内把 `viewedEpoch` 单调推进到该版本并清除 `≤ viewedEpoch` 的 `failedEpoch`；幂等、无变化不重复广播、不修改 waiting/running、不要求 live runtime。客户端只在**成功 adoption 之后**记录“已激活会话”（active tab、`mirrorActiveSessionFile`、当前 runtime target 三方一致；乐观 active、prepare accepted、失败/取消/迟到激活都不算）；切换失败或取消而实际 target 未离开原会话时，恢复原会话的激活身份（更新的成功激活优先），因此该会话后续结果仍自动已读，随后激活本身与**该会话的每次新结果**都直接确认——不看焦点、可见性、滚动、节点或任何内容证明（消息指纹、run-start cursor、entry/proof/stamp、`presentationProofs`/`taskStamp` 及节点/视口判定均已随 spec §2.2.5/A36 删除）。项目行汇总该项目**全部**可归因 Session（含后台、无页签的），页签计数仍只数未关闭页签；项目行灯与主工具条任务灯**同源同色**（同一汇总状态与完整性）。任务文字在有具体状态时显示（**含汇总不完整**；Dr. Lin 2026-12-07：待确认不再隐藏文字），且工具条以**同色纯文字 tag**呈现（无圆点，复用 `.tool-status` 的 pill 语言）：橙“等待答复”、红“失败”、蓝“执行中”、绿“完成”（页签与项目行同一套颜色：等待橙、失败红、**执行中蓝**、**完成未读绿**；优先级等待 > 失败 > 执行 > 未读，激活即已读）；空闲、无项目或没有具体状态时两处都不显示任务文字（`title`/`aria` 仍说明空闲/未选择项目）。不完整的汇总保留上次已知颜色灯与任务文字（橙 > 红 > 绿 > 蓝求已知值），并在 `title`/`aria` 标注“任务状态待确认”；没有任何已知具体状态时不画灯，也**不画灰色虚线环**（左侧项目行与工具条一致）。不完整且没有已知状态时，项目行在既有 `title` 里追加“任务状态待确认”，汇总容器用自身 `title`/`aria-label` 说明（灯是装饰性 `aria-hidden`），不新增可见文案。tabs 的汇总容器必须移除 `hidden` **class**（`.hidden { display:none !important }`），classic 保持隐藏。页签灯的 stale 语义保持原样（unknown，已知等待仍橙）；只有项目行/工具条汇总保留上次已知颜色。工具条不再有灯（`#header-task-dot` 已删除，改为 `#header-task-tag`）；灯的位置本次未调整（“项目目录按钮之前”仍是未确认建议）。连接状态只有文字、没有灯（`#status-indicator` 已移除）；连接文字**由连接状态独占**（`connectionState` + `writeTransientStatus`：断连期间任务/临时文字一律不写），连接异常不会因任务或临时操作而消失或被改成“执行中”；连接断开、快照读取失败或本窗口从未发布事实的 live runtime 存在时汇总标为**不完整**（工具条追加“任务状态待确认”），已知等待仍保留橙灯；daemon 重启（新 `incarnation`）作废旧进程的本地兜底事实（转 `unknown`），旧进程的迟到事实被丢弃；host-event 队列溢出下发 `task_facts_stale`，客户端把事实整体标为不可证并立即重读快照；每次 live 列表读取（成功或失败）都先核对 `ticket`、失效代次与连接代次，任一不符则完全不写状态。事实只在内存、不落盘；remote 不推送事实也不发确认。经典模式复用同一投影：会话行与项目行照常显示六态与 `.project-task-dot` 汇总灯；主工具条改显示**当前查看会话**的状态（waiting/failed/working/unread 显示对应词，idle、unknown 或没有当前会话时不显示）。多页签模式的主工具条保持当前项目汇总（spec §2.2.2）。
- 侧栏项目行**不显示 Git 信息**（两种接口都不显示）：行内容只有名字与目录，悬停说明整个非控件区。侧栏不再为显示 Git 而请求状态——工具栏刷新按钮不触发 `git_status`，行也不随 Git 快照更新。Git 面板自己的探测（进入 workspace、面板刷新按钮、写操作后）与工具栏分支 pill 不受影响，仍需脉冲刷新。
- 侧栏数据刷新失败不是"没有注册表"：`listWorkspaces` 读取失败时保留页面已有的行，而不是降级成 live-only 行（后者会丢项目 id 与 tab 计数）；每项目 tab 计数读取失败时也不发布空图覆盖已发布计数。
- tabs 接口的工作区菜单**不提供「停止运行」**（classic 保留）：那里的项目入口是「关闭项目」，它已经把该项目全部 runtime 与 tab 一起结束；只停 runtime 会留下 runtime 已消失的 tab。「关闭项目」是 tabs 模式独有的入口，「从列表移除」只在 classic 出现。
- tabs 接口的工作区菜单另有两个入口「打开会话」「新建会话」，与页签栏的 Open/New 是同一对动作（同一对话框、同一 spawn 路径），但**永远作用于该行项目**（Dr. Lin 2026-12-04）：点击先让**已在飞行中的切换**落地（那一趟可能正好把窗口带离该行项目），再复核目标；行不是当前项目时走与点击项目行相同的串行项目进入（`enterTabsProject`），进入未被证明（`bindOnly` 被拒、commit 失败、切换期间目标又变）时两个入口都不执行，因此对话框与新会话绝不会落到正在离开或刚刚接管的项目；行已是当前项目且无在飞切换时直接执行，不重复进入。行路径打开的对话框按**已证明的项目**取数据，不第二次等待新切换（否则答复会属于后来接管的项目）。只对 registry 行提供（live-only 行没有 workspace id，无法被命名进入）。**两侧壳都必须接这两个入口**：工作区壳（`app.js`：先落定在飞切换 → 进入该行项目 → 打开/新建）与 landing（`landing.js`：Open = 选中该行项目后走本页历史对话框，不绑定、不建 session；New = 该行 `+` 已在用的按路径 spawn）。landing 在恢复失败、窗口退回 landing 时同样列出项目行，缺一侧就会出现「同一行菜单两种能力」。
- 物理永久删除：`session_delete_permanent`（control op，`require_native_owner` + per-path 授权 + 全 daemon live 保护）调用 `HostDataPlane::delete_session_permanent` 直接 unlink，不建 `.picot-session-trash`；classic 的 `session_delete_batch` 仍 trash-first。仅 `.jsonl`、canonical 且位于 session root 内、非 symlink、非 live 的文件会被删除，被拒路径进 `errors`。

### 经典模式共享打开集合（2026-08-27）

经典模式侧栏的会话行与多页签共享同一份「打开集合」，不再另设状态或页签栏：

- 同一文档：两种模式读写同一个 `ui.sessionTabs.project.{id}`（`revision`、`tabs`、`activeSessionId`）与 `ui.sessionTabs.lastWorkspace`，无模式后缀、无数据迁移；切模式不转换或回写文档，另一模式直接读原集合。`app.js` 从 `initSessionTabs` 拆出共用的 store / controller 装配（`refreshLiveInstances`、`runtimeStateFor` / `runtimeTargetFor` / `occupancyFor`、任务投影数据、provisional 退休校验）；写入口只有 controller/store。`enterWorkspace` 增加跳过 `saveLastWorkspaceId` 的内部参数，默认行为不变。
- 行投影与六态灯：`SessionSidebar.buildSessionItem` 与 Focus 的 `_buildSessionItem` 消费同一份只读投影（是否打开、是否当前查看、状态、是否可关闭），普通与 pinned 共用，搜索行不接。状态仍来自唯一任务投影 `taskStatus.sessionState`；经典行复用 `.chat-tab-status[data-state]`、`tabs.status.*` 与 12-06 配色，移除旧 `::before` 反色灯。未打开的历史行只显示 attention 三态（waiting / failed / unread）；`working` 只亮在打开的运行行；灰色 `idle` 只给真正采用且实例确认空闲的当前打开行；`unknown` 虚线圈只属于状态无法证实的打开行；明确停止的打开行保留 tint、灯灭。只给打开行加 tint，当前行保留原有选中样式。
- 关闭入口与占用判定：主窗口、Focus 与 landing 行共用 `tabs/runtime-occupancy.js` 的 occupancy 匹配（项目限定行优先、纯文件 claim 只拒绝不移除、失败报 unknown）；landing 的「关闭」用短命 controller 走同一 `close` 安全链（occupancy → `requireIdle` stop → 移出集合），不导航、不写 `lastWorkspace`。经典会话行悬停时在状态灯位置显示 ×（仅打开成员且具备 exact-stop 能力时渲染，状态灯让位），点击走与右键菜单完全相同的关闭链。
- 状态优先级：有任务事实（taskState）时以它为准，legacy attention 只在无事实时兜底；「新会话」在经典与多页签下都强制新建 runtime（`forceNewSession`），不复用目标项目已有 runtime。
- 打开：历史行（普通、pinned、搜索）选择经经典打开入口 `openSession` → controller `activateSession` → 既有 prepare → commit → adopt 路由（`handleSessionSelect` 保持路由层，供 controller 回调复用，避免重入打开）；重复选择不新增记录。已采用目标走 `syncSessionTabsAfterAdoption`：无记录 `addSession`，已有记录 `activate(id, { start: false })`，不重复 prepare/spawn。路由失败、取消或未真正 adopt 时沿用 controller 的不可用/回退处理，不把乐观 `activeSessionId` 当已查看，也不清未读。
- 关闭：行右键菜单的「关闭」只对打开成员且具备 exact-stop 能力时显示（remote 及无能力壳完全不渲染，controller 也拒绝）；菜单资格与重命名权限分别判定，点击重新核对项目、成员与能力。前台项目走前台 controller；非当前项目或 landing 的关闭在点击时用同一工厂建短命 controller，重新读该项目文档，`enterWorkspace` 跳过 `saveLastWorkspaceId`，激活回调不启动 runtime、不传 `onEmptyActive`，后继 id 只写入该项目文档。关闭先探 daemon `occupancy()`：明确不存在只删记录；有 idle 实例用确认的 `workspaceId/sessionId/instanceId` 执行 `stopAgent({ requireIdle: true })`，成功后才移除；working、Closing、未知、occupancy 失败或 stop 被拒均保留集合并走既有提示。关闭当前会话按 `closeTab` 的相邻顺序（右邻优先，其次左邻）真正激活后继；全关走 `onEmptyActive`：清聊天渲染、分页历史、导航索引和旧会话面板，取消当前行并禁止发送，显示项目静态欢迎页，不 spawn 新会话。
- 停止不等于关闭：`stopWorkspace` / `runtime_stopped` / `runtime_crashed` 只刷新实例与状态、清掉已结束实例的 streaming 并显示已停止提示，不调用 `close`；打开行保留 tint、灯灭、项目徽标不减，点击该行沿既有激活路径重开（不命中「旧路由目标同 id 即健康」短路）。
- 计数：项目徽标取每项目 `tabs.length`（含恢复未启动与已停未关的会话），启动/registry 刷新及 open/add/close/rebind 等变更后走同一个 `project-tab-counts.js` 发布器；前台项目以 `controller.view()` 覆盖，后台与 landing 同源，remote 以同一 store 读本 host 已知项目的本地文档；失败读不发布、旧响应不覆盖新结果、全关为零。徽标为 0 时不渲染。经典项目行名称后缀历史总数 `{name}({n})`（pinned 与 Focus 项目名同规则，无历史显示 `(0)`），计数来自每项目惰性 one-shot `scheduleRegistryWarmup` 的 `workspaceSessions(countOnly)`（闲置调度一次、逐项目缓存、registry 刷新失效重取），不加载历史列表；多页签模式不显示该后缀、不发起 countOnly。列表分页仍按历史行数。
- 启动恢复：route 优先、其次 `loadLastWorkspaceId()`；显式 route 已采用的目标按上一节记录。经典从 landing 冷启动复用 `restoreTabbedLaunch` 的项目选择与 `bindLandingProject`，走 workspace-only route，由 `app.js` 读同一项目文档独自尝试恢复 active；没有 active 不自动建新会话、不扫历史确认文件。恢复跑完刷新实例并用 `surfaceRestoreNotice` 通知留下的运行结果。恢复时文件已删除的记录仍留在打开集合与计数中；项目展开拿到惰性列表后，未匹配任何历史项的打开记录用缓存标题补一行合成行（查重看完整缓存与当前 provisional，不看分页可见项，不写回历史缓存），可点击重试或关闭；关闭不删文件。
- Provisional 窄例外：从未写入历史的空 provisional 在成功切走后仍按多页签规则安全退休（须空闲、已证明文件 absent、走 `close`）；停止已有历史的 runtime 不触发退休。经典不再让 `handleSessionSelect` 无条件抹掉占位，只在安全关闭与身份收敛（`attachSessionFile` / `rebindSession`）时收掉对应行；`setProvisionalSession` 的行 key 可以是 runtime id，但不把裸 id 当文件路径传 RPC。

## 模块清单

| 模块 | 职责 |
| --- | --- |
| `host_server.rs` | axum 服务器、路由、v2 WS 协议、兼容路由 |
| `host_router.rs` | v2 hello 握手、客户端注册、帧路由 |
| `host_data.rs` | 数据面（list/read/write/containment/cost/export 令牌） |
| `pi_path.rs` | 内置 Pi 系统级 PATH 开关（`pi_path_status`/`pi_path_configure` 控制op）：POSIX marker 块管理 rc 文件、Windows HKCU 用户 Path + WM_SETTINGCHANGE；desktop-native owner、release-only、启动自愈，偏好键 `pi.pathEnabled` |
| `host_files.rs` | 文件读写安全（symlink/TOCTOU/atomic/0600） |
| `host_config.rs` | 设置/agent 文本文件（proper-lockfile） |
| `host_capability.rs` | capability 存储（mint/validate/revoke） |
| `native_pi_manager.rs` | 运行时生命周期管理、操作注册表集成 |
| `runtime_coordinator.rs` | 运行时状态机、turn 绑定、事件序列 |
| `operation_registry.rs` | 幂等操作注册表（scope/TTL/eviction/revoke） |
| `oauth_manager.rs` | OAuth 操作生命周期（generation 绑定） |
| `paste_offload.rs` | paste 临时文件（TTL/quota/symlink/.gitignore） |
| `transport_limits.rs` | 帧/响应/事件/快照/进度大小限制 |
| `cost_compat.rs` | cost-dashboard payload parity |
| `metadata_store.rs` | SQLite 工作区注册 + preferences；每个注册项持久化单个 Pi `session_bucket`；`workspace.add` 时先按 Pi 编码 + session header cwd 证据认领磁盘上已存在的目录（`set_workspace_session_bucket_detected`，仅当列为 NULL），之后正式 spawn（`workspace_target_prepare`、`workspace_open`、`restart_runtime`）由 host 主动 `get_state` 写回并可覆盖检测值，`runtime_snapshot_request` 作为兜底；Pi 路径写入内容仅为 `get_state.data.sessionFile` 的父目录，sidebar 只读该 bucket，不做全局 Pi sessions 目录名枚举。schema 兼容契约：接受 user_version ≤ 6（Corp v4–v6 表归 Corp 构建，public 只读不建），public 迁移只完成 v1–v3 并只盖 v3 戳；public-owned `session_bucket` 列按存在性增量补齐，绝不改 Corp 版本戳 |
| `window_owner.rs` | 窗口 owner 注册与 capability |
| `remote_auth.rs` | 远程设备配对与 device token |
| `remote_auth.rs` | 远程设备配对与 device token（pairingToken/deviceToken 池、pending 作废、device principal owner 绑定） |
| `relay/` | Phase 2 远程访问（e2ee/pairing/transport/controller/smoke_client，见「远程访问」章节）——daemon 唯一出站网络面 |
| `ephemeral_registry.rs` | Side/Quick chat 生命周期 |
| `git_service.rs` | owner-scoped Git status, diff, history, commit, and pull operations；push 与写操作共享 per-root 写槽，认证严格非交互（GIT_TERMINAL_PROMPT=0 + askpass 抑制 + SSH BatchMode），超时 120s 后按进程组终止。`git_log` 只读展示当前 `HEAD` 可达提交（含已合入侧线），按 `--topo-order` 排序并返回每个提交的 `parents` 与 `{headOid, offset}` 游标（每页默认 50、上限 200，坏游标返回失败事件）；每页同时读取当时的 tag（轻量/annotated 剥离至目标提交，仅 tag refs），每个提交的 `tags: string[]` 按名称排序、无 tag 为 `[]`；`git_pull` 只对本机已认证桌面窗口的注册工作区开放。diff 的 comparison 允许 `staged`/`changes` 与 `head`（工作区对比 HEAD 的差异，含未暂存与已暂存改动）；`untracked` 仍只允许自身 |

| `pi_launch.rs` | 启动契约共享基底（binary/args/env/extensions） |
| `telemetry.rs` | D10 匿名遥测 schema（Stage 0 接线） |
| `process_tree.rs` | 进程树管理（Unix pgid / Windows Job Object） |
| `child_supervision.rs` | 运行时注册表 + 启动孤儿清扫 + 终止信号兜底（复用 process_tree 的终止语义） |
| `environment_probe.rs` | 环境配置页的 host 探测：六工具固定版本命令、5s/候选超时、版本行前缀校验、只读 PATH 扫描供显示 |
| `environment_prompt.rs` | 安装 prompt 渲染（内联模板 + 单行 JSON 上下文），一次只授权一个工具 |
| `environment_install.rs` | 环境配置页的安装执行：spawn 内嵌 Pi `--no-session -p`、15min 上限、取消、结束后 host 复检 |
| `child_supervision.rs` | 运行时注册表 + 启动孤儿清扫 + 终止信号兜底（复用 process_tree 的终止语义） |

## Widget mirror registry

The main chat mirrors Pi `setWidget` payloads through `public/ui/widget-mirror-registry.js`. Ambient panels are keyed by the pushing runtime identity, so switching sessions hides inactive runtime panels and restores them when that runtime returns. Registered renderers such as rpiv-todo may consume tool results and history replay; unknown widget keys use a tolerant preformatted text panel. Blocking questionnaire UI is intentionally separate in `public/ui/questionnaire-card.js` because it has a one-shot lifecycle and must own cancellation and response draining. The card renders inline in the live turn's card slot (see below; Esc only while focused inside the card), not as a window modal. Because runtimes survive session switches, that card state (plus any walker requests already in flight) parks in `public/ui/background-questionnaire-store.js` keyed by session file / runtime id instead of being destroyed: a backgrounded runtime's `extension_ui_request` queues there with a sidebar unread badge, and the foreground mirror-sync path rebuilds the card and replays the queue when the user returns to that session.

The same survival applies to Pi's steer/followUp queue, but nothing on the wire can repaint it: Pi emits `queue_update` only when the queue mutates (push, dequeue on `message_start`, clear) and `get_state` reports just `pendingMessageCount`. `public/ui/pi-queue-park.js` therefore parks the last reported queue per session file (in memory only, dropped when that runtime stops or crashes, and not persisted — it mirrors Pi's live queue rather than becoming a second queue of record), and a session switch paints the incoming session's parked queue in place of the outgoing session's pills. Follow-ups themselves queue Picot-side instead (2026-09-26 spec): pi's queue protocol offers no per-item removal (`clear_queue` is all-or-nothing), so `public/ui/follow-up-queue.js` owns the follow-up truth per session file in localStorage (`pi-studio:followup-queue:<sessionFile>`), renders per-item edit/delete/send-now in `#queued-messages`, and drains one item at a time on the authoritative idle signals (`agent_settled`, an idle snapshot) — never on the optimistic idle an abort applies. Enter-while-streaming still goes to pi as a steer; pi's followUp bucket simply has no Picot writer anymore.

Blocking prompts — the datarx-safety-guard bash approval (`public/ui/safety-guard-dialog.js`) and the ask-user-question questionnaire (`public/ui/questionnaire-card.js`) — render **inline in the live turn that triggered them**, in `createTurnSection`'s unified `card` slot: the turn's last element, after the answer and its footer, so a required decision reads as the turn's newest stream item and never sits inside the rail's collapsible disclosure. Both fall back to the `#dialog-container` modal when no live turn can host them (replayed background request, parked restore, transcript re-render, abort). `closeLiveTurn` re-homes a still-pending card into the modal before the transcript drops its host turn: destroying the card would leave that runtime waiting on `extension_ui_response` forever, and answering `cancelled` on its behalf would silently Block.

Esc is card-scoped rather than document-level for both cards: an inline card shares the page with the composer and the stop button, and a page-level Esc must not be hijacked into a silent Block (questionnaire abandon) or a silent Block (approval cancel).

A session that returns to the front while its Pi run is still going gets no second `agent_start`, and history rendering carries no status row, so its running tail would otherwise read as a finished transcript behind a live stop button — and a run blocked on a question would look dead. Two rules keep that honest without trusting a cache: the **newest turn's rail always mounts expanded** (older turns stay folded, and the newest is the one holding this run's thinking, tool calls and any pending question, so it is never gated on a streaming flag that can be momentarily wrong exactly when the model is blocked); and the run-active signal is the OR of the host state machine (`runtime_snapshot`'s `lifecycle === "Working"`, event-driven and authoritative), the sidebar's streaming set, and Pi's instantaneous `isIdle` sample — only when all three say idle is the session treated as idle. On top of that, `handleMirrorSync` (and the disk-history render funnel) opens the adopted live turn after the transcript render (`maybeOpenAdoptedLiveTurn`), and the parked prompt is restored after that, so the card lands inline in the turn instead of in the modal container shared with the plain dialogs. Pi reports no run start, so that turn's elapsed readout begins at its first live output (`turn.js` `status.beginElapsed`) rather than at adoption; a turn that ended before producing anything is dropped instead of leaving an empty rail and status row behind. Because the in-memory park does not survive a reload or a cross-workspace return, the questionnaire is also derivable from the log itself: `public/ui/pending-questionnaire.js` finds the newest turn's `ask_user_question` call with no tool result, and an arriving blocking request with no card open rebuilds the card from that entry and binds the request (`adoptLoggedPendingQuestionnaire`) — the card's own matcher rolls the rebuild back if the request belongs to another tool, so a stale entry can never swallow someone else's dialog.

Live thinking renders **one rail row per thinking content block**, not one row per turn: `public/ui/thinking-blocks.js` tracks the open assistant message's blocks (Pi streams `thinking_delta` per `contentIndex`, and one message can carry several blocks — a second assistant message after a tool call, or an interleaved-thinking model emitting thinking → tool_use → thinking inside one message), and `renderStreamingThinkingInto(host, text, blockKey)` addresses one row by that key. The granularity matches the history render, where every thinking block of a message becomes its own block, so live and history read alike. Collapsing them (the earlier behaviour) squeezed a whole turn's reasoning into the first block and lost the block boundaries entirely.

## Settings → Daemon

Daemon 页签位于 General 后，集中 daemon 管理与 Remote access。app、landing 两个 shell 仅在此页签可见时驱动 5s 刷新；General 保留 Language / Updates / Embedded Pi。`daemon-section.js` 保留 IPC、停止与重启事务；`daemon-runtimes.js` 按 `workspaceId` 分组显示 master-detail，选择与停止目标使用 `(workspaceId, sessionId, instanceId)`，名称不参与身份判定。

会话名称由两个 shell 注入已有数据面 `transport.workspaceSessions(workspaceId)`，按 `session.id === agent.sessionId` 读取 JSONL 名称，不扩 `daemon_status`、不读侧栏缓存。每轮仅扫描 agents 涉及的唯一 workspace；同 workspace 的在途扫描不重发，完成后随下次可见轮询重读；名称扫描代与 status 轮次解耦——普通 status 刷新不使仍然相关的在途扫描失效，页签可见且该 workspace 仍在当前 agents 时迟到结果被接纳。离页或该 workspace 从当前 agents 移除才使在途扫描失效；移除后重新加入开新代，旧响应不更新文案。成功覆盖旧名（含清空），加载、无名与失败分别展示回退。Pair Device 只显示只读链接、过期标记与现有操作，移除本区 QR；LAN QR 模块不变。设计见 [`2026-10-19-daemon-tab-ui-design.md`](docs/superpowers/specs/not-started/2026-10-19-daemon-tab-ui-design.md)。

## Settings 数据面（/picot-config 桥）

**Settings 配置面跑在按需派生、无会话的配置 runtime 上**（`public/settings/config-runtime.js`，Landing 与项目页共用同一实现）。页面首次用到配置面时经 host 控制面 `spawn_config_runtime` 派生一个 `--no-session --no-tools`、cwd `~/.pi/tmp` 的 Pi 进程，`ConfigGateway`/OAuth 帧经 `ephemeral_command` 通道收发（landing-bridge-runtime spec v2 的机制，`public/landing.js` 与本页同源）。Settings 面板打开时 `retain()`、关闭时 `release()`：租约为零才停（`ephemeral_close`），命令在途或 spawn 在途时延迟到落地后关闭，避免误停其它消费者；工作区切换的 host 清理按 generation 生效，前端用 `invalidate()` 丢掉已失效目标并在下一次请求时重建。配置面因此不依赖活动聊天会话，也不干扰正在跑的回合。**项目层数据例外**：MCP 项目层与包技能 inventory 依赖 `PI_STUDIO_MCP_PROJECT_ROOT` 标记，只有注册过的主会话 runtime 携带它（见下节），所以这些读请求经 `public/settings/config-plane-router.js` 走活会话 gateway：有会话时读全两层，无会话时退到全局 runtime 只读全局层。Provider quota 与 Quick/Side Chat 的模型目录过滤仍在会话 gateway 上（避免进入项目页即派生进程），远程 host 页（`identity === "bridge"`）没有派生权限，全部退回会话 gateway。

**Decision model 目录与健康检查**：Settings → 模型 为每个 Provider 单独列出可用的 Pi classifier model（`getAvailableOfType("classifier")`），只读，不参与会话模型可见性或切换，也不复用聊天模型的健康状态。只有用户点击 Provider 的检查按钮时，`check_model_health` 才通过 Pi `ModelRegistry.classify()` 发起最小分类请求（可能产生计费）。结果按模型类型分别写入 `picot-models.json` 的 `health`（会话模型）与 `decisionHealth`（决策模型），同名模型互不覆盖。

**Context 分项与会话累计（2026-12-21 落地）**：聊天 Context/Compact 弹窗主数字取 Pi `get_session_stats.contextUsage`；分项粗估由 data_request `context_projection`（按工作区+会话文件+实例校验 exact live runtime target，await 后复核授权与实例）触发 host 向该 runtime 发送内部 `/picot-config context_projection`，扩展在 Pi 内用只读 API 计算，固定 4 字符/token，只回传数值、状态、身份与修订摘要，不传原文、工具 schema、正文或 base64；回包经 `__picotContextProjection` 一次性 waiter 定向交回发起连接，事件泵消费该标记且不进入 runtime_event 订阅广播。预算覆盖 system/tools/history（5,000 条目 / 2,000,000 字符 / 20,000 块），超预算分项在昂贵处理前返回未知；新增聊天/Info/Settings 的 stats 读取先经 `context_budget` 廉价预检（Pi `getEntryCount`/`getEntries` 预检），拒绝时不触发原生 `get_session_stats` 扫描，`session_stats` 为定向 data op、Settings 仍走 admin `agent.insights`；回包只截获带顶层 `__picotContextProjection` 键的专用信封，普通 `__picotConfig` 正文出现同名子串照常广播；远端设备回包前按持久化未撤销配对记录复核（不用视图重建判断撤销）；最近 API 请求只在该 Pi 实例通过 `message_end` 观察过对应完成回执时显示，否则未知；会话累计在 Pi 全零且无记录消息计数时才视为可证零，无法区分缺报时显示未知（Settings admin `agent.insights` 同步透传消息计数）。前端快照绑定工作区+会话文件+实例+模型+活跃 leaf 并记录采样时间（聊天展示采样时刻）；已提交变化使旧投影失效，每目标只保留一个在途读并在完成后补读最新版本；compact 成功后保留 Context 入口与已打开弹窗、显示未知并重采样（按 Pi `compaction_end` 的 `result`/`aborted`/`errorMessage` 判定成败，失败/取消不失效）；没有 live runtime 或同口径摘要时保持未知，不做历史聚合、不启动 Pi、不从可见树或子代理推算。Info 上方的会话累计与聊天弹窗共用同一份运行时 `get_session_stats`；Settings → Daemon 所选 runtime 明细经 admin `agent.insights`（Tauri `daemon_agent_insights`，需 lease 与调用窗口校验，按完整三元组核验 live target）显示当前上下文（含采样时间）与会话累计，不挂在 5 秒轮询上，离开或切换选择丢弃迟到结果。
**Context 分项与会话累计（2026-12-21 落地）**：聊天 Context/Compact 弹窗主数字取 Pi `get_session_stats.contextUsage`；分项粗估由 data_request `context_projection`（按工作区+会话文件+实例校验 exact live runtime target，await 后复核授权与实例）触发 host 向该 runtime 发送内部 `/picot-config context_projection`，扩展在 Pi 内用只读 API 计算，固定 4 字符/token，只回传数值、状态、身份与修订摘要，不传原文、工具 schema、正文或 base64；回包经 `__picotContextProjection` 一次性 waiter 定向交回发起连接，事件泵消费该标记且不进入 runtime_event 订阅广播。预算覆盖 system/tools/history（5,000 条目 / 2,000,000 字符 / 20,000 块），超预算分项在昂贵处理前返回未知；新增聊天/Info/Settings 的 stats 读取先经 `context_budget` 廉价预检（Pi `getEntryCount`/`getEntries` 预检），拒绝时不触发原生 `get_session_stats` 扫描，`session_stats` 为定向 data op、Settings 仍走 admin `agent.insights`；回包只截获带顶层 `__picotContextProjection` 键的专用信封，普通 `__picotConfig` 正文出现同名子串照常广播；远端设备回包前按持久化未撤销配对记录复核（不用视图重建判断撤销）；最近 API 请求只在该 Pi 实例通过 `message_end` 观察过对应完成回执时显示，否则未知；会话累计在 Pi 全零且无记录消息计数时才视为可证零，无法区分缺报时显示未知（Settings admin `agent.insights` 同步透传消息计数）。前端快照绑定工作区+会话文件+实例+模型+活跃 leaf 并记录采样时间（聊天展示采样时刻）；已提交变化使旧投影失效，每目标只保留一个在途读并在完成后补读最新版本；compact 成功后保留 Context 入口与已打开弹窗、显示未知并重采样（按 Pi `compaction_end` 的 `result`/`aborted`/`errorMessage` 判定成败，失败/取消不失效）；没有 live runtime 或同口径摘要时保持未知，不做历史聚合、不启动 Pi、不从可见树或子代理推算。Info 上方的会话累计与聊天弹窗共用同一份运行时 `get_session_stats`；Settings → Daemon 所选 runtime 明细经 admin `agent.insights`（Tauri `daemon_agent_insights`，需 lease 与调用窗口校验，按完整三元组核验 live target）显示当前上下文（含采样时间）与会话累计，不挂在 5 秒轮询上，离开或切换选择丢弃迟到结果。

Settings → Models/Configuration 的 catalog、API key、models.json、OAuth 操作不再走静态 `host_models` 读盘路径，而是通过 `extensions/picot-bridge.ts` 注册的 `/picot-config` 命令在 Pi 进程内执行：WebView 以 `runtime_request(prompt)` 发起，结果经 `ctx.ui.notify` 的 `__picotConfig` 帧按 request id 回关（`public/settings/config-gateway.js`）。模型 catalog 与认证状态读 Pi live `modelRegistry`，因此 shell 环境变量凭证（如 `ANTHROPIC_API_KEY`）能正确显示。Codex OAuth 走同一通道：login/logout 以 `oauth_logout`/`start_oauth_login` op 触发，事件以 `__picotOauth` 帧流式返回，前端在 runtimeEvent 分发前按 M3 互斥优先消费（`public/settings/oauth-gateway.js`）。Settings 的 skills inventory/mutation、默认 thinking level 也走 bridge。Settings → MCP 页同样走 bridge。配置面已切换到 Pi 原生两层：`<agent dir>/mcp.json`（全局）与 `<cwd>/.pi/mcp.json`（项目，受信任项目才读），页面两个页签对应这两层，不再检测或依赖 pi-mcp-adapter（见 [`2026-09-13-mcp-settings-page-design.md`](docs/superpowers/specs/implemented/2026-09-13-mcp-settings-page-design.md)）。op 为 `mcp_list_servers`/`mcp_save_server`/`mcp_delete_server`/`mcp_toggle_server`（`extensions/mcp-settings.ts`，同目标写入复用 settings lock：锁内重读、按文件 bytes revision 比对、tmp+rename 原子落盘、0600）；孤儿 adapter/shared 层只作一次性、用户显式确认的复制来源（`mcp_migrate_adapter_config`，源文件保留、已有同名目标不替换）。合法性判定使用 MCP 专用 parity 模块 `extensions/mcp-native-config.ts`：严格 JSON、只认 `mcpServers` 键、按上游规则校验并归一 exposure 别名，`toolExposure` 整表替换、精确工具名优先于通配。完整服务器沿用既有编辑表单与 command 数组 round-trip 契约；原生不生效的条目只加诊断，不改其编辑契约。

Settings → 已安装扩展详情页的 advisor 配置渲染器（`public/settings/package-extension-settings.js`）同样走 bridge：`advisor.config.get`/`advisor.config.set`（`extensions/extension-settings.ts`）读写 `~/.config/rpiv-advisor/advisor.json`，read-modify-write 保留未知键、tmp+rename 原子写 + best-effort 0600，模型列表与 effort 档位取自进程内 modelRegistry + pi-ai `getSupportedThinkingLevels`，生效时机为下次 session_start（advisor 每次 session_start 重读磁盘）。host 侧旧的静态 catalog、OAuth、skills inventory 路由已删除；`host_models.rs` 仅保留 settings.json IO。

Settings → 已安装扩展详情页的 pi-fff 配置渲染器（同文件 fff 条目）走 **host 控制面 op** 而非 bridge：`get_fff_config`/`set_fff_config`（`src-tauri/src/fff_config.rs`，main.rs 控制分发，Desktop+owner 门禁接受 landing owner）读写 `~/.pi/agent/pi-fff.json`（尊重 `PI_CODING_AGENT_DIR`）。get 计算逐字段 env > file > default 有效链与 shadow 集（host 进程 env 即内嵌 Pi 继承的 env；flag 检测放弃——内嵌 Pi 的 argv 从不含 `--fff-*`，终端 pi 逐实例不可观测，`flagShadowed` 恒空保持载荷形状），set 为单键 save-on-change：宽松读入后重建 schema 干净文件（additionalProperties:false，未知键丢弃、永不写出 invalid 文件），`reset` 写仅含 `$schema` 的最小文件，写经 `host_config::write_json`（proper-lockfile + tmp+rename + 0600）。走 host 意味着 landing 页（无 Pi 进程）也能配置 fff；文件编辑需重启 Picot 生效（fff 在模块加载时读一次配置）。

### Settings → MCP 项目覆盖（只读展示；写入能力保留在 bridge 层）

**Picot 只管理全局层**：项目页的 project 页签只读展示 Pi 从 `<root>/.pi/mcp.json` 加载的条目（名称、来源、enabled/exposure/toolExposure），不提供新增/编辑/删除/开关/「导入全局设置」/adapter 迁移入口；项目文件与 Pi 的加载行为一字不动。全局层的增删改与 `pi mcp login|logout` 不受影响。无活动会话时项目层读不到（标记只发给主会话 runtime，见下文准入段），页面显示只读说明而非伪造数据；`mcp_import_global_overrides` 与 `mcp_migrate_adapter_config` 仍在 bridge 中（`extensions/mcp-settings.test.ts` 覆盖），只是不再有 UI 入口。

以下写入准入规则对仍存在的 bridge op 继续有效：

项目页的“导入全局设置”是一次批量快照，不是同步系统：它把全局文件里每个有效服务器（含停用项）按精确同名写进项目 `mcp.json`，只写三个显式值 `enabled`/`exposure`/`toolExposure`（缺省 `true`/`codemode`/`{}`），不复制 command/url/env/headers/oauth/auth 或顶层 `autoEnableCodemode`。已存在的同名项目项原样保留，仅 `-`/`_` 名称空间冲突与全局非法项跳过并在结果里报告（不改名）；重复导入无新增即不写盘。全局或目标文件损坏时整批拒绝，不把坏文件当空配置。op 为 `mcp_import_global_overrides`（无客户端路径与 entries 参数），返回 `{imported, skipped, changed, path, revision}`。

项目 override 的 detail 只有名字、来源与三个字段：启用开关即时写显式 `enabled`，exposure 四值 select，toolExposure 为整表 JSON 编辑（`{}` 明确清空）。没有“继承全局”下拉、不显示连接参数、不放 OAuth 按钮；需要认证时回全局页操作。外部已有的部分 override 按 base+override 的有效三值显示，保存时物化为三个显式值。连接与 auth 继续继承全局；全局服务器消失时该项不可保存但可移除，移除只删项目项，恢复全局设置不等于停用。运行身份按 Pi 的“有效 global scope/source + 项目 override 路径”匹配：状态徽标只接受同时命中精确 name、global scope、global source 与 override 路径的报告；完整定义只接受来自自身文件与自身 scope 的报告；invalid/丢 base 行不借状态，缺报告一律显示未知、不推断项目未信任，也不据此给出 `/mcp login` 控件。

项目读写准入不依赖 `ctx.cwd`：宿主只在经注册表验证的 primary launch 上发行 `PI_STUDIO_MCP_PROJECT_ROOT` 标记（`pi_launch::native_launch_spec` 在 Registered 准入后写入 canonical cwd；Config/Quick/Side/Standby 及 spawn 前一律清除继承值），bridge 要求标记绝对、**仍 realpath 解析为自身**（host 发行时的 canonical 根即授权身份：路径被 rename/换成 symlink 或祖先被替换后，不得把新目标升格为新授权），且 `ctx.cwd` 的 realpath 等于该标记（合法 symlink alias 仍可用），再合并 `ctx.isProjectTrusted()` 与最近 `trust.json` 决定（更近的显式 `false` 覆盖受信父目录，坏 trust 文件按不信任处理）。MCP 全局文件与 trust store 都从与 Pi 相同的 agent root 读取（`PI_CODING_AGENT_DIR` 优先，其次 HOME/USERPROFILE/APPDATA），避免页面导入另一份全局配置或查询另一份信任记录。项目路径限定 `<root>/.pi/mcp.json`，`.pi` 与目标文件的 symlink/非普通文件、越界路径、非 ENOENT 读失败一律拒绝——**读写两侧都适用**（inventory 对违规路径只报告错误、不列出条目）。每次同目标写入在 settings lock 内**重新**验证路径布局与 trust（`verifyProject` 重读 trust.json），因此在等待锁期间发生的撤权或 `.pi`/`mcp.json` 被换成 symlink 都会拒绝，目标 bytes 不变。list 返回各文件 bytes revision，编辑/删除/toggle 与 override 保存**必须**携带预期 revision（override 另带全局 revision），kind/intent 也必填并与实际存在性一致，新建要求目标不存在；完整项目定义还要与全局层做 `-`/`_` 名称空间冲突检查。CLI 与外部编辑器不遵守本锁，最终比对到 rename 之间仍有竞态，文档不作完全事务隔离声明。

前端项目操作有两层绑定：**渲染绑定**（控件渲染时冻结 context + routing triple，旧控件先与当前值比较，不符即拒绝、不发送）与**动作绑定**（用户动作同步捕获 target，经 `ConfigGateway.call` 的 MCP 专用同步 `beforeSend` 钩子在 readiness 之后、`runtime.request` 之前复验页面存活与完整 routing triple，失配即拒绝、不回退新工作区、不重试；已发送的请求只可能仍指向原 target，由既有 host owner/generation 准入裁决）。完整定义的 revision 取自渲染行而非点击时的列表查询。工作区切换清空旧列表、草稿与状态；override 的未保存 exposure/map 草稿按 `source+name+revision` 存放，成功 toggle 会把内存行与草稿一起推进到回执返回的新 revision 并保持到 inventory reload 落地（reload 慢或失败期间字段仍可编辑，窗口内输入不丢、重试后仍显示），因此即时开关不会吞掉未保存编辑。状态查询按 context、失效代数与请求序号发布，只有当前 context 的最新请求能写回，配置写入成功后先递增代数再以 `mcp_server_status {refresh:true}` 使宿主 60 秒缓存失效后重查。

MCP 状态与登录走 host 控制面（内嵌 `pi mcp login|logout|list --json`，owner-bound 生命周期与 300 秒登录超时，见 [`2026-10-02-mcp-oauth-login-design.md`](docs/superpowers/specs/2026-10-02-mcp-oauth-login-design.md)）。runner 接受退出 0 与退出 1 的 `{servers, errors, note?}` 报告（退出 1 表示报告内含失败或配置错误，不是查询失败），坏 JSON、缺字段、其他退出码、信号终止或 spawn 失败一律作为查询错误且不入缓存；返回前投影为安全字段：transport 只给 `http`/`stdio` 标签，配置错误与服务器错误替换为固定文案但保留计数，note 归一为项目未信任提示，URL、命令、args、stderr 与凭据不进 WebView、不写日志。

### Settings → Subagents（候选盘点与受限名字级覆盖）

`public/settings/subagents-tab.js` 经 `WsTransport` 调用四个专用 v2 host op：`subagents_inventory`、`subagents_get_detail`、`subagents_create`、`subagents_set_override`。控制帧仅允许当前认证的 desktop owner；项目请求必须附当前 Registered owner 的 `workspaceId` 与 `workspaceGeneration`，host 在阻塞扫描前后重新检查 owner 绑定并核验项目信任。Landing 只展示全局页，不提供项目身份。前端不传任意路径；host 从 `pi_launch::resolve_pi_agent_root()` 解析全局根，从 owner 注册表取 canonical workspace root。

`subagents_inventory.rs` 将全局、项目、安装包与可用内置定义整理成同一磁盘候选快照，列表只返回有限元数据；详情通过 host 发行的 candidate ID 重新扫描后限量读取本页范围内的原始 `.md`。`.agents/`、`agentScanDirs`、环境扫描目录和运行时注册代理等范围外来源只列来源与诊断，不读取或返回 prompt。扩展解析的 project root 与工作区根不同则禁止项目创建和覆盖。

候选元数据同时从定义 frontmatter 解析只读 `timeoutMs`（正整数且 ≤2147483647；缺失或非法记为 null，不当作有效值），随 inventory/detail 返回并在详情页只读展示，不提供编辑控件；`subagents_set_override` 拒收 `timeoutMs` 参数，不把该字段写入 `settings.json` 或定义文件。

当前 `scripts/subagents-parity-spike.mjs` 对内嵌 Pi 的 `/run` 与 `/subagents-models` 不能取得足够的运行时证据，结论是 `disk-candidates-only`：host 不声称磁盘候选即生效代理，不显示 winner/推算值。**受限名字级覆盖已开放（2026-10-02）**：自定义/扩展包/builtin 三类候选统一写 `subagents.agentOverrides.<runtimeName>`（全局层 `~/.pi/agent/settings.json`、项目层 `<cwd>/.pi/settings.json`，不修改任何 `.md`）；资格门为「本作用域快照内无已知 runtimeName/alias 冲突（含 alias↔alias）且 runner 为 native」——`writeQualified` 只表示快照内允许保存，**不证明 live winner**；范围内扫描不完整继续拒写，仅范围外未知占用（`.agents/`、运行时注册等）降为警告。已知被遮蔽者、external/未知 runner 不可保存；`.md` 新建的独立拒写门维持关闭。保存仍受 owner/trust/root/revision 校验与单锁原子事务保护。

写入实现位于 `subagents_settings.rs` 与 `host_config.rs`：覆盖限定 scope 的 `settings.json`、按写入层投影回显、锁内按文件 revision 读-比-改-原子替换并保存私有备份；新建限定 agents 目录（当前禁用），用同目录私有临时文件与 hard-link 排他发布，并在确认及发布前复验 inventory revision、同名候选集合。外部不遵循本锁的写者仍存在最终比对到 rename 间的竞态；父目录 symlink 竞态与 Windows/Linux hard-link 行为仍需平台实测。与 pi-subagents 0.74 的已知差异：host 额外接受裸 `ssh://` 包源。

#### pi-subagents 的来源优先级（0.75.0 源码实证）

静态定义在 `agentScope: "both"` 下按 **builtin < package < user < project** 合并（Map 覆盖序实现，`agent-selection.js:1-21`）：跨层同名有确定性胜者，低层被过滤出 effective 列表（`/subagents` 管理界面仍列全部来源层）。**同层**同名（两个 user 文件、两个包）胜者取决于扫描次序——0.75.0 未承诺稳定次序，Picot 对此维持双方拒写。alias 不参与覆盖查键（查键只有完整 runtimeName），但参与调用解析（canonical → localName → alias）；不同 runtimeName 共享 alias 在 `/run` 调用时报 ambiguous。runtime 注册代理参与发现但不参与 settings 覆盖，同名注册在合并时抛错。

#### 覆盖字段面（settings.json `subagents.agentOverrides.<runtimeName>`）

对 builtin/package/user/project 四类静态定义全部生效（custom/package user→project 逐字段叠加、project 胜出；builtin 项目条目整条替换 user 条目，且有效显式条目可绕过同层 `disableBuiltins`）。settings 覆盖 **替换** frontmatter 同名字段，优先级链为 settings > frontmatter > 默认值（provider 定向覆盖与单次 `/run` 参数更高）。runtime 注册代理的覆盖面收窄为 model/provider/fast/thinking 四项。

可覆盖字段（`parseBuiltinOverrideEntry`，`agents.js:700-873`）：`model`（默认继承父会话）、`thinking`（默认模型缺省；枚举 off/minimal/low/medium/high/xhigh/max/false）、`advertise`（默认 false；true 时 name+description 注入父 system prompt 的 agent 目录，上限 16 个/12KB）、`disabled`（默认未设=启用）、`description`、`tools`/`excludeTools`（子代理工具白/黑名单）、`systemPrompt`/`systemPromptMode`（默认 replace）、`inheritProjectContext`（默认 true）/`inheritGlobalContext`（默认 false，仅前者为 true 时有意义）/`inheritSkills`（默认 true）、`defaultContext`（默认 fresh；fork=携带父会话副本，仅一致性守门角色如军师/老法师使用）、`output`/`outputMode`/`defaultReads`、`machine`、`skills`、`extensions`/`subagentOnlyExtensions`、`allowNestedSubagents`/`allowedAgents`、`acceptance`/`acceptanceRole`、`fast`/`defaultProvider`、`mutationTools`/`toolBudget`。不可覆盖：`aliases`/`package`（身份字段）、`async`/`timeoutMs`/`skillPath`/`memory`（仅 frontmatter/调用层）。

Picot 设置页 UI 目前暴露 `model`/`thinking`/`advertise`/`disabled` 四字段（高频调优与运营开关）；其余字段属定义/契约性质（安全边界、人格、环境装配），留定义文件层。

Global 作用域另提供 pi-subagents 全局超时设置（分钟展示与编辑、毫秒持久化）：经 Settings config runtime 的 `subagents.timeout.get`/`subagents.timeout.set`（`extensions/picot-config.ts`，列入 `config-plane-router.js` 的 `GLOBAL_CONFIG_OPS`）读写 `~/.pi/agent/extensions/subagent/config.json` 顶层 `timeoutMs`。该值须为正整数毫秒且 ≤2147483647；缺失或非法时按未设置显示上游内建默认 30 分钟。写入沿用 settings lock（`config.json.lock`）锁内重读-改-原子替换，保留 `waitTool` 等无关顶层键；重置/清空删除 `timeoutMs` 键而不写 null；坏 JSON 明确报错且不改动文件。前端分钟输入校验 1–35791 的正整数分钟并乘以 60000 保存。

#### 设置页的两个正交维度

- **scope 页签（Global / Current project）= 文件归属与写入目标**，不是运行范围：全局写 `~/.pi/agent/settings.json`、项目写 `<cwd>/.pi/settings.json`；`/run` 始终按 `both` 合并发现，页签归属不改变生效范围。项目层可覆盖全局定义（user→project 叠加）。
- **子页签（自定义 / 扩展包）= 纯前端浏览分类**：自定义 = 该 scope 的 agents 目录候选（全局含 builtin 只读组于扩展包子页）；扩展包 = 该 scope 的包来源候选按包身份分组。子页签切换不重新请求（同一盘点快照投影）；host 请求只带 global/project。

页面顺序为 scope 页签 → 描述 → 子页签 → 计数 → master/detail。子页签复用技能页 `.skills-scope-tabs` / `.skills-scope-tab`，描述与计数复用 `.settings-help`。自定义计数为该视图候选数；扩展包计数包含 builtin 候选，但包数仅按 package 来源的 `packageIdentity` 去重。启用开关位于 detail 名字行右端，即时写入/清除本层 `disabled`，保留其他字段草稿。模型选择器复用 rpiv-advisor 的 `loadModelChoices` / `appendModelOptions` 原生 select；经 `ConfigGateway` 加载真实 catalog 与 scoped 模型，landing 同样可按需派生全局配置会话。常驻盘点横幅和页底范围外诊断不再渲染；逐候选状态与禁写原因仍展示。归档 spec 见 [`2026-09-30-subagent-settings-design.md`](docs/superpowers/specs/implemented/2026-09-30-subagent-settings-design.md)。

当前生产用法（2026-10-03）：Dr. Lin 的 24 agent 团队定义全部在 git 源包 `datarx-agents-team`（`agents/{research,software,writing}/` 递归子目录），`.md` 不含 model/thinking；每角色分工经 `~/.pi/agent/settings.json` 的 agentOverrides 配置（23 条，与 Paseo agentProfiles 字节一致），小工按设计不配（继承调用方模型）。

### Settings → Skills（自定义 / 扩展包两页签）

技能页一级页签为「自定义」与「扩展包」（原三页签「已发现/安装/扩展包」已于 2026-10-03 收敛）。

**项目层只读**：Project scope 的自定义技能管理保留（host 控制面 `list_skill_inventory`/`set_skill_enabled`，与配置 runtime 无关）；扩展包（packages）的项目作用域只读——Pi 从 `<root>/.pi/settings.json` 的 `packages[]` 加载，Skills 扩展包页与 Extensions 页都不再提供项目级启停/更新/移除/安装入口，仅全局安装管理可用。

**自定义页签**：内部保留 Global / Project scope 切换，按 scope 请求 host 控制面 `list_skill_inventory` 并按 `roots[].scope` 过滤展示；启停经 `set_skill_enabled`。「已发现」→「自定义」是浏览分类改名，语义不变（含自动发现目录与 customRules，非仅手写技能）。

**内联安装**：安装入口是 scope 行右端的「安装新技能」按钮（标准按钮样式），代表「安装到当前显示的 scope」（global → 用户级、project → 项目级；安装 payload 恒用 `global|project`，绝不写 inventory 的 `user`）。点击直接弹出原生目录选择器（无中间 idle 步骤），取消即收起安装区。安装区（pick→scan→select→confirm→install，`public/settings/skills-install-tab.js`）不是页签：app.js / landing.js 将其作为独立面板挂在自定义列表下方，`open(scope)` 固定目标并立即触发 picker；打开期间自定义页锁定（scope 页签/重扫/启停禁用），切换到扩展包页签仅隐藏面板、安装会话保留；「重新选择目录」只在 scan 落地（selecting）或失败（error）后出现。候选只传 opaque `{kind,id}`；host freshness 校验要求源变化重扫后再次确认。Landing 仅全局入口（无项目安装按钮）。安装成功后按安装 scope 刷新 `list_skill_inventory`，刷新失败不改变安装成功结论；runtime 不热重载 skills，须新建 session 或重启 Pi 生效。

**分组头控件**（2026-10-03 恢复）：自定义页 group 行 = 右对齐「{n}/{N} 已启用」徽章（span.skills-group-status）+ 三态开关（input.skills-switch；all-on 勾选、all-off 空、mixed 停中间 indeterminate），点击开关整组启停。b359730 曾把两页合并为单文字按钮，自定义页已改回旧形态；扩展包页维持合并按钮（其数据本就无 mixed 态）。

#### Packages（扩展包技能配置契约）

Pi 的 package skill 配置属于 `settings.json` 的 `packages[]` entry，而非独立的 skill enabled 表。entry 可为 source 字符串，或带 resource filter 的对象：

```json
{
  "packages": [
    {
      "source": "npm:example",
      "skills": ["!skills/**", "+skills/foo", "-skills/bar"]
    }
  ]
}
```

`skills` 未定义表示该 package 的 skills 按默认规则加载；空数组 `[]` 表示不加载该 resource type。普通 pattern 选择匹配资源，`!pattern` 从集合排除，`+path` 强制精确包含，`-path` 强制精确排除且有最终优先级。pattern 相对 package root 匹配 skill directory/`SKILL.md`。因此单个开关写入精确 `+relativePath` 或 `-relativePath`，不应将 UI 的 enabled state 持久化为另一套配置格式。

global `~/.pi/agent/settings.json` 与 trusted project `<workspace>/.pi/settings.json` 均可声明 package。project 普通 entry 按 identity 覆盖 global entry；匹配 global source 的 project `autoload:false` entry 是 delta：继承 global source/installed root，并以 project resource filter 覆盖 effective state。未受信任项目不得读取或写入 project package settings。

Picot 的 Packages tab 由 `public/settings/package-skills-tab.js` 渲染；它经 `/picot-config` 的 `list_package_skill_inventory` 取得 `extensions/package-skill-inventory.ts` 解析出的 effective package candidates 和 enabled state。单项切换发送 `set_package_skill_enabled`，bridge (`extensions/picot-config.ts`) 在同一 scope 的 settings 文件上使用 settings lock 与 atomic write 更新 `packages[].skills`，随后返回重算后的 inventory。该修改只影响后续 Pi resource discovery，响应携带 `runtimeRestartRequired: true`；当前 runtime 不热重载 skills，用户须新建 session 或重启 Pi 后生效。

### 项目信任（trust.json）

Pi 以 `~/.pi/agent/trust.json`（键为 canonical 路径，值为 true/false/null）决定是否加载项目本地 `.pi/` 资源（skills/prompts/extensions/settings.json 等）。RPC 模式无 UI 询问、Picot 的 `project_trust` extension 分支返回 `undecided`、Pi 对「ask 且无 UI」的兑底是不信任，因此 Picot 必须自己建立信任决定：

- **写入点**（`src-tauri/src/project_trust.rs`，均为 best-effort，失败仅 `log::warn` 不阻断）：①`workspace.add` 控制面 op 成功后，按返回的 `canonicalPath` 写入；②`pi_launch::native_launch_spec`（open_workspace / restart_runtime / workspace transition 的统一封装）在 spawn 前写入，并在同一 wrapper 上发行 `PI_STUDIO_MCP_PROJECT_ROOT` 标记（canonical cwd），作为项目 MCP 读写的宿主准入依据。通过 Picot 添加或打开已注册 workspace 即显式信任手势，会覆盖该路径的显式 `false`。ephemeral/quick/side-chat runtime 走 `native_launch_spec_for`，**不**写信任（临时目录保持隔离）。
- **写入协议**：复刻 Pi 的 proper-lockfile 语义——`create_dir`（原子 EEXIST，绝不可用 `create_dir_all`）在 `trust.json.lock` 目录上获取锁，10s mtime 过期阈值，20ms 重试、上限 750 次，`remove_dir` 释放；read-modify-write 保留其他条目，键排序 + 2 空格 JSON + 尾随换行与 Pi 的 `writeTrustFile` 逐字节一致，tmp+rename 原子落盘。
- **查询语义**：`skill_scope_context` 改用 `is_project_trusted`，对齐 Pi 的 `findNearestTrustEntry`——从项目根向上找最近的 true/false 条目（更近的显式 `false` 覆盖受信父目录），null/缺失继续上溯，无条目则不信任。

## Settings → 环境配置（host 探测 + 交给 Pi 安装）

新增顶级「环境配置」页，导航顺序为 通用 / 外观 / 模型 / 扩展包 / 技能 / MCP / 子代理 / 环境配置 / 高级配置 / 使用量；Landing 与已注册 workspace 都可访问。页面只展示与转发，事实全部来自 host。

### Host 探测

host 用固定命令白名单跑短进程解析版本：`git --version`、`python3 --version`（Windows 先 `py -3 --version` 再回退 `python --version`）、`npm --version`、`uv --version`、`officecli --version`、`dws --version`；每候选 5s 超时，超时按失败处理，不杀主 app。不使用模型、不联网、不经 WebView shell。路径解析交给 OS 启动器（`Command` 自身按 PATH/PATHEXT 查找），host 另做一次只读 PATH 扫描**仅用于显示**实际路径。

版本必须来自该工具自己那一行：git 要求 `git version` 前缀、python3 要求 `Python` 前缀、dws 要求 `dws version` 前缀；只读 stdout（python3/officecli 例外，可读 stderr）。错误行里出现的其它版本号（npm 报错提到 Node 版本、连接失败提到 IP）不得被当成该工具版本。

**R（第 7 个工具，可选档）与 Windows 注册表兜底。** R 的探测命令是 `R --version`，须 `R version` 前缀。R 的 Windows 安装器静默装完不写 PATH（R for Windows FAQ），故 Windows 上 PATH 候选全部启动失败后追加注册表兜底：读 `HKLM\Software\R-core\R`（无管理员安装为 HKCU）的 `InstallPath`，用解析出的 `bin\x64\R.exe --version` 复跑、仍要求 `R version` 前缀；通过即 `ready` 且带 `viaFallbackPath: true`——此时 R 仍不在 Picot 进程 PATH 上，agent 会话须重启 Picot 后可用，页面对该情形显示「已安装，重启 Picot 后可用」。注册表只用于定位程序路径，版本一律来自 R 自己的输出行。macOS 无需兜底（官方 pkg 建 `/usr/local/bin` 软链，Homebrew 在 PATH 上）。安装/更新运行的复检判 `ready` 且 `viaFallbackPath` 时，host 用 `pi_path::apply_windows` 把 R 的 bin 目录幂等追加进用户 Path（保留 REG_EXPAND_SZ、广播 `WM_SETTINGCHANGE`），写失败只进运行原因、不改判成功；纯检查不改机器状态。页面提示语由 `userPathFixed` 门控：检查态或写入失败仅陈述「不在 PATH」（失败原因在运行块可见），写入成功才承诺「重启 Picot 后可用」。

### 安装与更新（交给内嵌 Pi）

用户点安装/更新即授权**当前这一个工具**。host 执行 `<embedded-pi> --no-session -p "<prompt>"`，cwd 为系统临时目录，同时最多一个任务。取消与 app 退出都只 kill 直接子进程：**不保证进程树零逃逸、不做重启后仍可恢复的清理状态、不使用 Windows Job Object**——与「不引入 OS 级沙箱」是同一种已接受的残余风险（见下节）。

prompt 由 host 用探测事实渲染（`environment_prompt.rs` 内联模板：当前工具与动作、官方 URL、验证命令、停止条件），页面「复制 prompt」用的是**同一份字符串**；上下文只有 host 事实，页面无法扩大授权范围。

**R 的镜像选择（仅 R，确定性，不测速）。** `environment_install_start` 在 installer 取锁**之前**、锁外 await：host 拉 `https://cran.r-project.org/CRAN_mirrors.csv`（`environment_mirror.rs`，5s 超时），过滤 `OK==1` 且 `CountryCode==cn`，取第一个官方镜像作为 `downloadUrl` 进 prompt 上下文；拉取/解析失败回退官方根 `https://cran.r-project.org/`。`officialUrl` 恒为官方根，授权边界不变；其他工具上下文不含 `downloadUrl`，也不做任何网络测速。

### 复检契约

agent 的 exit code 与自然语言都不是成功依据：进程退出后 host 立即重新探测该工具，只有探测 `ready` 才算成功；正常退出但复检未就绪 → `failed` 并显示复检原因；更新后版本未变化则如实标注。任务结束后 `status` 仍返回**最后一次快照**，切走页面再回来仍能看出是哪个工具、什么动作、什么结果。

任务到终态时页面发一条系统通知（复用既有 `show_task_notification` 数据帧，不带 workspace/session，因此 Landing 也能用）：**只在用户不在该页面或窗口不可见时发**，因为页面自己就在显示判决文案。该帧在宿主侧受两重约束——desktop-owner 门禁（LAN 配对设备不能弹横幅）与用户的通知偏好 `notifications.taskCompletion`（Settings 开关写入）。无 session 的通知没有点击跳转目标，因而不产生 `notification_activated`。页面在任务运行期间**不因离开页面而停掉轮询**（只在空闲时停），否则「离开后完成」这一情形永远观察不到。

### 控制 op（逐个 `require_native_owner`）

| op | payload | 返回 |
| --- | --- | --- |
| `environment_check` | — | `{tools: Probe[]}`（跑真实进程，须离开 async worker） |
| `environment_install_start` | `{tool, action:"install"\|"update"}` | `Snapshot`；已有任务时 `maintenance_busy` |
| `environment_install_status` | — | `Snapshot \| null` |
| `environment_install_cancel` | — | `Snapshot \| null` |

`Probe = {toolId, status:"ready"|"missing"|"failed", version?, executablePath?, reason?, officialUrl, tier, viaFallbackPath}`；`Snapshot = {tool, action, phase:"running"|"done"|"failed"|"cancelled", prompt, log, probe?, reason?, userPathFixed}`（`userPathFixed` 仅 Windows R 兜底复检且 `apply_windows` 成功时为真，页面据此门控「重启后可用」提示）。四个 op 走既有 `host_request` 控制面，不新增 `/api/*` 路由；页面打开不自动探测。不做联网的「最新版本」比较（`environment_install_start` 里 R 的镜像列表拉取是唯一例外，见上节）。

## Office 文件原生预览（anydoc）

选中候选 Office 文件（后缀 `doc/docx/rtf/odt/ppt/pptx/odp/xls/xlsx/ods` 共十种）时，`file_read` 走内嵌 `anydoc` crate（精确 pin `=0.2.5`，MIT）的原生转换分支，产物为只读 Markdown（`previewStatus:"ready"` + `renderAs:"markdown"`）。安全与资源边界：

- **输入上限分层**：单帧读与写入保持 8 MiB（`host_files::read`/`write`）；候选分支经 `read_with_cap`、通用预览经分块链路（见下节）同为 64 MiB 读取上限。解析时内存占用可能远大于输入，且没有进程内存硬上限。
- **输出上限**：转换 Markdown 超 2 MiB UTF-8 即失败（远低于 WebSocket 响应上限的 JSON 转义最坏情形）。
- **并发**：进程级两枚信号量 permit；请求先过 permit 才读盘/检测/解析，permit 随 blocking 闭包持有到缓冲区全部离开作用域。第三份并发请求只会等待，不占输入内存。提高上限需先做 macOS/Windows 双平台峰值 RSS 基准。
- **授权跨长任务**：`PreviewScope`（owner/workspace/generation）在 permit 等待前、permit 到手后、解析完成后三点重校验；workspace 转场中途落地则丢弃结果返回 `unauthorized_target`，绝不返回旧内容。
- **无硬取消**：进程内解析不可强停；浏览器 abort 只是忽略响应，不释放运行中转换的 permit。需要硬超时/硬取消时必须改为可杀死的隔离 worker 进程。
- **错误去敏**：adapter（`anydoc_preview.rs`）持有封闭错误码枚举，AnyDoc 细节（part 名、限额、路径、字节、Display 文案）不出模块、不进日志（host 只可记录固定码）；浏览器只见通用 `conversionFailed`。`ConvertError` 为 `#[non_exhaustive]`，通配分支只映 `Internal`。升级 anydoc 版本须重审依赖树 + 全错误码契约测试。
- **fail-closed**：候选后缀但内容检测为 PDF → `conversionFailed`，绝不改道 PDF 原始路由；检测出的非 Office 格式（EPUB/CSV 等）同样拒绝。
- **图片策略**：转换文档的 Markdown 渲染只接受 base64 栅格 data URI（png/jpeg/gif/webp），其余来源（SVG/远程/相对/未知 MIME）替换为本地化文本 `files.preview.converted.remoteImageHidden`。
- **无网络/无 OCR**：不调用 AnyDoc 托管 OCR/API key/任何网络路径；PDF 留在既有 PDF 预览路由。

## 文件预览读取（分块传输）

通用文件预览（文本、图片、PDF）与 Office 候选共用同一读取上限 64 MiB（`host_files::PREVIEW_READ_BYTES`），写入上限保持 8 MiB（`host_files::MAX_FILE_BYTES`，`file_write` / `host_files::write` 不变）。WebSocket 物理帧上限仍是 16 MiB（`WS_PHYSICAL_FRAME_BYTES`），不抬帧、不新增服务或 HTTP 路由。

- **协议**：三个 `data_request` op 走既有认证数据面（loopback 与 relay 会话管线共用）：`file_stream_open`（`{path, mode:"read"|"raw"}`）→ `file_stream_read`（`{handleId}`）× n → `file_stream_close`（`{handleId}`）。`mode:"read"` 对图片/PDF 后缀只做打开校验并返回元数据（`isBinary:true`、`mimeType`，无 `handleId`），其余按 UTF-8 文本分块；非法 UTF-8 返回 `binary_file` 并丢弃句柄。Office 候选（`anydoc_preview::is_candidate`）在 open 时直接走既有 anydoc 转换并返回只读 Markdown 响应，不进入分块。`editable` 仅在 `mode:"read"` 且 `size <= 8 MiB` 时为真，超过写上限的大文本只读预览。
- **分块大小**：`FILE_CHUNK_BYTES = 1.5 MiB`（3 的倍数，未填充 base64 分块可直接串接为整文件编码）。文本块最坏 JSON 转义（控制字符 ×6）约 9 MiB，raw 块 base64 约 2 MiB，均在 16 MiB 帧上限内。
- **前端接线**：`public/app/transport.js` 的 `fileRead` / `fileRaw` 改用上述三步流；`fileRead` 组装文本（或透传 Office/图片元数据），`fileRaw` 拼接 base64 分块，两者在 `finally` 中发送 `file_stream_close`，abort 在两块之间生效。面板与 Markdown 内联图片不需改动，PDF/图片/文本完整预览链统一走分块。旧单帧 `file_read` / `file_raw` 数据 op 保留原契约与 8 MiB 上限。
- **每块授权与路径安全**：open 用 `authority_scope` 捕获 owner/workspace/generation（配对设备取 device view）并复核；路径经 `host_files::resolve_existing` 做 canonical containment。每块 `file_stream_read` 先过 `data_request` 准入（桌面按 owner registry 当前绑定，设备按 device view），再要求句柄的 `client_id`、`workspaceId` 与当前帧一致，并经 `preview_scope_valid` 复核；workspace 转场或设备视图变化返回 `unauthorized_target` 并丢弃句柄。非句柄所有者得到 `invalid_handle`，不影响原句柄。
- **版本一致**：句柄固定打开的文件 fd 与 open 时的 `size` + `mtimeMs`；每块读取前比对 fd 的 `len` 与 mtime，变化即返回 `file_conflict` 并丢弃句柄，不混发新旧版本。
- **资源释放**：`file_stream_close`（幂等，仅句柄所有者可删）、连接结束（`file_streams.close_client`）与出错路径（`file_conflict` / `binary_file` / IO / scope 失效）都会移除句柄并关闭 fd。每连接最多 16 个并发句柄（`MAX_FILE_STREAMS_PER_CLIENT`），超限返回 `too_many_open_streams`。
- **范围外**：`/v2/files/raw` HTTP 兼容路由与旧单帧 op 仍为 8 MiB 上限；前端不再依赖 HTTP 路由取预览字节。

## Turn 文件卡片与工作区差异

本轮修改文件卡片默认以当前工作区对比 `HEAD` 的差异打开文件（含未暂存与已暂存改动），行尾按钮保留完整文件预览/编辑入口；无当前差异时回退预览。差异请求复用既有 `git_diff` 通道的 `head` comparison，不新增宿主命令、网络路径或权限。

## Markdown 文件预览（markdown-it + KaTeX）

右侧面板的 Markdown 预览走独立渲染路径，与聊天转写不复用解析器。

- **两套解析器，各有约束**：聊天用 `public/ui/markdown.js` 的自写正则渲染器，逐 token 修复未闭合语法（remend），流式输出时才能中途显示。文件预览是整篇一次性渲染，改用 `public/file-markdown-parser.js` 的 markdown-it 实例（`html:false`、`linkify:true`、`breaks:false`），挂 markdown-it-texmath（KaTeX 后端）与 markdown-it-footnote，另有 core rule 处理 GFM 任务列表。改其中一套不影响另一套；两套输出的代码块仍是同一个 `code-block-wrapper` / `code-block-header` / `copy-btn` 结构，表格也仍套 `.table-wrapper`，所以 `style.css` 与复制按钮事件委托共用。
- **vendored，不引 npm 依赖**：`public/vendor/markdown-it.js`、`markdown-it-footnote.js`、`markdown-it-texmath.js`、`katex/katex.js`、`mermaid/mermaid.min.js` 是上游构建产物（texmath 只改成 ESM 并指向本地 KaTeX；mermaid 只把末行 `globalThis["mermaid"] = …` 换成 `export default …`，否则 IIFE 的顶层 `var` 在 ESM 里不落到 `globalThis`，`import()` 拿不到导出），`bun.lock` 不参与。KaTeX 样式由 `index.html` 在 `style.css` 之前引入 `vendor/katex/katex.min.css`，字体为同源 woff2（CSP 是 `font-src 'self'`）。升级版本时手工重拷这几个文件。
- **KaTeX 出 HTML，但有 SVG 笔画**：`output:"html"` 不出 MathML；根式、宽帽子/箭头、下花括号这类可伸缩部件仍由 KaTeX 输出内联 `<svg>`。sanitizer 因此**只在 `span.katex*` 子树内、仅 span 可建域**放行 `svg`/`path`/`line`（其他元素只继承祖先作用域，`<svg class="katex">` 不成立；数学域内 `<a>` 只留文字、`href` 一律剥除），属性仅 `d`/`x1`/`x2`/`y1`/`y2`/`stroke-width`/`width`/`height`/`viewBox`/`preserveAspectRatio`/`xmlns`（按真实渲染探针确定）；`use`/`image`/`foreignObject`/`script`、`href`/`xlink:href`、任何 `on*` 一律不在白名单，SVG 无法引用外部资源。
- **sanitizer 是 Markdown 解析输出的安全边界**（mermaid 图在其之后由 mermaid 自建、不经 sanitizer，见下）`public/file-preview-markdown.js`）：渲染结果先 DOMParser 成惰性文档，再按元素/属性/协议白名单过滤，最后才进 DOM。`html:false` 保证 Markdown 里的原始 HTML 一律按文本转义。本轮新增放行：`s`/`sup`/`section`、脚注类名（含 `a.footnote-backref`）与 `id`、KaTeX 子树内的类名与内联样式、表格单元格 `text-align`；texmath 的 `eq`/`eqn` 包装元素在过滤时拆掉。`SAFE_MATH_STYLE` 是**字符集过滤**，不是数字长度白名单：只允许 `[-a-z0-9:.%;,\s]`，`(`、引号、`\`、`@` 不在集合内，所以拼不出 `url()`/`expression()`，但不对单条声明做语义校验。
- **图片不走子资源加载**：`index.html` 的 `<base href="/">` 让相对 `src` 指向应用资源，而 `/v2/files/raw` 的 HTTP 路由要 capability 头，`<img>` 带不上。`public/file-markdown-images.js` 因此把相对路径、`~/`、工作区内的 POSIX 绝对路径按**预览文件所在目录**解析成工作区相对路径，经 panel 的 `fileRaw`（`_readRawBase64`，不新增 RPC）取字节并替换成 `data:<mime>;base64,...`；`http(s)://`、`//`、`data:` 原样保留，由 CSP `img-src` 决定（`//host/%2e%2e` 解码后含点段，按不可读处理返回 `null`）。解析步骤：先切掉 `?query`/`#hash`，再做一次受控 `decodeURIComponent`（markdown-it 会把空格、中文编码成 `%20`/`%E5…`，非法转义按不可读处理、不抛到顶层），**解码后**才 normalize 并做工作区包含性检查，所以 `%2e%2e%2f` 解码成 `../` 后照样被拒。**不支持 `file:` URL**：markdown-it 本身就拒绝，sanitizer 也已删除 `file:` src，这里不再另开分支。**Windows 盘符**：resolver 能识别盘符路径（`C:\…`、`C:/…`——盘符判定放在通用协议判定之前，否则 `C:` 会被当成 scheme 跳过；解析后仍过包含性检查），但当前预览 sanitizer 会先删其 src，盘符图片暂不可用；UNC（`//host/share`）按协议相对跳过，不支持。工作区外、读取失败、或后缀不是已知图片类型时移除 `src`、加 `file-markdown-image-missing`，保留 alt 文本。转换文档（Office）分支更严：只接受 base64 栅格 data URI，见上一节。
- **mermaid 图按需加载，不进首屏**：```` ```mermaid ```` fence 由 `file-markdown-parser.js` 输出 `<pre class="mermaid">` + 转义源码，既没有 `code-block-wrapper` 也没有复制按钮；sanitizer 只放行 `pre` 上的 `mermaid` 类。挂载后 `public/file-markdown-mermaid.js` 先查 `pre.mermaid`：没有就立即返回（5.76 MB 的包不加载），有才 `import("./vendor/mermaid/mermaid.min.js")`（模块级 promise 缓存，只初始化一次），`initialize({ startOnLoad:false, securityLevel:"strict" })` 后逐块 `run({ nodes:[node] })`，由 mermaid 直接把 `<svg>` 写进该节点。
- **mermaid 输出不经过 sanitizer**：白名单只放行空壳节点和已转义的源码，图是 mermaid 在 `securityLevel:"strict"`下自建的：禁用户 click 回调，标签经 mermaid 自带的 DOMPurify 过滤——清理后的 HTML label、`foreignObject`、安全 `https://` 链接仍会保留，危险属性被剥。包加载失败会缓存 rejected promise，页面生命周期内不再重试，需刷新。所以不需要放行 SVG/`foreignObject`/`on*`、也不该尝试把它的 SVG 塞进 `sanitizeNode`。单块渲染失败或包加载失败只把该块换成 `pre.mermaid-error` + 错误文本（`files.preview.mermaidError`），不抛到顶层、不影响其他块。CSP `script-src 'self'` 够用：vendored 的是单文件 IIFE 构建，无 `eval`/`new Function`/WebAssembly、无 blob worker、无外部 chunk，因此不引 `wasm-unsafe-eval`。
- **mermaid 不影响 goToLine/查找**：Markdown 预览模式下没有文本编辑器，面板据 `hasEditor` 禁用查找与跳转行控件，`goToLine` 因 `editor` 为 null 直接返回 `false`——行号只对编辑模式的 CodeMirror 文档有意义，所以 mermaid 块渲染前后 DOM 行数的变化不参与任何行映射。
- **顺序**：先 sanitize 再替换。sanitize 阶段允许相对 `src` 通过（白名单不限协议到 http/https/data），替换阶段再决定读盘还是丢弃。
- **排版主题走 CSS 变量，不换解析器**：八种排版风格（`picot` / `github` / `obsidian` / `serif` / `notion` / `han` / `whitey` / `turing`）都只是 `html[data-markdown-theme="…"] .file-markdown-preview` 下的一组 `--md-*` 自定义属性，消费方是既有预览规则里的 `var(--md-x, <今天的字面值>)`。所以 `picot` 没有自己的块：属性被移除时全部 fallback 生效，默认字号档下渲染与加主题之前一致（非默认档表格与代码块现在也跟着缩放，见下条），新增主题也不必碰选择器。另外 `--md-*` 的消费规则只挂在 `.file-markdown-preview` 子树：共用同一套 DOM 结构的聊天规则保留原先的字面值，不会被某个主题变量顺带改掉。主题 id 表与 normalize 在 `public/preview-themes.js`（`MARKDOWN_THEME_IDS` / `renderMarkdownThemeOptions`）。
- **持久化沿用外观偏好双轨**：偏好键 `ui.markdownTheme`（`preferences-client.js` 的 `PREFERENCE_KEYS`），cookie `picot-appearance` 里的 `markdownTheme` 供首帧同步渲染（`index.html` 内联 bootstrap 与 `appearance-preferences.js` 里各读一次，两端重复一张 id 表，理由同 `data-preview-theme`——bootstrap 不能 import 模块）。非法值 normalize 回 `picot`；`picot` 时移除属性。
- **Markdown 预览字号独立**：`ui.markdownFontSize`（`MARKDOWN_FONT_SIZE_PX`，normal = 14px，正是此前 `calc(--preview-font-size + 1px)` 的默认观感）写根变量 `--markdown-font-size`，`.file-markdown-preview` 的 `font-size` 只读它——源文件预览字号（`--preview-font-size`）不再影响 Markdown 正文，两处互不牵连。标题、表格正文与表头、代码块都用 em（代码块读 `--md-pre-size`，默认 `0.857em`），跟着这个字号缩放；normal 档下仍等于原来的 14px / 12px / 12px（`markdown-heading-scale.test.js` 断言了这层关系）。
- **不打包字体，颜色不写死**：所有主题的字体栈都是系统字体 + `Picot CJK` 兜底（serif 用 `Charter, Georgia, "Noto Serif CJK SC", "Songti SC"`），颜色全部复用 Picot token（`--border`、`--bg-glass*`、`--accent-text`、`--error`），light/dark 因此自动跟随，没有 `html[data-theme=…]` 分叉，也没有新 hex。
- **notion 的数值来自 Apache-2.0 主题**：数值与颜色意图取自 Typora 的 `notion-style-light.css` / `notion-style-dark.css`（Copyright (C) 2024-2025 cayxc，s1m4ne 2025 年修改，Apache License 2.0）。保留原声明于 `style.css` 该主题块与 `public/vendor/MARKDOWN-VENDOR.md`，Apache-2.0 全文副本随分发放在 `public/vendor/notion-style-theme.LICENSE`（文件头写明上游文件、版权与 Picot 的修改说明），满足 §4(a) 要副本、不只是一个 URL。改动是三处：选择器换成 `data-markdown-theme` 作用域、颜色映射到 Picot token、不使用原主题引用的任何字体文件；未搬运其 `#write` 规则文本。其余参考主题（github / night / newsprint / whitey / han / turing 等）无许可声明，只取数值观感，不复制 CSS 文本：`han` / `whitey` / `turing` 三块是照着上游 `han.css` / `whitey.css` / `turing.css` 的布局、字号与装饰思想用 Picot token 重写的，没有抄它们的任何选择器、属性组合或注释文本（`markdown-themes.test.js` 里那组指纹断言只能证明常见指纹缺席，不能证明没抄）。

## 使用量 → 成本统计（session-breakdown 口径）

「使用量」页的成本子页签由 host 的 Rust 聚合器（`cost_compat.rs` + `host_data.rs::parse_session_metrics`）产出：扫描 `~/.pi/agent/sessions` 下的 session jsonl（`(mtime,len)` 解析缓存 + 启动 prewarm），经 data op `cost_dashboard` 下发 payload，前端 `<cost-dashboard>` shadow DOM 渲染。统计口径与 datarx-essential 扩展包的 TUI `/session-breakdown`（上游 mitsuhiko/agent-stuff 的移植）对齐：

- **窗口与归日**：7d/30d/90d 为本地日历日（含今天）；会话按**开始日**（文件名时间戳，回退 session 头 timestamp）落入窗口，不按末次活跃。
- **模型**：键为 `provider/model`（`model_change` 读 `provider`+`modelId`）；成本/消息/令牌**按消息归因**到会话用过的每个模型（`SessionMetrics.models_used`），infobar 的模型 count 为使用该模型的会话数。
- **准入与过滤**：faux 测试模型（api/provider 为 `faux*`、模型 `faux-1` 等）不计；准入要求 session 头时间戳 + 任一真实信号（消息/模型/令牌/费用非零）；消息数含 system。
- **枚举**：递归全树（子代理会话嵌套在 `<project>/<session>/<run>/` 下），跳过 `subagent-artifacts/`（transcript 副本与原始会话内容相同，收录即双计）。
- **parity 契约**：Rust payload 与 TS oracle（`scripts/p4-cost-parity.mjs` + `extensions/cost-dashboard-data.ts`，同口径）在相同 fixtures 上逐字段相等（`cost_payload_matches_legacy_ts_on_identical_fixtures`）；改动任一侧必须同步另一侧。工具成本拆分（assistant 消息 cost 均分到其 toolCall）两侧同规则。

## Provider 配额探针（Settings → 使用量 → 配额）

`extensions/provider-quota.ts` 在 pi 进程内对已配置 provider 的用量端点做只读探针（spec 2026-09-22，端点语义照抄 opencodex 生产实现）。边界：

- **候选 provider 来自 pi 自己的 provider 列表**（`ModelRuntime.getProviders()` + `getRegisteredProviderIds()`），且**只有 pi 报告已配置凭据（`hasConfiguredAuth`）的才探测**；「已配置」= pi 自己的 `checkAuth` 判定（`snapshot.configuredProviders` 由 `models.checkAuth()` 逐 provider 得出，另有一个只反映 auth.json 的窄集合 `storedProviders`），因此**环境变量来源的凭据同样算数**——宿主启动时从登录 shell 同步 PATH 与 provider 环境（`main.rs` 的 login-shell 同步 + `native_pi_manager` 的 `.envs(&launch.environment)`），Dock 启动也有；不要改用「auth.json 有无条目」当判据，那会漏掉 env-only 的 provider。models.json 自定义 provider 的凭据是条目自带的 `apiKey`。模型 catalog 不能当枚举源：它只知道「带 baseUrl 的模型」，会漏掉只有 provider 身份、没有对应模型的 codex/opencode-go/zai-coding-cn，却把无凭据的 provider 放进名单（实测：只有 deepseek 一张卡且是失败态）。
- **按 canonical baseUrl 选择，不按 provider id**：探针注册表只认固定 host 集合（chatgpt.com / api.z.ai / open.bigmodel.cn / opencode.ai / api.deepseek.com / minimax.io / minimaxi.com / moonshot.ai / moonshot.cn / ollama.com）；baseUrl 不匹配不发包（防把 key 发到仿冒 host）。
- **凭据不出 pi 进程**：api-key 走 `readStoredCredential`；models.json 自定义 provider 读条目 `apiKey`；openai-codex 走 `ModelRuntime.getAuth`（OAuth 刷新归 pi，失败报 `needs_login`）+ `readStoredCredential` 补 accountId。返回 WebView 的只有归一化配额数字与封闭错误码。
- **探针纪律**：`redirect:"manual"`（3xx 显式记为 `destination_blocked` 而非误报 timeout）、8s 超时、256KB 响应体上限（**流式**断读：`fetch` 的 `text()/json()` 会先缓冲全文，故按 reader 分块计字节，超限即 cancel）；瞬时失败（429/5xx/超时）保留 last-good 行 30 分钟，`response_unusable` 丢弃旧行；进程内缓存 TTL 5 分钟 + in-flight 去重，`force` 跳过。
- **Codex 重置额度双通道（不可逆操作）**：WebView → Rust 账本 `reset_credit_open`（单条条件 INSERT——未决行存在即不插入，故并发开单也不会留下两条 pending；operationId 即上游幂等键 `redeem_request_id`）→ pi 内 `consume` POST → Rust `reset_credit_settle`（settled/ambiguous）。启动清扫 60s 前的 pending 行为 abandoned；ambiguous 行下次重开对话框时先 `inspect` 对比 `available_count` 再决定重放同 id。账本表 `reset_credit_operations` 为 public-owned、existence-based 建表（session_bucket 先例，不动 Corp 拥有的版本戳）。
- **owner 门禁**：`reset_credit_open/settle` 与 `cost_dashboard` 同款——已认证 desktop owner、landing 可见。
- **UI 归属**：配额是「使用量」页内的独立子页签（「使用量」/「配额」两个 tab），面板挂载于 Settings 主 DOM 的 `#settings-provider-quota`，**不在**成本仪表盘 shadow root 内（原实装把它放进 infobar 的模型直方图旁，2026-09-23 拆出）。两页签各自首次选中时懒加载；`provider_quota_report` 经 `ConfigGateway`，载荷为 `{ok, data:{reports}}`——`ConfigGateway.call` 兑现 handler 载荷，不是 handler 自己的 data 对象。

## 浏览器面板与元素标注（browser pane）

右侧 file-preview 面板的 `browser` tab 在主窗口内叠加 `tauri::webview` child webview（spec 2026-09-22，需 `unstable` feature；`window.add_child(builder, position, size)` 创建即定位）。安全边界：

- **外部 webview 无 capability 初始化脚本**——它不是 owner，没有任何 host 控制权；`on_new_window` 一律 Deny。
- **URL 白名单**：仅 http(s)；file:/自定义 scheme 拒绝。host 自身按**别名 + 端口**封禁而非只比序列化 origin——`http://localhost:<host端口>/`、`http://0.0.0.0:<host端口>/`、`http://[::1]:<host端口>/` 以及 LAN 地址（含 RFC1918/链路本地）在 host 端口上全部拒绝，因为这些别名都指向同一台服务器却序列化不同（`pane_url_allowed` + `resolves_to_host`）。`on_navigation` 运行时同策略，防外部页跳回 host 窃取窗口上下文；userinfo 不是 host 旁路（`http://x@evil.com` 的 host 就是 evil.com，属普通外部页）。非 host 端口上的私有地址照常放行（LAN dev server 是正当目标）。
- **pane 身份窗口限定**：pane key = `<windowLabel>:<tabId>`（WebView 侧生成），故两个 workspace 窗口可同时持有同一文件的两份 pane，派生 webview label 也全局唯一。
- **布局同步**：pane 容器 ResizeObserver → rAF 合并 → `browser_pane_set_rect`（logical 坐标，rect = 容器盒，无内缩）；宽/高 < 2px 隐藏原生视图。ResizeObserver 只报尺寸、不报位移，故侧栏展开/收起这类**纯平移**由 app 广播 `picot-layout-settled`（`transitionend` + 350ms fallback），面板收到后重下发 rect。
- **标注评论框注入页面内**（原生 child webview 永远压在宿主 DOM 之上，宿主侧卡片只能活在 pane 外的预留条里，视觉不可接受）：经 eval 桥把 Paseo 式卡片（fixed、水平居中、贴页底、内联样式 + 宿主运行时读取主题 `--accent` 注入，页面看不到应用 CSS 变量）注入 pane 页面；宿主轮询 `__picotAnnotationResult` 标记（`__picotAnnotationAlive` 消失 = 页面重载，按取消处理）。页内 Esc/Cmd+Enter 由注入脚本自行处理。
- **pane 生命周期跨页面重载**：workspace 切换已改为 in-place 采纳（不再整页重载），但 landing→workspace 首次进入与手动重载仍重建宿主页面，原生 pane 在 Rust 侧存活而宿主 PANES 清零。因此 `browser_pane_create` 保持**替换语义**（残留 pane 关闭重建，否则恢复 tab 恒报 `pane_already_exists`）；`closePane` 在无宿主记录时按派生键补发 destroy，防止残留泄漏。tab 切换走 hide（webview 存活）；tab 关闭才 destroy。窗口销毁时 `destroy_all_for_window` 清映射，label 可复用。
- **全窗覆盖层与 pane 互斥**：`#settings-panel`/`#dialog-container`（todo 清除、safety-guard、问卷确认共用）/`#session-search-overlay`/`#lan-qr-modal`/`#config-editor-overlay` 全部经 FilePreviewPanel 的 class MutationObserver 列表驱动 `hideAllPanes`，全部落下后恢复活动 pane；图片 lightbox 为 body 追加节点型，由 body childList observer 兜住。z-index 抬不动 OS 级 child webview，任何新增全窗覆盖层必须进这个列表（或改为 body 追加节点型）。
- **eval 桥**：`browser_pane_eval` = Rust `eval_with_callback` + try/catch 包装（Windows 异常被平台吞掉，靠包装脚本返回 `{ok:false,error}` 传回）+ 5s oneshot 超时；pane 锁作用域块级收束（MutexGuard 不得跨 await）。WebView 侧拿到的**就是 envelope 本身**（`data_response` 的兑现值），不是 `{result}` 包装，且编码层数随运行时可变（对象或 1..N 层 JSON 字符串），故 `unwrapEnvelope()` 逐层解到非字符串为止；读不出来时必须报形状（`eval_failed:keys:…`），不得退化成裸 `eval_failed`。
- **元素选择器**（`public/browser-pane/element-selector.js`，Paseo 移植）：IIFE 注入 + `window.__picotSelectorResult` 200ms 轮询 + session token 防串台 + Esc 取消 + 30s 超时；增强 `closest('[data-path]')` 采集 `docPath`。officecli watch 页面 `data-path` 与 `officecli set/add` 坐标同源——标注即**可执行修改坐标**（`<office-element>` 附件含 `suggested: officecli set …`）；普通网页走 Paseo `<browser-element>` 格式。附件以文本块进 composer（`#message-input`），用户可改后再发送。
- **officecli watch 生命周期**（`officecli_watch.rs`）：canonical 路径去重（同文件多 tab 共享一个 watch；启动竞态在锁内二次确认，输家进程立即回收而不会被覆盖泄漏）；空闲端口分配；stdout 解析 `Watch: http://localhost:PORT`（15s 启动超时）；`WatchEntry` 的 `Drop` 统一 SIGTERM→2s→SIGKILL 并 wait 收尸，故任何丢弃路径（覆盖插入、死进程清理、stop、退出清场）都不留孤儿进程或僵尸。面板销毁时同步停掉其 office 文件的 watch。`watch mark` 服务端打标（刷新不丢）。Rust 侧 watch 与 pane 均 owner 门禁 data op。
- **入口分工**：office 文件点击 → anydoc markdown 预览（快、零依赖）→「内置浏览器打开」按钮 → `officecli_watch_start` → browser tab（保真 + 标注 + agent 闭环）。无 officecli 时按钮报 `officecli_missing` toast。
- **不做（一期）**：元素截图、普通网页徽标 overlay、历史/书签、agent 反向自动化（Paseo 22 命令，三期）。

## 会话 HTML 导出

composer 工具箱「导出 HTML」的数据流：

1. WebView `transport.saveSessionExport` 经 `host_request` 调 `session_export`，宿主为当前会话签发一次性令牌并只返回 `exportUrl`（`/v2/session-export/{token}`）。
2. WebView 再经 `host_request` 调 `save_session_export`，参数仅含 `exportUrl`、`fileName`、`initialDir`，不含文件内容。
3. Rust（`main.rs`）用 `session_export_fetch_url` 严格校验：只接受该路径前缀加 32 位 hex 令牌，并在宿主自身的 `host_origin` 上重建 URL，拒绝其他 origin、路径与查询串。
4. Rust 经 `reqwest`（`no_proxy`）GET 该 URL 取得字节，令牌在此一次性兑换。
5. Rust 弹出原生「另存为」对话框，默认目录为工作区根，文件名 `<sessionId>.html`，写入用户选择的路径并返回路径。取消则返回 `null`，不写文件。

约束：

- 字节只在宿主进程内流动，不经 WebSocket 与 `host_request`（`HOST_REQUEST_BYTES` 为 256 KiB，典型会话 HTML 远超此值）。
- 令牌在拉取时已兑换；对话框取消后令牌已失效，需重新导出。
- 令牌受 generation 失效约束（见安全边界第 4 条）。
- 写入路径由用户在原生对话框中选定，不受注册根约束（见安全边界第 3 条的例外）。

## 聊天工具卡结果投影与媒体（2026-12-19）

主聊天工具卡在 `public/ui/tool-card.js` 统一实时与历史两条装配路径，只读消费 Pi 已有的 `tool_execution_start/update/end` 与 JSONL 中的 `toolCall`/`toolResult` 结构，不修改 Pi 事件、JSONL、历史 reader/游标、上传/导出或模型可见内容。实时事件按 `toolCallId` 传递原始 `partialResult`/`result` 引用（摘要投影在 `public/ui/tool-preview.js` 的纯函数中完成）；历史路径按 `toolCall` 的 block ID 查找对应 `toolResult`，不按名称、参数或时间戳拼接，也不读取会话文件。卡片各自保存状态、手动披露选择与最终版本；终态不被迟到 update 覆盖，详情与语法高亮按需创建，复制取原文本投影（不含图片/摘要/预览标记）。失败、缺结果、未知成功状态与宿主投影截断（`...[preview truncated]` / `previewTruncated` / 最简条目）只降级展示，不合成 diff、命中数或来源；基线没有经认证的工具来源，搜索类工具一律使用通用摘要，不标称 built-in 或 FFF。

编辑/写入预览：仅明确最终成功（实时 `isError === false`，历史匹配结果的 `isError === false`）使用 Pi 提供的真实 `details.diff` 或 `write` 的 `args.content`；diff 严格整段解析（不先剥离控制字符、不猜第二套行号、第 16 行之后的坏行同样拒绝），超过 16 行显示隐藏行数，输入预算超限时 edit 不显示部分 diff、write 只保留可验证行并报告还有内容。语法高亮只在按需加载的 `public/ui/tool-preview-highlight.js` 中用只读 `EditorState`/Lezer 生成，按 gap 分段并把 old（上下文+删除）与 new（上下文+新增）分别解析；词级差异只在相邻删/加块内有界配对。高亮排队每帧最多处理一张卡，捕获卡片版本、主题与 renderer 生命周期，过期结果丢弃；主题变化通过 `picot-preview-editor-theme-change` 重算装饰而不重算行配对，合并后的语法与词差异片段及逐行渲染长度均有硬上限。

媒体：只消费既有 `type: "image"` 块的内联 base64（PNG/JPEG/GIF/WebP，兼容与声明 MIME 一致且规范的 data URL 前缀），在创建 `img` 前校验 MIME、编码与容量；外部/文件/blob URL、SVG、未知 MIME、无效 base64 与超限只显示本地化占位，不写日志、文本或剪贴板。每调用至多 4 张、单张 base64 上限 4 MiB、编码总量 8 MiB（以当前版本替换计算，同一版本不重复计数）。图片按调用/块顺序挂在 `turn.js` 的媒体槽（与 `.process-details-body` 同级且位于折叠正文之外）；非 turn 单卡路径挂在卡片正文外的 `.tool-media`。折叠卡片与过程详情不会隐藏或重复图片；清卡、历史替换与会话切换一起移除。Pi 既有图片落盘、RPC/WS 及历史 8 MiB 预算不变；不需要新的宿主命令、网络路径、权限或移动端协议。

历史 legacy 快照/磁盘回退、paged 初始页/增量 prepend/append/locate/尾页重同步与所有 `ToolCardRenderer` 调用者共享同一 UI；远端宿主 WebView 与配对 relay 沿用既有同源 v2/只读 mirror 管线，不新增读取、预取或跨会话回退。独立 ephemeral 聊天的字符串 `output` 适配只作为通用文本处理，不改变其 Rust/运行时快照契约。

## 兼容路由（P8 删除候选）

`/api/*` compatibility routes maintain existing shell behavior on host origin. Each route uses owner capability authorization. Runtime traffic must use `/v2/*` and `/v2/ws`; retained HTTP routes are explicit compatibility or retirement responses, never Pi-origin forwarding.

## 静态资源

构建产物按内容指纹版本化：`/v/<fingerprint>/...`，`Cache-Control: no-store` 防止 auto-update 后 WebView 缓存旧 release。

## 安全边界

1. **Loopback 唯一绑定**：HostServer 与 admin listener 只绑 `127.0.0.1`；持久化的 `mobile.lanAccessEnabled` 被忽略（LAN 移动接入已由 Phase 2 relay 取代，见「进程模型 → Phase 1 不变量」与 §4.4）。管理面（admin WS）与数据面通道级隔离：admin 仅 app 进程可达，不对任何 transport 开放
2. **Owner capability**：每个桌面窗口持唯一 32 字节随机 capability
3. **Workspace containment**：所有文件读写限制在注册根目录内（会话 HTML 导出例外：写入路径由用户在原生另存为对话框中选定，见「会话 HTML 导出」）；`file_create`/`file_rename`/`file_delete` 同样只在注册根内生效，且受 owner+workspace+generation 门禁；`file_mentions` 的列举按上表根分级可越出（仅 desktop，读写不受影响）
4. **Generation 失效**：workspace transition 使旧代授权、操作与导出令牌全部失效；旧代 runtime 进程保留存活但不可达（授权闸门拒收），直至返回到新 generation 的 rebind（含 Phase 1 的 detach 后重绑）、显式 `restart_runtime` / `workspace_close`（Registered owner 经 Settings 或 sidebar 触发），或 daemon 按退出策略终止——Phase 1 起关窗只 detach，不再停 runtime（见「进程模型 → daemon 生命周期」）
5. **跨 workspace 事件可见性**（2026-09-20 拍板）：持有 desktop capability 的本机窗口可订阅任意 live runtime 的全部非阻塞事件（消息正文、tool 输出、widget、notify）；阻塞式 `extension_ui_request`（select/confirm/input/editor）仍只投 `authorize_target` 通过的订阅者。desktop capability 只由原生窗口 owner registry 铸发，LAN 配对设备（Browser 类客户端）拿不到。
6. **匿名遥测**：仅 allowlisted 粗粒度字段，无 per-user/per-token 维度
7. **环境配置页的安装**（2026-10-06 定调）：安装由内嵌 Pi 执行 `pi --no-session -p "<prompt>"`，prompt 里的范围与官方来源约束**是模型行为、不是内核边界**——agent 保有 shell 能力，host 无法证明过程中未触及其他资源。v1 明确接受这一残余风险：不引入 OS 级沙箱、不做进程树零逃逸保证、不做重启可恢复的清理状态、不使用 Windows Job Object；取消与 app 退出只 kill 直接子进程，可能留下孤儿。事后事实一律以 host 复检为准。

## 测试文件系统边界

Vitest 统一经 `scripts/test-sandbox.js` 启动。入口创建私有临时 HOME、Pi agent root、缓存和临时目录，使用 macOS `sandbox-exec` 对测试及其子进程执行写入限制。除本次临时根目录、`public/vendor`、`node_modules/.vite`、`coverage` 和指定设备外，文件系统写入均被拒绝；仓库源码和真实用户配置不在放行范围。只有精确命令 `bun scripts/test-sandbox.js --command bun run build:extensions` 额外放行 `extensions/dist`，且 `extensions` 与已有 `dist` 必须仍解析为声明路径；普通测试不获得这项权限。构建产物仍写到原目录，入口不授予整个仓库写权限。

`vitest.config.js` 在加载测试前尝试以追加模式打开临时根之外的守卫文件；没有入口标记，或文件仍可写，均拒绝运行。标记不是权限保证，内核的写入拒绝才是边界。`bun run test:safety` 使用临时样本验证直接写、删除、重命名、改权限、symlink 写及子进程写被拒，同时验证临时 HOME 可以写入、普通命令不能写 `extensions/dist`、伪造入口标记不能裸跑。`bun scripts/test-sandbox-check.js --build-extensions` 另验证扩展构建可以写入产物。探针不写真实配置。

当前仅支持 macOS；沙箱不可用或平台不支持时停止，不降级裸跑。该边界只覆盖经入口启动的进程，不覆盖代理的编辑工具、裸 Rust 检查或另起的命令；它不隔离文件读取、网络或继承的凭据，不作为恶意代码执行沙箱。后续扩展这些边界须单独验证。
