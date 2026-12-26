# 多窗口控制权重设计（经典模式 + 多页签模式）

**日期：** 2026-12-10
**状态：** 已实现——多窗口控制权（take-over / mirror / take-back）落地（`b4e98c7`、`a7d03bc`），镜像成员按 workspace 作用域（`c1fddfd`）。
**范围：** 多窗口（经典模式 + 多页签模式）的控制权语义、只读镜像、daemon 重启生命周期
**基线：** 内部测试版反馈的四项问题（Windows 为主，macOS 复现重启挂死）

## 1. 背景与症状

内部测试版（多页签构建）暴露四项多窗口问题：

| # | 症状 | 根因状态 |
|---|---|---|
| 1 | 选既往项目，首开会话成功，后续会话全部失败；关闭项目重加后恢复 | 已证实：切换失败路径泄漏 pending workspace transition（`public/app.js` 两个 catch 不取消，已修 `aae25ef`）；并列候选 restore 竞态待现场文案区分 |
| 2 | A 窗口 X 项目，B 窗口选 X，回 A 选 Y 报"无法切换页签（runtime 不对）" | 弹回是 §6.3 设计行为；A→Y 失败同泄漏可解释，另一候选 rebind 漂移需现场文案 |
| 3 | B 窗口重启 daemon → 窗口 A 被关闭，重启卡死，应用 no-response | 首选候选：迁移阶段单窗 destroy/重建在 Windows WebView2（macOS 亦有）阻塞，`redeem_windowless` 只补零窗场景（`main.rs:2595-2650`）；三行日志锚点可定案 |
| 4 | A 持有 p1/p2/p3 时，B 选任何一个都被弹回 A，不高亮不开页签 | 同 #2 的设计行为（§6.3"绝不抢夺"），本设计将其改为接管式 |

另有本分支已修复并合入的：切换失败泄漏 transition（`aae25ef`）、永久删除守卫收窄（`2f3a5d6`）。

## 2. 事实底座（设计依据，侦察已验证）

- **runtime 归 daemon，不属于窗口**：配对设备与本地窗口在同一 pairing owner 下共享同一 Pi runtime（D2 `device_target_prepare` → `plan_prepare_reuse` Rebind 分支），两个 principal 一个进程已在线上验证。
- **并行控制已存在**：设备可向本地正在使用的会话发 prompt（`authorize_target` 对 Remote 放行 workspace/generation 守卫）；并发由 Pi 层串行化（streaming 中裸 prompt 报错，`steer`/`followUp` 排队）。
- **阻塞对话框多表面**：owner 相等的 principal 都能收、都能答，先答生效。
- **本地第二窗口被 `Blocked` 是 host 准入策略，不是 runtime 限制**：本地每窗口铸新 OwnerId（同 workspace 上限 4 窗，后缀 -2..-4），owner 不同才拒；设备不铸 owner 所以共享。
- 任务事实跨窗口推送（desktop only）；跨窗口订阅可看到他窗 runtime 的活动。
- 已知实现限制：`mint_workspace_window_owner` 固定后缀上限 4 窗；D2 op 集白名单（设备无 focus/对话框体/tabs 库写面）。

## 3. 已拍板的目标语义

| 决策点 | 结论 |
|---|---|
| 讨论产出 | 接管细节 + 完整蓝图一并 |
| 接管粒度 | **项目级**（多页签）；经典模式为**会话级**（一窗=一会话） |
| 被接管方形态 | **只读镜像**：历史 + 实时流式内容 + 任务灯，不能操作 |
| 镜像出口 | **可反向接管**：镜像上有夺回控制权入口 |
| 经典模式 | **同语义接管**（会话级），A 窗转镜像态 |
| 重启生命周期 | **失败降级 landing**：单窗迁移失败该窗 landing 重开，绝不阻塞重启事务、绝不丢窗 |
| 单写入边界 | 不做同会话并行可写；控制权唯一（持有方可写） |
| 重启挂死平台 | macOS 与 Windows 均复现，非 Windows 专属 |

## 4. 核心模型（§1 已确认）

- **runtime 归 daemon；控制权 = window owner**。现状 owner 机制不变，不引入租约等新抽象。
- **接管 = `rebind_runtime_owner` + generation 同步重打**（`rebind_owner_generation`），现成机制（D11 detached 场景已在用）。
- **被接管方自动转只读镜像**；单写入不变：同一会话的可写窗口 = 控制权持有者，全局唯一。

## 5. 接管流程与 N 窗语义（§2 已确认）

1. 窗口 W 以任意常规入口选中被持有的项目（侧栏行点击、行菜单打开/新建会话、Open 对话框）→ host prepare 返回**接管指令**（替代 Blocked/focusedExisting）。
2. host 执行 rebind（owner 旧→W、generation 重打）并广播"项目控制权变更"事件。
3. 旧持有窗口收到事件：该项目页签组转**镜像模式**；新持有窗口页签组成为当前活动。
4. **运行中接管不断流**：rebind 不动进程，任务继续；接管后阻塞对话框投递给新持有窗口（`dialog_response_allowed` 的 owner 校验天然一致）。
5. 双方各出一条系统消息留痕。
6. **N 窗语义**：任一时刻该项目恰好一个控制窗口（最后选中者），其余 N-1 窗全为镜像；控制权转移是原子事实广播，不会出现双控制或无控制。控制权跨窗跳转（A→C 不经过 B）时 A、B 同时转镜像。

## 6. 交互模型（已确认）

**一句话：哪个窗口最后点击该项目，控制权就在哪个窗口。**

- **接管 = 无额外操作**：任何常规选中动作（页签点击、项目行点击、Open/New 对话框）即接管，用户感知就是普通打开。
- **夺回 = 镜像态下任何常规选中动作**：镜像页签点击、项目行点击、页签组醒目"夺回控制权"按钮，三者等价。
- 经典模式夺回入口 = 输入框位置变为"夺回控制权"按钮（经典窗无页签，输入区是控制权的自然位置）。
- 草稿按窗口本地存储，接管互不覆盖。
- 连续互点不做防抖（单人双窗口的自由往返是拍板语义）。
- 每 workspace 窗口 owner 铸造上限 4 窗需一般化（按窗口实例而非固定后缀），否则第 5 窗无法进入接管体系——列为实现项。

## 7. 只读镜像（§3 已确认）

- **内容实时流**：镜像窗口实时显示流式内容，需要为**非 owner 窗口**开只读订阅授权。
  - 授权扩展：prepare 返回接管结果时携带"项目镜像集合"成员身份；`authorize_target` 对镜像成员放行**只读订阅**（快照/事件流），prompt、对话框应答、终端操作仍 owner-only。
  - 渲染复用背景快照先例（`isBackgroundSnapshot` 已在接收内容，提升为可渲染）。
- **任务灯**：跨窗口事实推送已有，镜像窗口照常显示。
- **横幅**：镜像态页签组顶部显示"控制权已由窗口 X 接管"+ 夺回按钮。
- 终端：接管后 p1 的终端归属新持有窗口；镜像窗口的 p1 终端页签转只读或隐藏（实现期细化）。

## 8. 经典模式（已确认）

- 会话级接管：经典窗口 B 打开被 A 持有的会话 → 接管（rebind 会话 runtime），A 窗口整窗转镜像态。
- A 镜像态：会话内容只读（实时流，同 §7 授权）+ 顶部横幅 + 输入框位置的"夺回控制权"按钮。
- 经典窗口的项目概念由 cwd 隐含，接管单位为会话。

## 9. daemon 重启生命周期（§4 已确认）

- **迁移非阻塞**：重启事务只负责 daemon 换代成功 + 广播通知；窗口迁移异步、每窗独立。
- **失败降级 landing**：单窗迁移（save_state/destroy/重建任一步）失败或超时 → 该窗在 landing 重开（带"迁移失败"提示），绝不丢弃、绝不阻塞其他窗口。
- `redeem_windowless` 零窗兜底保留。
- 日志锚点（验收用）：`restarting the Picot daemon: N view(s)` → 中间失败行（`cannot save the window geometry` / `was still alive 5s after destroy` / `cannot re-create`）→ `Picot daemon replaced ... migrated`；失败窗应有 `migrated to landing` 类新锚点。

## 10. 测试清单（§5 已确认）

接管（多页签）：
- B 接管运行中项目的项目级迁移：页签组整体迁移、任务不断流、对话框转 B 可答
- A 镜像：实时流内容渲染、任务灯、横幅、夺回按钮
- 反向夺回：A 夺回后 B 转镜像
- N=3 窗：控制权 A→C 跳转时 A、B 同时转镜像
- 第 5 窗进入接管体系（owner 铸造一般化）

经典模式：
- 会话级接管：B 接管后 A 窗转镜像、内容实时流
- A 夺回按钮反向接管

重启生命周期：
- 双窗口重启迁移成功
- 注入单窗 destroy 失败 → 失败窗 landing 重开、成功窗正常迁移、重启事务完成
- 单窗口重启回归

既有回归：
- 单写入拒绝（未接管语义下显式历史 spawn 的 occupancy 拒绝）
- 跨窗口任务灯、删除守卫（`2f3a5d6`）、泄漏修复（`aae25ef`）

## 11. 明确不做

- 同会话跨窗口并行可写（单写入保持）
- 接管防抖（连续互点即自由往返）
- 每次接管弹窗询问
- 控制租约等新抽象（owner 即控制权）

## 12. 后续加固项（记录，不在本设计范围）

- `request_scoped_receipt` 补 `validate_command` 覆盖（switch_session 的 sessionPath 无 workspace 校验）
- migration 记录 workspace 并随 stop 清理（孤儿 migration 现象）
- Windows/macOS 现场日志锚点采集：三行重启锚点 + 切换失败完整文案（区分泄漏与 restore 竞态）
- 设备侧 prompt 是否补 `streamingBehavior`（设备页源码不在本仓，未确认）
- `stop_for_owner_transition` 零生产调用方：删除死代码或修正 `host_control_dispatch.rs:1988` 过时注释

## 13. 与既有文档的关系

- 取代多窗口 §6.3 的"绝不抢夺/聚焦持有窗口"语义（`2026-11-29-multi-session-tabs-design.md`）
- D2 设备导航模型不变（设备仍无 focus/接管；本设计只改本地窗口间语义）
- 与永久删除守卫收窄（`2f3a5d6`）正交：删除保护按"确凿持有"（全 daemon 口径）不受控制权转移影响
