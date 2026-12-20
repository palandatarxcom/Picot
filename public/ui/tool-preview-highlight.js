// ABOUTME: Static CodeMirror/Lezer spans for tool edit/write previews.
// ABOUTME: Loaded on demand; old and new sides are syntactically independent and never editable.

import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { highlightTree } from "@lezer/highlight";
import { currentEditorHighlightStyle } from "../code-editor.js";
import { languageExtensionForPath } from "../file-language.js";
import { clipSurrogateSafe, PREVIEW_LIMITS } from "./tool-preview.js";

const mountedStyleModules = new WeakSet();

function ensureStyleCss(style) {
  if (!style?.module || mountedStyleModules.has(style.module)) return;
  if (typeof document === "undefined" || !document.head) return;
  const css = document.createElement("style");
  css.dataset.toolPreviewHighlightStyle = "true";
  css.textContent = style.module.getRules();
  document.head.appendChild(css);
  mountedStyleModules.add(style.module);
}

function rowRenderText(row) {
  return clipSurrogateSafe(
    typeof row?.text === "string" ? row.text : "",
    PREVIEW_LIMITS.maxRenderLineUnits,
  );
}

function highlightDocument(doc, language, style) {
  try {
    const state = EditorState.create({ doc, extensions: [language] });
    const tree = ensureSyntaxTree(state, state.doc.length, 2);
    if (!tree) return [];
    const spans = [];
    highlightTree(tree, style, (from, to, className) => {
      if (to > from && className) spans.push({ start: from, end: to, className });
    });
    return spans;
  } catch {
    // Highlighting is decorative; fall back to plain text when a parser fails.
    return [];
  }
}

function buildDoc(rows, indices) {
  const mapping = [];
  const parts = [];
  let offset = 0;
  for (const rowIndex of indices) {
    const text = rowRenderText(rows[rowIndex]);
    mapping.push({ rowIndex, start: offset, end: offset + text.length });
    parts.push(text);
    offset += text.length + 1;
  }
  return { doc: parts.join("\n"), mapping };
}

function applyDocSpans(rows, mapping, spans, spansByRow, allowedKinds) {
  for (const { rowIndex, start, end } of mapping) {
    if (!allowedKinds.includes(rows[rowIndex]?.kind)) continue;
    if (end <= start) continue;
    const rowSpans = [];
    for (const span of spans) {
      if (span.end <= start) continue;
      if (span.start >= end) break;
      const localStart = Math.max(span.start, start) - start;
      const localEnd = Math.min(span.end, end) - start;
      if (localEnd > localStart) {
        rowSpans.push({
          start: localStart,
          end: localEnd,
          className: span.className,
        });
      }
    }
    spansByRow[rowIndex] = rowSpans;
  }
}

/**
 * Compute static Lezer spans for the visible code preview rows.
 * Returns null when highlighting is unavailable or over budget (plain text fallback).
 */
export function highlightCodePreview(codePreview) {
  const rows = Array.isArray(codePreview?.rows) ? codePreview.rows : [];
  const path = typeof codePreview?.path === "string" ? codePreview.path : "";
  const language = languageExtensionForPath(path);
  if (!language || rows.length === 0) return null;
  const style = currentEditorHighlightStyle();
  if (!style) return null;
  const spansByRow = rows.map(() => []);
  if (codePreview.kind === "write") {
    const indices = rows.map((_, index) => index);
    const { doc, mapping } = buildDoc(rows, indices);
    if (doc.length > PREVIEW_LIMITS.maxHighlightUnits) return null;
    ensureStyleCss(style);
    const spans = highlightDocument(doc, language, style);
    applyDocSpans(rows, mapping, spans, spansByRow, [" "]);
    return { spansByRow };
  }
  const segments = [];
  let current = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.kind === "gap") {
      if (current.length > 0) segments.push(current);
      current = [];
    } else {
      current.push(index);
    }
  }
  if (current.length > 0) segments.push(current);
  const plans = [];
  let totalUnits = 0;
  for (const segment of segments) {
    const oldIndices = segment.filter((index) => rows[index]?.kind !== "+");
    const newIndices = segment.filter((index) => rows[index]?.kind !== "-");
    const needsOld = segment.some((index) => rows[index]?.kind === "-");
    const oldPlan = needsOld ? buildDoc(rows, oldIndices) : null;
    const newPlan = newIndices.length > 0 ? buildDoc(rows, newIndices) : null;
    totalUnits += (oldPlan?.doc.length ?? 0) + (newPlan?.doc.length ?? 0);
    if (totalUnits > PREVIEW_LIMITS.maxHighlightUnits) return null;
    plans.push({ oldPlan, newPlan });
  }
  ensureStyleCss(style);
  for (const { oldPlan, newPlan } of plans) {
    if (oldPlan) {
      const spans = highlightDocument(oldPlan.doc, language, style);
      applyDocSpans(rows, oldPlan.mapping, spans, spansByRow, ["-"]);
    }
    if (newPlan) {
      const spans = highlightDocument(newPlan.doc, language, style);
      applyDocSpans(rows, newPlan.mapping, spans, spansByRow, [" ", "+"]);
    }
  }
  return { spansByRow };
}
