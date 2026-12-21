# Picot 会话看板原型

直接用浏览器打开 `index.html`。页面不加载外部资源、不连接 daemon，也不调用通知、agent 或数据 API。

## 设计决策

- 保留 Settings → 守护进程现有层级：状态、退出后继续运行、运行中 agent master-detail 与重启入口仍在上方；「会话看板」作为同页下方的新 section。这样不替换 daemon 生命周期设置，也让现有 agent 列表继续可见。
- 看板内部用 8 个子页签：首页、总览、路线、对话、上下文、对比、用量、复盘。数字键 `1–8` 切换；tab 组件支持左右方向键及 Home / End。
- 默认使用 Picot `night` 主题。外观取自 `public/style-theme.css` 的 6 组主题 token；按钮状态参照 `public/design-system.css` 的 `.ui-button` 原语。实际 token 名称是 `--bg-solid`、`--bg-glass`、`--border`、`--accent` 等，未引用产品文件。
- 密集数据使用分隔线、对齐数字与分组标题；注意事项用静态黄色状态点、数量 badge 和置顶列表，不做常驻呼吸动画。
- 通知样例：标题「会话需要你」；正文「「迁移会话历史索引」正在等待 bash 权限批准。」；点击建议打开 Picot，并定位该会话的待处理项。原型把目标演示为首页待处理行，未调用系统通知 API。

## 操作路径与状态

- 点 8 个子页签，或按 `1–8` 切换视图；在页签上可用左右方向键、Home、End。
- 首页「查看会话」切到该会话的对话记录；首页失败会话可查看失败详情。
- 对话视图可筛 Prompt、Thinking、Tools、回复；用量视图可按日、模型、项目切换；对比视图可添加或移除第三个会话。
- 复盘页的「重新生成」显示加载反馈后展示样例报告，不会真的启动 agent。
- 「演示状态」可查看样例数据、加载中、每视图空态及加载失败/重试；首页样例也包含运行中、等待权限、等待回答和失败会话。
- 「预览系统通知」打开本地模拟通知；点通知会定位到首页待处理项。主题选择器可预览 Night、Midnight、Dawn、Clean、Terracotta、Sage。

## CSS 对应关系

- Settings 容器最大宽度 840px、状态行、`pkg-manager-layout` master-detail 与页签式导航参照 `public/index.html` 守护进程区、`public/style.css` 和 Usage 页签结构。
- 颜色、间距、字号、圆角、控件高度及按钮状态从 `public/style-theme.css` / `public/design-system.css` 抽取后内联在 HTML。没有相对资源引用，原型目录可单独复制。

## 留给 Dr. Lin 确认

1. 看板作为守护进程页下方 section 是否合适，还是应和现有 agent 列表合并成页内分栏/子页签。
2. OS 通知点击后应打开目标聊天，还是先进入看板首页并定位待处理项。当前原型展示后者。
3. 「Analyze」复盘报告的生成范围与实际数据来源需由产品/API spec 确认；这里仅展示触发、加载、报告与样例文案。
