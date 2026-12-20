// ABOUTME: Tests for the lazily loaded static edit/write syntax highlighter.
import { describe, expect, it } from "vitest";
import { highlightCodePreview } from "./tool-preview-highlight.js";

function spansText(row, spans) {
  return spans.map((span) => row.text.slice(span.start, span.end));
}

describe("tool preview highlighter", () => {
  it("highlights old and new sides from independent documents", () => {
    const model = {
      kind: "edit",
      path: "src/app.js",
      rows: [
        { kind: "-", number: "1", text: 'const s = "old value";' },
        { kind: "+", number: "1", text: "// new comment" },
      ],
    };
    const result = highlightCodePreview(model);
    expect(result).not.toBeNull();
    const oldSpans = result.spansByRow[0];
    const newSpans = result.spansByRow[1];
    expect(oldSpans.length).toBeGreaterThan(0);
    expect(newSpans.length).toBeGreaterThan(0);
    const oldTexts = spansText(model.rows[0], oldSpans);
    const newTexts = spansText(model.rows[1], newSpans);
    expect(oldTexts.join("")).toContain('"old value"');
    expect(newTexts.join("")).toContain("// new comment");
    const oldString = oldSpans.find(
      (span) => oldTexts.includes('"old value"') && span.start <= 10 && span.end >= 21,
    );
    const newComment = newSpans.find((span) => span.start === 0 && span.end > 2);
    expect(oldString).toBeTruthy();
    expect(newComment).toBeTruthy();
    expect(oldString.className).not.toBe(newComment.className);
    for (const span of [...oldSpans, ...newSpans]) {
      const row = span === oldString ? model.rows[0] : undefined;
      if (row) {
        expect(span.start).toBeGreaterThanOrEqual(0);
        expect(span.end).toBeLessThanOrEqual(row.text.length);
      }
    }
  });

  it("keeps gap-separated segments in separate syntax documents", () => {
    const model = {
      kind: "edit",
      path: "src/app.js",
      rows: [
        { kind: "-", number: "1", text: 'const first = "first";' },
        { kind: "+", number: "1", text: "let first = 1;" },
        { kind: "gap", number: "", text: "…" },
        { kind: "-", number: "20", text: 'const second = "second";' },
        { kind: "+", number: "20", text: "// second comment" },
      ],
    };
    const result = highlightCodePreview(model);
    expect(result).not.toBeNull();
    expect(result.spansByRow[2]).toEqual([]);
    expect(spansText(model.rows[3], result.spansByRow[3]).join("")).toContain('"second"');
    expect(spansText(model.rows[4], result.spansByRow[4]).join("")).toContain("// second comment");
    for (const spans of result.spansByRow) {
      for (const span of spans) expect(span.start).toBeLessThan(span.end);
    }
  });

  it("highlights visible write content in a single document", () => {
    const model = {
      kind: "write",
      path: "src/app.ts",
      rows: [
        { kind: " ", number: "1", text: "const answer: number = 42;" },
        { kind: " ", number: "2", text: "// done" },
      ],
    };
    const result = highlightCodePreview(model);
    expect(result).not.toBeNull();
    expect(result.spansByRow[0].length).toBeGreaterThan(0);
    expect(result.spansByRow[1].length).toBeGreaterThan(0);
    expect(spansText(model.rows[1], result.spansByRow[1]).join("")).toContain("// done");
  });

  it("returns null for unknown languages, missing paths and over-budget inputs", () => {
    expect(
      highlightCodePreview({
        kind: "write",
        path: "file.unknownext",
        rows: [{ kind: " ", number: "1", text: "const x = 1;" }],
      }),
    ).toBeNull();
    expect(
      highlightCodePreview({
        kind: "write",
        path: "",
        rows: [{ kind: " ", number: "1", text: "const x = 1;" }],
      }),
    ).toBeNull();
    const many = Array.from({ length: 16 }, (_, i) => ({
      kind: " ",
      number: String(i + 1),
      text: `const value${i} = "${"x".repeat(1100)}";`,
    }));
    expect(highlightCodePreview({ kind: "write", path: "a.js", rows: many })).toBeNull();
  });

  it("clips highlighting to the per-line render budget and ignores ellipsis", () => {
    const model = {
      kind: "write",
      path: "a.js",
      rows: [{ kind: " ", number: "1", text: `const x = "${"y".repeat(2000)}";` }],
    };
    const result = highlightCodePreview(model);
    expect(result).not.toBeNull();
    for (const span of result.spansByRow[0]) {
      expect(span.end).toBeLessThanOrEqual(1024);
    }
  });
});
