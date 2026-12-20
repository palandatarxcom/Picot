// ABOUTME: Pure tests for tool result projections: Bash/search summaries, edit/write previews, media and word diffs.
import { describe, expect, it } from "vitest";
import {
  classifyDiffLines,
  extractFullText,
  formatDisplayLine,
  PREVIEW_LIMITS,
  parseEditDiff,
  parseWriteContent,
  projectMedia,
  projectToolView,
  stripTerminalControls,
} from "./tool-preview.js";

function result(text, details) {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

function imageBlock(data, mimeType = "image/png") {
  return { type: "image", data, mimeType };
}

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

describe("Bash summary projection", () => {
  it("keeps the last three non-empty lines in order and strips terminal controls", () => {
    const view = projectToolView({
      toolName: "bash",
      args: { command: "run" },
      result: result(
        "\x1b[31mfirst\x1b[0m\n\n  progress 10%\rprogress 50%\nlast one\n   \n\u202Evisible\u202C",
      ),
      isError: false,
    });
    expect(view.kind).toBe("bash");
    expect(view.lines).toEqual(["progress 50%", "last one", "visible"]);
  });

  it("drops incomplete OSC/CSI tails, strips OSC titles and keeps tabs", () => {
    expect(stripTerminalControls("a\x1b]0;title\x07b\x1b[2Jc")).toBe("abc");
    expect(stripTerminalControls("ok\x1b]0;never closed")).toBe("ok");
    expect(stripTerminalControls("ok\x1b[31")).toBe("ok");
    expect(stripTerminalControls("a\tb")).toBe("a\tb");
  });

  it("treats a trailing empty carriage return as the current frame, not empty output", () => {
    const view = projectToolView({
      toolName: "bash",
      args: {},
      result: result("line 1\rline 2\r"),
      isError: false,
    });
    expect(view.lines).toEqual(["line 2"]);
  });

  it("leaves the status area empty when there is no output", () => {
    const view = projectToolView({
      toolName: "bash",
      args: {},
      result: result(""),
      isError: false,
    });
    expect(view.lines).toEqual([]);
    expect(view.errorReason).toBeNull();
  });

  it("reports Pi failure footers with the last output line before them", () => {
    const cases = [
      ["Command exited with code 2", "Command exited with code 2"],
      ["Command aborted", "Command aborted"],
      [
        "Command timed out after 5 seconds. The shell exited with code 1 after 5 seconds",
        "Command timed out after 5 seconds",
      ],
      ["Command terminated without an exit code", "Command terminated without an exit code"],
    ];
    for (const [footer, expectedReason] of cases) {
      const view = projectToolView({
        toolName: "bash",
        args: {},
        result: result(`working\nfatal: boom\n\n${footer}`),
        isError: true,
      });
      expect(view.errorReason).toBe(expectedReason);
      expect(view.lines).toEqual(["fatal: boom"]);
    }
  });

  it("does not invent an exit code for unknown error structures", () => {
    const view = projectToolView({
      toolName: "bash",
      args: {},
      result: result("one\ntwo\nunexpected failure\n\n[log] kept"),
      isError: true,
    });
    expect(view.errorReason).toBeNull();
    expect(view.lines).toEqual(["[log] kept"]);
    expect(JSON.stringify(view)).not.toContain("exit code");
  });

  it("only strips anchored Pi truncation footers and adds a truncation hint", () => {
    const footer = "[Showing lines 1-10 of 20 (50KB limit). Full output: /tmp/pi-bash-abc.log]";
    const view = projectToolView({
      toolName: "bash",
      args: {},
      result: result(`latest line\n\n${footer}`, { truncation: { truncated: true } }),
      isError: false,
    });
    expect(view.lines).toEqual(["latest line"]);
    expect(view.hints).toContainEqual({ type: "truncated" });
    const ordinary = projectToolView({
      toolName: "bash",
      args: {},
      result: result("latest\n\n[log]"),
      isError: false,
    });
    expect(ordinary.lines).toEqual(["latest", "[log]"]);
    expect(ordinary.hints).toEqual([]);
  });

  it("bounds scanning to the final 64Ki units and 32 text blocks", () => {
    const blocks = Array.from({ length: 40 }, (_, i) => ({
      type: "text",
      text: `block-${i}`,
    }));
    const view = projectToolView({
      toolName: "bash",
      args: {},
      result: { content: blocks },
      isError: false,
    });
    expect(view.lines).toEqual(["block-37", "block-38", "block-39"]);
    expect(view.hints).toContainEqual({ type: "partial" });

    const huge = `${"x".repeat(80_000)}\nlast line`;
    const bounded = projectToolView({
      toolName: "bash",
      args: {},
      result: result(huge),
      isError: false,
    });
    expect(bounded.lines).toEqual(["last line"]);
    expect(bounded.hints).toContainEqual({ type: "partial" });
  });

  it("clips display lines to 512 units and strips bidi controls", () => {
    const display = formatDisplayLine(`\u202E${"a".repeat(600)}`);
    expect(display.length).toBeLessThanOrEqual(PREVIEW_LIMITS.maxLineDisplayUnits);
    expect(display.endsWith("…")).toBe(true);
    expect(display).not.toContain("\u202E");
  });

  it("treats legacy string output as generic text, not structural Bash output", () => {
    const view = projectToolView({
      toolName: "bash",
      args: {},
      legacyOutput: "done\n\nCommand exited with code 1",
      isError: true,
    });
    expect(view.kind).toBe("generic");
  });
});

describe("search summary projection", () => {
  it("uses the same neutral search layout for grep, find and aliases without claiming provenance", () => {
    for (const toolName of ["grep", "ffgrep", "multi_grep", "fff-multi-grep", "find", "fffind"]) {
      const view = projectToolView({
        toolName,
        args: { pattern: "x" },
        result: result("src/a.js:1: one\nsrc/b.js:2: two", {
          totalMatched: 99,
          totalFiles: 4,
          producer: "builtin",
          sourceInfo: { source: "builtin" },
        }),
        isError: false,
      });
      expect(view.kind).toBe("search");
      expect(view.lines).toEqual(["src/a.js:1: one", "src/b.js:2: two"]);
      expect(view.count).toBe(2);
      const text = JSON.stringify(view);
      expect(text).not.toMatch(/builtin|FFF/);
      expect(view.neutralHints).toEqual([]);
    }
  });

  it("extracts bounded FFF/Pi text notices as raw tool hints and keeps other bracket lines", () => {
    const output = [
      "a.js:1: one",
      "b.js:2: two",
      "c.js:3: three",
      "d.js:4: four",
      "",
      '[Continue with cursor="fff_c12"]',
    ].join("\n");
    const view = projectToolView({
      toolName: "ffgrep",
      args: {},
      result: result(output),
      isError: false,
    });
    expect(view.lines).toEqual(["a.js:1: one", "b.js:2: two", "c.js:3: three"]);
    expect(view.rawHints).toEqual(['Continue with cursor="fff_c12"']);
    expect(view.count).toBe(4);

    const ordinary = projectToolView({
      toolName: "grep",
      args: {},
      result: result("a.js:1: one\n\n[weird bracketed log]"),
      isError: false,
    });
    expect(ordinary.rawHints).toEqual([]);
    expect(ordinary.lines).toEqual(["a.js:1: one", "[weird bracketed log]"]);
  });

  it("recognizes weak matches, literal fallback, more matches and combined notices", () => {
    const weak = projectToolView({
      toolName: "fffind",
      args: {},
      result: result(
        'a.js\n\n[Query "mod" produced only weak scattered fuzzy matches. Output capped at 5/20.]',
      ),
      isError: false,
    });
    expect(weak.rawHints).toEqual([
      'Query "mod" produced only weak scattered fuzzy matches. Output capped at 5/20.',
    ]);
    const combined = projectToolView({
      toolName: "ffgrep",
      args: {},
      result: result(
        'a.js:1: x\n\n[Invalid regex: [, used literal match. Continue with cursor="fff_c2"]',
      ),
      isError: false,
    });
    expect(combined.rawHints).toEqual([
      'Invalid regex: [, used literal match. Continue with cursor="fff_c2"',
    ]);
  });

  it("maps only valid neutral detail fields to hints and never turns totalFiles into hits", () => {
    const view = projectToolView({
      toolName: "ffgrep",
      args: {},
      result: result("a.js:1: one\n\n[50KB limit reached]", {
        hasMore: true,
        matchLimitReached: 100,
        resultLimitReached: "100",
        pageIndex: 1,
        totalFiles: 1234,
        totalMatched: -4,
        truncation: { truncated: true },
      }),
      isError: false,
    });
    expect(view.neutralHints).toEqual([
      { type: "more" },
      { type: "limit" },
      { type: "truncated" },
      { type: "page", page: 2 },
    ]);
    expect(view.rawHints).toEqual(["50KB limit reached"]);
    expect(JSON.stringify(view)).not.toContain("1234");
  });

  it("does not show a page from pageIndex alone and ignores malformed counts", () => {
    const view = projectToolView({
      toolName: "grep",
      args: { cursor: "abc" },
      result: result("a.js:1: one", {
        pageIndex: 0,
        matchLimitReached: true,
        hasMore: "true",
        totalMatched: Number.MAX_SAFE_INTEGER + 1,
      }),
      isError: false,
    });
    expect(view.neutralHints).toEqual([]);
  });

  it("only counts returned text lines on a complete scan and handles zero-result text", () => {
    const noMatches = projectToolView({
      toolName: "grep",
      args: {},
      result: result("No matches found"),
      isError: false,
    });
    expect(noMatches.zero).toBe("grep");
    expect(noMatches.count).toBeNull();

    const noFiles = projectToolView({
      toolName: "find",
      args: {},
      result: result("No files found matching pattern"),
      isError: false,
    });
    expect(noFiles.zero).toBe("find");

    const empty = projectToolView({
      toolName: "grep",
      args: {},
      result: result(""),
      isError: false,
    });
    expect(empty.zero).toBeNull();
    expect(empty.count).toBeNull();

    const huge = `${"line\n".repeat(20_000)}tail`;
    const bounded = projectToolView({
      toolName: "grep",
      args: {},
      result: result(huge),
      isError: false,
    });
    expect(bounded.count).toBeNull();
    expect(bounded.neutralHints).toContainEqual({ type: "partial" });
  });

  it("counts only when final and keeps streaming counts absent", () => {
    const streaming = projectToolView({
      toolName: "grep",
      args: {},
      result: undefined,
      partialResult: result("a.js:1: one"),
      final: false,
      isError: false,
    });
    expect(streaming.count).toBeNull();
  });
});

describe("edit diff parsing", () => {
  const piDiff = [
    "  1 line1",
    "  2 line2",
    "  3 line3",
    "  4 line4",
    "- 5 line5",
    "+ 5 line5 changed",
    "  6 line6",
    "  7 line7",
    "  8 line8",
    "  9 line9",
    "    ...",
    " 21 line21",
    " 22 line22",
    " 23 line23",
    " 24 line24",
    "-25 line25",
    "+25 line25 changed",
    " 26 line26",
  ].join("\n");

  it("parses Pi's real padded diff rows, gaps and CRLF/trailing newline", () => {
    const parsed = parseEditDiff(piDiff);
    expect(parsed.ok).toBe(true);
    expect(parsed.totalRows).toBe(18);
    expect(parsed.hiddenCount).toBe(2);
    expect(parsed.rows).toHaveLength(16);
    expect(parsed.rows[4]).toMatchObject({ kind: "-", number: "5", text: "line5" });
    expect(parsed.rows[5]).toMatchObject({ kind: "+", number: "5", text: "line5 changed" });
    expect(parsed.rows[10]).toMatchObject({ kind: "gap", number: "" });
    expect(parseEditDiff(`${piDiff}\r\n`).ok).toBe(true);
    expect(parseEditDiff(`${piDiff}\n`).ok).toBe(true);
    expect(parseEditDiff(`${piDiff}\n\n`).ok).toBe(false);
  });

  it("rejects bad lines anywhere, including after the 16 visible rows", () => {
    const badAfter = `${piDiff}\nnot a diff row`;
    expect(parseEditDiff(badAfter).ok).toBe(false);
    const sixteen = piDiff.split("\n").slice(0, 16).join("\n");
    expect(parseEditDiff(`${sixteen}\n+123 no space?`).ok).toBe(true);
    expect(parseEditDiff(`${sixteen}\n+0 zero`).ok).toBe(false);
    expect(parseEditDiff(`${sixteen}\n+999999999999999999999 overflow`).ok).toBe(false);
    expect(parseEditDiff(`${sixteen}\n+1`).ok).toBe(false);
    expect(parseEditDiff(`${sixteen}\n@@ -1 +1 @@`).ok).toBe(false);
    expect(parseEditDiff("--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new").ok).toBe(false);
    expect(parseEditDiff(" 1 only context").ok).toBe(false);
    expect(parseEditDiff(`${sixteen}\n\n+2 blank`).ok).toBe(false);
  });

  it("rejects projection markers and oversized input without partial previews", () => {
    expect(parseEditDiff(`${piDiff}...[preview truncated]`).ok).toBe(false);
    expect(parseEditDiff(`+1 ${"x".repeat(PREVIEW_LIMITS.maxEditScanUnits)}`).reason).toBe(
      "budget",
    );
  });
  it("rejects projection markers and oversized input without partial previews", () => {
    expect(parseEditDiff(`${piDiff}...[preview truncated]`).ok).toBe(false);
    expect(parseEditDiff(`+1 ${"x".repeat(PREVIEW_LIMITS.maxEditScanUnits)}`).reason).toBe(
      "budget",
    );
  });

  it("classifies Pi diff lines with the same strictness as the preview parser", () => {
    expect(classifyDiffLines("-1 old\n+1 new\n 2 ctx\n    ...")).toEqual([
      { kind: "removed", text: "-1 old" },
      { kind: "added", text: "+1 new" },
      { kind: "neutral", text: " 2 ctx" },
      { kind: "neutral", text: "    ..." },
    ]);
    // CRLF classifies like the strict parser instead of falling to neutral.
    expect(classifyDiffLines("-1 old\r\n+1 new\r\n")).toEqual([
      { kind: "removed", text: "-1 old" },
      { kind: "added", text: "+1 new" },
    ]);
    // Anything the strict parser rejects stays untinted: bad numbers, lone CR,
    // truncation markers, over-budget input and over-limit line counts.
    expect(classifyDiffLines("-0 old\n+0 new")).toBeNull();
    expect(classifyDiffLines("-1 old\r+1 new")).toBeNull();
    expect(classifyDiffLines(`${piDiff}...[preview truncated]`)).toBeNull();
    expect(classifyDiffLines(`+1 ${"x".repeat(PREVIEW_LIMITS.maxEditScanUnits)}`)).toBeNull();
    expect(classifyDiffLines(" 1 only context")).toBeNull();
    const tooManyLines = Array.from(
      { length: PREVIEW_LIMITS.maxTintedDiffLines + 1 },
      (_, i) => `${i % 2 === 0 ? "-" : "+"}${i + 1} l`,
    ).join("\n");
    expect(classifyDiffLines(tooManyLines)).toBeNull();
  });

  it("keeps empty code, indentation and punctuation after the single separator", () => {
    const parsed = parseEditDiff("-1   indented  code\n+1 \n 2 =");
    expect(parsed.ok).toBe(true);
    expect(parsed.rows[0].text).toBe("  indented  code");
    expect(parsed.rows[1].text).toBe("");
    expect(parsed.rows[2]).toMatchObject({ kind: " ", number: "2", text: "=" });
  });
});

describe("write preview parsing", () => {
  it("counts logical lines, preserves whitespace and ignores one trailing LF", () => {
    expect(parseWriteContent("")).toMatchObject({ ok: true, rows: [], totalRows: 0 });
    expect(parseWriteContent("a\n")).toMatchObject({ ok: true, totalRows: 1 });
    expect(parseWriteContent("a\n\n")).toMatchObject({ ok: true, totalRows: 2 });
    const parsed = parseWriteContent("  first\n   \n\tindented\r\nlast");
    expect(parsed.totalRows).toBe(4);
    expect(parsed.rows.map((row) => row.text)).toEqual(["  first", "   ", "\tindented", "last"]);
  });

  it("keeps the first 16 rows and reports exact hidden counts", () => {
    const content = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
    const parsed = parseWriteContent(content);
    expect(parsed.rows).toHaveLength(16);
    expect(parsed.hiddenCount).toBe(4);
    expect(parsed.unknownRemainder).toBe(false);
  });

  it("keeps verifiable first rows over budget but reports unknown remainder", () => {
    const first = Array.from({ length: 16 }, (_, i) => `line-${i + 1}`).join("\n");
    const content = `${first}\n${"x".repeat(PREVIEW_LIMITS.maxEditScanUnits)}`;
    const parsed = parseWriteContent(content);
    expect(parsed.ok).toBe(true);
    expect(parsed.rows).toHaveLength(16);
    expect(parsed.hiddenCount).toBeNull();
    expect(parsed.unknownRemainder).toBe(true);
  });

  it("rejects missing/truncated content", () => {
    expect(parseWriteContent(undefined).ok).toBe(false);
    expect(parseWriteContent("x...[preview truncated]").ok).toBe(false);
  });
});

describe("projectToolView edit/write previews", () => {
  const editArgs = { path: "src/app.js" };
  const editResult = {
    content: [{ type: "text", text: "Successfully replaced 1 block(s)" }],
    details: {
      diff: "-1 const oldName = 1;\n+1 const newName = 1;",
    },
  };

  it("only builds edit previews for explicit final success with a real diff", () => {
    const success = projectToolView({
      toolName: "edit",
      args: editArgs,
      result: editResult,
      isError: false,
      final: true,
    });
    expect(success.codePreview).toMatchObject({ kind: "edit", available: true });
    expect(success.codePreview.rows[0].text).toBe("const oldName = 1;");

    for (const options of [
      { result: editResult, isError: true },
      { result: editResult, isError: false, final: false },
      { result: { content: [{ type: "text", text: "ok" }] }, isError: false },
      { args: { path: "a.js", oldText: "a", newText: "b" }, result: result("ok"), isError: false },
    ]) {
      const view = projectToolView({
        toolName: "edit",
        args: options.args ?? editArgs,
        result: options.result,
        isError: options.isError,
        final: options.final ?? true,
      });
      expect(view.codePreview).toBeNull();
    }
  });

  it("rejects projected/truncated edit and write previews while keeping details available", () => {
    const truncated = projectToolView({
      toolName: "edit",
      args: editArgs,
      result: { ...editResult, previewTruncated: true },
      isError: false,
    });
    expect(truncated.codePreview).toBeNull();
    const marker = projectToolView({
      toolName: "edit",
      args: editArgs,
      result: {
        content: editResult.content,
        details: { diff: `${editResult.details.diff}...[preview truncated]` },
      },
      isError: false,
    });
    expect(marker.codePreview).toBeNull();
    const minimal = projectToolView({
      toolName: "edit",
      args: editArgs,
      result: { content: "[preview: message too large to send in full]" },
      isError: false,
    });
    expect(minimal.codePreview).toBeNull();
  });

  it("builds write previews from args.content including empty content", () => {
    const empty = projectToolView({
      toolName: "write",
      args: { path: "a.txt", content: "" },
      result: result("Wrote file"),
      isError: false,
    });
    expect(empty.codePreview).toMatchObject({
      kind: "write",
      available: true,
      empty: true,
      rows: [],
    });
    const written = projectToolView({
      toolName: "write",
      args: { path: "src/app.ts", content: "const a = 1;\nconst b = 2;" },
      result: result("Wrote file"),
      isError: false,
    });
    expect(written.codePreview.rows.map((row) => row.text)).toEqual([
      "const a = 1;",
      "const b = 2;",
    ]);
  });

  it("computes word diff spans only for similar adjacent removed/added rows", () => {
    const similar = projectToolView({
      toolName: "edit",
      args: { path: "src/app.js" },
      result: {
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 const oldName = computeValue();\n+1 const newName = computeValue();" },
      },
      isError: false,
    });
    const [removed, added] = similar.codePreview.rows;
    expect(removed.wordSpans.length).toBeGreaterThan(0);
    expect(added.wordSpans.length).toBeGreaterThan(0);
    const oldSpans = removed.wordSpans.map((span) => removed.text.slice(span.start, span.end));
    const newSpans = added.wordSpans.map((span) => added.text.slice(span.start, span.end));
    expect(oldSpans.join("|")).toContain("old");
    expect(newSpans.join("|")).toContain("new");

    const dissimilar = projectToolView({
      toolName: "edit",
      args: { path: "src/app.js" },
      result: {
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 alpha beta gamma\n+1 zzzzzzzzzzzzzzz zzz" },
      },
      isError: false,
    });
    expect(dissimilar.codePreview.rows[0].wordSpans).toBeUndefined();
    expect(dissimilar.codePreview.rows[1].wordSpans).toBeUndefined();
  });

  it("uses UTF-16 offsets for unicode word spans", () => {
    const view = projectToolView({
      toolName: "edit",
      args: { path: "a.txt" },
      result: {
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 你好旧名字世界\n+1 你好新名字世界" },
      },
      isError: false,
    });
    // Contiguous letters form one token, so a whole-token CJK change falls back
    // to line coloring (no guessed character-level diff).
    expect(view.codePreview.rows[0].wordSpans).toBeUndefined();

    const shared = projectToolView({
      toolName: "edit",
      args: { path: "a.txt" },
      result: {
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 标题 oldName 值\n+1 标题 newName 值" },
      },
      isError: false,
    });
    const [removed, added] = shared.codePreview.rows;
    expect(removed.wordSpans).toEqual([{ start: 3, end: 10 }]);
    expect(added.wordSpans).toEqual([{ start: 3, end: 10 }]);
    expect(removed.text.slice(3, 10)).toBe("oldName");
    expect(added.text.slice(3, 10)).toBe("newName");
  });
});

describe("media projection", () => {
  it("accepts the four fixed MIME types and canonical matching data URLs only", () => {
    const payload = {
      content: [
        imageBlock(PNG_BASE64, "image/png"),
        imageBlock(`data:image/jpeg;base64,${PNG_BASE64}`, "image/jpeg"),
        imageBlock(PNG_BASE64, "image/gif"),
        imageBlock(PNG_BASE64, "image/webp"),
      ],
    };
    const media = projectMedia(payload);
    expect(media.images).toHaveLength(4);
    expect(media.images[1]).toMatchObject({ mimeType: "image/jpeg", data: PNG_BASE64 });
    expect(media.placeholders).toEqual([]);
  });

  it("rejects unsupported MIME, SVG, external URLs, mismatched data URLs and invalid base64", () => {
    const media = projectMedia({
      content: [
        imageBlock(PNG_BASE64, "image/svg+xml"),
        imageBlock("https://example.com/a.png", "image/png"),
        imageBlock("file:///tmp/a.png", "image/png"),
        imageBlock("blob:https://x/y", "image/png"),
        imageBlock(`data:image/gif;base64,${PNG_BASE64}`, "image/png"),
        imageBlock("data:image/png;charset=utf-8;base64,AAAA", "image/png"),
        imageBlock("not base64!", "image/png"),
        imageBlock("AAA", "image/png"),
      ],
    });
    expect(media.images).toEqual([]);
    expect(media.placeholders).toHaveLength(8);
    expect(media.placeholders.every((entry) => entry.reason === "invalid")).toBe(true);
  });

  it("caps images at 4 per call, 4 MiB each and 8 MiB total with count placeholders", () => {
    const big = "A".repeat(PREVIEW_LIMITS.maxMediaBase64Bytes + 4);
    const media = projectMedia({
      content: [
        imageBlock(big, "image/png"),
        ...Array.from({ length: 6 }, () => imageBlock(PNG_BASE64, "image/png")),
      ],
    });
    expect(media.images).toHaveLength(4);
    expect(media.placeholders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "tooLarge" }),
        expect.objectContaining({ reason: "countLimit", count: 2 }),
      ]),
    );
  });

  it("keeps image data out of text projections and redacts base64 in unknown blocks", () => {
    const payload = {
      content: [
        { type: "text", text: "before" },
        imageBlock(PNG_BASE64, "image/png"),
        { type: "custom", nested: { type: "image", data: PNG_BASE64 }, data: PNG_BASE64 },
        { type: "text", text: "after" },
      ],
    };
    const text = extractFullText(payload);
    expect(text).toContain("before");
    expect(text).toContain("after");
    expect(text).not.toContain(PNG_BASE64);
    expect(text).not.toContain("data:image");
  });
});

describe("projection budgets", () => {
  it("does not include raw image base64 in the view summary", () => {
    const view = projectToolView({
      toolName: "read",
      args: {},
      result: { content: [imageBlock(PNG_BASE64, "image/png")] },
      isError: false,
    });
    expect(view.media.images).toHaveLength(1);
    const summary = { ...view, media: undefined };
    expect(JSON.stringify(summary)).not.toContain(PNG_BASE64);
    expect(extractFullText({ content: [imageBlock(PNG_BASE64, "image/png")] })).not.toContain(
      PNG_BASE64,
    );
  });
});
