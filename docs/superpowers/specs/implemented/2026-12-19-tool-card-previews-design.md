# 聊天工具卡：摘要、图片与编辑预览

**状态：** 已实现——工具卡摘要、图片与编辑预览落地（`public/ui/tool-card.js` + `tool-card-preview.test.js`），随 tool-rendering 合入 main；基线 `f41796a`，内嵌 Pi 1.10.0。

## 范围与验收

主聊天的工具卡在折叠时提供简短结果。Bash 显示最新 3 个非空行，失败保留退出原因和最后一行输出；搜索保留结果及分页、限额和回退提示；工具返回的图片在卡片和已装配的「过程详情」折叠后仍可见；成功的 edit 和 write 显示至多 16 行，超限提示如何展开。展开不丢原参数、原文本输出或已收到的预览源。桌面、本地宿主 Web UI、远端宿主 WebView 使用同一实现，已配对 relay 不增加协议或权限。保留历史装配、滚动、文件引用、复制及 questionnaire 的现行行为。

Dr. Lin 已确认：**无法证明搜索工具的执行来源时用通用摘要。不修改 Pi，不把未知来源标成 builtin 或 FFF。** 基线不提供逐调用的权威来源；本期仍覆盖 FFF 的结果、续页和弱匹配等提示，不新增一个没有可信输入的专属分支。旧会话不补写、不迁移。

不做 `codemode` 嵌套 UI、`tool_search`、终端、调试器/导出、扩展自定义组件接管或新设置。独立的 ephemeral 聊天沿用现有字符串适配，保证共享卡片不回归；它不是主聊天的远端路径。其 `host_ephemeral.rs` 和 `ephemeral-chat-runtime.js` 对结构化结果的压平是既有缺口，不借本需求改它的快照契约。

## 已核对的契约

| 证据 | 实施含义 |
| --- | --- |
| `public/app.js` 的 `handleToolExecutionStart/Update/End` 按 `toolCallId` 更新；最终事件完整 `result` 已传给 `finalizeToolCard`，现行 `formatToolOutput` 和 `formatResult` 会把 image stringify | 前端可直接读现有结构；删除主聊天重复的扁平化，不能在摘要前丢 `details` 或把 base64 放到文本节点 |
| `renderSessionHistory` → `renderHistoryToolCallBlocks` 按实际 toolCall block ID 找 toolResult；磁盘页、legacy 快照及有界读都走这里 | 用同一个结果投影；保留 HistoryPageState 的连接/会话/文件/分支及 entry ID 守卫。不能用名称、参数、时间戳拼接无对应结果的调用 |
| Pi `agent-loop.js` 发送最终事件并构造含 `content/details/isError` 的 toolResult；`session-manager.js` 按消息追加 JSONL | 不经工具执行回写，不修改 Pi 消息结构、结果、JSONL、历史 reader/游标、上传/导出或模型可见内容。Pi 已有图片落盘规则原样保留，Picot 不新增任何图片持久化 |
| `agent.js:createContextSnapshot` 固定可执行工具；`agent-loop.js:prepareToolCall` 从快照里选工具；`agent-session.js:getAllTools` 返回当前 registry；`extensions/loader.js:registerTool` 可在运行中刷新它 | `pi-open-tui` 的 registry/sourceInfo 校验可作参考，但事件/JSONL 无选中工具来源，快照与 registry 也可不一致。裸名、专用别名、`details`、现有安装、当前 registry、输出前后缀都不能认证过去或当前某次实际执行 |
| `edit.js` 返回 `generateEditDiff` 的 `details.diff`；`edit-diff.js:formatDisplayDiff` 生成有编号的增删/上下文和 ` ...` 间隔。write 实参为 `path/content`；历史取 toolCall 的 `arguments` | 无文件读取和复算；成功标志、原 diff 或原 content 有任何缺口时用现有详情降级 |
| `public/file-language.js`、`public/git-diff-renderer.js`、`public/code-editor.js` 已有 CodeMirror/Lezer、静态 diff 高亮和主题通知；`scripts/build-frontend.js` 有浏览器 vendor/import map | 复用现有语言和色板，不引包，不用有编辑能力的 `EditorView`，不沿用 Git diff 的单行高亮或 `1000ms` 等待 |

参照 `pi-open-tui/docs/implementation.md` 的 Tool rendering、`tool-view.ts` 的 `tailLines`/`summarizeError`/`fffKind` 和 `tool-preview.ts` 的 `parseDiff`、独立两侧高亮、词对齐、16 行限制。Picot 按自己的折叠、历史投影和授权边界实现。FFF 字段和提示以本机安装包 `@ff-labs/pi-fff/src/index.ts` 的实际返回为依据（grep 的 `totalMatched/totalFiles`、续页 cursor 常在文本；find 还有 `pageIndex/hasMore`；`totalFiles` 是索引规模，不是命中文件数）。不读取真实用户会话。

## 数据流与装配

```text
Pi RPC start/update/end  ── v2 runtime_event ── app.js live handler ─┐
Pi 已有 JSONL ── legacy snapshot / bounded / paged ── history join ─┤
                                                                   v
                                                     ToolCardRenderer
                                    原参数/结果引用 ─────┼──── 预览投影（纯函数）
                                         展开/复制      │       摘要/16 行
                                                        └──── 图片 → turn 的媒体槽
```

- `tool-card.js` 统一实时与历史的结果绑定，按卡持有本来已有的参数/结果引用；不 deep clone。`app.js` 把 `partialResult` 和最终 `result` 原样交给卡片，不再为主聊天预先序列化。卡片级视图单独保存 `pending/streaming/complete/error`、手动披露选择、最终版本及一个待处理刷新。final 覆盖 partial；迟到 update 不得把已终结卡片改回运行。没有匹配的 start/assistant toolCall 时沿现有路径等历史同步，不造 args，不猜结果所属会话。`filePreviewFollow`、questionnaire、其他原始事件消费者保持原输入。
- 预览纯逻辑放 `public/ui/tool-preview.js`；语法渲染放按需加载的 `public/ui/tool-preview-highlight.js`，以免所有普通工具卡加载高亮栈。`tool-card.js` 管 DOM、事件和清理。统一的内容归一化仅读 text/image 块；兼容共享卡片调用者已有的字符串 `output`，只将其当通用文本。其它未知块沿原详情的纯文本回退，禁止嵌套 image/data 被 fallback stringify 到 DOM。
- 卡片主体的默认披露仍按现状：历史和成功折叠，错误保留详情入口；Bash 更新不强制展开，在折叠态也能看到进度。任何工具在用户手动披露后不因 update/end 改写其选择。保留已有全展开/全折叠入口；让指针、回车/空格和全局操作走同一披露函数，更新 `aria-expanded`，焦点不跳转，图片、复制与路径按钮不触发卡片切换。折叠提示写「展开查看」，不冒用 TUI 的 `Ctrl+O`。
- 新的摘要在卡片头与折叠 body 之间；展开时隐藏重复摘要。完整详情首次展开时才创建：原参数 JSON（旧顶层 edit 参数仍保留原信息，但改用普通参数文本，不再在任何状态合成红绿 diff）、原输出的纯文本及图片。成功 edit 若收到完整 `details.diff`，额外在详情中提供原 diff 文本；write 的原 `args.content` 已在完整参数中。大文本用单个可滚动文本节点，不创建逐行节点；取消折叠、复制或切换主题不改文本。复制输出取原文本投影，与当前是否展开无关；图片、预览标记和摘要不混入剪贴板。宿主未发送的内容、图片和 Bash 的 `fullOutputPath` 不自动读取或提供新下载入口。
- `turn.js` 增加每个 turn 的媒体槽，与 `.process-details-body` 同级，由 `app.js` 随 `rail.host` 显式传给卡片。图片按调用开始/历史工具调用顺序、块原顺序放在媒体槽，单卡非 turn 路径放卡片 body 外。一个图片只挂一次，不因打开过程详情重复；以工具名与图片序号作说明。清卡、切换会话、历史替换时一起移除；未装配的 legacy gate/paged turn 保持不装配。图片布局尺寸封顶，依现有 scroll owner 决定是否跟随，不抢用户滚动和焦点。

## 摘要规则

### Bash

- 对工具名为 `bash` 的调用应用 shell 尾部视图。Pi Bash 的 `partialResult` 是累计快照，不是增量；只保留最新对象。文本块按原序以 LF 分隔，CRLF 当换行，独立 CR 表示覆写（末尾空 CR 不抹掉上一帧）。预览丢弃 ANSI CSI/OSC 等终端控制序列和其他非显示控制字符；整行空白不计。运行和完成都保留最后 3 行，保持原顺序。没有输出时留状态，不造输出。
- `isError === true` 才按错误投影。允许 Pi 1.10 的结尾独立段 `Command exited with code N`、`Command aborted`、`Command timed out after N seconds`、`Command terminated without an exit code`，暂存失败原因后，从其前面的正文抽最后一个非空行；timeout 附加说明留在原详情。未知结构保留最末非空错误行加失败状态，不推断退出码。只把锚定尾部且样式明确的 Pi 截断 footer 从尾行候选中排除，或采用 `details.truncation.truncated === true` 追加提示；普通 `[日志]` 和任意中间括号行保留。`durationMs` 非必需，不用时间戳填造。

### grep / find / FFF

- 名称只选择「搜索结果」排版（`grep/find`, `ffgrep/fffind`, `multi_grep/fff-multi-grep`，参照 TUI 别名表）；未知名称依然可展开原文。基线所有搜索结果来源未知；标题不写「内置」或「FFF」。通用显示最多 3 行搜索文本；只在遍历完可见结果时写「N 行返回文本」，不把基于 `path:line:` 或行数的估计写成命中数。没有内容且无明确零结果语义时不写「0 个匹配」。
- 合法字段输出中性提示：「工具报告还有结果」（`hasMore === true`）、「已达返回上限」（`matchLimitReached/resultLimitReached` 为正安全整数，或明确的合法已知 footer）、「输出有截断」（`truncation.truncated === true` / `linesTruncated === true`）。计数要求正确类型、安全整数且非负，字段类型不符就不生成标签；`totalFiles` 永不作匹配，来源未知时也不把 `totalMatched` 报为结果数。`pageIndex` 非负才可配合明确续页信息显示页码，不凭参数或 cursor 单独推断更多结果。
- 保留可识别的 FFF 文字提示：独立尾段的 `Continue with cursor="…"`、`N more match(es) available. cursor="…" to continue`、`Invalid regex: …, used literal match`、弱匹配 `only weak scattered fuzzy matches. Output capped at N/M.`，以及独立首段的 fuzzy/阶段提示。只识别有界、锚定的已知句式，以「工具提示」显示，不把文本当来源认证；组合尾段同样只作纯文本。有限、合法的 Pi grep/find limit footer 也按此处理。其余方括号行留在搜索文本及完整详情，不丢失；游标可从原输出复制，不做链接、不自动调用、不跨会话保存。旧记录、替换工具、字段冲突或已截断输出都走通用路径；没有证据时宁可省略计数。

## edit 和 write 的预览

- **触发条件**：仅明确最终成功（实时最终 `isError === false`；历史有匹配的 `toolResult.isError === false`）。运行中、失败、缺结果、未知完成状态不画红绿行或写入成功预览。edit 读 `details.diff` 字符串；write 读对应调用的 `args.content` 字符串，空内容照实为 0 行，不给它编造差异。路径只用于识别语法，缺路径或未知后缀用纯文本。
- **严格解析**：整个 edit 输入在预算内扫描，保留首 16 条和总条数。支持 `[空格|+|-]`、ASCII 填充空格、正安全整数、单个空格分隔符、其后的原始代码（允许空、标点及缩进）；省略行必须整行是空格后跟 `...`。允许 CRLF 和至多一个末尾换行；拒绝补丁头、`@@`、缺号/0/溢出、孤立空行、无变动行，以及第 16 行之后的坏行。不要先删控制字符再验证前缀，也不猜第二套行号；使用 Pi 提供的行号（上下文是旧侧行号）。解析拒绝只影响预览，详情仍可看。输入可能是超大页的局部投影：对同一字符串的 `...[preview truncated]` 尾标记、对象 `previewTruncated`、被投影掉的字段和最简条目拒绝结构化预览。真实文本恰好以保留标记结尾时也保守降级；输出所在页有省略不等于相邻、完整的短字段也被截断。保留宿主原有 omitted/truncated 提示。
- **行数**：按逻辑行，不按软换行。write 保留空白内行和缩进；结尾 LF 不额外生成一行。edit 的上下文和 `…` 都占 16 行。超出时另加一条「还有 N 行 · 展开查看」；只有扫到结尾才给精确 N。预算内不会访问单位换算不明确的物理列宽；窄屏由单行 CSS ellipsis 截断并保留行号、增删符号。超长单行也显式有省略标记，不允许把截断文本误作完整行。
- **语法**：以每个 gap 为分隔，把可见上下文分别加入 old（上下文和删除）及 new（上下文和新增），各自创建只含该侧的 CodeMirror 状态并取得 Lezer spans；删除行用 old，新增及上下文用 new。write 单独解析可见内容。不要把带 `+/-`、行号、终端控制或不同版本的代码拼成一份。片段可能缺少上文，着色是局部的；不去文件系统补全文。用 `currentEditorHighlightStyle()` 和 `picot-preview-editor-theme-change`，每个 renderer 至多一个监听；主题变化在预算内重算已挂载装饰，不重算文本/diff 行配对。整行红/绿背景和 `-/+` 标识独立于语法前景；词差异使用更强的同色背景，保证深浅主题对比。
- **词差异**：只在紧邻的删除块/新增块内按块内顺序一对一配对，两行都在可见范围才尝试。按连续 Unicode 字母/数字/下划线、连续空白、独立标点切词，以原 UTF-16 位置保存片段；用有界 LCS 找共享 token，非空白共享字符须不少于两行中较长的非空白长度的 30%，否则整行着色。忽略共享部分，只标记两侧变化的区间。将两侧各自的词差异区间与词法 spans 按偏移合并为 DOM 片段，不把 HTML 交给 diff、高亮库或 `innerHTML`。纯增删、无配对、超预算、解析超时仍显示行级差异。

## 媒体、安全与预算

- 只消费现有 `type: "image"` 块中的内联 base64，按固定 MIME 表接受 PNG、JPEG、GIF、WebP；拒绝 SVG、外部/文件/blob URL、未知 MIME、任意 data URL 或无效 base64。若需兼容已带 data URL 的历史，仅接受四种 MIME 的规范 `data:image/…;base64,` 前缀，与声明 MIME 一致后重组，不把字符串直接交给 `src`。创建 `img` 之前验长度和编码，`loading=lazy`、`decoding=async`，限制视觉宽高且保持比例，失败显示本地化占位。禁止增加外链、存储、粘贴、自动文件读取或 CSP 放宽。编码字节限额不是解码像素上限，浏览器栅格解码仍有资源风险；不为此增加新图像解码器。
- 产品预算：每个调用至多挂 4 张、每张 base64 4 MiB、所有挂载图片的编码总量每调用 8 MiB（含 partial 到 final 的替换；同一版本只计一次）。超限给计数/占位，不在 DOM、日志或剪贴板泄露 base64。现有 `[image omitted in preview: …]` 已是普通 text；保持诚实省略，不伪造 `<img>`。Pi/RPC/WS 仍有 16 MiB 上限，legacy 有界 transcript/paged 响应仍有 8 MiB 预算。`event_too_large` 有时没有 toolCallId；不把它归给任意卡或当工具失败。保留既有连接级错误/历史恢复；如果未获最终结果，卡片只能显示最后一次已收数据，不宣称图片存在或操作成功。
- 文本预算：streaming Bash 每帧合并一次刷新，最多看最后 64 Ki UTF-16 代码单元、至多 32 个文本块；搜索最多处理相同总量（头尾各半，跨扫描边界的残行丢弃）。超界截取时省略精确计数，可加「部分输出 · 展开查看」。用有界控制字符扫描，避免对整帧做 `split/map/join` 或把不完整转义帧尾当作真实输出。Bash/搜索的短行展示最多 512 单元。清除行内预览的 bidi 控制，详情保留原文本并隔离布局；不把内容用作 CSS、URL、HTML 或诊断日志。展开才组装全文，已显式展开的 Bash 每帧最多一次文本刷新；其他收起工具不刷新隐藏正文。
- 代码预算：edit 语法检查、write 计行最多扫描 256 Ki UTF-16 代码单元/调用，超限的 edit 不画部分已验证 diff，write 可保留可验证首 16 行但只报「还有内容」。高亮输入最多 16 Ki UTF-16 单元/卡（old/new 合计），语法及词差异合并后至多 512 个片段/卡。词差异的共同上限是 96 token/侧、65536 个 LCS 单元格/卡。两行均在 512 代码单元内时只用确定性上限；较长的行最多 4096 单元，合计再加 4 ms 检查预算，否则回退整行。每行渲染文本最多 1024 单元，剪切不切断代理对；偏移基于同一原字符串，着色/词带裁到可见末尾。高亮按帧排队，每帧最多处理一张卡；`ensureSyntaxTree` 用短预算（2 ms），失败保留纯文本；创建状态也消耗时间，需测量而不能把库参数当硬实时上限。异步导入/高亮捕获卡片版本和当前 renderer 生命周期，清卡、换主题、换会话、final 覆盖时丢弃过期结果；没有全局内容缓存或定时轮询。
- 实现验收：合成 50 张 edit/write 卡与 20 次/s 的 Bash 1 MiB 更新，在桌面 WebView及窄屏浏览器测量，记录机器与样本。同步摘要段单次目标 P95 ≤4 ms；任何一次渲染工作大于 16 ms 或持续丢帧，先减少同步预算/推迟高亮任务，不提高宿主帧限额。验证 16 行/512 span/4 图/CSS 单行等硬界；相同版本的视口变宽不触发重解析。性能目标待实际实现测量。

## 路径覆盖

| 路径 | 绑定与覆盖 | 失败边界 |
| --- | --- | --- |
| live 桌面及本地宿主 Web UI | `start/update/end` 同一调用；Bash 快照尾部，搜索通用摘要，final edit/write、媒体槽，stop/reconnect 到已有历史 | 无 start/结果不猜；超帧没有该图片/结果；未授权浏览器仍按现有规则拒绝 |
| legacy live 快照与磁盘回退 | `host_server.rs` 的 legacy `get_messages`、`host_data.rs:shrink_message_to_budget`；toolCall 与 toolResult 根据 ID 汇合 | 旧 `isError` 缺失或字段残缺不做成功预览；已有 truncated→paged 升级不改；旧 host 的可见占位保留 |
| paged 初始、older/newer、locate、尾页 resync | `session_page_reader.rs:preview_turn`、`public/app/history-page-state.js`；完整页与 legacy 一致，只装配已有页/已打开 turn，图片随该 turn 迁移或删除 | `omitted` 的超额页可能只有最简条目；不为展开下载历史原文；不增加读取、预取、跨分支归并或全量兜底 |
| 远端宿主 WebView bridge；配对设备 relay | `public/app/host-connection.js` 与 `websocket-client.js` 选择既有同源 v2；relay 交由 `host_server.rs:run_session` 共享管线，保持现有 client/owner/mirror 规则。远端如挂载同一聊天壳使用同一 UI；不把 relay 当 Pi/浏览器直连或新建移动前端 | 按 `transport_limits.rs` 的现有 plaintext/relay wire 限额；不给 mirror 新命令权；宿主未传的字段或图片不能从其他连接取回 |
| 其他 `ToolCardRenderer` 使用者 | `ephemeral-chat-view.js` 旧字符串调用能显示已有内容、状态、复制 | 没有结构化输入时通用文本；不把该独立聊天误作主聊天恢复，不改 Rust ephemeral 或 JSONL |

## 实施顺序与验证

1. 在合成用例覆盖输入形状、摘要与纯解析。以 Pi 1.10.0 `generateDiffString/generateEditDiff` 的产物固定夹具（含 `edits[]` 的多块/省略），再加第 17 行损坏、非 diff 文本、仅上下文、超限、空行/CRLF、旧 `oldText/newText` 和宿主截断夹具。Bash 测 ANSI/OSC、CR 进度、有空行、长尾、失败四种 footer 与陌生错误、方括号日志及累计快照。搜索测 builtin/FFF 同名、兼容别名、只在文本有 cursor、`hasMore`、limit、regex/fuzzy/弱匹配，注入伪 producer/计数/路径的对象不得改来源；测试 `totalFiles` 不会当命中。
2. 接 `ToolCardRenderer` 的折叠、媒体槽、懒详情和高亮。DOM 测红绿/标记与独立语法 spans（同段 old 是字符串而 new 是注释，跨多行、gap 不串状态）、相似整行/词带、Unicode 偏移、超时/未知语言、主题切换重着色和 `<script>` 等字面值。测试媒体在卡片/过程双折叠仍可见且无重复、部分结果替换不重复、拒绝 URL/MIME/base64/超限并显示占位，详情/复制保留原文本但无 base64。校验默认/手动披露、键盘、全局折叠、切换会话丢弃迟到刷新，以及主聊天与 ephemeral 字符串适配兼容。
3. 接入 live 和历史共同渲染器。以 `public/app-turn-live.test.js`、`public/app-legacy-history-mode.test.js`、`public/app-legacy-history-upgrade.test.js`、`public/app-paged-history.test.js` 为入口：同一个合成调用走实时、快照和页，断言摘要、原输出及图片一致；包含超大 projected turn、缺失结果、重连/resync、页 prepend/append/locate、旧 host、只读 mirror、同 ID 不同会话/分支、异常/失败与正常。确认页数、快照请求数、scroll anchor 和既有文件跟随未变。Rust/JSONL 不改；夹具合成，不读真实 session。
4. 先在 macOS 沙箱录下新用例红→绿和退出码，然后 `bun run test:focused public/tool-card.test.js public/app-turn-live.test.js public/app-legacy-history-mode.test.js public/app-legacy-history-upgrade.test.js public/app-paged-history.test.js public/ephemeral-chat-view.test.js`（另传新增测试文件）。新增文案补全 `public/locales/{en,es,ja,zh}.json`，跑 `bun run check`、`bun run test`（含 build frontend、四语与现有传输断言）。沙箱不能启动就停，不跑裸 Vitest。无 Rust 或扩展源码修改，不需要 `check:rust` 或 `build:extensions` 作为此变更的编译验证；真实 UI 冒烟仍需按项目流程准备既有产物。
5. 用隔离合成会话做桌面与窄屏浏览器/远端带权限冒烟，至少覆盖 Bash 运行→失败、一次原生 edit/write、一次实际 FFF 输出、图片双折叠、legacy 和 paged 超限降级、主题切换。配对 relay 沿既有桥接/宿主测试核对相同场景，没有设备时明确列为未实测；不将协议静态检查写成远端通过。记录性能采样，以及拒绝来源伪装、无额外请求、无实际用户文件写入的证据。

实作超过 8 个文件（4 个 locale、测试、2 个小模块、`app.js`/`tool-card.js`/`turn.js`/`style.css` 和架构说明），没有新配置项、包、命令、进程或服务。最少改法是直接在两个 app handler 截字符串，但它会丢历史、混淆图片和真实 diff、绕过展开。共享投影为同一行为提供一个落点。实现完成后更新 `ARCHITECTURE.md` 记录主聊天工具结果只读投影、媒体槽与传输回退，不改现行网络契约。回滚只撤 UI/样式/文案与对应测试，已有会话不需清理或迁移。
