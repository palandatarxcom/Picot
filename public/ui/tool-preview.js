// ABOUTME: Pure projection of Pi tool results into compact summaries, edit/write previews and safe media.
// ABOUTME: Reads result/args shapes only; never reads files, persists data or trusts tool provenance.

export const PREVIEW_LIMITS = Object.freeze({
  maxPreviewLines: 16,
  maxTintedDiffLines: 2000,
  maxMediaImages: 4,
  maxMediaBase64Bytes: 4 * 1024 * 1024,
  maxMediaTotalBase64Bytes: 8 * 1024 * 1024,
  maxBashScanUnits: 64 * 1024,
  maxBashBlocks: 32,
  maxSearchScanUnits: 64 * 1024,
  maxLineDisplayUnits: 512,
  maxRenderLineUnits: 1024,
  maxEditScanUnits: 256 * 1024,
  maxHighlightUnits: 16 * 1024,
  maxHighlightFragments: 512,
  maxWordLineUnits: 4096,
  maxWordShortUnits: 512,
  maxWordTokens: 96,
  maxLcsCells: 65536,
  maxWordBudgetMs: 4,
});

// Pi's display diff rows: a sign, optional padding, the line number, a space
// and the code. Shared by the preview parser and the expanded-card tint so
// both read the same shape.
const DIFF_ROW_PATTERN = /^([ +-])( *)([0-9]+) (.*)$/;
const TRUNCATED_MARKER = "...[preview truncated]";
const PREVIEW_TOO_LARGE_MARKER = "[preview: message too large to send in full]";
const INLINE_CONTROLS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: inline preview intentionally strips terminal/bidi controls
  /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const SEARCH_KINDS = new Map([
  ["grep", "grep"],
  ["ffgrep", "grep"],
  ["multi_grep", "grep"],
  ["fff-multi-grep", "grep"],
  ["find", "find"],
  ["fffind", "find"],
]);

const SEARCH_LEADING_HINTS = [
  /^0 exact matches\. Maybe you meant this\?$/,
  /^No matching definitions found\. Showing other matches:$/,
  /^No exact matches found\. Maybe you meant these definitions:$/,
  /^No exact matches or approximate definitions found\. Maybe you meant these other matches:$/,
  /^No matching definitions or other matches found\.$/,
];

const NOTICE_PATTERNS = [
  /^\d+ more match(?:es)? available\. cursor="[A-Za-z0-9_-]{1,64}" to continue$/,
  /^Continue with cursor="[A-Za-z0-9_-]{1,64}"$/,
  /^Invalid regex: [\s\S]{1,512}, used literal match$/,
  /^(?:Query "[^"\n]{1,256}" produced )?only weak scattered fuzzy matches\. Output capped at \d+\/\d+\.$/,
  /^\d+ matches limit reached\. Use limit=\d+ for more, or refine pattern$/,
  /^\d+ results limit reached(?:\. Use limit=\d+ for more, or refine pattern)?$/,
  /^\d+(?:\.\d+)?(?:B|KB|MB) limit reached$/,
  /^Some lines truncated to \d+ chars\. Use read tool to see full lines$/,
  /^More available\. cursor="[A-Za-z0-9_-]{1,64}" to continue$/,
];

const PI_GREP_LIMIT_NOTICE =
  /^\d+ matches limit reached\. Use limit=\d+ for more, or refine pattern$/;
const PI_FIND_LIMIT_NOTICE =
  /^\d+ results limit reached(?:\. Use limit=\d+ for more, or refine pattern)?$/;
const PI_TRUNCATION_NOTICES = [
  /^\d+(?:\.\d+)?(?:B|KB|MB) limit reached$/,
  /^Some lines truncated to \d+ chars\. Use read tool to see full lines$/,
];

const BASH_TRUNCATION_FOOTERS = [
  /^\[Showing lines \d+-\d+ of \d+(?: \(\d+(?:\.\d+)?(?:B|KB|MB) limit\))?\. (?:Full output: [^\n]+|Could not save the full output: [^\n]+)\]$/,
  /^\[Showing last \d+(?:\.\d+)?(?:B|KB|MB) of line \d+ \(line is \d+(?:\.\d+)?(?:B|KB|MB)\)\. (?:Full output: [^\n]+|Could not save the full output: [^\n]+)\]$/,
];

export function clipSurrogateSafe(text, maxUnits) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (!Number.isFinite(maxUnits) || maxUnits <= 0) return "";
  if (value.length <= maxUnits) return value;
  let end = Math.floor(maxUnits);
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

function clipTailSurrogateSafe(text, maxUnits) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (value.length <= maxUnits) return value;
  let start = value.length - Math.max(0, Math.floor(maxUnits));
  if (start < value.length) {
    const code = value.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return value.slice(start);
}

export function clipDisplayText(text, maxUnits = PREVIEW_LIMITS.maxRenderLineUnits) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (value.length <= maxUnits) return { text: value, clipped: false, visibleLength: value.length };
  const prefix = clipSurrogateSafe(value, Math.max(0, maxUnits - 1));
  return { text: `${prefix}…`, clipped: true, visibleLength: prefix.length };
}

export function stripInlineControls(text) {
  return (typeof text === "string" ? text : "").replace(INLINE_CONTROLS, "");
}

export function stripTerminalControls(text) {
  const source = typeof text === "string" ? text : "";
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const code = source.charCodeAt(i);
    if (ch === "\x1b") {
      const next = source[i + 1];
      if (next === undefined) break;
      if (next === "[") {
        i += 2;
        let found = false;
        while (i < source.length) {
          const c = source.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) {
            found = true;
            break;
          }
          i += 1;
        }
        if (!found) break;
        i += 1;
        continue;
      }
      if (next === "]") {
        i += 2;
        let found = false;
        while (i < source.length) {
          const c = source.charCodeAt(i);
          if (c === 0x07) {
            found = true;
            i += 1;
            break;
          }
          if (source[i] === "\x1b" && source[i + 1] === "\\") {
            found = true;
            i += 2;
            break;
          }
          if (c === 0x9c) {
            found = true;
            i += 1;
            break;
          }
          i += 1;
        }
        if (!found) break;
        continue;
      }
      if (next === "P" || next === "^" || next === "_" || next === "X") {
        i += 2;
        let found = false;
        while (i < source.length) {
          if (source[i] === "\x1b" && source[i + 1] === "\\") {
            found = true;
            i += 2;
            break;
          }
          if (source.charCodeAt(i) === 0x9c) {
            found = true;
            i += 1;
            break;
          }
          i += 1;
        }
        if (!found) break;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\t" || ch === "\r") {
      out += ch;
    } else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      out += ch;
    }
    i += 1;
  }
  return out;
}

export function cleanTerminalOutput(text) {
  const stripped = stripTerminalControls(text).replace(/\r\n/g, "\n");
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r+$/, "");
    const lastCr = line.lastIndexOf("\r");
    lines[i] = lastCr === -1 ? line : line.slice(lastCr + 1);
  }
  return lines.join("\n");
}

export function formatDisplayLine(text, maxUnits = PREVIEW_LIMITS.maxLineDisplayUnits) {
  const clean = stripInlineControls(text);
  const clipped = clipDisplayText(clean, maxUnits);
  return clipped.text;
}

function contentArrayOf(payload) {
  if (!payload || typeof payload !== "object") return null;
  return Array.isArray(payload.content) ? payload.content : null;
}

/** Text blocks in order, keeping only text blocks for preview parsing. */
function textBlocksOf(payload) {
  if (typeof payload === "string") return [payload];
  const blocks = contentArrayOf(payload);
  if (!blocks) return [];
  const out = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") out.push(block.text);
  }
  return out;
}

/** Last `maxUnits` of the text blocks, touching at most `maxBlocks` blocks. */
function boundedTextTail(
  payload,
  maxUnits = PREVIEW_LIMITS.maxBashScanUnits,
  maxBlocks = PREVIEW_LIMITS.maxBashBlocks,
) {
  const blocks = textBlocksOf(payload);
  const selected = blocks.length > maxBlocks ? blocks.slice(-maxBlocks) : blocks;
  let total = 0;
  for (let i = 0; i < selected.length; i += 1) {
    total += selected[i].length + (i > 0 ? 1 : 0);
  }
  if (total <= maxUnits) {
    return { text: selected.join("\n"), partial: blocks.length > maxBlocks };
  }
  const parts = [];
  let used = 0;
  let cutInside = false;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const sep = parts.length > 0 ? 1 : 0;
    const available = maxUnits - used - sep;
    if (available <= 0) break;
    const block = selected[i];
    if (block.length <= available) {
      parts.unshift(block);
      used += block.length + sep;
    } else {
      let start = block.length - available;
      if (start < block.length) {
        const code = block.charCodeAt(start);
        if (code >= 0xdc00 && code <= 0xdfff) start += 1;
      }
      const piece = block.slice(start);
      parts.unshift(piece);
      used += piece.length + sep;
      cutInside = true;
      break;
    }
  }
  let text = parts.join("\n");
  if (cutInside) {
    // A line cut at the scan start is not a complete line; drop it.
    const firstNewline = text.indexOf("\n");
    text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
  }
  return { text, partial: true };
}

/** Head and tail halves for search/generic text; boundary partial lines are dropped. */
function boundedTextHeadTail(payload, maxUnits = PREVIEW_LIMITS.maxSearchScanUnits) {
  const blocks = textBlocksOf(payload);
  let total = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    total += blocks[i].length + (i > 0 ? 1 : 0);
  }
  if (total <= maxUnits) {
    return { text: blocks.join("\n"), truncated: false };
  }
  const half = Math.floor(maxUnits / 2);
  let head = "";
  let used = 0;
  let headCut = false;
  for (let i = 0; i < blocks.length; i += 1) {
    const sep = head.length > 0 ? 1 : 0;
    const remaining = half - used - sep;
    if (remaining <= 0) break;
    const block = blocks[i];
    if (block.length <= remaining) {
      head += `${head.length > 0 ? "\n" : ""}${block}`;
      used += sep + block.length;
    } else {
      const piece = clipSurrogateSafe(block, remaining);
      head += `${head.length > 0 ? "\n" : ""}${piece}`;
      used += sep + piece.length;
      headCut = true;
      break;
    }
  }
  if (headCut) {
    const cut = head.lastIndexOf("\n");
    head = cut === -1 ? "" : head.slice(0, cut + 1);
  }
  const tailParts = [];
  used = 0;
  let tailCut = false;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const sep = tailParts.length > 0 ? 1 : 0;
    const remaining = half - used - sep;
    if (remaining <= 0) break;
    const block = blocks[i];
    if (block.length <= remaining) {
      tailParts.unshift(block);
      used += sep + block.length;
    } else {
      const piece = clipTailSurrogateSafe(block, remaining);
      tailParts.unshift(piece);
      used += sep + piece.length;
      tailCut = true;
      break;
    }
  }
  let tail = tailParts.join("\n");
  if (tailCut) {
    const cut = tail.indexOf("\n");
    tail = cut === -1 ? "" : tail.slice(cut + 1);
  }
  const text = [head.replace(/\n$/, ""), tail].filter((part) => part !== "").join("\n");
  return { text, truncated: true };
}

function safeSanitizeValue(value, seen) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value.type === "image") return "[image]";
  if (Array.isArray(value)) return value.map((item) => safeSanitizeValue(item, seen));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "data") out[key] = "[data omitted]";
    else out[key] = safeSanitizeValue(item, seen);
  }
  return out;
}

export function safeUnknownBlockText(block) {
  try {
    return JSON.stringify(safeSanitizeValue(block, new WeakSet()));
  } catch {
    return "[unsupported content]";
  }
}

/** Full original text projection, used lazily for details and copy. */
export function extractFullText(payload, legacyOutput) {
  if (typeof legacyOutput === "string" && payload === undefined) return legacyOutput;
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    const blocks = contentArrayOf(payload);
    if (blocks) {
      const parts = [];
      for (const block of blocks) {
        if (block?.type === "text" && typeof block.text === "string") {
          parts.push(block.text);
        } else if (block?.type === "image") {
        } else {
          parts.push(safeUnknownBlockText(block));
        }
      }
      return parts.join("\n");
    }
    if (typeof payload.content === "string") return payload.content;
    try {
      return JSON.stringify(safeSanitizeValue(payload, new WeakSet()), null, 2);
    } catch {
      return "[unsupported content]";
    }
  }
  return "";
}

function safeDetails(result) {
  const details = result && typeof result === "object" ? result.details : null;
  return details && typeof details === "object" ? details : null;
}

function isPositiveSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isProjectionTruncated(...objects) {
  for (const object of objects) {
    if (!object || typeof object !== "object") continue;
    if (object.previewTruncated === true) return true;
  }
  return false;
}

function isPreviewTooLargeString(text) {
  return typeof text === "string" && text.includes(PREVIEW_TOO_LARGE_MARKER);
}

export function extractPathFromArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["path", "file_path", "filePath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * Strictly validate a raw Pi display diff and classify every line. The single
 * acceptance gate for both the collapsed preview (parseEditDiff) and the
 * expanded tint (classifyDiffLines), so the two can never disagree about
 * whether a diff is Pi's own: same CRLF handling, number checks, budget and
 * projection-marker rejection. Gap rows keep their original text; the preview
 * renders "…" for them.
 */
function validateDiffRows(source) {
  if (typeof source !== "string" || source.length === 0) return { ok: false, reason: "missing" };
  if (source.endsWith(TRUNCATED_MARKER) || isPreviewTooLargeString(source)) {
    return { ok: false, reason: "truncated" };
  }
  if (source.length > PREVIEW_LIMITS.maxEditScanUnits) return { ok: false, reason: "budget" };
  let normalized = source.replace(/\r\n/g, "\n");
  if (normalized.endsWith("\n")) normalized = normalized.slice(0, -1);
  if (normalized.length === 0) return { ok: false, reason: "empty" };
  const lines = normalized.split("\n");
  const rows = [];
  let hasChange = false;
  for (const line of lines) {
    if (line.length === 0) return { ok: false, reason: "blank" };
    if (/^ +\.\.\.$/.test(line)) {
      rows.push({ rawLine: line, kind: "gap", number: "", text: line });
      continue;
    }
    const match = DIFF_ROW_PATTERN.exec(line);
    if (!match) return { ok: false, reason: "format" };
    const marker = match[1];
    const digits = match[3];
    if (!/^[1-9][0-9]*$/.test(digits)) return { ok: false, reason: "number" };
    if (!Number.isSafeInteger(Number(digits))) return { ok: false, reason: "number" };
    if (marker === "+" || marker === "-") hasChange = true;
    const displayText = stripInlineControls(match[4]);
    rows.push({
      rawLine: line,
      kind: marker,
      number: digits,
      text: displayText.length > 4096 ? displayText.slice(0, 4097) : displayText,
      textLength: displayText.length,
    });
  }
  if (!hasChange || rows.length === 0) return { ok: false, reason: "no-change" };
  return { ok: true, rows };
}

export function parseEditDiff(source) {
  const validated = validateDiffRows(source);
  if (!validated.ok) return validated;
  const rows = validated.rows
    .slice(0, PREVIEW_LIMITS.maxPreviewLines)
    .map((row) => (row.kind === "gap" ? { ...row, text: "…" } : row));
  return {
    ok: true,
    rows,
    totalRows: validated.rows.length,
    hiddenCount: Math.max(0, validated.rows.length - rows.length),
  };
}

/**
 * Classify each line of a raw Pi diff so the expanded card can tint it.
 * Uses the same strict gate as parseEditDiff; anything Pi's diff format
 * would reject returns null and the caller keeps the plain text. Text is
 * CRLF-normalised, matching the accepted source of truth.
 */
export function classifyDiffLines(source) {
  const validated = validateDiffRows(source);
  if (!validated.ok) return null;
  if (validated.rows.length > PREVIEW_LIMITS.maxTintedDiffLines) return null;
  return validated.rows.map((row) => ({
    kind: row.kind === "+" ? "added" : row.kind === "-" ? "removed" : "neutral",
    text: row.rawLine,
  }));
}

export function parseWriteContent(content) {
  if (typeof content !== "string") return { ok: false, reason: "missing" };
  if (content.endsWith(TRUNCATED_MARKER) || isPreviewTooLargeString(content)) {
    return { ok: false, reason: "truncated" };
  }
  if (content.length === 0) {
    return { ok: true, rows: [], totalRows: 0, hiddenCount: 0, unknownRemainder: false };
  }
  const scanEnd = Math.min(content.length, PREVIEW_LIMITS.maxEditScanUnits);
  const rows = [];
  let totalRows = 0;
  let pos = 0;
  let complete = content.length <= PREVIEW_LIMITS.maxEditScanUnits;
  while (pos < scanEnd) {
    let nl = -1;
    for (let i = pos; i < scanEnd; i += 1) {
      if (content.charCodeAt(i) === 10) {
        nl = i;
        break;
      }
    }
    if (nl === -1) {
      if (scanEnd < content.length) {
        complete = false;
        break;
      }
      const raw = content.slice(pos, content.length);
      addWriteRow(rows, totalRows, raw);
      totalRows += 1;
      pos = content.length;
      break;
    }
    let lineEnd = nl;
    if (lineEnd > pos && content.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
    const raw = content.slice(pos, lineEnd);
    addWriteRow(rows, totalRows, raw);
    totalRows += 1;
    pos = nl + 1;
    if (pos === content.length) break;
  }
  if (scanEnd < content.length) complete = false;
  const hiddenCount = complete ? Math.max(0, totalRows - rows.length) : null;
  return {
    ok: true,
    rows,
    totalRows: complete ? totalRows : null,
    hiddenCount,
    unknownRemainder: !complete,
  };
}

function addWriteRow(rows, index, raw) {
  if (index >= PREVIEW_LIMITS.maxPreviewLines) return;
  const displayText = stripInlineControls(raw);
  rows.push({
    kind: " ",
    number: String(index + 1),
    text: displayText.length > 4096 ? displayText.slice(0, 4097) : displayText,
    textLength: displayText.length,
  });
}

const WORD_TOKEN_RE = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
const WHITESPACE_RE = /^\s+$/u;

function tokenizeLine(text) {
  const tokens = [];
  for (const match of text.matchAll(WORD_TOKEN_RE)) {
    const value = match[0];
    tokens.push({
      value,
      start: match.index,
      end: match.index + value.length,
      space: WHITESPACE_RE.test(value),
    });
  }
  return tokens;
}

function nowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function mergedSpansFromUnmatched(tokens, matched) {
  const spans = [];
  let start = null;
  let end = null;
  for (let i = 0; i < tokens.length; i += 1) {
    if (matched[i]) {
      if (start !== null) {
        spans.push({ start, end });
        start = null;
        end = null;
      }
      continue;
    }
    if (start === null) start = tokens[i].start;
    end = tokens[i].end;
  }
  if (start !== null) spans.push({ start, end });
  return spans;
}

function pairWordDiff(oldRow, newRow, budget) {
  const oldText = oldRow.text;
  const newText = newRow.text;
  const oldLength = oldRow.textLength ?? oldText.length;
  const newLength = newRow.textLength ?? newText.length;
  if (oldLength > PREVIEW_LIMITS.maxWordLineUnits || newLength > PREVIEW_LIMITS.maxWordLineUnits) {
    return;
  }
  const longLine =
    oldLength > PREVIEW_LIMITS.maxWordShortUnits || newLength > PREVIEW_LIMITS.maxWordShortUnits;
  if (longLine) {
    if (budget.deadline === null) budget.deadline = nowMs() + PREVIEW_LIMITS.maxWordBudgetMs;
    if (nowMs() > budget.deadline) return;
  }
  const oldTokens = tokenizeLine(oldText);
  const newTokens = tokenizeLine(newText);
  if (
    oldTokens.length === 0 ||
    newTokens.length === 0 ||
    oldTokens.length > PREVIEW_LIMITS.maxWordTokens ||
    newTokens.length > PREVIEW_LIMITS.maxWordTokens
  ) {
    return;
  }
  const n = oldTokens.length;
  const m = newTokens.length;
  const cells = (n + 1) * (m + 1);
  if (budget.cells + cells > PREVIEW_LIMITS.maxLcsCells) return;
  budget.cells += cells;
  const width = m + 1;
  const table = new Uint8Array(cells);
  for (let i = n - 1; i >= 0; i -= 1) {
    if (longLine && (i & 7) === 0 && nowMs() > budget.deadline) return;
    for (let j = m - 1; j >= 0; j -= 1) {
      const here = i * width + j;
      if (oldTokens[i].value === newTokens[j].value) {
        table[here] = table[(i + 1) * width + j + 1] + 1;
      } else {
        const down = table[(i + 1) * width + j];
        const right = table[i * width + j + 1];
        table[here] = down >= right ? down : right;
      }
    }
  }
  const oldMatched = new Uint8Array(n);
  const newMatched = new Uint8Array(m);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldTokens[i].value === newTokens[j].value) {
      oldMatched[i] = 1;
      newMatched[j] = 1;
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  let sharedNonWhitespace = 0;
  let oldNonWhitespace = 0;
  let newNonWhitespace = 0;
  for (let t = 0; t < n; t += 1) {
    if (!oldTokens[t].space) {
      oldNonWhitespace += oldTokens[t].value.length;
      if (oldMatched[t]) sharedNonWhitespace += oldTokens[t].value.length;
    }
  }
  for (let t = 0; t < m; t += 1) {
    if (!newTokens[t].space) newNonWhitespace += newTokens[t].value.length;
  }
  const longer = Math.max(oldNonWhitespace, newNonWhitespace);
  if (longer === 0 || sharedNonWhitespace === 0 || sharedNonWhitespace < 0.3 * longer) return;
  oldRow.wordSpans = mergedSpansFromUnmatched(oldTokens, oldMatched);
  newRow.wordSpans = mergedSpansFromUnmatched(newTokens, newMatched);
}

function applyWordDiffs(rows) {
  const budget = { cells: 0, deadline: null };
  const shown = rows.length;
  for (let i = 0; i < shown; i += 1) {
    if (rows[i].kind !== "-") continue;
    const removedStart = i;
    while (i < shown && rows[i].kind === "-") i += 1;
    const removedEnd = i;
    const addedStart = i;
    while (i < shown && rows[i].kind === "+") i += 1;
    const addedEnd = i;
    const count = Math.min(removedEnd - removedStart, addedEnd - addedStart);
    for (let n = 0; n < count; n += 1) {
      pairWordDiff(rows[removedStart + n], rows[addedStart + n], budget);
    }
    i -= 1;
  }
  return budget;
}

function buildCodePreview({ toolName, args, result, success }) {
  if (!success) return null;
  if (!result || typeof result !== "object") return null;
  if (result.content !== undefined && !Array.isArray(result.content)) return null;
  if (isProjectionTruncated(args, result, safeDetails(result))) return null;
  if (toolName === "edit") {
    const details = safeDetails(result);
    const diff = details?.diff;
    if (typeof diff !== "string") return null;
    const parsed = parseEditDiff(diff);
    if (!parsed.ok) return null;
    applyWordDiffs(parsed.rows);
    return {
      kind: "edit",
      available: true,
      path: extractPathFromArgs(args),
      wrap: previewWrapsForPath(extractPathFromArgs(args)),
      rows: parsed.rows,
      totalRows: parsed.totalRows,
      hiddenCount: parsed.hiddenCount,
      unknownRemainder: false,
      rawDiff: diff,
    };
  }
  if (toolName === "write") {
    const content = args && typeof args === "object" ? args.content : undefined;
    const parsed = parseWriteContent(content);
    if (!parsed.ok) return null;
    return {
      kind: "write",
      available: true,
      path: extractPathFromArgs(args),
      wrap: previewWrapsForPath(extractPathFromArgs(args)),
      rows: parsed.rows,
      totalRows: parsed.totalRows,
      hiddenCount: parsed.hiddenCount,
      unknownRemainder: parsed.unknownRemainder,
      empty: content.length === 0,
      rawDiff: null,
    };
  }
  return null;
}
/**
 * Markdown and plain-text files wrap their preview lines; code files keep the
 * single-line ellipsis because wrapped code reads worse than a clipped one.
 * Keep the extension families aligned with file-language.js (not imported
 * here: that module would pull the CodeMirror stack into every chat).
 */
const WRAP_PREVIEW_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd", "txt", "text"]);

export function previewWrapsForPath(path) {
  const source = typeof path === "string" ? path : "";
  const dot = source.lastIndexOf(".");
  const ext = dot >= 0 ? source.slice(dot + 1).toLowerCase() : "";
  return WRAP_PREVIEW_EXTENSIONS.has(ext);
}

function stripBashTruncationFooters(text) {
  let value = text.replace(/\n+$/, "");
  let stripped = false;
  for (;;) {
    const match = /(?:^|\n\n)(\[[^\n]+\])$/.exec(value);
    if (!match) break;
    const footer = match[1];
    if (!BASH_TRUNCATION_FOOTERS.some((pattern) => pattern.test(footer))) break;
    value = value.slice(0, match.index).replace(/\n+$/, "");
    stripped = true;
  }
  return { text: value, stripped };
}

function extractBashStatus(text) {
  const pattern =
    /(?:^|\n\n)(Command exited with code \d+|Command aborted|Command timed out after \d+ seconds(?:\.[^\n]*)?|Command terminated without an exit code)$/;
  const match = pattern.exec(text);
  if (!match) return null;
  let reason = match[1];
  const timeoutPrefix = /^Command timed out after \d+ seconds/.exec(reason);
  if (timeoutPrefix) reason = timeoutPrefix[0];
  return { reason, body: text.slice(0, match.index).replace(/\n+$/, "") };
}

function tailDisplayLines(text, count) {
  return cleanTerminalOutput(text)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => formatDisplayLine(line))
    .slice(-count);
}

function buildBashSummary({ payload, isError, result, legacy }) {
  const bounded = legacy
    ? { text: typeof payload === "string" ? payload : "", partial: false }
    : boundedTextTail(payload);
  const cleaned = cleanTerminalOutput(bounded.text);
  const details = safeDetails(result);
  const detailsTruncated = details?.truncation?.truncated === true;
  if (isError) {
    const status = extractBashStatus(cleaned);
    const bodyRaw = status ? status.body : cleaned;
    const truncation = stripBashTruncationFooters(bodyRaw);
    const lastLine = tailDisplayLines(truncation.text, 1)[0] ?? null;
    return {
      kind: "bash",
      lines: lastLine ? [lastLine] : [],
      errorReason: status?.reason ?? null,
      hints: [
        ...(bounded.partial ? [{ type: "partial" }] : []),
        ...(detailsTruncated || truncation.stripped ? [{ type: "truncated" }] : []),
      ],
    };
  }
  const truncation = stripBashTruncationFooters(cleaned);
  return {
    kind: "bash",
    lines: tailDisplayLines(truncation.text, 3),
    errorReason: null,
    hints: [
      ...(bounded.partial ? [{ type: "partial" }] : []),
      ...(detailsTruncated || truncation.stripped ? [{ type: "truncated" }] : []),
    ],
  };
}

function isRecognizedNotice(inner) {
  if (typeof inner !== "string" || inner.length === 0 || inner.length > 1024) return false;
  if (NOTICE_PATTERNS.some((pattern) => pattern.test(inner))) return true;
  // Combined notices joined by ". "; each segment must be a known bounded sentence.
  const prefixes = [
    /^\d+ matches limit reached\. Use limit=\d+ for more, or refine pattern/,
    /^\d+ results limit reached(?:\. Use limit=\d+ for more, or refine pattern)?/,
    /^\d+(?:\.\d+)?(?:B|KB|MB) limit reached/,
    /^Some lines truncated to \d+ chars\. Use read tool to see full lines/,
    /^Continue with cursor="[A-Za-z0-9_-]{1,64}"/,
    /^\d+ more match(?:es)? available\. cursor="[A-Za-z0-9_-]{1,64}" to continue/,
    /^Invalid regex: [\s\S]{1,512}?, used literal match/,
    /^(?:Query "[^"\n]{1,256}" produced )?only weak scattered fuzzy matches\. Output capped at \d+\/\d+\./,
    /^More available\. cursor="[A-Za-z0-9_-]{1,64}" to continue/,
  ];
  let rest = inner;
  let consumedAny = false;
  while (rest.length > 0) {
    let matched = false;
    for (const pattern of prefixes) {
      const match = pattern.exec(rest);
      if (!match) continue;
      const end = match[0].length;
      if (end === rest.length) {
        return true;
      }
      if (rest.slice(end, end + 2) === ". ") {
        rest = rest.slice(end + 2);
        consumedAny = true;
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return consumedAny;
}

function extractSearchHints(rawText) {
  let body = rawText;
  const leading = [];
  const trailing = [];
  const leadingMatch = /^\[([^\n]+)\]\n/.exec(body);
  if (leadingMatch && SEARCH_LEADING_HINTS.some((pattern) => pattern.test(leadingMatch[1]))) {
    leading.push(leadingMatch[1]);
    body = body.slice(leadingMatch[0].length);
  }
  const lastBreak = body.lastIndexOf("\n\n");
  if (lastBreak !== -1) {
    const candidate = body.slice(lastBreak + 2);
    if (!candidate.includes("\n") && candidate.length > 0) {
      if (candidate.startsWith("[") && candidate.endsWith("]")) {
        const inner = candidate.slice(1, -1);
        if (isRecognizedNotice(inner)) {
          trailing.push(inner);
          body = body.slice(0, lastBreak).replace(/\n+$/, "");
        }
      } else if (isRecognizedNotice(candidate)) {
        trailing.push(candidate);
        body = body.slice(0, lastBreak).replace(/\n+$/, "");
      }
    }
  } else if (!body.includes("\n") && isRecognizedNotice(body)) {
    trailing.push(body);
    body = "";
  }
  return { body, leading, trailing };
}

function searchNeutralHints(details, rawHints) {
  const hints = [];
  const limitFooter = rawHints.some(
    (hint) =>
      PI_GREP_LIMIT_NOTICE.test(hint) ||
      PI_FIND_LIMIT_NOTICE.test(hint) ||
      /(?:^|\. )\d+ (?:matches|results) limit reached/.test(hint),
  );
  const truncatedFooter = rawHints.some(
    (hint) =>
      PI_TRUNCATION_NOTICES.some((pattern) => pattern.test(hint)) ||
      /(?:^|\. )\d+(?:\.\d+)?(?:B|KB|MB) limit reached/.test(hint) ||
      /(?:^|\. )Some lines truncated to \d+ chars\. Use read tool to see full lines/.test(hint),
  );
  const hasMore = details?.hasMore === true;
  if (hasMore) hints.push({ type: "more" });
  const limitField =
    isPositiveSafeInteger(details?.matchLimitReached) ||
    isPositiveSafeInteger(details?.resultLimitReached);
  if (limitField || limitFooter) hints.push({ type: "limit" });
  const detailsTruncated =
    details?.truncation?.truncated === true || details?.linesTruncated === true;
  if (detailsTruncated || truncatedFooter) hints.push({ type: "truncated" });
  const hasContinuation =
    hasMore ||
    rawHints.some((hint) => /cursor="/.test(hint) || /more match(?:es)? available/i.test(hint));
  if (isNonNegativeSafeInteger(details?.pageIndex) && hasContinuation) {
    hints.push({ type: "page", page: details.pageIndex + 1 });
  }
  return hints;
}

function buildSearchSummary({ payload, result, isError, legacy, final }) {
  const bounded = legacy
    ? { text: typeof payload === "string" ? payload : "", truncated: false }
    : boundedTextHeadTail(payload);
  const cleaned = cleanTerminalOutput(bounded.text);
  const details = safeDetails(result);
  if (isError) {
    const lastLine = tailDisplayLines(cleaned, 1)[0] ?? null;
    return {
      kind: "search",
      lines: lastLine ? [lastLine] : [],
      zero: null,
      count: null,
      rawHints: [],
      neutralHints: [
        ...(bounded.truncated ? [{ type: "partial" }] : []),
        ...(details?.truncation?.truncated === true || details?.linesTruncated === true
          ? [{ type: "truncated" }]
          : []),
      ],
    };
  }
  const extracted = extractSearchHints(cleaned);
  const rawHints = [...extracted.leading, ...extracted.trailing];
  const neutralHints = [
    ...searchNeutralHints(details, rawHints),
    ...(bounded.truncated ? [{ type: "partial" }] : []),
  ];
  const trimmedBody = extracted.body.trim();
  const zeroKind =
    trimmedBody === "No matches found"
      ? "grep"
      : trimmedBody === "No files found matching pattern"
        ? "find"
        : null;
  const bodyLines = zeroKind
    ? []
    : extracted.body
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => formatDisplayLine(line));
  const visibleLines = bodyLines.slice(0, 3);
  const count = !zeroKind && !bounded.truncated && final ? bodyLines.length : null;
  return {
    kind: "search",
    lines: visibleLines,
    zero: zeroKind,
    count: count && count > 0 ? count : null,
    rawHints,
    neutralHints,
  };
}

function buildGenericSummary({ payload, isError, legacy, result }) {
  const bounded = legacy
    ? { text: typeof payload === "string" ? payload : "", truncated: false }
    : boundedTextHeadTail(payload);
  const cleaned = cleanTerminalOutput(bounded.text);
  const details = safeDetails(result);
  if (isError) {
    const lastLine = tailDisplayLines(cleaned, 1)[0] ?? null;
    return {
      kind: "generic",
      lines: lastLine ? [lastLine] : [],
      hints: [
        ...(bounded.truncated ? [{ type: "partial" }] : []),
        ...(details?.truncation?.truncated === true ? [{ type: "truncated" }] : []),
      ],
    };
  }
  const lines = cleaned
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(0, 3)
    .map((line) => formatDisplayLine(line));
  return {
    kind: "generic",
    lines,
    hints: [
      ...(bounded.truncated ? [{ type: "partial" }] : []),
      ...(details?.truncation?.truncated === true ? [{ type: "truncated" }] : []),
    ],
  };
}

function validateImageBlock(block) {
  if (!block || typeof block !== "object") return { ok: false };
  const declared = typeof block.mimeType === "string" ? block.mimeType.toLowerCase() : "";
  if (!ALLOWED_IMAGE_MIMES.has(declared)) return { ok: false };
  let data = typeof block.data === "string" ? block.data : "";
  if (data.length === 0) return { ok: false };
  if (data.slice(0, 5).toLowerCase() === "data:") {
    const dataUrl = /^data:(image\/(?:png|jpeg|gif|webp));base64,([\s\S]*)$/.exec(data);
    if (!dataUrl) return { ok: false };
    if (dataUrl[1] !== declared) return { ok: false };
    data = dataUrl[2];
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data) || data.startsWith("//")) {
    return { ok: false };
  }
  if (data.length === 0) return { ok: false };
  if (data.length > PREVIEW_LIMITS.maxMediaBase64Bytes) return { ok: false, tooLarge: true };
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { ok: false };
  return { ok: true, mimeType: declared, data };
}

export function projectMedia(payload) {
  const blocks = contentArrayOf(payload);
  if (!blocks) return { images: [], placeholders: [], items: [] };
  const images = [];
  const placeholders = [];
  const items = [];
  let totalBytes = 0;
  let countOmitted = 0;
  let totalOmitted = 0;
  let imageIndex = 0;
  let countLimitPlaceholder = null;
  let totalLimitPlaceholder = null;
  for (const block of blocks) {
    if (block?.type !== "image") continue;
    imageIndex += 1;
    const valid = validateImageBlock(block);
    if (!valid.ok) {
      const placeholder = valid.tooLarge
        ? { reason: "tooLarge", index: imageIndex }
        : { reason: "invalid", index: imageIndex };
      placeholders.push(placeholder);
      items.push({ kind: "placeholder", placeholder });
      continue;
    }
    if (images.length >= PREVIEW_LIMITS.maxMediaImages) {
      countOmitted += 1;
      if (!countLimitPlaceholder) {
        countLimitPlaceholder = { reason: "countLimit", count: 0 };
        items.push({ kind: "placeholder", placeholder: countLimitPlaceholder });
      }
      countLimitPlaceholder.count += 1;
      continue;
    }
    if (totalBytes + valid.data.length > PREVIEW_LIMITS.maxMediaTotalBase64Bytes) {
      totalOmitted += 1;
      if (!totalLimitPlaceholder) {
        totalLimitPlaceholder = { reason: "totalLimit", count: 0 };
        items.push({ kind: "placeholder", placeholder: totalLimitPlaceholder });
      }
      totalLimitPlaceholder.count += 1;
      continue;
    }
    totalBytes += valid.data.length;
    const image = { mimeType: valid.mimeType, data: valid.data, index: imageIndex };
    images.push(image);
    items.push({ kind: "image", image });
  }
  if (countOmitted > 0) placeholders.push(countLimitPlaceholder);
  if (totalOmitted > 0) placeholders.push(totalLimitPlaceholder);
  return { images, placeholders, items };
}

export function projectToolView({
  toolName = "",
  args = null,
  result = undefined,
  partialResult = undefined,
  legacyOutput = undefined,
  isError = false,
  final = true,
  success = undefined,
} = {}) {
  const hasResult = result !== undefined;
  const hasPartial = partialResult !== undefined;
  const payload = hasResult ? result : hasPartial ? partialResult : legacyOutput;
  const legacy = !hasResult && !hasPartial && typeof legacyOutput === "string";
  const structured =
    payload !== null && typeof payload === "object" && Array.isArray(payload.content);
  const effectiveResult =
    result && typeof result === "object"
      ? result
      : partialResult && typeof partialResult === "object"
        ? partialResult
        : null;
  const finalSuccess =
    success !== undefined
      ? success === true
      : final &&
        isError === false &&
        result !== undefined &&
        result !== null &&
        typeof result !== "string";
  const media = structured ? projectMedia(payload) : { images: [], placeholders: [] };
  const name = typeof toolName === "string" ? toolName : "";
  if (legacy || (!structured && typeof payload === "string")) {
    return {
      ...buildGenericSummary({
        payload,
        isError,
        legacy: true,
        final,
        result: effectiveResult,
      }),
      media,
      codePreview: null,
    };
  }
  if (name === "bash" && !legacy) {
    return {
      ...buildBashSummary({
        payload,
        isError,
        result: effectiveResult,
        legacy: false,
        final,
      }),
      media,
      codePreview: null,
    };
  }
  if (SEARCH_KINDS.has(name) && !legacy) {
    return {
      ...buildSearchSummary({
        payload,
        toolName: name,
        result: effectiveResult,
        isError,
        legacy: false,
        final,
      }),
      media,
      codePreview: null,
    };
  }
  if ((name === "edit" || name === "write") && !legacy) {
    const codePreview = isError
      ? null
      : buildCodePreview({ toolName: name, args, result, success: finalSuccess });
    if (codePreview) {
      return { kind: name, lines: [], media, codePreview };
    }
    const fallback = buildGenericSummary({
      payload,
      isError,
      legacy: false,
      final,
      result: effectiveResult,
    });
    return { ...fallback, kind: name, media, codePreview: null };
  }
  return {
    ...buildGenericSummary({
      payload,
      isError,
      legacy: false,
      final,
      result: effectiveResult,
    }),
    media,
    codePreview: null,
  };
}

/** Formatting helpers reused by the card renderer and tests. */
export function formatArgsJson(args) {
  try {
    if (!args || typeof args !== "object" || Object.keys(args).length === 0) return "";
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args ?? "");
  }
}
