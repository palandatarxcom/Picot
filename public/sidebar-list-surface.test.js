// @vitest-environment jsdom
// ABOUTME: Guards the desktop left sidebar rounded card (session list + footer)
// ABOUTME: alongside header, Focus, mobile and collapse contracts.
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, test } from "vitest";
import { WorkspaceFocusSidebar } from "./sidebar/workspace-focus-sidebar.js";

const css = readFileSync("public/style.css", "utf8").replaceAll(/\/\*[\s\S]*?\*\//g, "");
const html = readFileSync("public/index.html", "utf8");

function mediaBlocks(query) {
  const marker = `@media ${query} {`;
  const blocks = [];
  let from = 0;
  while (true) {
    const start = css.indexOf(marker, from);
    if (start === -1) break;
    const bodyStart = start + marker.length;
    let depth = 0;
    let end = -1;
    for (let i = bodyStart - 1; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(0);
    blocks.push(css.slice(bodyStart, end));
    from = end + 1;
  }
  return blocks;
}

function ruleBody(scope, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = scope.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

const desktopScope = mediaBlocks("(min-width: 769px)").join("\n");
const sidebarCardScope =
  mediaBlocks("(min-width: 769px)").find((block) => block.includes("#sidebar > .session-list")) ??
  "";
const reducedTransparencyDesktop = mediaBlocks(
  "(min-width: 769px) and (prefers-reduced-transparency: reduce)",
).join("\n");
const mobileBlocks = mediaBlocks("(max-width: 768px)");

const headerSelector = "body:not(.landing-mode) #sidebar > .sidebar-header";
const listSelector = "body:not(.landing-mode) #sidebar > .session-list";
const footerSelector = "body:not(.landing-mode) #sidebar > .sidebar-footer";

describe("desktop left sidebar list surface", () => {
  test("aligns the sidebar header with the main toolbar on desktop only", () => {
    expect(desktopScope).not.toBe("");
    expect(ruleBody(desktopScope, headerSelector)).toMatch(/background:\s*var\(--header-bg\)/);
    expect(ruleBody(css, ".sidebar-header")).not.toMatch(/background:/);
    expect(ruleBody(css, ".header")).toMatch(/background:\s*var\(--header-bg\)/);
  });

  test("matches the sidebar backing to the toolbar in the three light themes", () => {
    const themeCss = readFileSync("public/style-theme.css", "utf8").replaceAll(/\s+/g, " ");
    expect(themeCss).toContain(
      '@media (min-width: 769px) { :root:is([data-theme="clean"], [data-theme="terracotta"], [data-theme="sage"]) body:not(.landing-mode) { --sidebar-bg-mobile: var(--header-bg); } }',
    );
  });

  test("renders the shared session list as a rounded inset glass card", () => {
    const body = ruleBody(desktopScope, listSelector);
    expect(body).not.toBe("");
    expect(body).toMatch(/min-height:\s*0/);
    expect(body).toMatch(/margin:\s*0 0 0 var\(--space-2\);/);
    expect(body).toMatch(/padding-inline:\s*var\(--space-1-5\)/);
    expect(body).toMatch(/border:\s*1px solid var\(--border\)/);
    expect(body).toMatch(/border-bottom:\s*0/);
    expect(body).toMatch(/border-radius:\s*var\(--radius\) var\(--radius\) 0 0/);
    expect(body).toMatch(/background:\s*var\(--bg-glass\)/);
  });

  test("joins the footer actions into the same rounded card", () => {
    const body = ruleBody(desktopScope, footerSelector);
    expect(body).not.toBe("");
    expect(body).toMatch(/margin:\s*0 0 var\(--space-2\) var\(--space-2\)/);
    expect(body).toMatch(/padding:\s*var\(--space-1\) var\(--space-1-5\)/);
    expect(body).toMatch(/border:\s*1px solid var\(--border\)/);
    expect(body).toMatch(/border-radius:\s*0 0 var\(--radius\) var\(--radius\)/);
    expect(body).toMatch(/background:\s*var\(--bg-glass\)/);
  });

  test("keeps the existing scroll and narrow-width behavior intact", () => {
    const baseList = ruleBody(css, ".session-list");
    expect(baseList).toMatch(/flex:\s*1/);
    expect(baseList).toMatch(/overflow-y:\s*auto/);
    expect(baseList).toMatch(/overscroll-behavior:\s*contain/);

    const card = ruleBody(desktopScope, listSelector);
    expect(card).not.toMatch(
      /(?:^|[;\s])(?:overflow|flex|height|display|position|min-width|max-width)\s*:/,
    );

    const mobileList = mobileBlocks
      .map((block) => ruleBody(block, ".session-list"))
      .find((body) => body !== "");
    expect(mobileList).toMatch(/padding:\s*var\(--space-1-5\) var\(--space-2\) var\(--space-2\)/);
    expect(mobileBlocks.join("\n")).toMatch(
      /\.sidebar-resizer\s*\{\s*display:\s*none\s*!important;\s*\}/,
    );
  });

  test("keeps the footer outside the scroll region and leaves collapse and resizer untouched", () => {
    expect(desktopScope).toMatch(/#sidebar\s*>\s*\.sidebar-footer/);
    expect(desktopScope).not.toMatch(/\.sidebar\.collapsed/);
    expect(sidebarCardScope).not.toMatch(/\.sidebar-resizer/);

    expect(ruleBody(css, ".sidebar.collapsed")).toMatch(
      /margin-left:\s*calc\(var\(--sidebar-width\) \* -1\)/,
    );
    expect(css).toMatch(
      /\.sidebar\.collapsed \+ \.sidebar-resizer,\s*\n\s*\.sidebar-resizer:has\(\+ \.file-sidebar\.collapsed\)\s*\{\s*display:\s*none;/,
    );

    const { document } = new JSDOM(html).window;
    const sidebar = document.getElementById("sidebar");
    const header = sidebar.querySelector(":scope > .sidebar-header");
    const sessionList = document.getElementById("session-list");
    const footer = sidebar.querySelector(":scope > .sidebar-footer");
    expect(sessionList.classList.contains("session-list")).toBe(true);
    expect(sessionList.previousElementSibling).toBe(header);
    expect(sessionList.nextElementSibling).toBe(footer);
    expect(footer.closest(".session-list")).toBeNull();
  });

  test("lets Focus mode reuse the same card without a nested frame", () => {
    const dom = new JSDOM(html);
    const { document } = dom.window;
    const previousDocument = globalThis.document;
    globalThis.document = document;
    try {
      const sessionList = document.getElementById("session-list");
      const focus = new WorkspaceFocusSidebar(sessionList, {
        project: { path: "/work/alpha", sessions: [] },
        cardInfo: { folder: "alpha", path: "/work/alpha", count: 0 },
        buildSessionItem: () => document.createElement("div"),
      });
      focus.render();

      expect(sessionList.querySelector(":scope > .workspace-focus-sidebar")).toBeTruthy();
      expect(ruleBody(desktopScope, listSelector)).not.toBe("");
      expect(ruleBody(desktopScope, ".focus-session-list")).toBe("");
    } finally {
      globalThis.document = previousDocument;
    }
  });

  test("keeps landing and reduced transparency on the shared solid surface", () => {
    expect(desktopScope).toContain("body:not(.landing-mode)");
    expect(desktopScope).not.toMatch(/(?:^|\n)\s*#sidebar\s*>\s*\.sidebar-header/);
    expect(desktopScope).not.toMatch(/(?:^|\n)\s*#sidebar\s*>\s*\.session-list/);
    expect(desktopScope).not.toMatch(/(?:^|\n)\s*#sidebar\s*>\s*\.sidebar-footer/);
    expect(ruleBody(reducedTransparencyDesktop, headerSelector)).toMatch(
      /background:\s*var\(--bg-solid\)/,
    );
  });
});
