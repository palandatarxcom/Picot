// ABOUTME: Static chat-area empty state for a project with no open session tab.
// ABOUTME: Offers the same Open session / New session entries as the tab bar (P5).

// The landing hero mark, verbatim (three Palan brand colors). Rebuilt here
// instead of cloned from #landing so the surface does not depend on that node.
const PI_LOGO_PATHS = [
  ["#00A0E9", "M165.29 165.29H517.36V400H400V282.65H165.29Z"],
  ["#6EB92B", "M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"],
  ["#F08200", "M517.36 400H634.72V634.72H517.36Z"],
];

// Deliberately not an i18n key: the sentence must read exactly this in every
// locale, the same way the landing slogan is fixed English (Dr. Lin 2026-11-30).
const EMPTY_SLOGAN = "be proud of yourself, you're doing great";

function piLogo() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "pi-logo-mark");
  svg.setAttribute("viewBox", "0 0 800 800");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const [fill, d] of PI_LOGO_PATHS) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("fill", fill);
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

/**
 * @param {{
 *   root: HTMLElement,
 *   t: (key: string) => string,
 *   onOpen: () => void,
 *   onNew: () => void,
 * }} options
 */
export function createChatEmptyState({ root, t, onOpen, onNew }) {
  root.textContent = "";

  // A project with no open tab is the same surface a cold start shows, so it
  // reuses the landing's own classes: hero mark → slogan → wordmark → entries.
  const slogan = document.createElement("p");
  slogan.className = "landing-slogan";
  const sloganLine = document.createElement("span");
  sloganLine.className = "landing-slogan-line";
  sloganLine.textContent = EMPTY_SLOGAN;
  slogan.appendChild(sloganLine);

  const name = document.createElement("div");
  name.className = "landing-name";
  name.id = "tabs-empty-title";
  name.textContent = "Picot";

  const actions = document.createElement("div");
  actions.className = "chat-empty-actions";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "chat-tab-action";
  open.dataset.action = "open";
  open.textContent = t("tabs.openAction");
  open.addEventListener("click", () => onOpen());
  const create = document.createElement("button");
  create.type = "button";
  create.className = "chat-tab-action chat-empty-new";
  create.dataset.action = "new";
  create.textContent = t("tabs.newAction");
  create.addEventListener("click", () => onNew());
  actions.append(open, create);

  root.append(piLogo(), slogan, name, actions);
  root.hidden = true;

  return {
    setVisible(visible) {
      root.hidden = !visible;
    },
  };
}
