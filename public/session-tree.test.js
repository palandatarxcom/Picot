// ABOUTME: Unit tests for the session-tree projection model (Info panel).
import { describe, expect, test } from "vitest";
import { branchLeafIds, buildSessionTree, messageText } from "./session-tree.js";

/** Shorthand builders for compact fixtures. */
function u(id, parentId, content, extra = {}) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: `2026-08-21T10:00:0${id.length}.000Z`,
    message: { role: "user", content, ...extra },
  };
}
function a(id, parentId, content, stopReason) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: `2026-08-21T10:00:0${id.length}.000Z`,
    message: { role: "assistant", content: [{ type: "text", text: content }], stopReason },
  };
}
const ids = (rows) =>
  rows
    .filter((r) => r.kind === "node")
    .map((r) => `${r.entryId}${r.isActive ? "*" : ""}${r.isCurrentLeaf ? "!" : ""}`);
const branchIds = (rows) => rows.filter((r) => r.kind === "branch").map((r) => r.entryId);

describe("buildSessionTree", () => {
  test("linear session renders one flat active path without branch indentation", () => {
    const { rows, activePathIds } = buildSessionTree({
      entries: [u("u1", null, "First"), a("a1", "u1", "Answer one"), u("u2", "a1", "Second")],
      leafId: "u2",
    });
    expect(ids(rows)).toEqual(["u1*", "a1*", "u2*!"]);
    expect(rows.map((r) => r.depth)).toEqual([0, 0, 0]);
    expect(activePathIds.has("a1")).toBe(true);
    expect(branchIds(rows)).toEqual([]);
  });

  test("sibling branch collapses into an inactive summary with turn count", () => {
    const entries = [
      u("u1", null, "JWT or cookie?"),
      a("a1", "u1", "Recommendation"),
      u("jwt", "a1", "Implement JWT"),
      a("jwtA", "jwt", "JWT done"),
      u("cookie", "a1", "Implement cookie"),
      a("cookieA", "cookie", "Cookie done"),
      u("csrf", "cookieA", "Add CSRF"),
      a("csrfA", "csrf", "CSRF done"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "jwtA" });
    expect(ids(rows)).toEqual(["u1*", "a1*", "jwt*", "jwtA*!"]);
    expect(branchIds(rows)).toEqual(["cookie"]);
    const branch = rows.find((r) => r.kind === "branch");
    expect(branch.turnCount).toBe(2); // "Implement cookie" + "Add CSRF"
    expect(branch.rows.map((r) => r.isActive)).toEqual([false, false, false, false]);
    expect(branch.rows.map((r) => r.entryId)).toEqual(["cookie", "cookieA", "csrf", "csrfA"]);
  });

  test("hidden entries are bridged, not rendered", () => {
    const entries = [
      u("u1", null, "Question"),
      {
        type: "message",
        id: "tr1",
        parentId: "u1",
        message: { role: "toolResult", toolCallId: "c1", content: [] },
      },
      { type: "model_change", id: "mc1", parentId: "tr1" },
      a("a1", "mc1", "Answer"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(ids(rows)).toEqual(["u1*", "a1*!"]); // a1 stays depth 1 despite hidden chain
    expect(rows[1].depth).toBe(0);
  });

  test("pure-tool assistant hides; error and aborted assistants render as status nodes", () => {
    const entries = [
      u("u1", null, "Run tests"),
      a("tools", "u1", "", "stop"), // tool-only, no text → hidden
      a("boom", "tools", "", "error"),
      a("cut", "boom", "", "aborted"),
      a("ok", "cut", "Recovered"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "ok" });
    const nodes = rows.filter((r) => r.kind === "node");
    expect(nodes.map((r) => r.entryId)).toEqual(["u1", "boom", "cut", "ok"]);
    const boom = nodes.find((r) => r.entryId === "boom");
    expect(boom.statusOnly).toBe(true);
    expect(boom.stopReason).toBe("error");
    expect(boom.previewText).toBe("");
  });

  test("hides intermediate assistant process messages while keeping final answer", () => {
    const entries = [
      u("u1", null, "Run the migration"),
      a("process", "u1", "I will inspect the schema first."),
      {
        type: "message",
        id: "tool",
        parentId: "process",
        message: { role: "toolResult", content: [] },
      },
      a("answer", "tool", "Migration completed."),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "answer" });
    expect(ids(rows)).toEqual(["u1*", "answer*!"]);
  });

  test("fork user child between intermediate and final text assistants hides the intermediate", () => {
    // Regression: a visible user child used to `break` the sibling scan, so
    // child order decided whether aMid leaked into the tree as a final
    // assistant. Both orders must render u1*, aFinal* with the fork branch
    // collapsed and no aMid row.
    for (const entries of [
      [
        u("u1", null, "Q"),
        a("aMid", "u1", "Mid"),
        a("aFinal", "aMid", "Final"),
        u("uFork", "aMid", "Fork"),
      ],
      [
        u("u1", null, "Q"),
        a("aMid", "u1", "Mid"),
        u("uFork", "aMid", "Fork"),
        a("aFinal", "aMid", "Final"),
      ],
    ]) {
      const { rows } = buildSessionTree({ entries, leafId: "aFinal" });
      expect(ids(rows)).toEqual(["u1*", "aFinal*!"]);
      expect(branchIds(rows)).toEqual(["uFork"]);
      expect(rows.some((r) => r.entryId === "aMid")).toBe(false);
    }
  });

  test("image-only user message stays visible with hasImages", () => {
    const entries = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        message: { role: "user", content: [{ type: "image", source: {} }] },
      },
      a("a1", "u1", "Seen"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(rows[0].hasImages).toBe(true);
    expect(rows[0].previewText).toBe("");
  });

  test("preview uses first non-empty line and caps length", () => {
    const long = "x".repeat(300);
    const entries = [
      u("u1", null, `\n\n  hello world  \nsecond line ${long}`),
      a("a1", "u1", "answer"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(rows[0].previewText).toBe("hello world");
    const capped = buildSessionTree({
      entries: [u("u1", null, long), a("a1", "u1", "x")],
      leafId: "a1",
    });
    expect(capped.rows[0].previewText.length).toBe(200);
  });

  test("orphaned entries render as top-level branches", () => {
    const entries = [
      u("u1", null, "Root"),
      a("a1", "u1", "Answer"),
      u("ghost", "missing", "Orphan"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(ids(rows)).toEqual(["u1*", "a1*!"]);
    expect(branchIds(rows)).toEqual(["ghost"]);
  });

  test("null or unknown leafId leaves everything inactive but resumable", () => {
    const entries = [u("u1", null, "One"), a("a1", "u1", "Two")];
    for (const leafId of [null, undefined, "nope"]) {
      const { rows } = buildSessionTree({ entries, leafId });
      expect(rows.every((r) => !r.isActive)).toBe(true);
      expect(rows[0].kind).toBe("branch");
    }
  });

  test("inactive branch renders a flat linear spine — one nesting level per branch container", () => {
    // Regression (real session 2026-08-23…206d): every node inside an
    // expanded inactive branch used to step one indent deeper along the
    // spine. The branch group is the only nesting level.
    const entries = [
      u("u1", null, "Q"),
      a("a1", "u1", "A"),
      u("main", "a1", "Main path"),
      u("b1", "a1", "Branch turn 1"),
      a("b1a", "b1", "Branch answer 1"),
      u("b2", "b1a", "Branch turn 2"),
      a("b2a", "b2", "Branch answer 2"),
      u("b3", "b2a", "Branch turn 3"),
      a("b3a", "b3", "Branch answer 3"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "main" });
    const branch = rows.find((r) => r.kind === "branch");
    expect(branch.depth).toBe(0);
    expect(branch.rows.map((r) => r.depth)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test("branch forking deep in the active path still anchors at depth 0", () => {
    // The fork position along the flat active path must not shift the
    // branch's indent; only nesting inside branch groups adds depth.
    const entries = [
      u("u1", null, "q1"),
      a("a1", "u1", "a1"),
      u("u2", "a1", "q2"),
      a("a2", "u2", "a2"),
      u("u3", "a2", "q3"),
      a("a3", "u3", "a3"),
      u("u4", "a3", "q4"),
      a("a4", "u4", "a4"),
      u("b1", "a4", "deep fork"),
      a("b1a", "b1", "br"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a4" });
    const branch = rows.find((r) => r.kind === "branch");
    expect(branch.entryId).toBe("b1");
    expect(branch.depth).toBe(0);
    expect(branch.rows.map((r) => r.depth)).toEqual([1, 1]);
  });

  test("nested fork inside a branch adds exactly one more nesting level", () => {
    const entries = [
      u("u1", null, "Q"),
      a("a1", "u1", "A"),
      u("main", "a1", "Main path"),
      u("b1", "a1", "br1"),
      a("b1a", "b1", "br1a"),
      u("b2", "b1a", "br2"),
      a("b2a", "b2", "br2a"),
      u("n1", "b1a", "nested fork head"),
      u("n2", "n1", "nested sub"),
      a("n2a", "n2", "nested leaf"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "main" });
    const branch = rows.find((r) => r.kind === "branch");
    expect(branch.depth).toBe(0);
    expect(branch.rows.map((r) => `${r.kind}:${r.entryId}`)).toEqual([
      "node:b1",
      "node:b1a",
      "branch:b2",
      "branch:n1",
    ]);
    for (const nested of branch.rows.filter((r) => r.kind === "branch")) {
      expect(nested.depth).toBe(1);
      expect(nested.rows.every((r) => r.depth === 2)).toBe(true);
    }
  });

  test("nested branch inside an inactive subtree stays its own collapsed summary", () => {
    const entries = [
      u("u1", null, "Q"),
      a("a1", "u1", "A"),
      u("main", "a1", "Main path"),
      u("alt", "a1", "Alt path"),
      u("altSub", "alt", "Alt sub-branch"),
      a("altSubA", "altSub", "Sub answer"),
      a("altA", "alt", "Alt answer"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "main" });
    expect(branchIds(rows)).toEqual(["alt"]);
    const alt = rows.find((r) => r.kind === "branch");
    // alt subtree: head "alt", then nested branch (altSub…) then leaf "altA"
    expect(alt.rows.map((r) => `${r.kind}:${r.entryId}`)).toEqual([
      "node:alt",
      "branch:altSub",
      "node:altA",
    ]);
    expect(alt.turnCount).toBe(2);
  });

  test("cycle in parentId chain does not hang", () => {
    const entries = [u("u1", "u2", "Loop A"), u("u2", "u1", "Loop B")];
    // Both entries have in-index parents, so neither is a root: nothing is
    // renderable. The assertion's value is termination without throwing.
    const { rows } = buildSessionTree({ entries, leafId: "u1" });
    expect(rows).toEqual([]);
  });

  test("empty or malformed input yields an empty model", () => {
    expect(buildSessionTree().rows).toEqual([]);
    expect(buildSessionTree({ entries: [], leafId: null }).rows).toEqual([]);
    expect(buildSessionTree({ entries: [null, { type: "message" }], leafId: null }).rows).toEqual(
      [],
    );
  });

  test("toolResult / thinking / bookkeeping entries never render", () => {
    const entries = [
      u("u1", null, "Q"),
      { type: "compaction", id: "c1", parentId: "u1" },
      { type: "branch_summary", id: "bs1", parentId: "c1" },
      { type: "custom", id: "x1", parentId: "bs1" },
      a("a1", "x1", "A"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(ids(rows)).toEqual(["u1*", "a1*!"]);
  });
});

describe("branchLeafIds", () => {
  test("collects only full-tree leaves inside the branch", () => {
    const entries = [
      u("u1", null, "Q"),
      a("a1", "u1", "A"),
      u("main", "a1", "Main"),
      u("alt", "a1", "Alt"),
      u("altSub", "alt", "Nested"),
      a("altSubA", "altSub", "Nested A"),
      a("altA", "alt", "Alt A"),
    ];
    const { rows } = buildSessionTree({ entries, leafId: "main" });
    const alt = rows.find((r) => r.kind === "branch");
    expect(branchLeafIds(alt)).toEqual(["altSubA", "altA"]);
  });

  test("returns [] for node rows and malformed input", () => {
    expect(branchLeafIds({ kind: "node" })).toEqual([]);
    expect(branchLeafIds(null)).toEqual([]);
  });
});

describe("messageText", () => {
  test("handles string, block array, and invalid shapes", () => {
    expect(messageText("plain")).toBe("plain");
    expect(
      messageText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]),
    ).toBe("ab");
    expect(messageText(null)).toBe("");
    expect(messageText(42)).toBe("");
  });
});

// ── F4: deep trees must project iteratively (no call-stack exhaustion) and
// malformed cycles must terminate. Sizes stay far below any byte budget.
describe("buildSessionTree deep and malformed trees (F4)", () => {
  test("40k-node active chain projects without exhausting the stack", () => {
    const entries = [];
    const N = 40000;
    for (let i = 0; i < N; i++) {
      const id = `e${i}`;
      const parentId = i === 0 ? null : `e${i - 1}`;
      entries.push(i % 2 === 0 ? u(id, parentId, `q${i}`) : a(id, parentId, `ans${i}`));
    }
    const { rows } = buildSessionTree({ entries, leafId: `e${N - 1}` });
    expect(rows.length).toBe(N);
    expect(rows.at(-1).entryId).toBe(`e${N - 1}`);
    expect(rows.at(-1).isCurrentLeaf).toBe(true);
  });

  test("a long hidden ancestor chain bridges to the next visible node", () => {
    const entries = [u("u1", null, "start")];
    let parent = "u1";
    for (let i = 0; i < 20000; i++) {
      const id = `h${i}`;
      entries.push({
        type: "message",
        id,
        parentId: parent,
        message: { role: "toolResult", content: [] },
      });
      parent = id;
    }
    entries.push(a("a1", parent, "after hidden"));
    const { rows } = buildSessionTree({ entries, leafId: "a1" });
    expect(ids(rows)).toEqual(["u1*", "a1*!"]);
  });

  test("deeply nested inactive forks project without recursion limits", () => {
    // Active head u0; inactive chain c0->c1->... where every ci also forks
    // a side leaf si, forcing one nested branch row per level.
    const entries = [u("u0", null, "root"), a("top", "u0", "active answer")];
    const N = 8000;
    entries.push(u("c0", "u0", "branch head"));
    for (let i = 0; i < N; i++) {
      entries.push(a(`s${i}`, `c${i}`, `side ${i}`));
      if (i + 1 < N) entries.push(u(`c${i + 1}`, `c${i}`, `next ${i + 1}`));
    }
    const { rows } = buildSessionTree({ entries, leafId: "top" });
    const branch = rows.find((r) => r.kind === "branch");
    expect(branch).toBeTruthy();
    let depth = 0;
    let node = branch;
    while (node?.kind === "branch") {
      depth += 1;
      node = node.rows.find((r) => r.kind === "branch");
    }
    expect(depth).toBeGreaterThan(N - 2);
    expect(branchLeafIds(branch)).toContain(`s${N - 1}`);
  });

  test("a parent cycle terminates instead of looping or overflowing", () => {
    const entries = [u("x", "y", "cycle x"), u("y", "x", "cycle y"), a("z", "x", "leaf")];
    const { rows } = buildSessionTree({ entries, leafId: "z" });
    expect(Array.isArray(rows)).toBe(true);
  });
});
