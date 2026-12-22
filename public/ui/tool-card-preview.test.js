// ABOUTME: DOM tests for tool card summaries, disclosure, edit/write previews, media slots and lazy highlighting.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMessages } from "../i18n.js";
import { ToolCardRenderer } from "./tool-card.js";
import { createTurnSection } from "./turn.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

function result(text, details) {
  return {
    content: [{ type: "text", text }],
    ...(details ? { details } : {}),
    isError: false,
  };
}

function imageResult(blocks) {
  return { content: blocks, isError: false };
}

function makeRenderer(container, options = {}) {
  return new ToolCardRenderer(container, options);
}

function clickHeader(card) {
  card.querySelector(".tool-card-header").click();
}

describe("ToolCardRenderer previews", () => {
  let container;
  let renderer;

  beforeEach(() => {
    setMessages(enMessages);
    document.body.innerHTML = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    renderer = makeRenderer(container);
    globalThis.requestAnimationFrame = (callback) => {
      const id = setTimeout(callback, 0);
      return id;
    };
  });

  afterEach(() => {
    renderer?.destroy();
    vi.restoreAllMocks();
    delete globalThis.requestAnimationFrame;
    document.body.innerHTML = "";
  });

  it("shows Bash tail lines while collapsed, coalesces updates, and preserves manual disclosure", async () => {
    const card = renderer.createToolCard({
      toolCallId: "bash-1",
      toolName: "bash",
      args: { command: "make" },
      status: "pending",
    });
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(true);

    // User collapses during streaming: neither updates nor final success re-open it.
    clickHeader(card);
    expect(card.querySelector(".tool-card-header").getAttribute("aria-expanded")).toBe("false");

    renderer.updateToolCard({
      toolCallId: "bash-1",
      status: "streaming",
      partialResult: result("step 1\nstep 2\nstep 3\nstep 4"),
    });
    await vi.waitFor(() => {
      expect(card.querySelector(".tool-summary")?.textContent).toContain("step 4");
    });
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);
    expect(card.querySelectorAll(".tool-summary-line").length).toBe(3);
    expect(card.querySelector(".tool-output")).toBeNull();

    renderer.finalizeToolCard(
      "bash-1",
      result("step 2\nstep 3\nstep 4\nstep 5\n\nCommand exited with code 2"),
      true,
    );
    expect(card.querySelector(".tool-status").dataset.status).toBe("error");
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);
    expect(card.querySelector(".tool-error-reason")?.textContent).toBe(
      "Command exited with code 2",
    );
    expect(card.querySelector(".tool-summary").textContent).toContain("step 5");
  });

  it("header keyboard, aria-expanded and global expand/collapse go through one disclosure", () => {
    const card = renderer.createToolCard({
      toolCallId: "write-k",
      toolName: "write",
      args: { path: "a.txt", content: "hello" },
      status: "complete",
    });
    const header = card.querySelector(".tool-card-header");
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("aria-expanded")).toBe("false");

    header.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(true);
    expect(card.querySelector(".tool-summary").hidden).toBe(true);

    header.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(card.querySelector(".tool-summary").hidden).toBe(false);

    renderer.expandAll();
    expect(header.getAttribute("aria-expanded")).toBe("true");
    renderer.collapseAll();
    expect(header.getAttribute("aria-expanded")).toBe("false");

    // Action buttons inside the header never toggle the card.
    const copy = card.querySelector(".copy-output-btn");
    copy.click();
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("builds details lazily on first expand and copies original text regardless of expansion", async () => {
    const clipboard = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboard },
    });
    const card = renderer.createToolCard({
      toolCallId: "bash-copy",
      toolName: "bash",
      args: { command: "cat file" },
      status: "streaming",
    });
    clickHeader(card);
    renderer.updateToolCard({
      toolCallId: "bash-copy",
      status: "complete",
      partialResult: result("alpha\nbeta"),
    });
    renderer.finalizeToolCard("bash-copy", result("alpha\nbeta"), false);
    expect(card.querySelector(".tool-output")).toBeNull();
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);

    card.querySelector(".copy-output-btn").click();
    await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith("alpha\nbeta"));

    clickHeader(card);
    const output = card.querySelector(".tool-output");
    expect(output).toBeTruthy();
    expect(output.textContent).toBe("alpha\nbeta");
    expect(card.querySelector(".tool-args")?.textContent).toContain('"command": "cat file"');
    expect(card.querySelector(".tool-summary").hidden).toBe(true);
  });

  it("renders edit diff rows with markers, syntax spans and word spans, and hides them without success", async () => {
    const card = renderer.createToolCard({
      toolCallId: "edit-1",
      toolName: "edit",
      args: { path: "src/app.js" },
      status: "streaming",
    });
    // Running: nothing red/green.
    expect(card.querySelector(".tool-preview")).toBeNull();

    renderer.finalizeToolCard(
      "edit-1",
      {
        content: [{ type: "text", text: "Successfully replaced 1 block(s)" }],
        details: {
          diff: [
            " 1 const context = 1;",
            '-2 const oldName = computeValue("x");',
            '+2 const newName = computeValue("x");',
            " 3 ...",
          ].join("\n"),
        },
        isError: false,
      },
      false,
    );
    const rows = [...card.querySelectorAll(".tool-preview-row")];
    expect(rows.length).toBe(4);
    expect(rows[1].classList.contains("diff-removed")).toBe(true);
    expect(rows[1].querySelector(".tool-preview-marker").textContent).toBe("-");
    expect(rows[1].querySelector(".tool-preview-number").textContent).toBe("2");
    expect(rows[2].classList.contains("diff-added")).toBe(true);
    expect(rows[2].querySelector(".tool-preview-marker").textContent).toBe("+");
    expect(rows[2].querySelector(".tool-preview-word")).toBeTruthy();
    expect(rows[1].querySelector(".tool-preview-word")).toBeTruthy();

    // Syntax spans arrive asynchronously; old/new sides are highlighted separately.
    await vi.waitFor(() => {
      expect(rows[1].querySelector(".tool-preview-code span:not(.tool-preview-word)")).toBeTruthy();
      expect(rows[2].querySelector(".tool-preview-code span:not(.tool-preview-word)")).toBeTruthy();
    });
    const oldClasses = [
      ...rows[1].querySelectorAll(".tool-preview-code span:not(.tool-preview-word)"),
    ].map((span) => span.className);
    expect(oldClasses.length).toBeGreaterThan(0);

    clickHeader(card);
    expect(card.querySelector(".tool-summary").hidden).toBe(true);
    expect(card.querySelector(".tool-args").textContent).toContain('"path": "src/app.js"');
    expect(card.querySelector(".tool-output").textContent).toContain("Successfully replaced");
    expect(card.querySelector(".tool-diff-raw").textContent).toContain("-2 const oldName");
  });

  it("tints the expanded raw diff lines by their +/- marker", () => {
    const diff = [
      " 1 const context = 1;",
      '-2 const oldName = computeValue("x");',
      '+2 const newName = computeValue("x");',
      " 3 end",
    ].join("\n");
    const card = renderer.createToolCard({
      toolCallId: "edit-raw-tint",
      toolName: "edit",
      args: { path: "src/app.js" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "edit-raw-tint",
      {
        content: [{ type: "text", text: "Successfully replaced" }],
        details: { diff },
        isError: false,
      },
      false,
    );
    clickHeader(card);

    const rows = [...card.querySelectorAll(".tool-diff-raw .tool-diff-line")];
    expect(rows.length).toBe(4);
    expect(rows[0].classList.contains("tool-diff-removed")).toBe(false);
    expect(rows[1].classList.contains("tool-diff-removed")).toBe(true);
    expect(rows[1].querySelector(".tool-diff-sign").textContent).toBe("-");
    expect(rows[2].classList.contains("tool-diff-added")).toBe(true);
    expect(rows[2].querySelector(".tool-diff-sign").textContent).toBe("+");
    // The rendered text is the diff verbatim, newlines included.
    expect(card.querySelector(".tool-diff-raw").textContent).toBe(diff);
  });

  it("keeps line breaks in the expanded diff and refuses non-Pi diffs to plain text", () => {
    const finalize = (id, result) => {
      const card = renderer.createToolCard({
        toolCallId: id,
        toolName: "edit",
        args: { path: "a.js" },
        status: "streaming",
      });
      renderer.finalizeToolCard(id, result, false);
      clickHeader(card);
      return card;
    };
    const editResult = (diff, extra) => ({
      content: [{ type: "text", text: "ok" }],
      details: { diff },
      isError: false,
      ...extra,
    });

    // Trailing newline and CRLF survive as real characters in the text.
    const trailing = finalize("edit-trailing", editResult("-1 old\n+1 new\n"));
    expect(trailing.querySelector(".tool-diff-raw").textContent).toBe("-1 old\n+1 new\n");
    const crlf = finalize("edit-crlf", editResult("-1 old\r\n+1 new\r\n"));
    expect(crlf.querySelector(".tool-diff-raw").textContent).toBe("-1 old\n+1 new\n");
    expect(crlf.querySelector(".tool-diff-line.tool-diff-removed")).not.toBeNull();

    // Invalid or non-Pi diffs stay plain text, with no invented tint.
    const zeroNumber = finalize("edit-zero", editResult("-0 old\n+0 new"));
    expect(zeroNumber.querySelector(".tool-diff-line")).toBeNull();
    expect(zeroNumber.querySelector(".tool-diff-raw").textContent).toBe("-0 old\n+0 new");
    const truncated = finalize("edit-marked", editResult("-1 old\n+1 new...[preview truncated]"));
    expect(truncated.querySelector(".tool-diff-line")).toBeNull();
    const projected = finalize(
      "edit-projected",
      editResult("-1 old\n+1 new", {
        previewTruncated: true,
      }),
    );
    expect(projected.querySelector(".tool-diff-line")).toBeNull();
    const overLimit = finalize(
      "edit-over",
      editResult(
        Array.from({ length: 2001 }, (_, i) => `${i % 2 === 0 ? "-" : "+"}${i + 1} l`).join("\n"),
      ),
    );
    expect(overLimit.querySelector(".tool-diff-line")).toBeNull();
  });

  it("renders failed or legacy edit results without inventing red/green diff rows", () => {
    const failed = renderer.createToolCard({
      toolCallId: "edit-fail",
      toolName: "edit",
      args: { path: "a.js" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "edit-fail",
      {
        content: [{ type: "text", text: "No match" }],
        details: { diff: "-1 x\n+1 y" },
        isError: true,
      },
      true,
    );
    expect(failed.querySelector(".tool-preview")).toBeNull();
    expect(failed.querySelector(".diff-removed")).toBeNull();

    const legacy = renderer.createToolCard({
      toolCallId: "edit-legacy",
      toolName: "edit",
      args: { path: "a.js", oldText: "old", newText: "new" },
      status: "streaming",
    });
    renderer.finalizeToolCard("edit-legacy", result("ok"), false);
    expect(legacy.querySelector(".tool-preview")).toBeNull();
    expect(legacy.querySelector(".tool-diff")).toBeNull();
    clickHeader(legacy);
    expect(legacy.querySelector(".tool-args").textContent).toContain('"oldText": "old"');
  });

  it("wraps preview lines for markdown and txt, not for code files", () => {
    const diff =
      " 1 a very long markdown line that should wrap instead of ellipsizing\n-2 old\n+2 new";
    const editResult = (d) => ({
      content: [{ type: "text", text: "ok" }],
      details: { diff: d },
      isError: false,
    });
    const make = (id, toolName, args) =>
      renderer.createToolCard({ toolCallId: id, toolName, args, status: "streaming" });

    const md = make("edit-md", "edit", { path: "docs/readme.md" });
    renderer.finalizeToolCard("edit-md", editResult(diff), false);
    expect(md.querySelector(".tool-preview").classList.contains("tool-preview-wrap")).toBe(true);

    const txt = make("write-txt", "write", {
      path: "notes.txt",
      content: "a long plain text line that should wrap",
    });
    renderer.finalizeToolCard("write-txt", result("Wrote file"), false);
    expect(txt.querySelector(".tool-preview").classList.contains("tool-preview-wrap")).toBe(true);

    const js = make("edit-js", "edit", { path: "src/app.js" });
    renderer.finalizeToolCard("edit-js", editResult(diff), false);
    expect(js.querySelector(".tool-preview").classList.contains("tool-preview-wrap")).toBe(false);
  });

  it("caps preview rows at 16 and reports hidden lines, write empty content and bad formats honestly", () => {
    const diff = Array.from(
      { length: 20 },
      (_, i) => `${i % 2 === 0 ? "-" : "+"}${i + 1} line ${i + 1}`,
    ).join("\n");
    const edit = renderer.createToolCard({
      toolCallId: "edit-long",
      toolName: "edit",
      args: { path: "a.txt" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "edit-long",
      { content: [{ type: "text", text: "ok" }], details: { diff }, isError: false },
      false,
    );
    expect(edit.querySelectorAll(".tool-preview-row").length).toBe(16);
    expect(edit.querySelector(".tool-preview-more").textContent).toContain("4");
    expect(edit.querySelector(".tool-preview-more").textContent).toContain("Expand to view");

    const bad = renderer.createToolCard({
      toolCallId: "edit-bad",
      toolName: "edit",
      args: { path: "a.txt" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "edit-bad",
      { content: [{ type: "text", text: "ok" }], details: { diff: "not a diff" }, isError: false },
      false,
    );
    expect(bad.querySelector(".tool-preview")).toBeNull();
    expect(bad.querySelector(".tool-summary").textContent).toContain("ok");

    const emptyWrite = renderer.createToolCard({
      toolCallId: "write-empty",
      toolName: "write",
      args: { path: "a.txt", content: "" },
      status: "streaming",
    });
    renderer.finalizeToolCard("write-empty", result("Wrote file"), false);
    expect(emptyWrite.querySelector(".tool-preview-row")).toBeNull();
    expect(emptyWrite.querySelector(".tool-summary").textContent).toContain("0 lines");

    const write = renderer.createToolCard({
      toolCallId: "write-long",
      toolName: "write",
      args: {
        path: "a.txt",
        content: Array.from({ length: 18 }, (_, i) => `line ${i + 1}`).join("\n"),
      },
      status: "streaming",
    });
    renderer.finalizeToolCard("write-long", result("Wrote file"), false);
    expect(write.querySelectorAll(".tool-preview-row").length).toBe(16);
    expect(write.querySelector(".tool-preview-more").textContent).toContain("2");
  });

  it("renders search lines, counts and hints only in the collapsed summary", async () => {
    const card = renderer.createToolCard({
      toolCallId: "grep-1",
      toolName: "ffgrep",
      args: { pattern: "x" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "grep-1",
      {
        content: [
          {
            type: "text",
            text: [
              "a.js:1: one",
              "b.js:2: two",
              "c.js:3: three",
              "d.js:4: four",
              "",
              '[Continue with cursor="fff_c9"]',
            ].join("\n"),
          },
        ],
        details: { hasMore: true, matchLimitReached: 100, pageIndex: 1, totalFiles: 12 },
        isError: false,
      },
      false,
    );
    expect(card.querySelectorAll(".tool-summary-line").length).toBe(3);
    expect(card.querySelector(".tool-summary-count").textContent).toContain("4 lines");
    expect(card.querySelector(".tool-hints").textContent).toContain("Tool hints");
    expect(card.querySelector(".tool-hints").textContent).toContain('cursor="fff_c9"');
    expect(card.querySelector(".tool-hints").textContent).toContain("Tool reports more results");
    expect(card.querySelector(".tool-hints").textContent).toContain("Result limit reached");
    expect(card.querySelector(".tool-hints").textContent).toContain("Page 2");
    const link = card.querySelector(".tool-hint a");
    expect(link).toBeNull();
    clickHeader(card);
    expect(card.querySelector(".tool-summary").hidden).toBe(true);
    expect(card.querySelector(".tool-output").textContent).toContain("a.js:1: one");
  });

  it("stays text-safe for literal markup and unknown blocks without leaking base64", () => {
    const card = renderer.createToolCard({
      toolCallId: "unsafe",
      toolName: "read",
      args: { path: "a.html" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "unsafe",
      imageResult([
        { type: "text", text: "<script>window.__xss = 1</script>\n<img src=x onerror=1>" },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        { type: "custom", nested: { type: "image", data: PNG_BASE64 } },
      ]),
      false,
    );
    expect(card.querySelector("script")).toBeNull();
    expect(card.querySelector("img[src='x']")).toBeNull();
    clickHeader(card);
    expect(card.querySelector(".tool-output").textContent).toContain("<script>");
    expect(card.querySelector(".tool-output").textContent).not.toContain(PNG_BASE64);
    expect(card.querySelector(".tool-summary").textContent).not.toContain(PNG_BASE64);
    const mediaImg = card.querySelector("img.tool-media-image");
    expect(mediaImg?.getAttribute("src")).toBe(`data:image/png;base64,${PNG_BASE64}`);
  });

  it("renders media in the shared turn slot, survives double collapse and never duplicates", async () => {
    const turn = createTurnSection({ turnId: "turn-media" });
    document.body.appendChild(turn.element);
    const card = renderer.createToolCard(
      {
        toolCallId: "media-1",
        toolName: "read",
        args: { path: "a.png" },
        status: "streaming",
      },
      turn.rail.host,
      { mediaHost: turn.media.host },
    );
    renderer.updateToolCard({
      toolCallId: "media-1",
      status: "streaming",
      partialResult: imageResult([{ type: "image", data: PNG_BASE64, mimeType: "image/png" }]),
    });
    expect(turn.media.host.querySelectorAll("img.tool-media-image").length).toBe(1);
    renderer.finalizeToolCard(
      "media-1",
      imageResult([
        { type: "text", text: "ok" },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      ]),
      false,
    );
    expect(turn.media.host.querySelectorAll("img.tool-media-image").length).toBe(2);
    expect(card.querySelector(".tool-card-body img")).toBeNull();
    const imgs = [...turn.media.host.querySelectorAll("img.tool-media-image")];
    expect(imgs[0].getAttribute("loading")).toBe("lazy");
    expect(imgs[0].getAttribute("decoding")).toBe("async");
    expect(imgs[0].alt).toContain("read");
    expect(imgs[0].alt).toContain("1");
    // Collapse both the process rail and the card body: media remains outside both bodies.
    turn.rail.wrapper.classList.remove("expanded");
    clickHeader(card);
    expect(imgs[0].isConnected).toBe(true);
    expect(imgs[0].closest(".process-details-body")).toBeNull();
    expect(imgs[0].closest(".tool-card-body")).toBeNull();
    clickHeader(card);
    expect(turn.media.host.querySelectorAll("img.tool-media-image").length).toBe(2);
    expect(card.querySelector(".tool-card-body img")).toBeNull();
  });

  it("shows localized placeholders for rejected media without leaking data", () => {
    const card = renderer.createToolCard({
      toolCallId: "media-bad",
      toolName: "read",
      args: {},
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "media-bad",
      imageResult([
        { type: "image", data: "https://example.com/x.png", mimeType: "image/png" },
        { type: "image", data: PNG_BASE64, mimeType: "image/svg+xml" },
      ]),
      false,
    );
    const placeholders = [...card.querySelectorAll(".tool-media-placeholder")];
    expect(placeholders.length).toBe(2);
    expect(card.outerHTML).not.toContain("example.com");
    expect(card.outerHTML).not.toContain(PNG_BASE64);
  });

  it("clear() removes cards and shared media, and late updates cannot revive a finalized card", () => {
    const turn = createTurnSection({ turnId: "turn-clear" });
    document.body.appendChild(turn.element);
    const card = renderer.createToolCard(
      { toolCallId: "late-1", toolName: "bash", args: {}, status: "streaming" },
      turn.rail.host,
      { mediaHost: turn.media.host },
    );
    renderer.finalizeToolCard(
      "late-1",
      imageResult([{ type: "image", data: PNG_BASE64, mimeType: "image/png" }]),
      false,
    );
    expect(turn.media.host.querySelectorAll("img").length).toBe(1);
    renderer.updateToolCard({
      toolCallId: "late-1",
      status: "streaming",
      partialResult: result("late"),
    });
    expect(card.querySelector(".tool-status").dataset.status).toBe("complete");
    renderer.clear();
    expect(container.querySelector(".tool-card")).toBeNull();
    expect(turn.media.host.querySelectorAll("img").length).toBe(0);
  });

  it("re-highlights mounted previews on editor theme change", async () => {
    const { setEditorHighlightTheme } = await import("../code-editor.js");
    const card = renderer.createToolCard({
      toolCallId: "theme-1",
      toolName: "write",
      args: { path: "a.js", content: 'const x = "value";' },
      status: "streaming",
    });
    renderer.finalizeToolCard("theme-1", result("ok"), false);
    await vi.waitFor(() => {
      expect(card.querySelector(".tool-preview-code span")).toBeTruthy();
    });
    const before = card.querySelector(".tool-preview-code span").className;
    setEditorHighlightTheme("github-light", true);
    await vi.waitFor(() => {
      expect(document.querySelector("style[data-tool-preview-highlight-style]")).toBeTruthy();
    });
    await vi.waitFor(() => {
      const spans = [...card.querySelectorAll(".tool-preview-code span")];
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.some((span) => span.className !== before)).toBe(true);
    });
  });

  it("preserves media block order and localizes load failures without duplicating", () => {
    const card = renderer.createToolCard({
      toolCallId: "media-order",
      toolName: "read",
      args: {},
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "media-order",
      imageResult([
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        { type: "image", data: "https://example.com/x.png", mimeType: "image/png" },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      ]),
      false,
    );
    const group = card.querySelector(".tool-media-group");
    expect([...group.children].map((child) => child.className)).toEqual([
      "tool-media-image",
      "tool-media-placeholder",
      "tool-media-image",
    ]);
    group.querySelector("img").dispatchEvent(new Event("error"));
    expect(group.querySelector(".tool-media-placeholder").textContent).toBe("Image failed to load");
    expect(card.querySelectorAll("img.tool-media-image").length).toBe(1);
  });

  it("copies only original text, excluding images and raw unknown base64", async () => {
    const clipboard = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboard },
    });
    const card = renderer.createToolCard({
      toolCallId: "copy-media",
      toolName: "read",
      args: { path: "a.png" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "copy-media",
      {
        content: [
          { type: "text", text: "hello" },
          { type: "image", data: PNG_BASE64, mimeType: "image/png" },
          { type: "custom", data: PNG_BASE64 },
        ],
        isError: false,
      },
      false,
    );
    card.querySelector(".copy-output-btn").click();
    await vi.waitFor(() => expect(clipboard).toHaveBeenCalled());
    const copied = clipboard.mock.calls[0][0];
    expect(copied).toContain("hello");
    expect(copied).not.toContain(PNG_BASE64);
    expect(copied).not.toContain("data:image");
  });

  it("reports write content over budget as more content without a fabricated count", () => {
    const card = renderer.createToolCard({
      toolCallId: "write-budget",
      toolName: "write",
      args: {
        path: "big.txt",
        content: `${Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n")}\n${"x".repeat(300_000)}`,
      },
      status: "streaming",
    });
    renderer.finalizeToolCard("write-budget", result("Wrote file"), false);
    expect(card.querySelectorAll(".tool-preview-row").length).toBe(16);
    const more = card.querySelector(".tool-preview-more");
    expect(more.textContent).toContain("More content");
    expect(more.textContent).not.toMatch(/\d/);
  });

  it("keeps the last received partial data when finalize has no final result", () => {
    const card = renderer.createToolCard({
      toolCallId: "no-final",
      toolName: "bash",
      args: {},
      status: "streaming",
    });
    renderer.updateToolCard({
      toolCallId: "no-final",
      status: "streaming",
      partialResult: result("alpha\nbeta"),
    });
    renderer.finalizeToolCard("no-final", undefined, false);
    expect(card.querySelector(".tool-status").dataset.status).toBe("complete");
    expect(card.querySelector(".tool-summary").textContent).toContain("beta");
    expect(card.querySelector(".tool-preview")).toBeNull();
  });

  it("drops queued highlight work when a card is cleared before its frame", async () => {
    const frames = [];
    globalThis.requestAnimationFrame = (callback) => {
      frames.push(callback);
      return frames.length;
    };
    const card = renderer.createToolCard({
      toolCallId: "race-clear",
      toolName: "edit",
      args: { path: "src/app.js" },
      status: "streaming",
    });
    renderer.finalizeToolCard(
      "race-clear",
      {
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 const oldName = 1;\n+1 const newName = 1;" },
        isError: false,
      },
      false,
    );
    expect(card.querySelector(".tool-preview")).not.toBeNull();
    renderer.clear();
    for (const callback of frames) callback();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(container.querySelector(".tool-card")).toBeNull();
    expect(renderer.toolCards.size).toBe(0);
  });

  it("never forces a collapsed card open on streaming updates", async () => {
    const card = renderer.createToolCard({
      toolCallId: "bash-collapsed",
      toolName: "bash",
      args: {},
      status: "complete",
    });
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);
    renderer.updateToolCard({
      toolCallId: "bash-collapsed",
      status: "streaming",
      partialResult: result("running"),
    });
    await vi.waitFor(() => {
      expect(card.querySelector(".tool-summary").textContent).toContain("running");
    });
    expect(card.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);
    expect(card.querySelector(".tool-card-header").getAttribute("aria-expanded")).toBe("false");
  });
});
