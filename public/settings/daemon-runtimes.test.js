// ABOUTME: Covers the daemon master-detail workspace label formatting.
// ABOUTME: Verbatim-prefix stripping, native separators, and tail ellipsis.
import { expect, test } from "vitest";
import { workspaceLabel } from "./daemon-runtimes.js";

test("strips the Windows verbatim prefix and renders native separators", () => {
  expect(workspaceLabel("\\\\?\\E:\\Code\\Picot", { platform: "windows" })).toBe("E:\\Code\\Picot");
  expect(workspaceLabel("E:/Code/Picot", { platform: "windows" })).toBe("E:\\Code\\Picot");
  expect(workspaceLabel("/Users/work", { platform: "macos" })).toBe("/Users/work");
});

test("ellipsises deep POSIX roots but keeps drive-root paths whole", () => {
  expect(workspaceLabel("/Users/lin/work/picot", { platform: "macos" })).toBe("…/work/picot");
  expect(workspaceLabel("E:\\a\\b\\c\\d", { platform: "windows" })).toBe("E:\\a\\b\\c\\d");
});

test("returns empty for missing or blank paths", () => {
  expect(workspaceLabel(undefined)).toBe("");
  expect(workspaceLabel(null)).toBe("");
  expect(workspaceLabel("   ")).toBe("");
});
