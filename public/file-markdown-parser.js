// ABOUTME: markdown-it instance for Markdown file previews (TeX math, footnotes, task lists).
// ABOUTME: Emits the same code-block-wrapper / table-wrapper markup the chat renderer uses.

/**
 * Markdown → HTML for the file preview panel only. The chat transcript keeps
 * its own streaming-tolerant renderer (`ui/markdown.js`): it must repair
 * partial Markdown on every token, which markdown-it cannot do.
 */

import { t } from "./i18n.js";
import MarkdownIt from "./vendor/markdown-it.js";
import footnote from "./vendor/markdown-it-footnote.js";
import texmath from "./vendor/markdown-it-texmath.js";

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });

// HTML output only, no MathML. KaTeX still draws stretchy pieces (sqrt surds,
// wide hats/arrows) as inline SVG; the sanitizer allows those shapes solely
// inside a `.katex` subtree.
md.use(texmath, {
  delimiters: "dollars",
  katexOptions: { output: "html", throwOnError: false },
});
md.use(footnote);

// Code blocks reuse the chat markup so style.css and the copy-button
// delegation work unchanged.
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const label = token.info.trim().split(/\s+/)[0] || "code";
  const code = md.utils.escapeHtml(token.content.replace(/\n$/, ""));
  // ```mermaid: the source stays escaped text until `file-markdown-mermaid.js`
  // hands the node to mermaid. No wrapper and no copy button — mermaid
  // replaces the node's contents with an <svg> after mount.
  if (label.toLowerCase() === "mermaid") {
    return `<pre class="mermaid">${code}</pre>\n`;
  }
  const copyLabel = md.utils.escapeHtml(t("messages.copy"));
  return (
    '<div class="code-block-wrapper">' +
    `<div class="code-block-header"><span>${md.utils.escapeHtml(label)}</span>` +
    `<button class="copy-btn" type="button">${copyLabel}</button></div>` +
    `<pre><code>${code}</code></pre></div>\n`
  );
};

// Tables keep the chat wrapper: it owns the horizontal scroll.
md.renderer.rules.table_open = () => '<div class="table-wrapper"><table>\n';
md.renderer.rules.table_close = () => "</table></div>\n";

const TASK_ITEM = /^\[([ xX])\]\s+/;

/**
 * GitHub task lists: markdown-it core only knows ordered and bullet lists.
 * Same classes as the chat renderer so one CSS block styles both.
 */
md.core.ruler.after("inline", "task-list", (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "inline") continue;
    if (tokens[i - 2]?.type !== "list_item_open" || tokens[i - 1]?.type !== "paragraph_open")
      continue;
    if (tokens[i + 1]?.type !== "paragraph_close") continue;

    const match = TASK_ITEM.exec(tokens[i].content);
    if (!match) continue;
    const first = tokens[i].children?.[0];
    if (first?.type !== "text") continue;

    tokens[i].content = tokens[i].content.slice(match[0].length);
    first.content = first.content.slice(match[0].length);

    const checkbox = new state.Token("html_inline", "", 0);
    checkbox.content = `<input type="checkbox" disabled${match[1] === " " ? "" : ' checked=""'}>`;
    tokens[i].children.unshift(checkbox);

    tokens[i - 2].attrJoin("class", "task-list-item");
    for (let j = i - 2; j >= 0; j--) {
      if (tokens[j].type === "bullet_list_open" || tokens[j].type === "ordered_list_open") {
        tokens[j].attrSet("class", "task-list");
        break;
      }
    }
  }
});

/** Render Markdown text to HTML. Callers own sanitization. */
export function renderMarkdownToHtml(text) {
  return md.render(typeof text === "string" ? text : String(text ?? ""));
}
