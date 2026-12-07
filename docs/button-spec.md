# Picot Settings 按钮统一规范

**状态：已实现（详见 §8 实现附录）；本文档描述的规范即当前 `public/` 的实现契约。**

## 1. 目标、边界与设计原则

Settings 的主要工作是查看/调整设置并完成局部操作。按钮视觉以现有 `design-system.css` 原语和 `style-theme.css` 为基础，不迁移既有类名；用 CSS 分组选择器统一外观，保留组件各自的布局规则。仅完全缺少按钮样式的 Skills 安装按钮和扩展默认值按钮，在 JS 补原语类。

五档语义：**Primary** 执行可逆/非破坏性的主 CTA；**Secondary** 常规、取消和辅助操作；**Danger-tint** 行内危险动作；**Danger-solid** 确认弹窗里的不可逆主动作；**Add** 添加入口。Tabs（如 `.settings-nav-item`、`.extensions-page-tab`）明确不在本轮范围。Usage 配额动作 `.quota-dialog-action` 的硬编码品牌蓝也不改，只作为遗留例外记录。

颜色全部使用主题 token。默认 dusk/night 主题的 `--accent` 是灰色 `#a0a0a0`（`public/style-theme.css:100`），只有 clean 主题是蓝色 `#0580c4`（`:249`）；因此本规范称 Primary 为“accent 实底”，不称其为蓝按钮。默认主题的基础 token 还有 `--error: #f87171`（`:77`）、`--bg-glass` / `--bg-glass-hover`（`:89-90`）、`--border` / `--border-hover`（`:121-122`）、`--radius-md: 10px`（`:50`）、`--font-size-sm: 12px` / `--font-size-md: 14px`（`:5-6`）。CSS 载入顺序为 theme → design-system → style.css → settings-config.css → environment.css（`public/index.html:108-124`），后加载规则可能覆盖先加载规则。

## 2. 五档规范

共同约定：保留实际控件的 `display`、宽度、对齐、图标间距等结构样式；只统一颜色、边框、字色、尺寸和交互状态。未特殊指定时边框为 `1px solid`，圆角使用 `var(--radius-md)`（10px），字体继承项目 UI 字体。尺寸仅两档：**sm** 为 `12px` / `var(--control-height-sm)`（28px）/ `var(--space-1) var(--space-2)`（4px 8px）；**md** 为 `14px` / `var(--control-height-md)`（32px）/ `0 var(--space-3)`（0 12px）。行内与密集工具栏默认 sm，弹窗主动作和常规主要表单动作为 md。若组件已有特殊尺寸（如 pill、整行选择）保留其布局尺寸，但仍服从语义色与 hover 合同。

| 档位 | 常态：底色 / 文字 / 边框 | Hover 合同 | Disabled | 适用语义 |
|---|---|---|---|---|
| **Primary** | `var(--accent)` / `var(--bg-solid)` / `1px solid var(--accent)` | 底色 `color-mix(in srgb, var(--accent) 90%, var(--bg-solid))`；边框 `color-mix(in srgb, var(--accent) 65%, var(--text-primary))`；保持文字 token | `opacity: var(--disabled-opacity)`、`cursor: not-allowed`；禁止 hover/active 覆盖 | 保存、确认（非破坏）、启用、安装、登录 CTA。例：Save、Enable、Install、OAuth 登录 |
| **Secondary** | `var(--bg-glass)` / `var(--text-primary)` / `1px solid var(--border)` | 底色 `var(--bg-glass-hover)`；边框 `var(--border-bright)`；文字保持 `var(--text-primary)` | 同上 | 取消、刷新、复制、重试、检查、分页、过滤、链接型和常规辅助动作 |
| **Danger-tint** | `color-mix(in srgb, var(--error) 12%, transparent)` / `var(--error)` / `color-mix(in srgb, var(--error) 40%, transparent)` | 底色 `color-mix(in srgb, var(--error) 20%, transparent)`；边框 `var(--error)`；文字保持 `var(--error)` | 同上；禁用后不保留 hover 红色加亮 | 行内删除、移除、卸载、吊销、停止；未进入确认弹窗的危险动作 |
| **Danger-solid** | `var(--error)` / `var(--text-primary)` / `1px solid var(--error)` | 底色 `color-mix(in srgb, var(--error) 90%, var(--bg-solid))`；边框 `color-mix(in srgb, var(--error) 55%, var(--text-primary))`；文字保持 `var(--text-primary)` | 同上 | **只**用于确认弹窗内不可逆操作的最终主按钮。行内危险动作不可用此档 |
| **Add** | `transparent` / `var(--accent-text)` / `1px dashed var(--accent)` | 底色 `var(--accent-subtle)`；边框 `color-mix(in srgb, var(--accent) 65%, var(--text-primary))`；文字保持 `var(--accent-text)` | 同上 | 添加 Provider、来源或配置项；保持虚线识别特征 |

**键盘与状态**：所有可用按钮必须有 `:focus-visible`，以 `border-color: var(--accent)` 和 `box-shadow: 0 0 0 var(--focus-ring-width) var(--accent-glow)` 呈现；不能依赖 hover 才理解动作。启用态按下沿用原语的 `opacity: 0.72` 即可。过渡只作用于 `background`、`border-color`、`color`、`opacity`，使用 `var(--duration)` 和 `var(--ease)`，不使用 `transition: all`。`:disabled` 与 `[aria-disabled="true"]` 不响应 hover；“所有按钮 hover 有边框高亮”指可操作的 enabled 按钮。

**文字 token 说明**：目前没有“错误底上的纯白前景”语义 token。Danger-solid 暂以现有 `var(--text-primary)` 作为对比前景，默认暗色主题显示为近白，浅色主题随主题切换为深色。若产品要求所有主题下严格纯白，应由主题系统补齐语义 token 后再实现，不能在按钮规则里硬写 `#fff`。Primary 文字使用现有原语的 `var(--bg-solid)` 前景语义。

## 3. 新旧类名映射

映射只更换 CSS 视觉，不改既有命名；表中 `CSS 归组` 表示由分组选择器归一，不加 JS class。`JS 补类` 仅用于当前没有完整作者按钮样式的按钮。引用中的行号指侦察报告所核对的当前代码位置。

### Primary

| 现存类名 / selector | 映射与使用 | 定义 / 使用位置 | 策略 |
|---|---|---|---|
| `.settings-value-btn.is-primary` | ~~Primary~~ → **Secondary（紧凑）**：页面/详情卡的保存、检查、启用、安装类按钮全部改走玻璃灰底紧凑档（后续产品决定：实底 accent 仅保留在弹窗）；类名保留为遗留标记 | `style.css:11767,11773,11777`；`index.html:1467,1556,2192,2909`；`package-browse.js:398` | CSS 归组；保留 `.settings-value-btn`、`.is-primary` |
| `.btn-primary` | 页面实例 → **Secondary（紧凑）**；弹窗实例（带 `.ui-button`）保持 Primary md。CSS 以 `.btn-primary:not(.ui-button)` 分流 | `style.css:7371,7385`；重复定义 `settings/settings-config.css:1039-1065`；`index.html:2721,2757,2799,2909` | CSS 归组；清理重复定义时需核对 link 顺序 |
| `.ui-button--primary`（含 `.ui-button`） | Primary；模型保存和 OAuth 主 CTA | `design-system.css:69`；`models-page.js:236,446,890,1187` | CSS 归组；保留 size modifier |
| `.oauth-login-cta` | Primary 的 OAuth 特例，原先有独立 hover override | `settings/settings-config.css:394-398`；`models-page.js:236` | CSS 归组；统一 hover 后删除冲突性独立定义 |
| `.mcp-btn-primary` | ~~Primary~~ → **Secondary（紧凑）**：MCP 详情卡保存在页面内，随页面保存改玻璃灰底 | `settings/settings-config.css:1212`；`mcp-page.js:1275`、`mcp-override-detail.js:138` | CSS 归组；修复 `.mcp-btn:hover` 覆盖实底的问题 |
| `.dialog-actions .dialog-yes`、`.dialog-submit`、`.dialog-save` | Primary **仅在语义为非破坏提交时** | `style.css:7682-7692` | 以语义子类归组；不要把整个 `.dialog-actions button` 当 Primary |
| `.skills-install-confirm`、`.skills-install-review` | Primary；分别为安装确认和继续审核 CTA | `style.css:11985`（confirm 目前只有 margin）；`skills-install-tab.js:341,425` | **JS 补类** `.ui-button ui-button--primary`；CSS 接管颜色/尺寸 |
| `#btn-daemon-stop-confirm` | Danger-solid；“Stop anyway” 是打断进行中操作的确认动作 | `index.html:1467`（容器文案与按钮 `1459-1467`） | CSS 按现有 ID 命中，不改类名、不加 JS class |

### Secondary

| 现存类名 / selector | 映射与使用 | 定义 / 使用位置 | 策略 |
|---|---|---|---|
| `.settings-value-btn`（无 modifier） | Secondary；取消、检查、复制、重新启动入口、常规操作 | `style.css:4349,4364`；代表性静态点 `index.html:1323,1347,1460,1491,1516,1549,1597,1604,1611,1661,2902` | CSS 归组；保留类名 |
| `.ui-button--secondary`、`.ui-button--ghost`（含 `.ui-button`） | Secondary；ghost 无 Settings 调用点，若在 Settings 使用也归到本档 | `design-system.css:76,82`；secondary 使用 `models-page.js:143,442,886` | CSS 归组；ghost 不形成第六档 |
| `.api-key-row-actions button` | Secondary 基底；包括 OAuth 行操作，危险子类另映射 Danger-tint | `style.css:3993,4007`；重复 `settings/settings-config.css:599,613` | CSS 归组；容器 selector 命中所有后代 button，见风险清单 |
| `.api-key-row-oauth-action` | Secondary，继承 `.api-key-row-actions button` | `models-page.js:532` | 只继承容器基底，不另加 class |
| `.api-model-check-visible` | Secondary；检查可用模型 | `style.css:4038`；重复 `settings/settings-config.css:644`；disabled `4048` / `654` | CSS 归组；补齐 enabled hover |
| `.config-editor-cancel` | Secondary；取消/重试 | `style.css:4860,4873`；`models-page.js:143,886` | CSS 归组；保留布局尺寸和原语 hover 优先级修复 |
| `.quota-refresh-btn`、`.quota-reset-btn` | Secondary；刷新、打开重置确认 | `style.css:3320-3350`；动态刷新 `cost/provider-quota-panel.js:458` | CSS 归组；保留 spinner 与整行宽度 |
| `.quota-dialog-cancel` | Secondary；Usage 配额弹窗取消 | `style.css:3029-3035`；`provider-quota-panel.js:384` | CSS 归组；保留 pill geometry |
| `.mcp-legacy-migrate` | Secondary；迁移辅助动作 | `settings/settings-config.css:1098,1107` | CSS 归组 |
| `.skills-rescan`（含 `.skills-install-choose` / `.skills-install-entry`） | Secondary；重扫、选择来源入口 | `style.css:12011`；`package-skills-tab.js:96,422`、`skills-discovered-tab.js:274,482,515`、`skills-install-tab.js:383` | CSS 归组；补齐 hover 边框高亮 |
| `.pkg-browse-link` | Secondary；跳转/外链式操作 | `style.css:3875,3891`；`package-browse.js:170` | CSS 归组；保留 pill geometry |
| `.pkg-browse-pill` | Secondary；筛选按钮 | `style.css:3706,3719,3724` | CSS 归组；保留 active 筛选状态 |
| `.pkg-browse-page-btn`（含 `.is-active`） | Secondary；分页，当前页是选中状态而非 Primary CTA | `style.css:3831,3847,3851,3857`；`package-browse.js:307` | CSS 归组；保留 active 状态的 accent token |
| `.pkg-manager-sidebar-row`（含 `.is-selected`） | Secondary 的整行选择控件，保留透明底与选中态 | `style.css:11625,11637-11638`；`package-manager.js:236` | CSS 归组只改色与边框，保留 display/padding/width |
| `.cost-filters button` | Secondary；Usage 过滤器内按钮 | `cost.css:64-83` | CSS 归组；保留 filter 布局，不以父容器批量改尺寸 |
| `.back-link` | Secondary 链接形态 | `cost.css:33` | CSS 归组；保留链接文本和目标行为 |
| `.infobar-range-chip`（含 `.is-active`） | Secondary 筛选 chip；当前区间是选中态 | `cost.css:240,256,261`；`cost/dashboard.js:41-43` | CSS 归组；这不是本轮排除的 Settings tabs |
| `.mcp-btn` | Secondary 基底 | `settings/settings-config.css:1197,1208` | CSS 归组；确保 hover 规则不抢 `.mcp-btn-primary` / danger |
| `.dialog-actions .dialog-cancel`、`.dialog-no` | Secondary；弹窗取消 / 否定动作 | `style.css:7656,7670-7678` | 以语义子类归组，保留整个 dialog 容器的布局 |
| `.pkg-ext-segment-btn`（含 `.is-on`） | Secondary 的枚举选项；`.is-on` 是选中态而非主动作 | `settings/settings-config.css:1286,1296,1302`；`package-extension-settings.js:576,707` | CSS 归组；保留 selected token 状态与业务行为 |
| `.env-btn` | Secondary alias，继承 `.settings-value-btn` 视觉 | `settings/environment.css:158`；`environment-page.js:83` | CSS 归组，不重复定义视觉 |
| `.skills-install-cancel`、`.skills-install-close`、`.skills-install-done` | Secondary；取消、关闭、完成返回 | `skills-install-tab.js:347,370,416` | **JS 补类** `.ui-button ui-button--secondary` |
| `.pkg-ext-clear-btn` | Secondary；设置“使用默认值”/清除覆盖 | `package-extension-settings.js:724,906,2103` | **JS 补类** `.ui-button ui-button--secondary` |

### Danger-tint

| 现存类名 / selector | 映射与使用 | 定义 / 使用位置 | 策略 |
|---|---|---|---|
| `.ui-button--danger` | Danger-tint；模型 Provider / Model 移除 | `design-system.css:89`；`models-page.js:1229,1315` | CSS 归组；修复通用 hover 覆盖淡红底 |
| `.settings-value-btn.is-danger` | Danger-tint；停止、吊销、卸载/移除 | `style.css:11782,11786`；`index.html:1436,1668`；`device-manage.js:115`；`package-browse.js:398` | CSS 归组；将硬编码红色换成 `--error` |
| `.danger`（限定 `.api-key-row-actions button.danger`） | Danger-tint；API key Remove | `style.css:4011`；重复 `settings/settings-config.css:617`；`models-page.js:560` | CSS 归组；静止态也显示淡红底，不再 hover 才有语义色 |
| `.mcp-btn-danger` | Danger-tint；MCP 删除 | `settings/settings-config.css:1218`；`mcp-page.js:1281`、`mcp-override-detail.js:172` | CSS 归组；避免 `.mcp-btn:hover` 把危险底色改成中性底 |
| `.pkg-ext-btn-danger` | Danger-tint；扩展重置/移除 | `settings/settings-config.css:1342`；`package-extension-settings.js:519` | CSS 归组；补齐 hover 边框高亮 |
| `.pkg-manager-btn.is-danger` | Danger-tint；包管理移除 | 基类 `style.css:11793` 及 `.settings-value-btn.is-danger:11782`；`package-manager.js:51` | CSS 归组，危险语义由 `is-danger` 提供 |
| `.daemon-agent-stop` | Danger-tint 的附加 hook；实际语义色由同元素 `.settings-value-btn.is-danger` 决定 | `index.html:1436` | CSS 归组；不单独建立第二套危险样式 |

### Add

| 现存类名 | 映射与使用 | 定义 / 使用位置 | 策略 |
|---|---|---|---|
| `.models-provider-add` | Add；Models / MCP / Subagents 添加来源 | `settings/settings-config.css:113,125`；`models-page.js:1147`、`mcp-page.js:453,538,554`、`subagents-tab.js:376` | CSS 归组；保留虚线和布局 |

### 明确排除、遗留或仅作为结构状态

| 类 / selector | 本轮处理 |
|---|---|
| `.quota-dialog-action` | **遗留决定点，原样不动**：`style.css:3286-3299` 与 `provider-quota-panel.js:377`；现有背景 `#0a84ff` 是刻意硬编码，不纳入 token 改造或 Danger-solid 映射。 |
| `.settings-nav-item`、`.settings-nav-back` | Settings 主导航 Tabs，保持现状：`style.css:2612-2649`。 |
| `.extensions-page-tab`、`.usage-page-tab`、`.skills-page-tab`、`.skills-scope-tab` | 页面 Tabs，保持现状：`style.css:2911-2925,11568-11580,11926-11940,12032-12041`。 |
| `.settings-toggle`、`.skills-switch` | 开关控件，不是按钮档位；不套用按钮颜色/边框规范。 |
| `.ui-button--sm` | 尺寸 modifier（`design-system.css:50`），不单独映射语义档；Settings 里的 danger buttons 在 `models-page.js:1229,1315` 使用它。 |
| `.settings-value-btn.is-primary` 的 `#btn-daemon-stop-confirm` | 以 Danger-solid 优先覆盖。 |
| Settings 内的 `.is-primary` / `.btn-primary` | **降级为 Secondary（紧凑）**，作用域限定 `.settings-panel`；覆盖层之外的实例（重启确认弹窗、主机信任弹窗、问卷提交、模型下拉空态）保持原样。弹窗内的保存实例（带 `.ui-button`）保持 Primary。 |
| `.landing-btn`、`.host-picker-add-btn` | Settings 范围外：前者 `style.css:202-223`，后者 `style.css:837`；`landing-config-runtime.js` 未发现需要映射的 button class。 |
| `.skills-group-status` | 只读状态 pill（span），两个技能页签同构；配套动作控件是 `.skills-switch` 三态开关（非按钮档位），不再有 `skills-group-action-btn`。 |

## 4. CSS 实现提案

以下是交给实现阶段的 CSS 形状，不是本次产品代码变更。建议把新规则放在 `design-system.css` 通用 hover 规则之后，并同步删除/收敛 `style.css` 与 `settings-config.css` 中重复定义。所有颜色值均引用现有 token；`color-mix()` 只组合现有 token，不引入硬编码色值。

### 4.1 Danger-solid 档位

```css
.ui-button--danger-solid,
#btn-daemon-stop-confirm {
  background: var(--error);
  border: 1px solid var(--error);
  color: var(--text-primary);
}

.ui-button--danger-solid:hover:not(:disabled),
#btn-daemon-stop-confirm:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--error) 90%, var(--bg-solid));
  border-color: color-mix(in srgb, var(--error) 55%, var(--text-primary));
  color: var(--text-primary);
}
```

新档仅用于不可逆操作确认弹窗的最终动作；常规行内停止/删除/移除都用 Danger-tint。静态 `#btn-daemon-stop-confirm` 是当前侦察到的确认例子，使用既有 ID 优先级，无需改类名。后续新增确认弹窗需由实现者确认其业务语义后再接入 `.ui-button--danger-solid`，不能只因按钮文案是“确认”就套 Danger-solid。

### 4.2 修复 `.ui-button--primary` 与 `.ui-button--danger` hover 被通用规则覆盖

`design-system.css:96` 的 `.ui-button:hover:not(:disabled)` 与变体 hover 同为 `(0,3,0)` specificity。将变体 hover 规则放在通用规则之后即可胜出；规则同时覆盖 icon-button 变体，避免原语家族行为分叉。

```css
.ui-button--primary:hover:not(:disabled),
.ui-icon-button--primary:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--accent) 90%, var(--bg-solid));
  border-color: color-mix(in srgb, var(--accent) 65%, var(--text-primary));
  color: var(--bg-solid);
}

.ui-button--danger:hover:not(:disabled),
.ui-icon-button--danger:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--error) 20%, transparent);
  border-color: var(--error);
  color: var(--error);
}
```

注意 generic selector 使用 `background` shorthand，因此变体用后置 `background-color` 覆盖。两组 hover 都明确设置边框，不能以 `filter: brightness()` 代替边框高亮。Secondary 沿用中性 hover 底色，但需要统一本组 border 到 `var(--border-bright)`。Danger-tint 必须显式保持淡红背景，不能掉回玻璃灰。

### 4.3 归一选择器边界建议

CSS 可用 `:is()` 把同档现存类放进视觉组，例如 `:is(.settings-value-btn:not(.is-primary):not(.is-danger), .api-model-check-visible, .config-editor-cancel, .quota-refresh-btn, .quota-reset-btn, .mcp-legacy-migrate, .skills-rescan, .pkg-browse-link, .pkg-browse-pill, .pkg-browse-page-btn, .back-link)` 作为 Secondary 色彩层。Primary 和 Danger-tint 各用独立组；`.settings-value-btn.is-primary` / `.is-danger` 必须从基底 Secondary selector 排除。保持布局声明在原组件规则里，只把视觉声明集中，避免 `:is()` 中高 specificity 反向覆盖 hover。

## 5. 影响面与风险清单

1. **容器选择器会扩大覆盖**：`.api-key-row-actions button`（`style.css:3993`、`settings-config.css:599`）匹配该容器下所有 button，包括动态 OAuth 登录/登出 `.api-key-row-oauth-action`（`models-page.js:532`）和 Remove `.danger`（`:560`）。收敛到 Secondary 后必须为 `.danger` 明确覆盖 Danger-tint，OAuth CTA 若业务角色不是次级操作需单独核查。
2. **`.dialog-actions button` 不是语义档位**：`settings-config.css:1042`、`style.css:7656` 的容器选择器会选中所有弹窗按钮。若整组设置 Primary 会把取消按钮也变实底；只按 `.dialog-yes/.dialog-submit/.dialog-save` 和 `.dialog-cancel/.dialog-no` 等语义类分档。没有语义标记的弹窗动作先盘点，勿猜测。
3. **重复 CSS 与 cascade 顺序**：API key、模型检查、Primary dialog 有两份规则；`settings-config.css` 在 `style.css` 之后加载（`index.html:112,123`）。只改前一份时，后置定义仍可能复写值。应确认重复规则被合并/删除且最终 hover specificity 与顺序有效。
4. **默认 accent 是灰**：Primary 用 `--accent` 将在默认主题显示灰实底，这是现有主题约定，不是遗漏蓝色。不可为按钮单独硬编码 clean 蓝。
5. **危险前景 token 缺口**：没有跨主题纯白 on-error token。当前设计用 `--text-primary` 保持 token 化；若产品坚持 Danger-solid 纯白，需要先由主题提供对应语义 token。
6. **无样式按钮的 native 样式**：Skills 的 confirm/cancel/close/done/review 中部分按钮 CSS 仅有 margin 或完全无规则（`style.css:11985`；`skills-install-tab.js:341-427`）；`.pkg-ext-clear-btn` 无 CSS（`package-extension-settings.js:724,906,2103`）。只给这两组补原语类，确认 disabled、busy、focus-visible 保持正常。
7. **保留特殊几何与活跃态**：分页 `.pkg-browse-page-btn.is-active`、筛选 `.pkg-browse-pill.active`、`.infobar-range-chip.is-active`、枚举 `.pkg-ext-segment-btn.is-on` 是状态表达，不应被映射成 Primary CTA。整行 `.pkg-manager-sidebar-row` 的 padding/布局不可由按钮通用组重置。
8. **遗留蓝例外**：`.quota-dialog-action` 明确不动（`style.css:3286-3299`），它继续违反全站“全色走 token”的新规范，这是已接受的单独决策点，不要顺手改掉。
9. **Tabs 与外部页面**：Settings/Extensions/Skills/Usage 的 tabs 及开关不纳入；`.landing-btn`、`.host-picker-add-btn` 也不在本轮 Settings button contract。

## 6. 验收检查点（实现时）

- Primary / Secondary / Danger-tint / Danger-solid / Add 在默认主题及至少一个浅色主题均引用 token；默认主题 Primary 显示灰而非蓝。
- enabled hover 时，五档均明确变化边框和底色；Danger-tint hover 不丢淡红底；Primary 与 Danger 的原语 hover 不被 `design-system.css:96` 覆盖；disabled 无 hover。
- 键盘 Tab 到达每个 enabled 控件时有 focus-visible；disabled 不可触发。现有保存、取消、删除、安装、登录行为与文案不变。
- `.api-key-row-actions button` / `.dialog-actions button` 的真实子元素逐一核对；Tabs、`.quota-dialog-action`、Landing 及 `public/` 文件本轮未变。
- 回归观察：CSS 载入顺序、行内 geometry、pill、分页当前态、枚举选中态和 spinner 不被视觉分组破坏。

## 7. 原型

独立、自包含的视觉状态样例在 [button-spec-prototype.html](./button-spec-prototype.html)。它把默认暗色主题 token 值内嵌在页面中，不加载应用 CSS 或外部资源；五档横向比较常态、预览 hover 与 disabled 状态。所有样例均为静态展示，不执行保存、删除或任何真实动作。

## 8. 实现附录（与规范同步的最新裁决）

- **Primary 的实底只保留在弹窗内**：配置编辑器、provider 弹窗等带 `.ui-button--primary` 的实例为 14px / 32px。Settings 页面与详情卡上的保存、检查、启用、安装类按钮一律 Secondary 紧凑档（12px / 28px / `4 8` padding / 玻璃灰底），由 `.settings-panel` 作用域限定；覆盖层之外的 `.btn-primary`、`.is-primary` 实例不受影响。
- **Danger-solid 前景用 `var(--bg-solid)`**：`--error` 实底在全部现有主题里都是浅色面，白字对比度约 2.5:1 不达标，深色面 token 约 5.9:1。规范不再写“用 `--text-primary`（近白）”，也不允许硬写 `#fff`。
- **三态开关（`.skills-switch`）承载组级启停**：两个技能页签的组 header 都是「只读状态 pill + 三态开关」，不存在 `skills-group-action-btn`。开关必须有 `:focus-visible` 焦点环。
- **`--sm` 尺寸档必须同时改字号**：只改高度会让同一行的按钮字号不一致。
- **组内动作按钮同高同基线**：同一 flex 行内的变体不得单独设置 `min-height` 或 `margin`，高度归基底。
