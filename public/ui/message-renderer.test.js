import { beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n, setLocale } from "../i18n.js";
import {
  formatDurationLabel,
  formatMessageTime,
  MessageRenderer,
  shouldCollapseUserMessage,
} from "./message-renderer.js";

const enMessages = {
  messages: {
    copyMessage: "Copy message",
    thinking: "Thinking in progress",
    thinkingSummary: "Reasoning summary",
    thinkingStep: "Step {n}",
    attachedImage: "Attached image",
    copy: "Copy",
    copied: "Copied!",
    responseTime: "Response time",
    expand: "Expand",
    collapse: "Collapse",
  },
  app: {
    welcome: "Welcome to Picot",
    welcomeHint: "Type a message...",
    currentWorkspace: "Current workspace:",
  },
  shortcuts: { focusInput: "Focus input", abort: "Abort" },
};
const zhMessages = {
  messages: {
    copyMessage: "复制消息",
    thinking: "思考中",
    thinkingSummary: "推理总结",
    thinkingStep: "步骤 {n}",
    attachedImage: "附件图片",
    copy: "复制",
    copied: "已复制！",
    responseTime: "响应时长",
    expand: "展开",
    collapse: "收起",
  },
  app: {
    welcome: "欢迎使用 Picot",
    welcomeHint: "输入消息...",
    currentWorkspace: "当前工作区：",
  },
  shortcuts: { focusInput: "聚焦输入", abort: "终止" },
};

beforeEach(async () => {
  vi.unstubAllGlobals();
  document.cookie.split(";").forEach((c) => {
    const name = c.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/locales/en.json")) {
        return { ok: true, status: 200, json: async () => enMessages };
      }
      if (u.includes("/locales/zh.json")) {
        return { ok: true, status: 200, json: async () => zhMessages };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }),
  );
  await initI18n();
});

describe("MessageRenderer streaming markdown preview", () => {
  let container;
  let renderer;

  beforeEach(() => {
    container = document.createElement("div");
    renderer = new MessageRenderer(container);
  });

  it("renders markdown live during streaming updates", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "hello **bold te");

    const content = el.querySelector(".message-content");
    expect(content.innerHTML).toContain("<strong>bold te</strong>");
  });

  it("finalizes from the raw text, not the rendered DOM", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "a **bold** word and `code`");
    renderer.finalizeStreamingMessage(el);

    const content = el.querySelector(".message-content");
    expect(content.innerHTML).toContain("<strong>bold</strong>");
    expect(content.innerHTML).toContain("<code>code</code>");
  });

  it("renders assembled delta-only assistant content", () => {
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "hello **bold**" }],
    };
    const el = renderer.renderAssistantMessage({ content: "" }, true);

    renderer.updateStreamingMessage(
      el,
      message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );

    expect(el.querySelector(".message-content").innerHTML).toContain("<strong>bold</strong>");
  });

  it("does not add a copy footer to empty finalized streaming messages", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);

    renderer.finalizeStreamingMessage(el);

    expect(el.querySelector(".message-footer")).toBeNull();
    expect(el.querySelector(".message-copy-btn")).toBeNull();
  });

  it("keeps a partial code block previewing as a code block", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "```js\nconst a = 1;");

    const content = el.querySelector(".message-content");
    expect(content.querySelector(".code-block-wrapper")).not.toBeNull();
    expect(content.textContent).toContain("const a = 1;");
  });

  it("preserves the thinking block while streaming text", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingThinking(el, "pondering...");
    renderer.updateStreamingMessage(el, "some *italic");

    expect(el.querySelector(".streaming-thinking")).not.toBeNull();
    expect(el.querySelector(".streaming-text").innerHTML).toContain("<em>italic</em>");
  });

  it("does not render raw HTML from streamed text", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "`<script>alert(1)</script>`");

    const content = el.querySelector(".message-content");
    expect(content.querySelector("script")).toBeNull();
  });

  it("copies assistant text without thinking label or content", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const el = renderer.renderAssistantMessage(
      {
        content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "Visible answer" },
        ],
      },
      false,
      true,
    );

    el.querySelector(".message-copy-btn").click();

    expect(writeText).toHaveBeenCalledWith("Visible answer");
  });

  it("removes unsafe HTML attributes and URL schemes from user markdown", () => {
    const el = renderer.renderUserMessage({
      content:
        '<img src="javascript:alert(1)" onerror="alert(2)"><a href="javascript:alert(3)">link</a>',
    });

    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("img").getAttribute("src")).toBeNull();
    expect(el.querySelector("img").getAttribute("onerror")).toBeNull();
    expect(el.querySelector("a").getAttribute("href")).toBeNull();
  });

  it("does not collapse short user messages", () => {
    expect(shouldCollapseUserMessage("short message")).toBe(false);
    const el = renderer.renderUserMessage({ content: "short message" }, true);

    expect(el.querySelector(".message-user-collapse-toggle")).toBeNull();
    expect(
      el.querySelector(".message-content").classList.contains("user-message-collapsible"),
    ).toBe(false);
  });

  it("collapses long user messages in live and history rendering", () => {
    const content = "a".repeat(400);

    expect(shouldCollapseUserMessage(content)).toBe(true);
    const live = renderer.renderUserMessage({ content });
    const history = renderer.renderUserMessage({ content }, true);

    for (const el of [live, history]) {
      const messageContent = el.querySelector(".message-content");
      const toggle = el.querySelector(".message-user-collapse-toggle");
      expect(messageContent.classList.contains("user-message-collapsible")).toBe(true);
      expect(messageContent.classList.contains("expanded")).toBe(false);
      expect(toggle.textContent).toBe("Expand");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(messageContent.textContent).toContain(content);
      // The toggle lives in the toolbar row, before the timestamp.
      const actions = el.querySelector(".message-actions");
      expect(toggle.closest(".message-actions")).toBe(actions);
      expect(actions.children[0]).toBe(toggle);
    }
  });

  it("collapses messages with eight or more line breaks regardless of character count", () => {
    const content = Array.from({ length: 9 }, (_, index) => `line ${index}`).join("\n");

    expect(shouldCollapseUserMessage(content)).toBe(true);
    const el = renderer.renderUserMessage({ content });

    expect(el.querySelector(".message-user-collapse-toggle")).not.toBeNull();
  });

  it("expands and collapses a long user message accessibly", () => {
    const el = renderer.renderUserMessage({ content: "a".repeat(400) });
    const content = el.querySelector(".message-content");
    const toggle = el.querySelector(".message-user-collapse-toggle");

    toggle.click();
    expect(content.classList.contains("expanded")).toBe(true);
    expect(toggle.textContent).toBe("Collapse");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    toggle.click();
    expect(content.classList.contains("expanded")).toBe(false);
    expect(toggle.textContent).toBe("Expand");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not collapse a short file reference message", () => {
    const el = renderer.renderUserMessage({ content: "@.pi/tmp/paste-20260821-143210.txt" }, true);

    expect(el.querySelector(".message-user-collapse-toggle")).toBeNull();
  });

  it("highlights keyword matches across rendered messages", () => {
    renderer.renderUserMessage({ content: "Alpha beta gamma" }, true);
    renderer.renderAssistantMessage({ content: "Beta appears twice: beta." }, false, true);

    const count = renderer.highlightSearchQuery("beta");
    const marks = container.querySelectorAll("mark");

    expect(count).toBe(3);
    expect(marks).toHaveLength(3);
    expect(marks[0].textContent.toLowerCase()).toBe("beta");
  });

  it("scrolls the first highlighted match into view", () => {
    renderer.renderAssistantMessage({ content: "jump to keyword" }, false, true);

    let scrolled = false;
    Element.prototype.scrollIntoView = () => {
      scrolled = true;
    };

    const count = renderer.highlightSearchQuery("keyword");

    expect(count).toBe(1);
    expect(scrolled).toBe(true);
  });
});

describe("MessageRenderer locale change", () => {
  let container;
  let renderer;

  beforeEach(() => {
    container = document.createElement("div");
    renderer = new MessageRenderer(container);
  });

  it("updates copy button aria-label and title on locale change without re-rendering content", async () => {
    const el = renderer.renderAssistantMessage({ content: "hello **world**" }, false);
    const copyBtn = el.querySelector(".message-copy-btn");
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy message");

    const contentHtmlBefore = el.querySelector(".message-content").innerHTML;

    await setLocale("zh");

    expect(copyBtn.getAttribute("aria-label")).toBe("复制消息");
    expect(copyBtn.title).toBe("复制消息");
    // Content must not be re-rendered on locale change.
    expect(el.querySelector(".message-content").innerHTML).toBe(contentHtmlBefore);
  });

  it("toggles thinking content within its own message element", () => {
    const el = renderer.renderAssistantMessage({
      content: [{ type: "thinking", thinking: "pondering" }],
    });
    const toggle = el.querySelector("[data-thinking-toggle]");
    const content = el.querySelector(".thinking-content");
    expect(toggle.getAttribute("id")).toBeNull();
    toggle.click();
    expect(content.classList.contains("expanded")).toBe(true);
    toggle.click();
    expect(content.classList.contains("expanded")).toBe(false);
  });

  it("updates thinking label text on locale change", async () => {
    const el = renderer.renderAssistantMessage(
      {
        content: [
          { type: "text", text: "answer" },
          { type: "thinking", thinking: "pondering" },
        ],
      },
      false,
    );
    const labelEl = el.querySelector(".thinking-label-text");
    // A legacy in-content block is a finished segment: summary, not thinking.
    expect(labelEl.textContent).toBe("Reasoning summary");

    await setLocale("zh");

    expect(labelEl.textContent).toBe("推理总结");
  });

  describe("rail thinking labels", () => {
    let railContainer;
    let railRenderer;

    beforeEach(() => {
      railContainer = document.createElement("div");
      railRenderer = new MessageRenderer(railContainer);
    });

    it("labels a still-streaming rail row as thinking", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "pondering", "0");
      expect(railContainer.querySelector(".thinking-label-text").textContent).toBe(
        "Thinking in progress",
      );
    });

    it("switches to the summary label when the segment collapses", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "pondering", "0");
      railRenderer.collapseRailThinking(railContainer);
      const label = railContainer.querySelector(".thinking-label-text");
      expect(label.textContent).toBe("Reasoning summary");

      // Re-opening by hand is reading a finished segment: the label stays.
      railContainer.querySelector(".thinking-toggle").click();
      expect(label.textContent).toBe("Reasoning summary");
    });

    it("labels a history rail row as a summary", () => {
      railRenderer.renderHistoryThinkingInto(railContainer, "pondering", "0");
      const label = railContainer.querySelector(".thinking-label-text");
      expect(label.textContent).toBe("Reasoning summary");
    });

    it("keeps each row's label across a locale change", async () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "pondering", "0");
      railRenderer.renderHistoryThinkingInto(railContainer, "earlier", "1");

      await setLocale("zh");

      const labels = [...railContainer.querySelectorAll(".thinking-label-text")].map(
        (el) => el.textContent,
      );
      expect(labels).toEqual(["思考中", "推理总结"]);
    });
  });
  describe("thinking step count in the summary title", () => {
    let railContainer;
    let railRenderer;

    beforeEach(() => {
      railContainer = document.createElement("div");
      railRenderer = new MessageRenderer(railContainer, { showThinkingStepCount: true });
    });

    const label = () => railContainer.querySelector(".thinking-label-text");

    it("keeps the plain thinking label while streaming, then counts paragraphs once collapsed", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "one\n\ntwo\n\nthree", "0");
      expect(label().textContent).toBe("Thinking in progress");

      railRenderer.collapseRailThinking(railContainer);
      expect(label().textContent).toBe("Reasoning summary (3)");
    });

    it("counts the final paragraphs after the live trace grows", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "one", "0");
      railRenderer.renderStreamingThinkingInto(railContainer, "one\n\ntwo grows", "0");
      railRenderer.collapseRailThinking(railContainer);
      expect(label().textContent).toBe("Reasoning summary (2)");
    });

    it("shows (1) for a single-paragraph trace and drops empty paragraphs", () => {
      railRenderer.renderHistoryThinkingInto(railContainer, "\n\n  solo  \n\n", "0");
      expect(label().textContent).toBe("Reasoning summary (1)");
    });

    it("labels a history row with its count immediately", () => {
      railRenderer.renderHistoryThinkingInto(railContainer, "one\n\ntwo", "0");
      expect(label().textContent).toBe("Reasoning summary (2)");
    });

    it("refreshes the count when a history row re-renders with more paragraphs", () => {
      railRenderer.renderHistoryThinkingInto(railContainer, "one", "0");
      expect(label().textContent).toBe("Reasoning summary (1)");

      railRenderer.renderHistoryThinkingInto(railContainer, "one\n\ntwo", "0");
      expect(label().textContent).toBe("Reasoning summary (2)");
    });

    it("does not change the count when the finished card is folded or unfolded", () => {
      railRenderer.renderHistoryThinkingInto(railContainer, "one\n\ntwo", "0");
      const toggle = railContainer.querySelector(".thinking-toggle");

      toggle.click();
      expect(label().textContent).toBe("Reasoning summary (2)");
      toggle.click();
      expect(label().textContent).toBe("Reasoning summary (2)");
    });

    it("keeps the count across a locale change, with no count while still streaming", async () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "one\n\ntwo", "0");
      railRenderer.renderHistoryThinkingInto(railContainer, "earlier\n\nsteps", "1");

      await setLocale("zh");

      const labels = [...railContainer.querySelectorAll(".thinking-label-text")].map(
        (el) => el.textContent,
      );
      expect(labels).toEqual(["思考中", "推理总结 (2)"]);
    });

    it("counts paragraphs on the legacy in-content paths: finished message, streamed thinking, finalize", () => {
      const finished = railRenderer.renderAssistantMessage({
        content: [{ type: "thinking", thinking: "one\n\ntwo" }],
      });
      expect(finished.querySelector(".thinking-label-text").textContent).toBe(
        "Reasoning summary (2)",
      );

      const streamed = railRenderer.renderAssistantMessage({ content: "" }, true);
      railRenderer.updateStreamingThinking(streamed, "one\n\ntwo\n\nthree");
      expect(streamed.querySelector(".thinking-label-text").textContent).toBe(
        "Thinking in progress",
      );

      railRenderer.finalizeStreamingMessage(streamed, null, "one\n\ntwo\n\nthree");
      expect(streamed.querySelector(".thinking-label-text").textContent).toBe(
        "Reasoning summary (3)",
      );
    });

    it("adds no count by default, so ephemeral surfaces keep their plain label", () => {
      const container = document.createElement("div");
      const renderer = new MessageRenderer(container);
      renderer.renderHistoryThinkingInto(container, "one\n\ntwo", "0");
      expect(container.querySelector(".thinking-label-text").textContent).toBe("Reasoning summary");

      const finished = renderer.renderAssistantMessage({
        content: [{ type: "thinking", thinking: "one\n\ntwo" }],
      });
      expect(finished.querySelector(".thinking-label-text").textContent).toBe("Reasoning summary");
    });
  });

  describe("thinking paragraph rail", () => {
    let railContainer;
    let railRenderer;
    const steps = () => [...railContainer.querySelectorAll(".thinking-rail-step")];

    const stepTitles = () =>
      steps().map((el) => el.querySelector(".thinking-rail-step-title")?.textContent);
    const stepTexts = () =>
      steps().map((el) =>
        el.textContent.slice(el.querySelector(".thinking-rail-step-title").textContent.length),
      );

    beforeEach(() => {
      railContainer = document.createElement("div");
      railRenderer = new MessageRenderer(railContainer);
    });

    it("splits the trace into one numbered step per blank-line separated paragraph", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "first\n\nsecond", "0");

      expect(railContainer.querySelector(".thinking-content").classList).toContain("thinking-rail");
      expect(stepTitles()).toEqual(["Step 1", "Step 2"]);
      expect(stepTexts()).toEqual(["first", "second"]);
    });

    it("keeps a single paragraph as one step and drops empty ones", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "\n\n  one line  \n\n", "0");
      expect(stepTitles()).toEqual(["Step 1"]);
      expect(stepTexts()).toEqual(["one line"]);
    });

    it("appends new steps instead of rebuilding the earlier ones", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "first", "0");
      const firstStep = steps()[0];
      const firstTitle = firstStep.querySelector(".thinking-rail-step-title");

      railRenderer.renderStreamingThinkingInto(railContainer, "first\n\nsecond", "0");
      railRenderer.renderStreamingThinkingInto(railContainer, "first\n\nsecond grows", "0");

      expect(steps()).toHaveLength(2);
      // Same node: a finished paragraph is never rebuilt per delta.
      expect(steps()[0]).toBe(firstStep);
      expect(steps()[0].querySelector(".thinking-rail-step-title")).toBe(firstTitle);
      // One title per step, numbered by position — deltas never duplicate it.
      expect(stepTitles()).toEqual(["Step 1", "Step 2"]);
      expect(stepTexts()).toEqual(["first", "second grows"]);
    });

    it("keeps the newest step last until the segment ends", () => {
      railRenderer.renderStreamingThinkingInto(railContainer, "first\n\nsecond", "0");
      const block = railContainer.querySelector(".thinking-block");
      const content = block.querySelector(".thinking-content");
      // The rail's running dot is the last step's, gated on a still-live block.
      expect(steps().at(-1)).toBe(content.lastElementChild);
      expect(block.classList.contains("streaming-thinking")).toBe(true);
      expect(block.dataset.thinkingDone).toBeUndefined();

      railRenderer.collapseRailThinking(railContainer);

      // Collapsed: every dot reads as done because the block is marked done.
      expect(block.dataset.thinkingDone).toBe("true");
    });

    it("localises the step title", async () => {
      await setLocale("zh");
      railRenderer.renderStreamingThinkingInto(railContainer, "first\n\nsecond", "0");
      expect(stepTitles()).toEqual(["步骤 1", "步骤 2"]);
    });

    it("renders an in-content thinking summary as a paragraph rail too", () => {
      const el = railRenderer.renderAssistantMessage({
        content: [{ type: "thinking", thinking: "step one\n\nstep two" }],
      });

      const rendered = [...el.querySelectorAll(".thinking-rail-step")].map((node) =>
        node.textContent.slice(node.querySelector(".thinking-rail-step-title").textContent.length),
      );
      expect(rendered).toEqual(["step one", "step two"]);
      const titles = [...el.querySelectorAll(".thinking-rail-step-title")].map(
        (node) => node.textContent,
      );
      expect(titles).toEqual(["Step 1", "Step 2"]);
    });
  });

  it("re-renders welcome on locale change when .welcome exists", async () => {
    renderer.renderWelcome({ workspacePath: "/home/user/project" });
    expect(container.querySelector(".welcome")).not.toBeNull();
    expect(container.querySelector(".welcome .pi-logo-mark path")).not.toBeNull();
    expect(container.textContent).toContain("Type a message...");

    await setLocale("zh");

    expect(container.querySelector(".welcome")).not.toBeNull();
    expect(container.textContent).toContain("输入消息...");
    // The hero slogan is deliberately English in every locale.
    expect(container.querySelector(".welcome .landing-slogan").textContent).toBe(
      "Let's build something great",
    );
  });

  it("does not re-render streaming content on locale change and preserves _streamingRawText", async () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "partial **bold** text");
    expect(el._streamingRawText).toBe("partial **bold** text");

    const contentHtmlBefore = el.querySelector(".message-content").innerHTML;

    await setLocale("zh");

    expect(el._streamingRawText).toBe("partial **bold** text");
    expect(el.querySelector(".message-content").innerHTML).toBe(contentHtmlBefore);
  });
});

describe("MessageRenderer teardown", () => {
  it("clear() keeps the renderer live so a locale change still re-renders", async () => {
    const container = document.createElement("div");
    const renderer = new MessageRenderer(container);
    renderer.renderWelcome({});
    renderer.clear();
    renderer.renderWelcome({});
    await setLocale("zh");
    expect(container.querySelector(".welcome .hint").textContent).toBe("输入消息...");
    expect(container.querySelector(".welcome .landing-slogan").textContent).toBe(
      "Let's build something great",
    );
  });

  it("destroy() stops locale re-renders, removes the scroll listener, and is idempotent", async () => {
    const container = document.createElement("div");
    const removeSpy = vi.spyOn(container, "removeEventListener");
    const renderer = new MessageRenderer(container);
    renderer.renderWelcome({});
    const welcomeP = container.querySelector(".welcome .landing-slogan");
    expect(welcomeP.textContent).toBe("Let's build something great");

    renderer.destroy();
    expect(() => renderer.destroy()).not.toThrow();
    expect(removeSpy).toHaveBeenCalled();
    // No re-render after destroy: the welcome stays English.
    await setLocale("zh");
    expect(welcomeP.textContent).toBe("Let's build something great");
  });
});

describe("formatDurationLabel", () => {
  it("formats sub-minute durations with one decimal place", () => {
    expect(formatDurationLabel(320)).toBe("0.3s");
    expect(formatDurationLabel(3200)).toBe("3.2s");
    expect(formatDurationLabel(59_900)).toBe("59.9s");
  });

  it("switches to minutes and zero-padded seconds past a minute", () => {
    expect(formatDurationLabel(60_000)).toBe("1m 00s");
    expect(formatDurationLabel(65_400)).toBe("1m 05s");
    expect(formatDurationLabel(3_600_000)).toBe("60m 00s");
  });

  it("carries a rounded remainder into the next minute", () => {
    // Rounding the remainder alone would render this as "1m 60s".
    expect(formatDurationLabel(119_600)).toBe("2m 00s");
    expect(formatDurationLabel(59_960)).toBe("1m 00s");
  });

  it("returns an empty label for missing or invalid input", () => {
    // null must not become "0.0s": Number(null) === 0 is finite.
    expect(formatDurationLabel(null)).toBe("");
    expect(formatDurationLabel(undefined)).toBe("");
    expect(formatDurationLabel(NaN)).toBe("");
    expect(formatDurationLabel(-1)).toBe("");
    expect(formatDurationLabel("not-a-number")).toBe("");
  });

  it("renders the duration span in the finalized assistant footer", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const renderer = new MessageRenderer(container);
    const element = renderer.renderAssistantMessage({ content: "hi" }, true);
    renderer.finalizeStreamingMessage(element, null, "", 3200);
    const span = element.querySelector(".message-duration");
    expect(span.textContent).toBe("3.2s");
    expect(span.title).toBe("Response time");
    container.remove();
  });

  it("omits the duration span when no duration is known", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const renderer = new MessageRenderer(container);
    const element = renderer.renderAssistantMessage({ content: "hi" }, true);
    renderer.finalizeStreamingMessage(element);
    expect(element.querySelector(".message-duration")).toBeNull();
    container.remove();
  });
});

describe("formatMessageTime", () => {
  it("returns HH:MM for a timestamp on the same calendar day", () => {
    const now = new Date();
    const sameDay = new Date(now).setHours(14, 32, 0, 0);
    expect(formatMessageTime(sameDay)).toBe("14:32");
  });

  it("returns MM/DD HH:MM for a timestamp on a different day", () => {
    const old = new Date(2020, 0, 9, 9, 5); // Jan 9 2020, 09:05
    expect(formatMessageTime(old.getTime())).toBe("01/09 09:05");
  });

  it("returns empty string for invalid / missing input", () => {
    expect(formatMessageTime(null)).toBe("");
    expect(formatMessageTime(undefined)).toBe("");
    expect(formatMessageTime(NaN)).toBe("");
    expect(formatMessageTime("not-a-date")).toBe("");
    // 1e20 is finite but out of Date's valid range → Invalid Date.
    expect(formatMessageTime(1e20)).toBe("");
  });
});

describe("MessageRenderer action toolbar", () => {
  let container;
  let renderer;

  beforeEach(() => {
    container = document.createElement("div");
    // The main persisted chat enables session-tree actions; the ephemeral
    // default (no options) is covered by the dedicated tests below.
    renderer = new MessageRenderer(container, { sessionTreeActions: true });
  });

  it("renderUserMessage builds a {fork, edit, copy, time} actions row", () => {
    const ts = new Date().setHours(14, 32, 7, 0);
    const el = renderer.renderUserMessage({ content: "hi", timestamp: ts });

    const actions = el.querySelector(".message-actions");
    expect(actions).not.toBeNull();
    // Slot order (2026-08-21 design): fork → edit → copy → time.
    const slots = actions.children;
    expect(slots[0].classList.contains("message-fork-btn")).toBe(true);
    expect(slots[1].classList.contains("message-edit-btn")).toBe(true);
    expect(slots[2].classList.contains("message-copy-btn")).toBe(true);
    expect(slots[3].classList.contains("message-time")).toBe(true);
    expect(slots[3].textContent).toBe("14:32");
    expect(slots[2].type).toBe("button");
    // Full timestamp exposed via title.
    expect(slots[3].title).toContain("14:32:07");
  });

  it("renderUserMessage prepends the expand toggle before fork/edit when collapsible", () => {
    const ts = new Date().setHours(14, 32, 7, 0);
    const el = renderer.renderUserMessage({ content: "a".repeat(400), timestamp: ts });

    const slots = el.querySelector(".message-actions").children;
    // Expand → Fork → Edit → Copy → Timestamp (expand only when collapsed).
    expect(slots[0].classList.contains("message-user-collapse-toggle")).toBe(true);
    expect(slots[1].classList.contains("message-fork-btn")).toBe(true);
    expect(slots[2].classList.contains("message-edit-btn")).toBe(true);
    expect(slots[3].classList.contains("message-copy-btn")).toBe(true);
    expect(slots[4].classList.contains("message-time")).toBe(true);
  });

  it("fork button dispatches messagefork with the entry id and prompt text", () => {
    const el = renderer.renderUserMessage({ content: "fork me" });
    el.dataset.entryId = "entry-7";
    const events = [];
    el.addEventListener("messagefork", (e) => events.push(e.detail));

    el.querySelector(".message-fork-btn").click();

    expect(events).toEqual([{ entryId: "entry-7", text: "fork me" }]);
  });

  it("edit button dispatches messageedit and resolves the anchor at click time", () => {
    const el = renderer.renderUserMessage({ content: "edit me" });
    const events = [];
    el.addEventListener("messageedit", (e) => events.push(e.detail));

    // No anchor yet → null entry id; once Pi's id lands the click resolves it.
    el.querySelector(".message-edit-btn").click();
    el.dataset.entryId = "entry-9";
    el.querySelector(".message-edit-btn").click();

    expect(events).toEqual([
      { entryId: null, text: "edit me" },
      { entryId: "entry-9", text: "edit me" },
    ]);
  });

  it("omits fork/edit buttons by default for ephemeral surfaces (Quick/Side Chat)", () => {
    // No options → sessionTreeActions defaults to false. Ephemeral chats have
    // no app.js transport handlers and no session tree, so the controls must
    // not render (surface-agnostic actions stay).
    const ephemeral = new MessageRenderer(container);
    const ts = new Date().setHours(14, 32, 7, 0);
    const el = ephemeral.renderUserMessage({ content: "hi", timestamp: ts });

    const actions = el.querySelector(".message-actions");
    expect(actions).not.toBeNull();
    expect(actions.querySelector(".message-fork-btn")).toBeNull();
    expect(actions.querySelector(".message-edit-btn")).toBeNull();
    // Copy and time survive — they work everywhere.
    expect(actions.querySelector(".message-copy-btn")).not.toBeNull();
    expect(actions.querySelector(".message-time")).not.toBeNull();
  });

  it("omits fork/edit for collapsible ephemeral messages but keeps the expand toggle", () => {
    const ephemeral = new MessageRenderer(container);
    const el = ephemeral.renderUserMessage({ content: "a".repeat(400) });

    const slots = el.querySelector(".message-actions").children;
    expect(slots.length).toBe(2); // expand toggle + copy only
    expect(slots[0].classList.contains("message-user-collapse-toggle")).toBe(true);
    expect(slots[1].classList.contains("message-copy-btn")).toBe(true);
  });

  it("omits the time span when no timestamp is provided", () => {
    const el = renderer.renderUserMessage({ content: "hi" });
    const actions = el.querySelector(".message-actions");
    expect(actions).not.toBeNull();
    expect(actions.querySelector(".message-time")).toBeNull();
    expect(actions.querySelector(".message-copy-btn")).not.toBeNull();
    expect(actions.querySelector(".message-copy-btn").type).toBe("button");
  });

  it("renderAssistantMessage builds a {copy, time, usage} actions row", () => {
    const ts = new Date().setHours(14, 32, 0, 0);
    const el = renderer.renderAssistantMessage({
      content: "hello",
      timestamp: ts,
      usage: { cost: { total: 0.0123 } },
    });

    const actions = el.querySelector(".message-actions");
    expect(actions).not.toBeNull();
    const slots = actions.children;
    expect(slots[0].classList.contains("message-copy-btn")).toBe(true);
    expect(slots[1].classList.contains("message-time")).toBe(true);
    expect(slots[2].classList.contains("message-usage")).toBe(true);
    expect(slots[2].textContent).toBe("$0.0123");
  });

  it("streaming assistant renders no toolbar", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    expect(el.querySelector(".message-actions")).toBeNull();
  });

  it("suppressToolbar=true omits the whole actions row", () => {
    const el = renderer.renderAssistantMessage(
      { content: "process", timestamp: Date.now() },
      false,
      true,
      null,
      /* suppressToolbar */ true,
    );
    expect(el.querySelector(".message-actions")).toBeNull();
    expect(el.querySelector(".message-copy-btn")).toBeNull();
  });

  it("finalizeStreamingMessage attaches a {copy, time, usage} toolbar", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.updateStreamingMessage(el, "final answer");
    renderer.finalizeStreamingMessage(el, { cost: { total: 0.05 } });

    const actions = el.querySelector(".message-actions");
    expect(actions).not.toBeNull();
    expect(actions.querySelector(".message-copy-btn")).not.toBeNull();
    expect(actions.querySelector(".message-time")).not.toBeNull();
    expect(actions.querySelector(".message-usage").textContent).toBe("$0.0500");
  });

  it("finalizeStreamingMessage adds no toolbar when there is no copyable text", () => {
    const el = renderer.renderAssistantMessage({ content: "" }, true);
    renderer.finalizeStreamingMessage(el);
    expect(el.querySelector(".message-actions")).toBeNull();
  });

  it("image-only user message still gets a toolbar row (without copy button)", () => {
    const ts = new Date().setHours(14, 32, 0, 0);
    const el = renderer.renderUserMessage({
      content: "",
      images: [{ data: "abc", mimeType: "image/png" }],
      timestamp: ts,
    });
    const actions = el.querySelector(".message-actions");
    // Toolbar exists (spec: every user message keeps its toolbar).
    expect(actions).not.toBeNull();
    // Time span is present.
    expect(actions.querySelector(".message-time")).not.toBeNull();
    // No copy button (nothing text-copyable), but the row is there for
    // future actions.
    expect(actions.querySelector(".message-copy-btn")).toBeNull();
  });
});
