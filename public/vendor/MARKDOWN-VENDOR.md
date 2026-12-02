# Vendored Markdown preview assets

上游构建产物，不是 npm 依赖：`package.json` / `bun.lock` 都不记录，升级时手工重拷并更新本表。
取源统一用 `npm pack <pkg>@<version>` 解包 tarball。

| 本地文件 | 上游包 | 版本 | 来源 | 本地改动 |
| --- | --- | --- | --- | --- |
| `markdown-it.js` | `markdown-it` | 15.0.3 | https://registry.npmjs.org/markdown-it/-/markdown-it-15.0.3.tgz → `dist/markdown-it.mjs` | 重新打包成单文件（`mdurl`、`uc.micro`、`entities`、`linkify-it`、`punycode.js` 由 rolldown 内联进来），删掉末尾 `//# sourceMappingURL=markdown-it.mjs.map`；源码零改动 |
| `markdown-it-footnote.js` | `markdown-it-footnote` | 4.0.0 | https://registry.npmjs.org/markdown-it-footnote/-/markdown-it-footnote-4.0.0.tgz → `index.mjs` | 无，逐字节一致 |
| `markdown-it-texmath.js` | `markdown-it-texmath` | 1.0.0 | https://registry.npmjs.org/markdown-it-texmath/-/markdown-it-texmath-1.0.0.tgz → `texmath.js` | 两处：① 头部注释换成说明性注释，`require('katex')` 改成 `import katex from "./katex/katex.js"`；② 尾部 `module.exports = texmath` 改成 `texmath.use(katex)` + `export default texmath` |
| `katex/katex.js` | `katex` | 0.16.25 | https://registry.npmjs.org/katex/-/katex-0.16.25.tgz → `dist/katex.mjs` | 无，逐字节一致 |
| `katex/katex.min.css` | `katex` | 0.16.25 | 同上 → `dist/katex.min.css` | 无 |
| `katex/fonts/*.woff2` | `katex` | 0.16.25 | 同上 → `dist/fonts/*.woff2`（取全部 20 个） | 无 |
| `mermaid/mermaid.min.js` | `mermaid` | 12.4.1 | https://registry.npmjs.org/mermaid/-/mermaid-12.4.1.tgz → `dist/mermaid.min.js` | 末行 `globalThis["mermaid"] = globalThis.__esbuild_esm_mermaid_nm["mermaid"].default;` 改成 `export default __esbuild_esm_mermaid_nm["mermaid"].default;`：上游是 esbuild IIFE，顶层 `var` 在 ESM 里不落到 `globalThis`，改这一行才能 `import()` 拿到 default 导出 |

许可证随文件落在同目录：`markdown-it.LICENSE`、`markdown-it-footnote.LICENSE`、`markdown-it-texmath.LICENSE`、`katex/LICENSE`，四者均为 MIT；`notion-style-theme.LICENSE` 是下节排版主题的 Apache-2.0 全文副本，不对应上面任何一个 vendored 文件。

## Notion 排版主题（非 vendored，只有数值与颜色）

`public/style.css` 的 `html[data-markdown-theme="notion"]` 块是修改后的作品，数值与颜色意图取自 Typora 主题 **notion-style**：

- 上游文件：`notion-style-light.css`、`notion-style-dark.css`（Typora theme gallery，作者 cayxc，s1m4ne 2025 年修改）
- 版权：Copyright (C) 2024-2025 cayxc, modified by s1m4ne in 2025
- 许可：Apache License, Version 2.0 — http://www.apache.org/licenses/LICENSE-2.0
- 许可副本：`public/vendor/notion-style-theme.LICENSE` 是 Apache-2.0 全文（取自 https://www.apache.org/licenses/LICENSE-2.0.txt，md5 `3b83ef96387f14655fc854ddc3c6bd57`，逐字节一致）加文件头的来源/版权/本地改动说明。分发衍生作品时随包带上这个文件，§4(a) 要的是副本而不只是一个 URL。
- 本地改动：选择器改成本应用的 `data-markdown-theme` 作用域 + `--md-*` 变量，颜色映射到 Picot token，不使用原主题引用的字体文件，未搬运 `#write` 规则文本
- 没有上游 CSS 文件被复制到本目录：只有上面的声明、许可副本 `notion-style-theme.LICENSE`，以及 `style.css` 中同款注释

其余参考过的 Typora 主题（github / night / newsprint / whitey / han / turing 等）没有许可声明，只取数值观感，不复制其 CSS 文本。

`style.css` 的 `html[data-markdown-theme="han"]` / `"whitey"` / `"turing"` 三块照此办理：观感参考自同名的无许可上游主题（宋体制标题 + 双线下边 / 衬线居中标题 + h2 短横线 / 打字机等宽 + 编号标题），落地是我们自己的选择器与 `--md-*` 变量，颜色全部走 Picot token，没有复制上游任何 CSS 文本、选择器或注释，也没有打包字体。因此本目录不为它们增加许可副本。

`mermaid/mermaid.min.js` 是**单文件**构建（5.76 MB，gzip 后约 1.5 MB）：无外部 chunk、无动态 `import()`、无 `eval`/`new Function`/WebAssembly，所以 CSP `script-src 'self'` 不需要 `unsafe-eval`。同包的 `dist/mermaid.esm.min.mjs` + `dist/chunks/` 是分片版（290 个 chunk，67 MB），`dist/mermaid.core.mjs` 只是外壳、按图类型动态 import 同一批 chunk，两者都不取。

KaTeX CSS 用 woff2 之外还引用了 `.woff`/`.ttf`，这些没有 vendoring；WebView 走 woff2 分支，缺失的格式只是被浏览器跳过。

`.gitignore` 对本目录是「默认忽略、逐个放行」，新增文件必须同步加放行规则。
