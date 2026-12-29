// ABOUTME: Guards the desktop workspace panel cards and hover-revealed resize
// ABOUTME: gutters while leaving landing and mobile behavior intact.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const css = readFileSync("public/style.css", "utf8").replaceAll(/\/\*[\s\S]*?\*\//g, "");
const html = readFileSync("public/index.html", "utf8");

function escapeSelector(selector) {
  return selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
  const match = scope.match(
    new RegExp(`(?:^|\\n)\\s*${escapeSelector(selector)}\\s*\\{([^}]*)\\}`),
  );
  return match?.[1] ?? "";
}

function groupBody(scope, selectors) {
  const pattern = selectors.map(escapeSelector).join("\\s*,\\s*");
  const match = scope.match(new RegExp(`(?:^|\\n)\\s*${pattern}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

const desktopScope = mediaBlocks("(min-width: 769px)").join("\n");
const mobileScope = mediaBlocks("(max-width: 768px)").join("\n");
const mainCard = "body:not(.landing-mode) .workspace-content > .main";
const previewCard = "body:not(.landing-mode) .workspace-content > .file-preview-panel";
const sidebarCard = "body:not(.landing-mode) .workspace-content > .file-sidebar";
const workspaceSidebarRail = "body:not(.landing-mode) .sidebar-resizer";
const workspacePreviewRail = "body:not(.landing-mode) .file-preview-resizer";

describe("desktop workspace panel cards", () => {
  test("gives workspace cards vertical breathing room over the toolbar background", () => {
    const workspace = ruleBody(desktopScope, "body:not(.landing-mode) .workspace-content");
    expect(workspace).toMatch(/padding-block:\s*3px\s+var\(--space-2\)/);
    expect(workspace).toMatch(/background:\s*var\(--header-bg\)/);
    const macWorkspace = ruleBody(
      desktopScope,
      "html.macos-overlay body:not(.landing-mode) .workspace-content",
    );
    expect(macWorkspace).toMatch(/padding-top:\s*5px/);
  });

  test("matches the left outer gutter and removes the toolbar divider", () => {
    const workspace = ruleBody(desktopScope, "body:not(.landing-mode) .workspace-content");
    const toolbar = ruleBody(desktopScope, "body:not(.landing-mode) .workspace > .header");
    expect(workspace).toMatch(/padding-right:\s*var\(--space-2\)/);
    expect(toolbar).toMatch(/border-bottom-color:\s*transparent/);
  });

  test("keeps the left gutter when the sidebar is collapsed", () => {
    const collapsed = ruleBody(
      desktopScope,
      "body:not(.landing-mode):has(#sidebar.collapsed) .workspace-content",
    );
    expect(collapsed).toMatch(/padding-left:\s*var\(--space-2\)/);
  });

  test("rounds the chat, preview/Side Chat and right sidebar panels", () => {
    expect(ruleBody(desktopScope, mainCard)).toMatch(/background:\s*var\(--bg-solid\)/);
    for (const selector of [mainCard, previewCard, sidebarCard]) {
      const body = ruleBody(desktopScope, selector);
      expect(body, selector).toMatch(/border:\s*1px solid var\(--border\)/);
      expect(body, selector).toMatch(/border-radius:\s*var\(--radius\)/);
    }
    const inputArea = "body:not(.landing-mode) .workspace-content > .main > .input-area";
    expect(ruleBody(desktopScope, inputArea)).toMatch(
      /border-radius:\s*0 0 var\(--radius\) var\(--radius\)/,
    );
  });

  test("keeps Side Chat on the existing shared preview panel", () => {
    expect(html.match(/id="file-preview-panel"/g)).toHaveLength(1);
    expect(ruleBody(desktopScope, previewCard)).not.toBe("");
  });

  test("removes the card edge when panels are collapsed or the preview enlarges", () => {
    expect(ruleBody(desktopScope, `${previewCard}.collapsed`)).toMatch(/border:\s*0/);
    expect(ruleBody(desktopScope, `${sidebarCard}.collapsed`)).toMatch(/border:\s*0/);
    expect(ruleBody(desktopScope, `${mainCard}.preview-enlarged`)).toMatch(/border:\s*0/);
  });

  test("leaves mobile panel layout unrounded", () => {
    expect(mobileScope).not.toMatch(/body:not\(\.landing-mode\)\s+\.workspace-content/);
  });
});

describe("workspace resize gutters", () => {
  test("renders desktop workspace rails as scoped transparent tracks", () => {
    const rails = groupBody(desktopScope, [workspaceSidebarRail, workspacePreviewRail]);
    expect(rails).toMatch(/position:\s*relative/);
    expect(rails).toMatch(/width:\s*var\(--space-2\)/);
    expect(rails).toMatch(/border:\s*0/);
    expect(rails).toMatch(/background:\s*transparent/);

    // The left workspace rail still bridges the two toolbar surfaces.
    const leftBridge = ruleBody(
      desktopScope,
      "body:not(.landing-mode) :where(.sidebar) + .sidebar-resizer",
    );
    expect(leftBridge).toMatch(/background:\s*var\(--header-bg\)/);

    const handle = groupBody(desktopScope, [
      `${workspaceSidebarRail}::after`,
      `${workspacePreviewRail}::after`,
    ]);
    expect(handle).toMatch(/background:\s*transparent/);
    expect(handle).toMatch(/pointer-events:\s*none/);
  });

  test("centers the left workspace rail handle on the panel area with the other rails", () => {
    const leftHandle = ruleBody(
      desktopScope,
      "body:not(.landing-mode) :where(.sidebar) + .sidebar-resizer::after",
    );
    expect(leftHandle).toMatch(
      /top:\s*calc\(50%\s*\+\s*var\(--workspace-rail-handle-offset,\s*0px\)\)/,
    );

    const common = groupBody(desktopScope, [
      `${workspaceSidebarRail}::after`,
      `${workspacePreviewRail}::after`,
    ]);
    expect(common).toMatch(/top:\s*50%/);
    expect(mobileScope).not.toContain("--workspace-rail-handle-offset");
    expect(css).not.toMatch(/(?:^|\n)\.sidebar-resizer::after/);
  });

  test("keeps landing and its resize rail on the original behavior", () => {
    const baseRail = ruleBody(css, ".sidebar-resizer");
    expect(baseRail).toMatch(/width:\s*4px/);
    expect(
      groupBody(css, [
        ".sidebar-resizer:hover",
        ".sidebar-resizer.dragging",
        ".sidebar-resizer:focus-visible",
      ]),
    ).toMatch(/background:\s*var\(--border\)/);
    expect(css).toMatch(/\.sidebar-resizer:focus-visible\s*\{[^}]*outline-offset:\s*-1px/);
    expect(css).not.toMatch(/(?:^|\n)\.sidebar-resizer::after/);
    expect(css).not.toMatch(/(?:^|\n)\.file-preview-resizer::after/);
  });

  test("shows the handle on hover, drag and keyboard focus in the workspace", () => {
    const active = groupBody(desktopScope, [
      `${workspaceSidebarRail}:hover::after`,
      `${workspaceSidebarRail}.dragging::after`,
      `${workspacePreviewRail}:hover::after`,
      `${workspacePreviewRail}.dragging::after`,
    ]);
    expect(active).toMatch(/background:\s*var\(--text-secondary\)/);

    const focusHandle = groupBody(desktopScope, [
      `${workspaceSidebarRail}:focus-visible::after`,
      `${workspacePreviewRail}:focus-visible::after`,
    ]);
    expect(focusHandle).toMatch(/background:\s*var\(--accent\)/);

    const focusOutline = groupBody(desktopScope, [
      `${workspaceSidebarRail}:focus-visible`,
      `${workspacePreviewRail}:focus-visible`,
    ]);
    expect(focusOutline).toMatch(/outline:\s*2px solid var\(--accent\)/);
  });

  test("hides collapsed rails without leaving a dead hit area", () => {
    expect(css).toMatch(
      /\.sidebar\.collapsed\s*\+\s*\.sidebar-resizer\s*,\s*\.sidebar-resizer:has\(\s*\+\s*\.file-sidebar\.collapsed\s*\)\s*\{\s*display:\s*none;\s*\}/,
    );
    expect(ruleBody(css, ".file-preview-resizer.collapsed")).toMatch(/display:\s*none/);
    expect(mobileScope).toMatch(/\.sidebar-resizer\s*\{[^}]*display:\s*none\s*!important/);
    expect(mobileScope).toMatch(/\.file-preview-resizer\s*\{[^}]*display:\s*none\s*!important/);
  });
});

describe("workspace panel width clamps", () => {
  test("lets the preview panel follow the shared JS clamp instead of a CSS min-width floor", () => {
    const preview = ruleBody(css, ".file-preview-panel");
    expect(preview).toMatch(/min-width:\s*0/);
    expect(preview).not.toMatch(/min-width:\s*320px/);
  });

  test("gives the desktop chat column a real width floor without breaking preview enlarge", () => {
    const main = ruleBody(desktopScope, mainCard);
    expect(main).toMatch(
      /min-width:\s*min\(var\(--chat-min\),\s*calc\(100%\s*-\s*200px\s*-\s*var\(--space-2\)\)\)/,
    );
    const enlarged = ruleBody(desktopScope, `${mainCard}.preview-enlarged`);
    expect(enlarged).toMatch(/min-width:\s*0/);
  });
});
