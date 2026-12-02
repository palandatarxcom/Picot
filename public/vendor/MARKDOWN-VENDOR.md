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

许可证随文件落在同目录：`markdown-it.LICENSE`、`markdown-it-footnote.LICENSE`、`markdown-it-texmath.LICENSE`、`katex/LICENSE`，四者均为 MIT。

`mermaid/mermaid.min.js` 是**单文件**构建（5.76 MB，gzip 后约 1.5 MB）：无外部 chunk、无动态 `import()`、无 `eval`/`new Function`/WebAssembly，所以 CSP `script-src 'self'` 不需要 `unsafe-eval`。同包的 `dist/mermaid.esm.min.mjs` + `dist/chunks/` 是分片版（290 个 chunk，67 MB），`dist/mermaid.core.mjs` 只是外壳、按图类型动态 import 同一批 chunk，两者都不取。

KaTeX CSS 用 woff2 之外还引用了 `.woff`/`.ttf`，这些没有 vendoring；WebView 走 woff2 分支，缺失的格式只是被浏览器跳过。

`.gitignore` 对本目录是「默认忽略、逐个放行」，新增文件必须同步加放行规则。
