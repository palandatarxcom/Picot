// ABOUTME: Renders ```mermaid fences of a mounted Markdown preview by lazily importing the vendored mermaid bundle.
// ABOUTME: A failing block shows its error in place; the returned promise never rejects.

/**
 * The sanitizer only lets `<pre class="mermaid">` + escaped source text
 * through; mermaid then builds the diagram itself inside that node. Its output
 * never passes the sanitizer, so `securityLevel: "strict"` is the boundary:
 * no user click callbacks; labels go through mermaid's own DOMPurify pass
 * (cleaned HTML labels, `foreignObject` and safe `https://` links may remain).
 * A rejected bundle import is cached for the page lifetime; reload to retry.
 * The bundle is
 * imported on first use only: 5.76 MB must not load for a Markdown file
 * without diagrams.
 */

import { t } from "./i18n.js";

const MERMAID_MODULE = "./vendor/mermaid/mermaid.min.js";

let mermaidPromise = null;

function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import(MERMAID_MODULE).then((module) => {
      const mermaid = module.default;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
      return mermaid;
    });
  }
  return mermaidPromise;
}

function failBlock(node, error) {
  const message = error instanceof Error ? error.message : String(error);
  node.className = "mermaid-error";
  node.textContent = `${t("files.preview.mermaidError")} ${message}`;
}

/**
 * Render every `pre.mermaid` in `container`. `load` is injectable so tests can
 * avoid importing the real bundle (jsdom cannot lay out SVG).
 */
export async function renderMermaidBlocks(container, { load = loadMermaid } = {}) {
  if (!container) return;
  const nodes = [...container.querySelectorAll("pre.mermaid")];
  if (nodes.length === 0) return;

  let mermaid;
  try {
    mermaid = await load();
  } catch (error) {
    for (const node of nodes) failBlock(node, error);
    return;
  }

  // Sequential: one blocked render must not swallow the next block's turn.
  for (const node of nodes) {
    try {
      await mermaid.run({ nodes: [node] });
    } catch (error) {
      failBlock(node, error);
    }
  }
}
