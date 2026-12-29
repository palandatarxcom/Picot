// @vitest-environment jsdom
// ABOUTME: Guards the left workspace rail handle alignment across the real
// ABOUTME: workspace DOM: desktop/macOS toolbar geometry, window/toolbar and
// ABOUTME: terminal changes, panel open/collapse, and keyboard resizing.
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createMainSidebarResizer, createSidebarResizer } from "../sidebar-resizer.js";
import {
  setupWorkspaceRailAlignment,
  syncWorkspaceRailOffset,
} from "./workspace-rail-alignment.js";

const html = readFileSync("public/index.html", "utf8");

function setRect(element, top, height, width = 0, left = 0) {
  element.getBoundingClientRect = () => ({
    x: left,
    y: top,
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON() {},
  });
}

function centerY(element) {
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

/**
 * jsdom has no layout engine. These rects mirror the real CSS cascade:
 * .workspace-content is flex: 1 under the header, the rails and .main stretch
 * to its content box, and the left rail spans the full app layout.
 */
function applyGeometry(
  document,
  {
    viewportHeight = 800,
    headerHeight = 36,
    paddingTop = 3,
    paddingBottom = 8,
    terminalHeight = 0,
    sidebarWidth = 240,
    fileSidebarWidth = 360,
  } = {},
) {
  const appLayout = document.querySelector(".app-layout");
  const header = document.querySelector(".header");
  const workspaceContent = document.querySelector(".workspace-content");
  const main = document.querySelector(".main");
  const sidebar = document.getElementById("sidebar");
  const fileSidebar = document.getElementById("file-sidebar");
  const previewPanel = document.getElementById("file-preview-panel");
  const previewRail = document.getElementById("file-preview-resizer");
  const leftRail = sidebar.nextElementSibling;
  const rightRail = fileSidebar.previousElementSibling;

  const workspaceHeight = viewportHeight - headerHeight - terminalHeight;
  const contentTop = headerHeight + paddingTop;
  const contentHeight = workspaceHeight - paddingTop - paddingBottom;
  const previewOpen = !previewPanel.classList.contains("collapsed");
  const fileSidebarOpen = !fileSidebar.classList.contains("collapsed");

  setRect(appLayout, 0, viewportHeight, 1280);
  setRect(header, 0, headerHeight, 960, 320);
  setRect(workspaceContent, headerHeight, workspaceHeight, 960, 320);
  setRect(main, contentTop, contentHeight, 600, 320);
  setRect(sidebar, 0, viewportHeight, sidebarWidth);
  setRect(leftRail, 0, viewportHeight, 8, sidebarWidth);
  setRect(previewRail, contentTop, previewOpen ? contentHeight : 0, 8, 900);
  setRect(rightRail, contentTop, fileSidebarOpen ? contentHeight : 0, 8, 1100);
  setRect(fileSidebar, contentTop, contentHeight, fileSidebarWidth, 1108);

  return { appLayout, header, main, sidebar, previewRail, rightRail, fileSidebar };
}

function openPreview(document) {
  document.getElementById("file-preview-panel").classList.remove("collapsed");
  document.getElementById("file-preview-resizer").classList.remove("collapsed");
}

function openRightSidebar(document) {
  document.getElementById("file-sidebar").classList.remove("collapsed");
}

function offsetOf(appLayout) {
  const value = appLayout.style.getPropertyValue("--workspace-rail-handle-offset");
  return Number.parseFloat(value);
}

function sync(elements) {
  return syncWorkspaceRailOffset({
    appLayout: elements.appLayout,
    target: elements.main,
  });
}
describe("workspace rail handle alignment", () => {
  let dom;
  let elements;
  let previousWindow;
  let previousDocument;

  beforeEach(() => {
    dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
    previousWindow = globalThis.window;
    previousDocument = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    localStorage.clear();

    const sidebar = dom.window.document.getElementById("sidebar");
    const fileSidebar = dom.window.document.getElementById("file-sidebar");
    createMainSidebarResizer(sidebar, { maxWidth: 500 });
    createSidebarResizer({
      sidebarEl: fileSidebar,
      side: "right",
      storageKey: "picot-file-sidebar-width",
      minWidth: 200,
      maxWidth: 500,
    });
    elements = applyGeometry(dom.window.document);
  });

  afterEach(() => {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    dom.window.close();
  });

  test("aligns left, preview and right rails in the real desktop DOM", () => {
    openPreview(dom.window.document);
    openRightSidebar(dom.window.document);
    elements = applyGeometry(dom.window.document);
    const { appLayout, main, previewRail, rightRail } = elements;

    const offset = syncWorkspaceRailOffset({ appLayout, target: main });

    expect(offset).toBe(15.5);
    expect(appLayout.style.getPropertyValue("--workspace-rail-handle-offset")).toBe("15.5px");
    const leftCenter = centerY(appLayout) + offset;
    expect(leftCenter).toBe(415.5);
    expect(leftCenter).toBe(centerY(main));
    expect(leftCenter).toBe(centerY(previewRail));
    expect(leftCenter).toBe(centerY(rightRail));
  });

  test("aligns under the taller macOS overlay toolbar and its padding", () => {
    const document = dom.window.document;
    openPreview(document);
    openRightSidebar(document);
    document.documentElement.classList.add("macos-overlay");
    elements = applyGeometry(document, { headerHeight: 72, paddingTop: 5 });
    const { appLayout, main, previewRail, rightRail } = elements;

    const offset = syncWorkspaceRailOffset({ appLayout, target: main });

    expect(offset).toBe(34.5);
    expect(appLayout.style.getPropertyValue("--workspace-rail-handle-offset")).toBe("34.5px");
    const leftCenter = centerY(appLayout) + offset;
    expect(leftCenter).toBe(centerY(main));
    expect(leftCenter).toBe(centerY(previewRail));
    expect(leftCenter).toBe(centerY(rightRail));
  });

  test("re-syncs when the toolbar or window changes size", () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const observers = [];
    globalThis.ResizeObserver = class {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(element) {
        this.observed.push(element);
      }
      disconnect() {
        this.disconnected = true;
      }
    };
    try {
      const document = dom.window.document;
      openPreview(document);
      openRightSidebar(document);
      elements = applyGeometry(document);
      const { appLayout, header, main } = elements;
      const cleanup = setupWorkspaceRailAlignment({ appLayout, header, target: main });

      expect(observers).toHaveLength(1);
      expect(observers[0].observed).toEqual(expect.arrayContaining([header, main]));
      expect(offsetOf(appLayout)).toBe(15.5);

      // Toolbar grows (for example extra toolbar controls or wrapping).
      elements = applyGeometry(document, { headerHeight: 96 });
      observers[0].callback();
      expect(offsetOf(appLayout)).toBe(45.5);
      expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(centerY(main));

      // A narrower window grows the toolbar further; height-only resizes keep it.
      elements = applyGeometry(document, { headerHeight: 124, viewportHeight: 640 });
      dom.window.dispatchEvent(new dom.window.Event("resize"));
      expect(offsetOf(appLayout)).toBe(59.5);
      expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(centerY(main));

      elements = applyGeometry(document, { headerHeight: 124, viewportHeight: 520 });
      dom.window.dispatchEvent(new dom.window.Event("resize"));
      expect(offsetOf(appLayout)).toBe(59.5);

      cleanup();
      expect(observers[0].disconnected).toBe(true);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  test("follows the panel area when the terminal panel shrinks the workspace", () => {
    const document = dom.window.document;
    openPreview(document);
    openRightSidebar(document);
    elements = applyGeometry(document);
    const { appLayout, main, previewRail, rightRail } = elements;

    expect(syncWorkspaceRailOffset({ appLayout, target: main })).toBe(15.5);

    elements = applyGeometry(document, { terminalHeight: 200 });
    expect(syncWorkspaceRailOffset({ appLayout, target: main })).toBe(-84.5);
    expect(centerY(elements.appLayout) + offsetOf(appLayout)).toBe(centerY(main));
    expect(centerY(elements.appLayout) + offsetOf(appLayout)).toBe(centerY(previewRail));
    expect(centerY(elements.appLayout) + offsetOf(appLayout)).toBe(centerY(rightRail));

    elements = applyGeometry(document, { terminalHeight: 40 });
    expect(syncWorkspaceRailOffset({ appLayout, target: main })).toBe(-4.5);
    expect(centerY(elements.appLayout) + offsetOf(appLayout)).toBe(centerY(main));
  });

  test("stays aligned while preview and right sidebar open and collapse", () => {
    const document = dom.window.document;
    const previewPanel = document.getElementById("file-preview-panel");
    const fileSidebar = document.getElementById("file-sidebar");
    expect(previewPanel.classList.contains("collapsed")).toBe(true);
    expect(fileSidebar.classList.contains("collapsed")).toBe(true);

    elements = applyGeometry(document);
    expect(sync(elements)).toBe(15.5);
    expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(centerY(elements.main));

    openPreview(document);
    elements = applyGeometry(document);
    expect(sync(elements)).toBe(15.5);
    expect(elements.previewRail.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(
      centerY(elements.previewRail),
    );

    openRightSidebar(document);
    elements = applyGeometry(document);
    expect(sync(elements)).toBe(15.5);
    expect(elements.rightRail.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(
      centerY(elements.rightRail),
    );

    previewPanel.classList.add("collapsed");
    document.getElementById("file-preview-resizer").classList.add("collapsed");
    fileSidebar.classList.add("collapsed");
    elements = applyGeometry(document);
    expect(sync(elements)).toBe(15.5);
    expect(centerY(elements.appLayout) + offsetOf(elements.appLayout)).toBe(centerY(elements.main));
  });

  test("keeps keyboard resizing, aria state and persistence intact on the rails", () => {
    const document = dom.window.document;
    openPreview(document);
    openRightSidebar(document);
    elements = applyGeometry(document, { sidebarWidth: 240, fileSidebarWidth: 360 });
    const { appLayout, sidebar, fileSidebar, main } = elements;
    const leftHandle = sidebar.nextElementSibling;
    const rightHandle = fileSidebar.previousElementSibling;
    syncWorkspaceRailOffset({ appLayout, target: main });

    expect(leftHandle.getAttribute("role")).toBe("separator");
    expect(leftHandle.getAttribute("aria-orientation")).toBe("vertical");
    expect(leftHandle.tabIndex).toBe(0);
    expect(rightHandle.getAttribute("role")).toBe("separator");
    expect(rightHandle.tabIndex).toBe(0);

    leftHandle.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(sidebar.style.getPropertyValue("--sidebar-width")).toBe("252px");
    expect(leftHandle.getAttribute("aria-valuenow")).toBe("252");
    expect(localStorage.getItem("picot-sidebar-width")).toBe("252");

    rightHandle.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    expect(fileSidebar.style.getPropertyValue("--file-sidebar-width")).toBe("372px");
    expect(rightHandle.getAttribute("aria-valuenow")).toBe("372");
    expect(localStorage.getItem("picot-file-sidebar-width")).toBe("372");

    expect(appLayout.style.getPropertyValue("--workspace-rail-handle-offset")).toBe("15.5px");
  });
});
