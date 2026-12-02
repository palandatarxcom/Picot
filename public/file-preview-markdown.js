/**
 * Sanitized Markdown file preview.
 *
 * Wraps `renderMarkdownToHtml()` (markdown-it, file preview only) with
 * DOM-based sanitization:
 * - Explicit element allowlist
 * - All event-handler attributes removed
 * - Link protocols restricted to http, https, mailto, and #fragment
 * - Image protocols restricted to http, https, and data:image/*
 * - Inline styles limited to table-cell text-align plus KaTeX's own layout
 *   spans (kept only when every character is from a conservative CSS charset;
 *   a charset filter, not a value whitelist)
 * - SVG shapes allowed only inside a KaTeX subtree, and only the few KaTeX emits
 * - `<pre class="mermaid">` passes with escaped source text; mermaid renders
 *   it in place afterwards under its own `securityLevel: "strict"`
 *
 * Copy-button onclick attributes from the renderer are stripped; event
 * delegation is installed when the fragment is mounted.
 */

import { renderMarkdownToHtml } from "./file-markdown-parser.js";
import { t } from "./i18n.js";

const ELEMENT_ALLOWLIST = new Set([
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "button",
  "tr",
  "th",
  "td",
  "a",
  "img",
  "div",
  "span",
  "input",
  "s",
  "sup",
  "section",
]);

// `eq`/`eqn` wrap KaTeX output from markdown-it-texmath; the wrapper carries
// no styling of its own and would be an unknown element in the document.
const UNWRAP_ELEMENTS = new Set(["eq", "eqn"]);

// KaTeX draws stretchy pieces (sqrt surd, wide hats/arrows, underbraces) as
// inline SVG even with `output:"html"`. Allowed only inside a `.katex`
// subtree; the shapes reference nothing external, so `use`/`image`/`href`
// stay off the list.
const MATH_SVG_ELEMENTS = new Set(["svg", "path", "line"]);

const MATH_SVG_ATTRIBUTES = new Map([
  ["svg", new Set(["height", "preserveaspectratio", "viewbox", "width", "xmlns"])],
  ["path", new Set(["d"])],
  ["line", new Set(["stroke-width", "x1", "x2", "y1", "y2"])],
]);

// Inline styles KaTeX emits on its layout spans
// (`height:0.8141em;vertical-align:-0.25em`). This is a character-set filter:
// `(`, quotes, `\` and `@` fall outside it, so `url()`/`expression()` cannot
// be assembled. It does not validate individual declarations.
const SAFE_MATH_STYLE = /^[-a-z0-9:.%;,\s]*$/i;

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SAFE_IMAGE_PROTOCOLS = new Set(["http:", "https:"]);

const ALLOWED_CLASSES = new Map([
  ["a", new Set(["footnote-backref"])],
  ["button", new Set(["copy-btn"])],
  ["div", new Set(["code-block-wrapper", "code-block-header", "table-wrapper"])],
  ["hr", new Set(["footnotes-sep"])],
  ["img", new Set(["inline-image"])],
  ["li", new Set(["task-list-item", "footnote-item"])],
  ["ol", new Set(["footnotes-list"])],
  ["pre", new Set(["mermaid"])],
  ["section", new Set(["footnotes"])],
  ["sup", new Set(["footnote-ref"])],
  ["ul", new Set(["task-list"])],
]);

const ALLOWED_ATTRIBUTES = new Map([
  ["a", new Set(["class", "href", "id"])],
  ["button", new Set(["class"])],
  ["div", new Set(["class"])],
  ["hr", new Set(["class"])],
  ["img", new Set(["alt", "class", "src"])],
  ["input", new Set(["checked", "disabled", "type"])],
  ["li", new Set(["class", "id"])],
  ["ol", new Set(["class"])],
  ["pre", new Set(["class"])],
  ["section", new Set(["class"])],
  ["span", new Set(["aria-hidden", "class", "style"])],
  ["sup", new Set(["class"])],
  ["td", new Set(["style"])],
  ["th", new Set(["style"])],
  ["ul", new Set(["class"])],
]);

function isSafeLink(href) {
  if (!href) return true; // allow empty href (e.g. fragment-only)
  const trimmed = href.trim();
  // Allow fragment links.
  if (trimmed.startsWith("#")) return true;
  try {
    const url = new URL(trimmed, "http://dummy.invalid");
    return SAFE_LINK_PROTOCOLS.has(url.protocol);
  } catch {
    return false;
  }
}

// Converted documents accept only base64 raster data URIs (png/jpeg/gif/
// webp); every other source (SVG, remote, relative, unknown MIME) becomes
// localized text (spec 2026-09-17).
const RASTER_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,/i;

function isSafeImageSrc(src) {
  if (!src) return true;
  const trimmed = src.trim();
  // Allow data:image/* URIs.
  if (trimmed.startsWith("data:image/")) return true;
  try {
    const url = new URL(trimmed, "http://dummy.invalid");
    return SAFE_IMAGE_PROTOCOLS.has(url.protocol);
  } catch {
    return false;
  }
}

function isSafeTextAlign(value) {
  const normalized = (value || "").trim().toLowerCase();
  return ["left", "center", "right"].includes(normalized);
}

/**
 * Sanitize a DOM node in-place: remove non-allowlisted elements and
 * dangerous attributes, validate URLs and styles.
 */
export function sanitizeNode(node, options = {}, inMath = false) {
  const { convertedDocument = false, remoteImageHiddenText } = options;
  const children = [...node.childNodes];
  for (const child of children) {
    if (child.nodeType !== Node.ELEMENT_NODE) continue;

    const tagName = child.tagName.toLowerCase();
    if (UNWRAP_ELEMENTS.has(tagName)) {
      const moved = [...child.childNodes];
      child.replaceWith(...moved);
      // Moved children still need their own attribute pass.
      sanitizeNode(node, options, inMath);
      return;
    }
    // KaTeX owns class names, layout styles and SVG shapes inside its subtree.
    // Only its root (`span.katex` / `span.katex-display`) opens a math scope;
    // every other element just inherits one, so `<svg class="katex">` cannot
    // whitelist itself.
    const inMathScope =
      inMath ||
      (tagName === "span" &&
        [...child.classList].some((className) => className.startsWith("katex")));

    if (!ELEMENT_ALLOWLIST.has(tagName) && !(inMathScope && MATH_SVG_ELEMENTS.has(tagName))) {
      child.replaceWith(document.createTextNode(child.textContent || ""));
      continue;
    }

    if (tagName === "button" && !child.classList.contains("copy-btn")) {
      child.replaceWith(document.createTextNode(child.textContent || ""));
      continue;
    }
    if (tagName === "input" && child.getAttribute("type")?.toLowerCase() !== "checkbox") {
      child.remove();
      continue;
    }

    const allowedAttributes =
      (inMathScope ? MATH_SVG_ATTRIBUTES.get(tagName) : null) ||
      ALLOWED_ATTRIBUTES.get(tagName) ||
      new Set();
    for (const attr of [...child.attributes]) {
      const attrName = attr.name.toLowerCase();
      if (!allowedAttributes.has(attrName)) {
        child.removeAttribute(attr.name);
        continue;
      }

      if (attrName === "class") {
        if (inMathScope) continue;
        const allowedClasses = ALLOWED_CLASSES.get(tagName) || new Set();
        const safeClasses = [...child.classList].filter((className) =>
          allowedClasses.has(className),
        );
        if (safeClasses.length > 0) {
          child.className = safeClasses.join(" ");
        } else {
          child.removeAttribute("class");
        }
        continue;
      }

      // KaTeX with `trust:false` emits no links, so an anchor inside math keeps
      // its text but loses the href.
      if (tagName === "a" && attrName === "href" && (inMathScope || !isSafeLink(attr.value))) {
        child.removeAttribute("href");
        continue;
      }
      if (tagName === "img" && attrName === "src") {
        const allowed = convertedDocument
          ? RASTER_DATA_IMAGE.test(attr.value.trim())
          : isSafeImageSrc(attr.value);
        if (!allowed) {
          if (convertedDocument) {
            const replacement = document.createElement("span");
            replacement.className = "file-markdown-remote-image-hidden";
            replacement.textContent =
              remoteImageHiddenText || t("files.preview.converted.remoteImageHidden");
            child.replaceWith(replacement);
          } else {
            child.removeAttribute("src");
          }
          continue;
        }
      }
      if (attrName === "style") {
        if (inMathScope) {
          if (!SAFE_MATH_STYLE.test(attr.value)) child.removeAttribute("style");
        } else if (["td", "th"].includes(tagName) && isSafeTextAlign(child.style.textAlign)) {
          child.setAttribute("style", `text-align: ${child.style.textAlign.toLowerCase()}`);
        } else {
          child.removeAttribute("style");
        }
      }
    }

    if (tagName === "input") {
      child.setAttribute("type", "checkbox");
      child.setAttribute("disabled", "");
    }
    if (tagName === "button") {
      child.setAttribute("type", "button");
    }
    if (tagName === "a" && child.hasAttribute("href")) {
      child.setAttribute("rel", "noopener noreferrer");
      if (!child.getAttribute("href").trim().startsWith("#")) {
        child.setAttribute("target", "_blank");
      }
    }

    sanitizeNode(child, options, inMathScope);
  }
}

/**
 * Render Markdown text into a sanitized DocumentFragment.
 */
export function renderFileMarkdown(markdownText, options = {}) {
  const rawHtml = renderMarkdownToHtml(markdownText || "");
  // Parse the rendered markdown into an inert document (scripts never
  // execute), then sanitizeNode() — this module IS the sanitizer.
  const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
  const fragment = document.createDocumentFragment();
  while (parsed.body.firstChild) {
    fragment.appendChild(parsed.body.firstChild);
  }
  sanitizeNode(fragment, options);
  return fragment;
}

/**
 * Attach copy-button event delegation to a mounted container.
 * Must be called AFTER the fragment from renderFileMarkdown() is inserted
 * into the DOM. The returned cleanup function removes the listener.
 */
export function attachCopyButtonDelegation(container) {
  let feedbackTimer = null;
  function handleClick(event) {
    const btn = event.target.closest(".copy-btn");
    if (!btn || !container.contains(btn)) return;

    const wrapper = btn.closest(".code-block-wrapper");
    if (!wrapper) return;

    const codeEl = wrapper.querySelector("code");
    if (!codeEl) return;

    const text = codeEl.textContent || "";
    const original = btn.textContent;
    const showFeedback = (label, className) => {
      clearTimeout(feedbackTimer);
      btn.textContent = label;
      btn.classList.add(className);
      feedbackTimer = setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove(className);
      }, 1200);
    };

    if (!navigator.clipboard) {
      showFeedback(t("files.preview.copyFailed"), "copy-failed");
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => showFeedback(t("messages.copied"), "copied"),
      () => showFeedback(t("files.preview.copyFailed"), "copy-failed"),
    );
  }

  container.addEventListener("click", handleClick);
  return () => {
    clearTimeout(feedbackTimer);
    container.removeEventListener("click", handleClick);
  };
}
