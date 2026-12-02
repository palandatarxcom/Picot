/**
 * File preview renderer factory.
 *
 * Creates the appropriate renderer based on file classification.
 * Each renderer follows the interface: mount(container), update(props), destroy().
 * Text/code renderers expose getValue() for dirty-state extraction.
 */

import { createCodeEditor } from "./code-editor.js";
import { classifyFilePath } from "./file-language.js";
import { localizeMarkdownImages } from "./file-markdown-images.js";
import { renderMermaidBlocks } from "./file-markdown-mermaid.js";
import { createPdfRenderer } from "./file-pdf-preview.js";
import { createHtmlRenderer } from "./file-preview-html.js";
import { attachCopyButtonDelegation, renderFileMarkdown } from "./file-preview-markdown.js";
import { t } from "./i18n.js";

export function createFileRenderer({
  filePath,
  fileName,
  content,
  mode = "preview",
  readOnly = true,
  wrapLines = false,
  onChange,
  onModeChange,
  onError,
  renderAs,
  rawUrl,
  workspaceRoot,
  readImageRaw,
  onOpenInBrowser,
} = {}) {
  const classification = classifyFilePath(filePath || "");
  // Priority 1: a trusted host directive wins over filename classification
  // (converted Office documents render read-only regardless of suffix).
  if (renderAs === "markdown") {
    return createMarkdownRenderer({
      filePath,
      content,
      mode: "preview",
      readOnly: true,
      onError,
      convertedDocument: true,
      onOpenInBrowser,
    });
  }

  switch (classification.contentType) {
    case "markdown":
      return createMarkdownRenderer({
        filePath,
        content,
        mode,
        readOnly,
        wrapLines,
        onChange,
        onModeChange,
        onError,
        workspaceRoot,
        readImageRaw,
      });

    case "html":
      return createHtmlRenderer({
        filePath,
        fileName,
        content,
        mode,
        wrapLines,
        onChange,
        onModeChange,
        onError,
      });

    case "image":
      return createImageRenderer({ filePath, fileName, rawUrl });

    case "pdf":
      return createPdfRenderer({ filePath, onError, rawUrl });

    case "text":
      return createTextRenderer({
        filePath,
        content,
        readOnly,
        wrapLines,
        onChange,
        onError,
      });

    default:
      return createTextRenderer({
        filePath,
        content,
        readOnly: true,
        wrapLines,
        onChange,
        onError,
      });
  }
}

// ─── Markdown renderer ──────────────────────────────────────────────────

function createMarkdownRenderer({
  filePath,
  content,
  mode = "preview",
  wrapLines = false,
  onChange,
  onModeChange,
  onError,
  convertedDocument = false,
  workspaceRoot,
  readImageRaw,
  onOpenInBrowser = null,
}) {
  let editor = null;
  let cleanupCopy = null;
  let mountedContainer = null;
  let currentMode = mode;
  let currentContent = content || "";
  let currentWrap = wrapLines;

  return {
    mount(container) {
      mountedContainer = container;
      renderCurrent(container);
    },
    update(props) {
      const modeChanged = props.mode !== undefined && props.mode !== currentMode;
      if (props.mode !== undefined) currentMode = props.mode;
      if (props.content !== undefined) currentContent = props.content;
      if (props.wrapLines !== undefined) currentWrap = props.wrapLines;

      if (modeChanged && mountedContainer) {
        // Re-render on mode change.
        if (cleanupCopy) {
          cleanupCopy();
          cleanupCopy = null;
        }
        if (editor) {
          currentContent = editor.getValue();
          editor.destroy();
          editor = null;
        }
        renderCurrent(mountedContainer);
      }
    },

    destroy() {
      if (cleanupCopy) {
        cleanupCopy();
        cleanupCopy = null;
      }
      if (editor) {
        editor.destroy();
        editor = null;
      }
      mountedContainer = null;
    },

    getValue() {
      if (editor) return editor.getValue();
      return currentContent;
    },

    getMode() {
      return currentMode;
    },

    setMode(newMode, container) {
      if (convertedDocument) return;
      if (currentMode === newMode) return;
      currentMode = newMode;

      // Clean up previous renderer.
      if (cleanupCopy) {
        cleanupCopy();
        cleanupCopy = null;
      }
      if (editor) {
        currentContent = editor.getValue();
        editor.destroy();
        editor = null;
      }

      renderCurrent(container);
      if (typeof onModeChange === "function") {
        onModeChange(newMode);
      }
    },

    openSearch() {
      editor?.openSearch();
    },

    goToLine(lineNumber) {
      return editor?.goToLine(lineNumber) ?? false;
    },

    setWrapLines(enabled) {
      currentWrap = enabled;
      editor?.setWrapLines(enabled);
    },

    get contentType() {
      return "markdown";
    },
  };

  function renderCurrent(container) {
    if (!container) return;

    if (currentMode === "preview") {
      container.replaceChildren();
      if (convertedDocument && typeof onOpenInBrowser === "function") {
        // Office conversion preview (spec 2026-09-22): one-click upgrade to
        // the faithful browser-pane view with annotation support.
        const upgrade = document.createElement("button");
        upgrade.type = "button";
        upgrade.className = "office-upgrade-button";
        upgrade.textContent = t("files.browser.openInBrowser");
        upgrade.title = t("files.browser.openInBrowserTooltip");
        upgrade.addEventListener("click", () => onOpenInBrowser());
        container.appendChild(upgrade);
      }
      const frag = renderFileMarkdown(currentContent, { convertedDocument });
      const mdDiv = document.createElement("div");
      mdDiv.className = "file-markdown-preview";
      mdDiv.appendChild(frag);
      // Relative sources resolve against the previewed file, not the app root.
      void localizeMarkdownImages(mdDiv, {
        markdownPath: filePath,
        workspaceRoot,
        readRaw: readImageRaw,
      });
      container.appendChild(mdDiv);
      // Diagrams are lazy; images and mermaid settle independently.
      void renderMermaidBlocks(mdDiv);
      cleanupCopy = attachCopyButtonDelegation(mdDiv);
    } else {
      // Edit mode: use CodeMirror.
      container.replaceChildren();
      const editorDiv = document.createElement("div");
      editorDiv.className = "file-code-editor";
      container.appendChild(editorDiv);

      editor = createCodeEditor({
        container: editorDiv,
        value: currentContent,
        filePath,
        readOnly: false,
        wrapLines: currentWrap,
        onChange: (val) => {
          currentContent = val;
          if (typeof onChange === "function") onChange(val);
        },
        onError,
      });
    }
  }
}

// ─── Text/code renderer ─────────────────────────────────────────────────

function createTextRenderer({
  filePath,
  content,
  readOnly = true,
  wrapLines = false,
  onChange,
  onError,
}) {
  let editor = null;
  let currentReadOnly = readOnly;
  let currentWrap = wrapLines;

  return {
    mount(container) {
      container.replaceChildren();
      const editorDiv = document.createElement("div");
      editorDiv.className = "file-code-editor";
      container.appendChild(editorDiv);

      editor = createCodeEditor({
        container: editorDiv,
        value: content || "",
        filePath,
        readOnly: currentReadOnly,
        wrapLines: currentWrap,
        onChange,
        onError,
      });
    },

    update(props) {
      if (props.readOnly !== undefined && props.readOnly !== currentReadOnly) {
        currentReadOnly = props.readOnly;
        if (editor) editor.setReadOnly(currentReadOnly);
      }
      if (props.wrapLines !== undefined && props.wrapLines !== currentWrap) {
        currentWrap = props.wrapLines;
        if (editor) editor.setWrapLines(currentWrap);
      }
    },

    destroy() {
      if (editor) {
        editor.destroy();
        editor = null;
      }
    },

    getValue() {
      if (editor) return editor.getValue();
      return content || "";
    },

    getEditor() {
      return editor;
    },

    openSearch() {
      editor?.openSearch();
    },

    goToLine(lineNumber) {
      return editor?.goToLine(lineNumber) ?? false;
    },

    setWrapLines(enabled) {
      currentWrap = enabled;
      editor?.setWrapLines(enabled);
    },

    get contentType() {
      return "text";
    },
  };
}

// ─── Image renderer ─────────────────────────────────────────────────────

function createImageRenderer({ filePath, fileName, rawUrl }) {
  let imgEl = null;
  let containerEl = null;

  return {
    mount(container) {
      container.replaceChildren();
      containerEl = document.createElement("div");
      containerEl.className = "file-image-preview";

      imgEl = document.createElement("img");
      imgEl.className = "file-image-img";
      imgEl.alt = fileName || filePath || "";
      if (typeof rawUrl !== "string" || !rawUrl) throw new Error("Raw file URL unavailable");
      imgEl.src = rawUrl;
      imgEl.onerror = () => {
        if (containerEl) {
          containerEl.classList.add("file-image-error");
        }
      };

      containerEl.appendChild(imgEl);
      container.appendChild(containerEl);
    },

    update() {
      // Images have no props to update.
    },

    destroy() {
      if (imgEl) {
        imgEl.src = "";
        imgEl = null;
      }
      if (containerEl?.parentNode) {
        containerEl.parentNode.removeChild(containerEl);
      }
      containerEl = null;
    },

    get contentType() {
      return "image";
    },
  };
}
