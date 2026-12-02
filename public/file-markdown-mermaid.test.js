// ABOUTME: Tests the lazy mermaid renderer with an injected loader (the real 5.76 MB bundle never loads).
// ABOUTME: Covers per-block failure containment and the "no fence, no import" path.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { renderMermaidBlocks } from "./file-markdown-mermaid.js";
import { setMessages } from "./i18n.js";

beforeEach(() => {
  setMessages({ files: { preview: { mermaidError: "Diagram failed to render:" } } });
});

let container;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (container?.parentNode) container.parentNode.removeChild(container);
});

function addBlock(source) {
  const pre = document.createElement("pre");
  pre.className = "mermaid";
  pre.textContent = source;
  container.appendChild(pre);
  return pre;
}

describe("renderMermaidBlocks", () => {
  test("does not load mermaid when the preview has no diagram", async () => {
    const load = vi.fn();
    container.appendChild(document.createElement("p"));

    await expect(renderMermaidBlocks(container, { load })).resolves.toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  test("loads once and renders each block separately", async () => {
    const first = addBlock("graph TD; A-->B;");
    const second = addBlock("graph TD; C-->D;");
    const run = vi.fn(() => Promise.resolve());
    const load = vi.fn(() => Promise.resolve({ run }));

    await renderMermaidBlocks(container, { load });

    expect(load).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.map(([options]) => options.nodes)).toEqual([[first], [second]]);
  });

  test("confines a failing block to itself", async () => {
    const ok = addBlock("graph TD; A-->B;");
    const broken = addBlock("graph XX [[[");
    const run = vi.fn(({ nodes }) =>
      nodes[0] === broken ? Promise.reject(new Error("Parse error")) : Promise.resolve(),
    );

    await expect(
      renderMermaidBlocks(container, { load: () => Promise.resolve({ run }) }),
    ).resolves.toBeUndefined();

    expect(run).toHaveBeenCalledTimes(2);
    expect(ok.className).toBe("mermaid");
    expect(broken.className).toBe("mermaid-error");
    expect(broken.textContent).toBe("Diagram failed to render: Parse error");
  });

  test("reports a bundle load failure on every block instead of rejecting", async () => {
    const first = addBlock("graph TD; A-->B;");
    const second = addBlock("graph TD; C-->D;");

    await expect(
      renderMermaidBlocks(container, { load: () => Promise.reject(new Error("offline")) }),
    ).resolves.toBeUndefined();

    for (const block of [first, second]) {
      expect(block.className).toBe("mermaid-error");
      expect(block.textContent).toBe("Diagram failed to render: offline");
    }
  });
});
