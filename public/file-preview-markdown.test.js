import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  attachCopyButtonDelegation,
  renderFileMarkdown,
  sanitizeNode,
} from "./file-preview-markdown.js";

// Ensure i18n is initialized so renderMarkdown() has its translations.
import { initI18n, setLocale, t } from "./i18n.js";

beforeEach(async () => {
  document.cookie.split(";").forEach((c) => {
    const name = c.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
  global.fetch = (url) => {
    const isChinese = String(url).includes("/zh.json");
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({
          app: { welcome: isChinese ? "欢迎" : "Welcome" },
          messages: {
            copy: isChinese ? "复制" : "Copy",
            copied: isChinese ? "已复制！" : "Copied!",
          },
          files: {
            loading: isChinese ? "加载中..." : "Loading...",
            preview: {
              copyFailed: isChinese ? "复制失败" : "Copy failed",
              converted: {
                remoteImageHidden: isChinese ? "已隐藏远程图片" : "Remote image hidden",
              },
            },
          },
        }),
    });
  };
  await initI18n();
});

let container;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (container?.parentNode) {
    container.parentNode.removeChild(container);
  }
});

describe("renderFileMarkdown", () => {
  test("renders headings", () => {
    const frag = renderFileMarkdown("# Title\n\n## Subtitle");
    container.appendChild(frag);
    expect(container.querySelector("h1")).not.toBeNull();
    expect(container.querySelector("h2")).not.toBeNull();
  });

  test("renders emphasis (bold, italic)", () => {
    const frag = renderFileMarkdown("**bold** and *italic*");
    container.appendChild(frag);
    expect(container.querySelector("strong")).not.toBeNull();
    expect(container.querySelector("em")).not.toBeNull();
  });

  test("renders lists", () => {
    const frag = renderFileMarkdown("- item1\n- item2\n");
    container.appendChild(frag);
    expect(container.querySelector("ul")).not.toBeNull();
    expect(container.querySelectorAll("li").length).toBe(2);
  });

  test("renders task checkboxes as disabled", () => {
    const frag = renderFileMarkdown("- [x] done\n- [ ] todo\n");
    container.appendChild(frag);
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(2);
    for (const cb of checkboxes) {
      expect(cb.hasAttribute("disabled")).toBe(true);
    }
  });

  test("renders tables with safe text-align", () => {
    const frag = renderFileMarkdown("| Col1 | Col2 |\n|:------|:-----:|\n| a | b |\n");
    container.appendChild(frag);
    expect(container.querySelector("table")).not.toBeNull();
  });

  test("renders blockquotes", () => {
    const frag = renderFileMarkdown("> quoted text\n");
    container.appendChild(frag);
    expect(container.querySelector("blockquote")).not.toBeNull();
  });

  test("renders code blocks", () => {
    const frag = renderFileMarkdown("```js\nconsole.log(1);\n```\n");
    container.appendChild(frag);
    expect(container.querySelector("pre code")).not.toBeNull();
  });

  test("renders safe links", () => {
    const frag = renderFileMarkdown("[Example](https://example.com)");
    container.appendChild(frag);
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link.getAttribute("href")).toBe("https://example.com");
  });

  test("renders safe images", () => {
    const frag = renderFileMarkdown("![Alt](https://example.com/img.png)");
    container.appendChild(frag);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("https://example.com/img.png");
  });

  test("removes script tags", () => {
    const frag = renderFileMarkdown("# Title\n\n<script>alert('xss')</script>\n");
    container.appendChild(frag);
    expect(container.querySelector("script")).toBeNull();
  });

  test("removes iframe tags", () => {
    const frag = renderFileMarkdown('# Title\n\n<iframe src="https://evil.com"></iframe>\n');
    container.appendChild(frag);
    expect(container.querySelector("iframe")).toBeNull();
  });

  test("removes javascript: protocol links", () => {
    // renderMarkdown might not produce these directly, but test the sanitizer.
    const frag = renderFileMarkdown("[click](javascript:alert(1))");
    container.appendChild(frag);
    const link = container.querySelector("a");
    if (link) {
      // The href should have been stripped or rendered safe.
      const href = link.getAttribute("href");
      expect(href === null || !href.startsWith("javascript:")).toBe(true);
    }
  });

  test("removes unsafe data: URIs from images (non-image types)", () => {
    const frag = renderFileMarkdown("![Alt](data:text/html,<script>alert(1)</script>)");
    container.appendChild(frag);
    const img = container.querySelector("img");
    if (img) {
      const src = img.getAttribute("src");
      expect(src === null || !src.startsWith("data:text/html")).toBe(true);
    }
  });

  test("allows data:image/* in images", () => {
    const frag = renderFileMarkdown("![Alt](data:image/png;base64,iVBORw0KGgo=)");
    container.appendChild(frag);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  test("keeps an inline data image in converted-document mode", () => {
    container.append(
      renderFileMarkdown("![chart](data:image/png;base64,AAA)", { convertedDocument: true }),
    );
    expect(container.querySelector("img")?.getAttribute("src")).toContain("data:image/png");
  });

  test.each([
    "https://tracker.test/pixel.gif",
    "//tracker.test/pixel.gif",
    "images/logo.png",
  ])("replaces converted image source %s with a localized placeholder", (src) => {
    container.append(renderFileMarkdown(`![mail](${src})`, { convertedDocument: true }));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Remote image hidden");
  });

  test("removes inline event-handler attributes", () => {
    const frag = renderFileMarkdown('# Title\n\n<div onclick="alert(1)">text</div>\n');
    container.appendChild(frag);
    expect(container.querySelector("div")).toBeNull();
    expect(container.querySelector("[onclick]")).toBeNull();
  });

  test("renders TeX math as KaTeX HTML without MathML", () => {
    const frag = renderFileMarkdown("inline $x^2$\n\n$$\\int_0^1 x dx$$\n");
    container.appendChild(frag);
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector("math")).toBeNull();
    // KaTeX's own layout styles survive; they are numeric lengths only.
    const styled = container.querySelector('.katex span[style*="height"]');
    expect(styled?.getAttribute("style")).toMatch(/^[-a-z0-9:.%;,\s]+$/i);
  });

  test("keeps footnote references and back-references", () => {
    const frag = renderFileMarkdown("text[^1]\n\n[^1]: note\n");
    container.appendChild(frag);
    expect(container.querySelector("sup.footnote-ref a")?.getAttribute("href")).toBe("#fn1");
    expect(container.querySelector("section.footnotes")).not.toBeNull();
    expect(container.querySelector("li#fn1")).not.toBeNull();
    // `a.footnote-backref` survives the class filter so style.css can target it.
    expect(container.querySelector("a.footnote-backref")?.getAttribute("href")).toBe("#fnref1");
  });

  test("keeps KaTeX's inline SVG shapes inside math", () => {
    // Sqrt surds, wide hats/arrows and braces are drawn as SVG even with
    // `output:"html"`; dropping them loses the stroke.
    for (const [math, selector] of [
      ["\\sqrt{x}", ".katex svg path[d]"],
      ["\\widehat{abc}", ".katex svg path[d]"],
      ["\\overrightarrow{AB}", ".katex svg path[d]"],
      ["\\underbrace{a}_{b}", ".katex svg path[d]"],
      ["\\cancel{x}", ".katex svg line[x1]"],
    ]) {
      container.replaceChildren();
      container.appendChild(renderFileMarkdown(`$${math}$`));
      const shape = container.querySelector(selector);
      expect(shape, math).not.toBeNull();
      expect(shape?.closest(".katex")).not.toBeNull();
    }
  });

  test("never emits SVG outside math", () => {
    // Raw HTML is escaped, so this asserts the allowlist stays scoped: svg from
    // anything but KaTeX is still dropped.
    const frag = renderFileMarkdown('<svg><path d="M0,0 L1,1"/><use href="#x"/></svg>');
    container.appendChild(frag);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("path")).toBeNull();
  });

  test("wraps tables and code blocks in the shared preview wrappers", () => {
    const frag = renderFileMarkdown("| a |\n|:-|\n| 1 |\n\n```js\nlet x = 1;\n```\n");
    container.appendChild(frag);
    expect(container.querySelector(".table-wrapper table th")?.getAttribute("style")).toBe(
      "text-align: left",
    );
    expect(
      container.querySelector(".code-block-wrapper .code-block-header .copy-btn"),
    ).not.toBeNull();
    expect(container.querySelector(".code-block-wrapper pre code")?.textContent).toBe("let x = 1;");
  });

  test("renders a mermaid fence as escaped source in pre.mermaid, no code wrapper", () => {
    const frag = renderFileMarkdown(
      "```mermaid\ngraph TD;\n  A[Start] --> B<script>alert(1)</script>\n```\n",
    );
    container.appendChild(frag);

    const pre = container.querySelector("pre.mermaid");
    expect(pre).not.toBeNull();
    // Mermaid replaces this node with an <svg> after mount, so it gets neither
    // the code-block chrome nor a copy button.
    expect(pre?.closest(".code-block-wrapper")).toBeNull();
    expect(container.querySelector(".copy-btn")).toBeNull();
    expect(pre?.querySelector("code")).toBeNull();
    expect(pre?.querySelector("script")).toBeNull();
    expect(pre?.textContent).toContain("graph TD;");
    expect(pre?.textContent).toContain("<script>alert(1)</script>");
  });

  test("marks task list items with the chat renderer's classes", () => {
    const frag = renderFileMarkdown("- [x] done\n- [ ] todo\n");
    container.appendChild(frag);
    expect(container.querySelector("ul.task-list")).not.toBeNull();
    expect(container.querySelectorAll("li.task-list-item").length).toBe(2);
    expect(container.querySelectorAll("input[type='checkbox'][disabled]").length).toBe(2);
    expect(container.querySelector("input[checked]")).not.toBeNull();
  });

  test("escapes raw HTML instead of rendering it", () => {
    const frag = renderFileMarkdown(
      '<a href="settings-overlay" ping="tracker.invalid" class="settings-overlay">link</a>' +
        '<button type="submit" form="message-form" formaction="/api/open">submit</button>' +
        '<input type="text" value="secret">',
    );
    container.appendChild(frag);

    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toContain("formaction");
  });

  test("copy button delegation works after mount", () => {
    const frag = renderFileMarkdown("```js\nconsole.log('hello');\n```\n");
    container.appendChild(frag);
    const cleanup = attachCopyButtonDelegation(container);

    const btn = container.querySelector(".copy-btn");
    expect(btn).not.toBeNull();
    // The button should NOT have an inline onclick handler.
    expect(btn.hasAttribute("onclick")).toBe(false);

    cleanup();
  });

  test("uses the active locale for copy-button feedback", async () => {
    await setLocale("zh");
    const frag = renderFileMarkdown("```js\nconsole.log('hello');\n```\n");
    container.appendChild(frag);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const cleanup = attachCopyButtonDelegation(container);

    const btn = container.querySelector(".copy-btn");
    expect(btn?.textContent).toBe(t("messages.copy"));
    btn?.click();
    await Promise.resolve();
    expect(btn?.textContent).toBe(t("messages.copied"));

    cleanup();
  });

  test("reports clipboard failures without an unhandled rejection", async () => {
    const frag = renderFileMarkdown("```js\nconsole.log('hello');\n```\n");
    container.appendChild(frag);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) },
    });
    const cleanup = attachCopyButtonDelegation(container);

    const btn = container.querySelector(".copy-btn");
    btn?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(btn?.textContent).toBe(t("files.preview.copyFailed"));

    cleanup();
  });
});

// Direct sanitizer probes: markdown-it's `html:false` would escape these, so
// the attack inputs are fed straight to sanitizeNode().
describe("sanitizeNode math scope", () => {
  function sanitizeRaw(html) {
    const host = document.createElement("div");
    host.innerHTML = html;
    sanitizeNode(host);
    return host;
  }

  test("strips links inside a katex subtree but keeps their SVG shapes", () => {
    const host = sanitizeRaw(
      '<span class="katex"><a href="http://evil"><svg><path d="M0,0 L1,1"/></svg></a></span>',
    );
    const anchor = host.querySelector("span.katex a");
    expect(anchor).not.toBeNull();
    expect(anchor?.hasAttribute("href")).toBe(false);
    expect(anchor?.hasAttribute("target")).toBe(false);
    expect(anchor?.querySelector("svg path[d]")).not.toBeNull();
  });

  test("does not let a non-span element open a math scope", () => {
    const svgRoot = sanitizeRaw('<svg class="katex"><path d="M0,0 L1,1"/></svg>');
    expect(svgRoot.querySelector("svg")).toBeNull();

    const divRoot = sanitizeRaw('<div class="katex"><svg><path d="M0,0 L1,1"/></svg></div>');
    expect(divRoot.querySelector("svg")).toBeNull();
  });
});
