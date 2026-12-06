// ABOUTME: Locks the Process-details collapsible group: collapsed-by-default
// ABOUTME: structure, toggle expand/collapse, and the localized summary line.

import { beforeEach, describe, expect, it } from "vitest";
import { setMessages } from "../i18n.js";
import { createProcessDetailsGroup, summarizeProcessGroup } from "./process-group.js";

describe("process-group", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    setMessages({
      messages: {
        processDetails: "Process details",
        processStep: "{count} step",
        processSteps: "{count} steps",
        processToolCall: "{count} tool call",
        processToolCalls: "{count} tool calls",
      },
    });
  });

  it("creates a collapsed-by-default group with toggle, body, and setLabel", () => {
    const group = createProcessDetailsGroup();
    document.body.appendChild(group.wrapper);

    const toggle = group.wrapper.querySelector(".process-details-toggle");
    const body = group.wrapper.querySelector(".process-details-body");
    expect(toggle).not.toBeNull();
    expect(body).not.toBeNull();
    expect(group.wrapper.classList.contains("expanded")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    group.setLabel("Process details · 2 steps");
    expect(toggle.textContent).toContain("Process details · 2 steps");
  });

  it("toggles expanded state on click", () => {
    const group = createProcessDetailsGroup();
    document.body.appendChild(group.wrapper);

    const toggle = group.wrapper.querySelector(".process-details-toggle");
    toggle.click();
    expect(group.wrapper.classList.contains("expanded")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    toggle.click();
    expect(group.wrapper.classList.contains("expanded")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("summarizeProcessGroup renders counts with correct pluralization", () => {
    expect(summarizeProcessGroup(1, 1)).toBe("Process details · 1 step · 1 tool call");
    expect(summarizeProcessGroup(2, 3)).toBe("Process details · 2 steps · 3 tool calls");
    expect(summarizeProcessGroup(5, 0)).toBe("Process details · 5 steps");
  });

  it("summarizeProcessGroup appends a duration only when it resolves", () => {
    // 12.5s rounds to whole seconds (formatTurnDuration's contract).
    expect(summarizeProcessGroup(3, 2, 12500)).toBe(
      "Process details · 3 steps · 2 tool calls · 13s",
    );
    expect(summarizeProcessGroup(3, 2, null)).toBe("Process details · 3 steps · 2 tool calls");
  });

  it("keeps a user's disclosure choice when the turn settles", () => {
    const group = createProcessDetailsGroup();
    document.body.appendChild(group.wrapper);

    // Opened by the reader mid-turn: settling must not fold it.
    group.wrapper.querySelector(".process-details-toggle").click();
    group.setDisclosure(false);
    expect(group.wrapper.classList.contains("expanded")).toBe(true);

    // Closed by the reader on a rail that started open.
    const other = createProcessDetailsGroup();
    document.body.appendChild(other.wrapper);
    other.setDisclosure(true);
    other.wrapper.querySelector(".process-details-toggle").click();
    other.setDisclosure(true);
    expect(other.wrapper.classList.contains("expanded")).toBe(false);
    expect(
      other.wrapper.querySelector(".process-details-toggle").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("folds on settle when the reader never touched the rail", () => {
    const group = createProcessDetailsGroup();
    document.body.appendChild(group.wrapper);
    group.setDisclosure(true);
    expect(group.wrapper.classList.contains("expanded")).toBe(true);
    group.setDisclosure(false);
    expect(group.wrapper.classList.contains("expanded")).toBe(false);
    expect(
      group.wrapper.querySelector(".process-details-toggle").getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("marks the rail live and back", () => {
    const group = createProcessDetailsGroup();
    group.setLive(true);
    expect(group.body.classList.contains("rail-live")).toBe(true);
    group.setLive(false);
    expect(group.body.classList.contains("rail-live")).toBe(false);
  });

  it("toggle exposes a chevron glyph for affordance", () => {
    const group = createProcessDetailsGroup();
    document.body.appendChild(group.wrapper);
    const chevron = group.wrapper.querySelector(".process-details-toggle .chevron");
    expect(chevron).not.toBeNull();
    expect(chevron.querySelector("svg")).not.toBeNull();
  });
});
