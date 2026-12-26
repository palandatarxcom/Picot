<!-- ABOUTME: 设计规格目录索引与状态总览。 -->
<!-- ABOUTME: 按实现状态分七类。 -->
# 设计规格目录
`docs/superpowers/specs/` 下的所有 `.md` 与 `.html` 文件按实现状态分类存放。
原始扁平目录（85 个文件）已拆为 6 个子目录，便于按状态检索。
2026-12-26 复核：目录计数与状态表按目录实况重建，10 个顶层散文件已归类，
多处文件内状态字段（`Status` / `状态`）与实际实现脱节，已按代码证据订正。
## 子目录
| 子目录 | 含义 | 文件数 |
| --- | --- | --- |
| [`implemented/`](implemented/) | 实现已归档；交付范围、偏差与验证限制见各 spec | 70 |
| [`in-progress/`](in-progress/) | 设计已批准实施未完（部分代码已合入或 working tree 有进展） | 3 |
| [`not-started/`](not-started/) | 设计草案或待评审，未实施 | 7 |
| `audits/` | 审计记录（非设计 spec，不引入实现） | 本地空目录，未入库 |
| [`superseded/`](superseded/) | 已被更新的 spec 取代，保留作历史参考 | 9 |
| [`process-evidence/`](process-evidence/) | Native Runtime 迁移与 relay 推进过程的证据 / 评审 / 闭环记录（不是设计规格） | 40 |
同级目录 `../prototypes/`（即 `docs/superpowers/prototypes/`）是唯一的视觉原型仓：14 个 HTML 原型 + 2 个原型说明 md + 2 个原型目录（session-dashboard / runtime-context-info，各含 index.html + README.md），仅评审用，不进生产；2026-12-26 由 `docs/prototypes/` 与 `specs/prototypes/` 合并而成。
计数为 2026-12-26 的目录实况（`.md` 文件）。
## 分类原则
1. **状态字段为第一信号**——spec 文件首部的 `**Status:**` / `## Status` / `**状态:**`。
2. **代码/工作树为第二信号**——若 status 与实际代码不一致（如 spec 写"未实施"但代码已落地），以代码为准，并在备注列说明偏差。
3. **spec 显式标注 SUPERSEDED/Superseded → superseded/**。
4. **不是设计规格的过程文档**一律放 `process-evidence/`。
5. **部分落地的 spec 放 `in-progress/`**——既非"未开始"也非"已完成"时（如 relay phase 2.5：per-window grant 已落地、主体待开工），不要塞进 implemented/。
## 完整状态表
| 状态 | 文件 | 主题 | 备注（取自 spec 自身状态字段） |
| --- | --- | --- | --- |
| ✅ implemented | [2026-07-08-i18n-design](implemented/2026-07-08-i18n-design.md) | Picot 国际化 (i18n) 设计文档 | : 已实现——`public/i18n.js` 引擎 + 4 locale（en/zh/ja/es）parity；§ |
| ✅ implemented | [2026-07-12-company-extensions-design](implemented/2026-07-12-company-extensions-design.md) | Picot 公司专属 Extension 门禁设计 | : 已实现（Corp fork）——public 仓不含（schema v6 不建三表）；社区版对应能力见 `202 |
| ✅ implemented | [2026-07-12-file-preview-editor-design](implemented/2026-07-12-file-preview-editor-design.md) | Picot File Preview and Editor Design | Implemented and verified |
| ✅ implemented | [2026-07-14-pinned-projects-sidebar-design](implemented/2026-07-14-pinned-projects-sidebar-design.md) | Pinned Projects Sidebar Design | The interaction design was approved in conversation with D |
| ✅ implemented | [2026-07-15-quick-and-side-chat-design](implemented/2026-07-15-quick-and-side-chat-design.md) | Quick Chat and Side Chat Design | The product and interaction design was approved in convers |
| ✅ implemented | [2026-07-21-terminal-panel-design](implemented/2026-07-21-terminal-panel-design.md) | Terminal Panel Design | The product, interaction, process-lifecycle, transport, pe |
| ✅ implemented | [2026-07-24-cjk-font-bundling-design](implemented/2026-07-24-cjk-font-bundling-design.md) | Picot CJK Font Bundling Design | Implemented — LXGW WenKai GB2312 subset bundled, commit `5 |
| ✅ implemented | [2026-07-24-skills-page-design](implemented/2026-07-24-skills-page-design.md) | Skills Page Design | Approved in conversation with Dr. Lin on 2026-07-24. The v |
| ✅ implemented | [2026-07-25-sidebar-titlebar-focus-archive-design](implemented/2026-07-25-sidebar-titlebar-focus-archive-design.md) | 侧栏 / Title Bar 重构 + Workspace Focus 模式 + | — |
| ✅ implemented | [2026-07-26-git-panel-design](implemented/2026-07-26-git-panel-design.md) | Git Panel 与 Git Diff 设计 | — |
| ✅ implemented | [2026-07-26-session-rename-design](implemented/2026-07-26-session-rename-design.md) | Session Rename Design | — |
| ✅ implemented | [2026-07-27-package-skills-tab-design](implemented/2026-07-27-package-skills-tab-design.md) | Package Skills Tab Design | Approved in discussion with Dr. Lin on 2026-07-27; scope c |
| ✅ implemented | [2026-07-27-skill-link-installation-design](implemented/2026-07-27-skill-link-installation-design.md) | Skill Link Installation Design | **Implemented 2026-09-22** on `private/features-v3`: `src- |
| ✅ implemented | [2026-08-10-message-toolbar-design](implemented/2026-08-10-message-toolbar-design.md) | Message Toolbar Design | Product and interaction design confirmed with Dr. Lin on 2 |
| ✅ implemented | [2026-08-16-oauth-model-auth-design](implemented/2026-08-16-oauth-model-auth-design.md) | Picot 模型 OAuth 认证设计 | — |
| ✅ implemented | [2026-08-19-settings-extensions-package-manager-design](implemented/2026-08-19-settings-extensions-package-manager-design.md) | Settings Extensions Package Management D | Approved in discussion with Dr. Lin on 2026-08-19. Impleme |
| ✅ implemented | [2026-08-21-info-panel-design](implemented/2026-08-21-info-panel-design.md) | Info Panel 设计 | — |
| ✅ implemented | [2026-08-24-git-history-panel-design](implemented/2026-08-24-git-history-panel-design.md) | Git History Panel 设计 | — |
| ✅ implemented | [2026-08-26-workspace-registry-design](implemented/2026-08-26-workspace-registry-design.md) | Picot 工作区注册表（Workspace Registry）重构设计 | — |
| ✅ implemented | [2026-08-27-classic-open-sessions](implemented/2026-08-27-classic-open-sessions.md) | 经典模式侧栏：统一打开会话语义 | — |
| ✅ implemented | [2026-08-27-native-runtime-migration-design](implemented/2026-08-27-native-runtime-migration-design.md) | Picot Native Runtime 迁移设计（embedded-serve | — |
| ✅ implemented | [2026-09-04-appearance-settings-page-design](implemented/2026-09-04-appearance-settings-page-design.md) | Appearance Settings Page Design | Implemented on 2026-09-04. Approved by Dr. Lin on 2026-09- |
| ✅ implemented | [2026-09-04-terminal-display-settings-design](implemented/2026-09-04-terminal-display-settings-design.md) | Terminal Display Settings Design | Implemented on 2026-09-04. Approved by Dr. Lin on 2026-09- |
| ✅ implemented | [2026-09-13-advisor-extension-settings-design](implemented/2026-09-13-advisor-extension-settings-design.md) | Advisor Extension Settings Design | Approved by Dr. Lin on 2026-09-13 (grilling session, Q1–Q3 |
| ✅ implemented | [2026-09-13-ask-user-question-rich-renderer-design](implemented/2026-09-13-ask-user-question-rich-renderer-design.md) | Ask-User-Question Rich Renderer Design | Approved by Dr. Lin on 2026-09-13 (grilling session, Q1–Q4 |
| ✅ implemented | [2026-09-13-fff-extension-settings-design](implemented/2026-09-13-fff-extension-settings-design.md) | pi-fff Extension Settings Design | Approved by Dr. Lin on 2026-09-13 (grilling sessions, Q1 + |
| ✅ implemented | [2026-09-13-mcp-settings-page-design](implemented/2026-09-13-mcp-settings-page-design.md) | MCP 设置页设计：原生配置与项目覆盖 | — |
| ✅ implemented | [2026-09-13-widget-mirror-registry-design](implemented/2026-09-13-widget-mirror-registry-design.md) | Widget Mirror Registry Design | Approved by Dr. Lin on 2026-09-13 (grilling session, Q1–Q4 |
| ✅ implemented | [2026-09-14-landing-page-design](implemented/2026-09-14-landing-page-design.md) | Landing Page Design | v3.1, 2026-09-15. All decisions approved by Dr. Lin in a g |
| ✅ implemented | [2026-09-16-cache-optimizer-extension-settings-design](implemented/2026-09-16-cache-optimizer-extension-settings-design.md) | pi-cache-optimizer Settings Design | Implemented — cache_optimizer_config.rs + renderCacheOptim |
| ✅ implemented | [2026-09-16-chat-window-turn-ia-scroll-and-type-scale-design](implemented/2026-09-16-chat-window-turn-ia-scroll-and-type-scale-design.md) | Chat Window Turn IA, History Fold, Scrol | Implemented 2026-09-19 (P1–P5, per the 2026-09-19 goal; D1 |
| ✅ implemented | [2026-09-16-composer-interaction-design](implemented/2026-09-16-composer-interaction-design.md) | Composer Interaction Design | Implemented — Addendum A landed 2026-09-17 (commit 090e5ad |
| ✅ implemented | [2026-09-16-extension-settings-rollout-inventory](implemented/2026-09-16-extension-settings-rollout-inventory.md) | Extension Settings Rollout Inventory (pa | Draft — inventory verified against installed sources on 20 |
| ✅ implemented | [2026-09-16-goal-extension-settings-design](implemented/2026-09-16-goal-extension-settings-design.md) | pi-goal Extension Settings Design | Implemented — goal_config.rs + renderGoalSettings. |
| ✅ implemented | [2026-09-16-lens-extension-settings-design](implemented/2026-09-16-lens-extension-settings-design.md) | pi-lens Extension Settings Design | Implemented — lens_config.rs + renderLensSettings. |
| ✅ implemented | [2026-09-16-plan-mode-extension-settings-design](implemented/2026-09-16-plan-mode-extension-settings-design.md) | pi-plan-mode Extension Settings Design | Implemented — plan-mode renderer（bridge 通道）. |
| ✅ implemented | [2026-09-16-ponytail-extension-settings-design](implemented/2026-09-16-ponytail-extension-settings-design.md) | Ponytail Extension Settings Design | Implemented — ponytail_config.rs + renderPonytailSettings. |
| ✅ implemented | [2026-09-16-rpiv-ask-user-question-extension-settings-design](implemented/2026-09-16-rpiv-ask-user-question-extension-settings-design.md) | rpiv-ask-user-question Extension Setting | Implemented — rpiv_config::get_askuser_config + renderAskU |
| ✅ implemented | [2026-09-16-rpiv-todo-extension-settings-design](implemented/2026-09-16-rpiv-todo-extension-settings-design.md) | rpiv-todo Extension Settings Design | Implemented 2026-09-21 per the recommendation column (Dr.  |
| ✅ implemented | [2026-09-16-safety-guard-extension-settings-design](implemented/2026-09-16-safety-guard-extension-settings-design.md) | pi-extension-safety-guard Settings Desig | Implemented 2026-09-21 per the recommendation column (Dr.  |
| ✅ implemented | [2026-09-16-vcc-extension-settings-design](implemented/2026-09-16-vcc-extension-settings-design.md) | pi-vcc Extension Settings Design | Implemented — vcc_config.rs + renderVccSettings. |
| ✅ implemented | [2026-09-16-web-access-extension-settings-design](implemented/2026-09-16-web-access-extension-settings-design.md) | pi-web-access Settings Design | Implemented 2026-09-21 per the recommendation column (Dr.  |
| ✅ implemented | [2026-09-17-anydoc-office-preview-design](implemented/2026-09-17-anydoc-office-preview-design.md) | AnyDoc Native Office Preview Design | Implemented — 2026-09-22（macOS 侧完成；Windows release 体积差与双平台 |
| ✅ implemented | [2026-09-18-cross-workspace-runtime-lifecycle-divergence](implemented/2026-09-18-cross-workspace-runtime-lifecycle-divergence.md) | 恢复跨 workspace 切换时旧 runtime 不停止 | — |
| ✅ implemented | [2026-09-18-landing-bridge-runtime-design](implemented/2026-09-18-landing-bridge-runtime-design.md) | Landing 配置运行时（bridge 服务 runtime）设计 | — |
| ✅ implemented | [2026-09-18-upstream-immediate-migration-design](implemented/2026-09-18-upstream-immediate-migration-design.md) | Upstream 可立即迁移项：子进程清扫、Git push、last-mode | 已实现——5 项全落地：`7710a78` + `25efff1` + `2d63dcf` + `744d99a`  |
| ✅ implemented | [2026-09-19-file-mention-paths-design](implemented/2026-09-19-file-mention-paths-design.md) | @ 提及路径语义与搜索根设计 | — |
| ✅ implemented | [2026-09-19-steering-and-queue-ux-design](implemented/2026-09-19-steering-and-queue-ux-design.md) | Enter=Steering、pi 队列取消与 Esc 语义设计 | Implemented — 2026-09-19 grilling 定案（Q1–Q3 全取推荐项）并同日实施。 |
| ✅ implemented | [2026-09-19-turn-files-card-design](implemented/2026-09-19-turn-files-card-design.md) | 本轮修改文件卡片（Turn Files Card）设计 | Revised — 2026-09-19 三轮修订（critical review + 五项定案 + Dr. Lin |
| ✅ implemented | [2026-09-20-history-scroll-auto-load-design](implemented/2026-09-20-history-scroll-auto-load-design.md) | History gate 滚动自动加载 | — |
| ✅ implemented | [2026-09-20-persistent-daemon-relay-design](implemented/2026-09-20-persistent-daemon-relay-design.md) | 持久 daemon 与 relay 接入设计 | — |
| ✅ implemented | [2026-09-20-session-resident-views-design](implemented/2026-09-20-session-resident-views-design.md) | Session 常驻视图：并行会话的即时切换与完整视图 | — |
| ✅ implemented | [2026-09-21-datarx-safety-guard-pi-design](implemented/2026-09-21-datarx-safety-guard-pi-design.md) | datarx-safety-guard-pi 设置页与富对话框设计 | — |
| ✅ implemented | [2026-09-22-browser-pane-annotation-design](implemented/2026-09-22-browser-pane-annotation-design.md) | 浏览器面板与元素标注：源码调试 + Office 办公双场景 | — |
| ✅ implemented | [2026-09-22-environment-toolchain-design](implemented/2026-09-22-environment-toolchain-design.md) | Picot 环境与工具链维护设计 | — |
| ✅ implemented | [2026-09-22-provider-quota-display-design](implemented/2026-09-22-provider-quota-display-design.md) | Picot 提供方配额展示设计（Settings → 用量） | — |
| ✅ implemented | [2026-09-23-embedded-pi-path-toggle-design](implemented/2026-09-23-embedded-pi-path-toggle-design.md) | 内置 Pi PATH 开关设计（Settings → 通用） | 已实现（2026-09-23）。两轮 grilling 拍板（Q1–Q11）后直接实施，本文随实现交付。 |
| ✅ implemented | [2026-09-23-files-tree-and-paseo-icons-design](implemented/2026-09-23-files-tree-and-paseo-icons-design.md) | Files 面板：树形导航、Paseo 图标与受限文件操作 | — |
| ✅ implemented | [2026-09-26-local-follow-up-queue-design](implemented/2026-09-26-local-follow-up-queue-design.md) | 本地 follow-up 队列设计（follow-up 不再排入 Pi） | — |
| ✅ implemented | [2026-09-30-subagent-async-widget-renderer-design](implemented/2026-09-30-subagent-async-widget-renderer-design.md) | `subagent-async` widget 专用 renderer | — |
| ✅ implemented | [2026-09-30-subagent-settings-design](implemented/2026-09-30-subagent-settings-design.md) | Subagents 设置页设计 | — |
| ✅ implemented | [2026-10-02-mcp-oauth-login-design](implemented/2026-10-02-mcp-oauth-login-design.md) | Picot MCP OAuth 登录设计（/mcp login 的 GUI 化） | — |
| ✅ implemented | [2026-10-09-rename-gating-streaming-only](implemented/2026-10-09-rename-gating-streaming-only.md) | 设计：rename 门禁收紧为「仅 active / streaming」 | — |
| ✅ implemented | [2026-10-19-daemon-tab-ui-design](implemented/2026-10-19-daemon-tab-ui-design.md) | Settings「守护进程」页签改版设计 | — |
| ✅ implemented | [2026-11-29-multi-session-tabs-design](implemented/2026-11-29-multi-session-tabs-design.md) | 项目级多 Session 页签设计 | — |
| ✅ implemented | [2026-12-05-session-management-design](implemented/2026-12-05-session-management-design.md) | 项目会话管理设计 | — |
| ✅ implemented | [2026-12-10-multi-window-control-redesign-design](implemented/2026-12-10-multi-window-control-redesign-design.md) | 多窗口控制权重设计（经典模式 + 多页签模式） | — |
| ✅ implemented | [2026-12-19-tool-card-previews-design](implemented/2026-12-19-tool-card-previews-design.md) | 聊天工具卡：摘要、图片与编辑预览 | — |
| ✅ implemented | [2026-12-20-runtime-context-info-design](implemented/2026-12-20-runtime-context-info-design.md) | Runtime 明细、聊天 Context 与 Info：数据口径 | — |
| ✅ implemented | [2026-12-21-context-estimation-design](implemented/2026-12-21-context-estimation-design.md) | Context 分项估算与会话累计 | — |
| 🚧 in-progress | [2026-09-27-clinical-research-agent-team-design](in-progress/2026-09-27-clinical-research-agent-team-design.md) | 真实世界临床研究团队：六岗位 agent 设计 | — |
| 🚧 in-progress | [2026-10-19-relay-phase2-5-desktop-host-client-design](in-progress/2026-10-19-relay-phase2-5-desktop-host-client-design.md) | Relay Phase 2.5：桌面多 host 客户端设计 | — |
| 🚧 in-progress | [2026-12-16-rust-history-pagination-design](in-progress/2026-12-16-rust-history-pagination-design.md) | 主聊天磁盘历史真分页设计 | — |
| 📋 not-started | [2026-09-22-line-review-workflow-design](not-started/2026-09-22-line-review-workflow-design.md) | Picot 行级 Code Review 工作流设计 | — |
| 📋 not-started | [2026-10-02-dws-auth-login-design](not-started/2026-10-02-dws-auth-login-design.md) | Picot corp：钉钉 dws 认证接入设计（dws auth login  | — |
| 📋 not-started | [2026-10-17-relay-phase2-pair-device-design](not-started/2026-10-17-relay-phase2-pair-device-design.md) | Relay Phase 2：daemon 接入 relay 与 Pair Dev | — |
| 📋 not-started | [2026-10-19-relay-phase2-6-web-thin-client-design](not-started/2026-10-19-relay-phase2-6-web-thin-client-design.md) | Relay Phase 2.6：浏览器薄客户端设计（重点稿） | — |
| 📋 not-started | [2026-11-02-daemon-remote-performance-design](not-started/2026-11-02-daemon-remote-performance-design.md) | Daemon 远程连接性能与稳定性：候选优化点 | — |
| 📋 not-started | [2026-12-19-session-dashboard-design](not-started/2026-12-19-session-dashboard-design.md) | 守护进程会话看板设计 | — |
| 📋 not-started | [multi-window-v1-design](not-started/multi-window-v1-design.md) | 多窗口 v1 设计 | — |
| ⛔ superseded | [2026-07-25-at-file-mention-design](superseded/2026-07-25-at-file-mention-design.md) | `@` File Mention Design | Approved product scope from the conversation with Dr. Lin  |
| ⛔ superseded | [2026-07-27-claude-skills-discovery-design](superseded/2026-07-27-claude-skills-discovery-design.md) | Claude Code Skills Discovery and Enablem | Proposed after discussion with Dr. Lin on 2026-07-27. This |
| ⛔ superseded | [2026-08-07-composer-skill-discovery-and-execution-fixes](superseded/2026-08-07-composer-skill-discovery-and-execution-fixes.md) | Composer 中 Skill 的发现与执行：问题分析与修复方案 | Superseded in part（2026-08-25）。§3.9 设计点 1-2（在 |
| ⛔ superseded | [2026-09-03-picot-external-terminal-design](superseded/2026-09-03-picot-external-terminal-design.md) | Picot External Terminal Design | Draft. Path 2 (self-rendered launcher) chosen by Dr. Lin o |
| ⛔ superseded | [2026-09-18-acp-external-agent-delegation-design](superseded/2026-09-18-acp-external-agent-delegation-design.md) | ACP 外部代理委派设计 | 设计草案，待 Dr. Lin 拍板关键决策点。 |
| ⛔ superseded | [2026-09-18-subagent-display-design](superseded/2026-09-18-subagent-display-design.md) | Subagent 主聊天显示与导航设计 | 作废（2026-10-11）。v2（2026-09-29）按 `@tintinweb/pi-subagents` 契 |
| ⛔ superseded | [2026-09-20-session-scan-bounded-io-design](superseded/2026-09-20-session-scan-bounded-io-design.md) | Session 扫描有界 IO（head/tail 双窗口） | — |
| ⛔ superseded | [2026-09-23-paseo-pi-only-fork-relay-mobile-design](superseded/2026-09-23-paseo-pi-only-fork-relay-mobile-design.md) | Paseo Pi-only fork、公司 relay 与移动端整体架构 | — |
| ⛔ superseded | [2026-09-27-pi-subagent-extension-design](superseded/2026-09-27-pi-subagent-extension-design.md) | Picot 本地 Pi 子代理扩展设计 | — |
| 🗂 process-evidence | [2026-08-27-adapter-prototype-evidence](process-evidence/2026-08-27-adapter-prototype-evidence.md) | Gate D — Existing-Shell Adapter Prototyp | — |
| 🗂 process-evidence | [2026-08-27-launch-contract](process-evidence/2026-08-27-launch-contract.md) | Gate C：Pi 启动与生命周期契约（逆向证据稿） | — |
| 🗂 process-evidence | [2026-08-27-migration-inventory](process-evidence/2026-08-27-migration-inventory.md) | Native Runtime Migration — Gate A Review | — |
| 🗂 process-evidence | [2026-08-27-protocol-v2-capability](process-evidence/2026-08-27-protocol-v2-capability.md) | Gate B：Protocol v2、Capability、Target 与 L | — |
| 🗂 process-evidence | [2026-08-27-ui-parity-and-rollout](process-evidence/2026-08-27-ui-parity-and-rollout.md) | Gate D：UI parity、existing-shell adapter  | — |
| 🗂 process-evidence | [2026-08-28-registry-runtime-recovery-rehearsal](process-evidence/2026-08-28-registry-runtime-recovery-rehearsal.md) | Gate R recovery rehearsal report | — |
| 🗂 process-evidence | [2026-08-29-cp1-review](process-evidence/2026-08-29-cp1-review.md) | CP1 终审纪要 — Gate B-design / Gate C-design | — |
| 🗂 process-evidence | [2026-08-29-p111-smoke-evidence](process-evidence/2026-08-29-p111-smoke-evidence.md) | P1.11 真 Pi 生命周期 smoke 证据 | — |
| 🗂 process-evidence | [2026-08-29-p156-checkpoint](process-evidence/2026-08-29-p156-checkpoint.md) | P1.5–P1.7 implementation checkpoint | — |
| 🗂 process-evidence | [2026-08-30-cp3-review](process-evidence/2026-08-30-cp3-review.md) | CP3 验收摘要 — P1（Native lifecycle、Operation | — |
| 🗂 process-evidence | [2026-08-30-cp4-review](process-evidence/2026-08-30-cp4-review.md) | CP4 验收摘要 — P2（Canonical protocol、capabil | — |
| 🗂 process-evidence | [2026-08-30-cp6-cp7-cp8-review](process-evidence/2026-08-30-cp6-cp7-cp8-review.md) | CP6/CP7/CP8 验收摘要 — P4/P5/P6 关闭 | — |
| 🗂 process-evidence | [2026-08-30-d10-recommendation](process-evidence/2026-08-30-d10-recommendation.md) | D10 rollout recommendation — dogfood/coh | **已批准（Dr. Lin 指令「做 D10 拍板」，2026-08-30）——框架性批准：stages/thres |
| 🗂 process-evidence | [2026-08-30-p2-review-remediation](process-evidence/2026-08-30-p2-review-remediation.md) | P2 评审整改单（p2-critical-reviewer → P2 实现 ag | **P2 code remediation complete; CP4 evidence ready**（2026- |
| 🗂 process-evidence | [2026-08-30-p3-checkpoint](process-evidence/2026-08-30-p3-checkpoint.md) | P3 checkpoint — host-origin existing-she | — |
| 🗂 process-evidence | [2026-08-30-p3-evidence-audit](process-evidence/2026-08-30-p3-evidence-audit.md) | P3.1–P3.5 / Gate D evidence audit | — |
| 🗂 process-evidence | [2026-08-30-p3-host-origin-smoke-evidence](process-evidence/2026-08-30-p3-host-origin-smoke-evidence.md) | P3 host-origin runtime smoke evidence | — |
| 🗂 process-evidence | [2026-08-30-p3-manual-e2e-checklist](process-evidence/2026-08-30-p3-manual-e2e-checklist.md) | P3 人工 E2E 清单（End-User 视角） | — |
| 🗂 process-evidence | [2026-08-30-p3-perf-evidence](process-evidence/2026-08-30-p3-perf-evidence.md) | P3 performance evidence | — |
| 🗂 process-evidence | [2026-08-30-p3-review-remediation](process-evidence/2026-08-30-p3-review-remediation.md) | P3 评审整改单（p3-critical-reviewer → P3 实现 ag | **code remediation complete; Gate D / release exit remains |
| 🗂 process-evidence | [2026-08-30-p3-rollback-evidence](process-evidence/2026-08-30-p3-rollback-evidence.md) | P3 rollback rehearsal evidence | — |
| 🗂 process-evidence | [2026-08-30-p4-p7-checkpoint](process-evidence/2026-08-30-p4-p7-checkpoint.md) | P4/P7 完成检查点 | — |
| 🗂 process-evidence | [2026-08-30-p5-p6-evidence](process-evidence/2026-08-30-p5-p6-evidence.md) | P5/P6 implementation evidence | **实现与单元测试通过；真实 Pi / release E2E 仍按阶段清单执行**（2026-08-30 复核 + |
| 🗂 process-evidence | [2026-08-30-p8-deletion-proof-audit](process-evidence/2026-08-30-p8-deletion-proof-audit.md) | Gate A Deletion Proof Audit (P8-1) | — |
| 🗂 process-evidence | [2026-10-01-pi-0.99.2-impact](process-evidence/2026-10-01-pi-0.99.2-impact.md) | Pi 0.87.1 → 0.99.2 上游升级影响评估 | — |
| 🗂 process-evidence | [2026-10-02-pi-1.0.0-impact](process-evidence/2026-10-02-pi-1.0.0-impact.md) | Pi 0.99.2 → 1.0.0 上游升级影响评估 | — |
| 🗂 process-evidence | [2026-10-05-pi-1.0.2-impact](process-evidence/2026-10-05-pi-1.0.2-impact.md) | Pi 1.0.0 → 1.0.2：Picot 影响评估 | — |
| 🗂 process-evidence | [2026-10-06-pi-1.0.4-impact](process-evidence/2026-10-06-pi-1.0.4-impact.md) | Pi 1.0.2 → 1.0.4 upstream impact（含安装方式变化 | — |
| 🗂 process-evidence | [2026-10-08-pi-1.1.0-impact](process-evidence/2026-10-08-pi-1.1.0-impact.md) | Pi 1.0.4 → 1.1.0 上游影响评估 | — |
| 🗂 process-evidence | [2026-10-12-pi-1.2.0-impact](process-evidence/2026-10-12-pi-1.2.0-impact.md) | 内嵌 Pi 1.2.0 升级影响评估（暂缓执行） | — |
| 🗂 process-evidence | [2026-10-16-pi-1.3.0-impact](process-evidence/2026-10-16-pi-1.3.0-impact.md) | 内嵌 Pi 1.3.0 升级影响评估（已执行） | — |
| 🗂 process-evidence | [2026-10-16-picot-daemon-phase1-e2e](process-evidence/2026-10-16-picot-daemon-phase1-e2e.md) | Picot Daemon Phase 1 — 测试矩阵（spec §3.5）与验 | — |
| 🗂 process-evidence | [2026-10-18-relay-phase2-real-relay-smoke](process-evidence/2026-10-18-relay-phase2-real-relay-smoke.md) | Relay Phase 2 — 真 relay 冒烟（plan T12）证据 | — |
| 🗂 process-evidence | [2026-10-19-relay-phase2-5-http-inventory](process-evidence/2026-10-19-relay-phase2-5-http-inventory.md) | Relay Phase 2.5：前端 HTTP 调用盘点与逐项处置 | — |
| 🗂 process-evidence | [2026-10-20-relay-phase2-5-real-relay-smoke](process-evidence/2026-10-20-relay-phase2-5-real-relay-smoke.md) | Relay Phase 2.5 — 真实 relay 冒烟与验收证据（plan  | — |
| 🗂 process-evidence | [2026-10-21-pi-1.4.0-impact](process-evidence/2026-10-21-pi-1.4.0-impact.md) | 内嵌 Pi 1.4.0 升级影响评估（已执行） | — |
| 🗂 process-evidence | [2026-11-10-pi-1.5.2-impact](process-evidence/2026-11-10-pi-1.5.2-impact.md) | Pi 1.5.0 → 1.5.2 上游影响评估 | — |
| 🗂 process-evidence | [2026-11-10-pi-subagents-0.88.0-impact](process-evidence/2026-11-10-pi-subagents-0.88.0-impact.md) | pi-subagents 0.77.0 → 0.88.0 对 Picot 的影响 | — |
| 🗂 process-evidence | [2026-11-29-pi-1.7.0-impact](process-evidence/2026-11-29-pi-1.7.0-impact.md) | Pi 1.6.0 → 1.7.0 对 Picot 的影响 | — |
| 🗂 process-evidence | [2026-12-23-pi-1.11.0-impact](process-evidence/2026-12-23-pi-1.11.0-impact.md) | Pi 1.10.0 → 1.11.0：模型配置与 Picot 影响 | — |
| 🎨 prototypes | [2026-09-30-subagent-async-widget-renderer-design-notes](../prototypes/2026-09-30-subagent-async-widget-renderer-design-notes.md) | 后台任务状态面板｜设计说明 | — |
| 🎨 prototypes | [2026-10-01-subagent-async-floating-v2-design-notes](../prototypes/2026-10-01-subagent-async-floating-v2-design-notes.md) | 后台任务悬浮面板 v2｜待评审提案 | — |
## 相关参考
- 实施计划：`../plans/`（本地目录，未入库仓库）
- 审计记录：`../audits/`（本地空目录）
- 主架构：[`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md)
- Agent 指南：[`../../../AGENTS.md`](../../../AGENTS.md)
