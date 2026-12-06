// ABOUTME: Live thinking-block tracker — one block per content block, so a
// ABOUTME: turn's separate reasoning segments stay separate rail rows.
import { describe, expect, it } from "vitest";
import { createThinkingBlockTracker } from "./thinking-blocks.js";

describe("createThinkingBlockTracker", () => {
  it("keeps one block per content index and appends deltas to it", () => {
    const tracker = createThinkingBlockTracker();

    tracker.apply({ delta: "first ", contentIndex: 0 });
    tracker.apply({ delta: "thought", contentIndex: 0 });
    tracker.apply({ delta: "second thought", contentIndex: 2 });

    const rows = tracker.apply({ delta: "!", contentIndex: 0 });
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe("first thought!");
    expect(tracker.text()).toBe("first thought!\nsecond thought");
  });

  it("mints a new key for the next assistant message", () => {
    const tracker = createThinkingBlockTracker();

    const first = tracker.apply({ delta: "one", contentIndex: 0 });
    tracker.reset();
    const second = tracker.apply({ delta: "two", contentIndex: 0 });

    expect(second[0].key).not.toBe(first[0].key);
    expect(tracker.text()).toBe("two");
  });

  it("takes the authoritative text of a cumulative assistant message", () => {
    const tracker = createThinkingBlockTracker();

    tracker.apply({ delta: "partial", contentIndex: 0 });
    const rows = tracker.apply({
      message: { content: [{ type: "thinking", thinking: "the whole thought" }] },
    });

    expect(rows[0].text).toBe("the whole thought");
  });

  it("keeps a longer delta stream when the message snapshot lags behind", () => {
    const tracker = createThinkingBlockTracker();

    tracker.apply({ delta: "a longer streamed thought", contentIndex: 0 });
    tracker.apply({ message: { content: [{ type: "thinking", thinking: "short" }] } });

    expect(tracker.text()).toBe("a longer streamed thought");
  });
});
