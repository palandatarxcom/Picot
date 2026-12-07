// ABOUTME: Live thinking blocks of one assistant message — one block per
// ABOUTME: content block, so a turn's separate reasoning segments stay
// ABOUTME: separate rail rows instead of merging into the first block.

/**
 * Track the thinking blocks of the OPEN assistant message.
 *
 * Pi's wire protocol streams `thinking_delta` per content block
 * (`contentIndex`), and one assistant message can carry several thinking
 * blocks — an interleaved-thinking model emits thinking → tool_use → thinking
 * inside a single message. The rail must render one row per thinking block, in
 * arrival order, the way the history renderer does.
 *
 * Two sources describe the same text and are reconciled by length: the
 * streamed deltas (incremental) and the cumulative assistant message
 * (authoritative, present on some transports). Whichever carries more text
 * wins, so a stale snapshot never truncates a longer delta stream.
 *
 * Content indices restart at zero for every assistant message, so the block
 * key is minted here and never reused: the rail keeps every segment's block.
 */
export function createThinkingBlockTracker() {
  // content index -> block
  const blocks = new Map();
  let seq = 0;

  const blockAt = (index) => {
    let block = blocks.get(index);
    if (!block) {
      block = { key: `thinking-${++seq}`, deltaText: "", messageText: "" };
      blocks.set(index, block);
    }
    return block;
  };

  const textOf = (block) =>
    block.messageText.length >= block.deltaText.length ? block.messageText : block.deltaText;

  return {
    /** A new assistant message: content indices restart at zero. */
    reset() {
      blocks.clear();
    },

    /**
     * Fold one thinking event into the open message's blocks. `delta` is the
     * streamed text for `contentIndex`; `message` is the optional cumulative
     * assistant message (authoritative). Returns the touched blocks.
     */
    apply({ delta, contentIndex, message } = {}) {
      const touched = new Set();
      if (typeof delta === "string") {
        const index = Number.isInteger(contentIndex) && contentIndex >= 0 ? contentIndex : 0;
        const block = blockAt(index);
        block.deltaText += delta;
        touched.add(block);
      }
      const content = Array.isArray(message?.content) ? message.content : [];
      content.forEach((entry, index) => {
        if (entry?.type !== "thinking") return;
        const block = blockAt(index);
        if (
          typeof entry.thinking === "string" &&
          entry.thinking.length > block.messageText.length
        ) {
          block.messageText = entry.thinking;
        }
        touched.add(block);
      });
      return [...touched].map((block) => ({ key: block.key, text: textOf(block) }));
    },

    /** The open message's thinking text, blocks joined the way history joins them. */
    text() {
      return [...blocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, block]) => textOf(block))
        .join("\n");
    },
  };
}
