/**
 * Theme system — built-in light and dark themes
 *
 * Storage note: the active theme is persisted in a cookie (not
 * localStorage) as the synchronous render cache that bootstrap reads
 * before the async preference reconciliation applies the DB-backed
 * value. Every window loads from the single HostServer origin, so one
 * cookie is visible to all of them.
 */

export const themes = {
  night: {
    name: "Dusk",
    dark: true,
    colors: ["#212121", "#a0a0a0", "#777777", "#666666"],
    vars: {},
  },
  dawn: {
    name: "Dawn",
    dark: true,
    colors: ["#1a1d26", "#7a8ab0", "#6a5a80", "#5a7a9a"],
    vars: {},
  },
  midnight: {
    name: "Midnight",
    dark: true,
    colors: ["#000000", "#5a7a9a", "#4a5565", "#4a5a72"],
    vars: {},
  },
  "gruvbox-dark": {
    name: "Gruvbox Dark",
    dark: true,
    colors: ["#1d2021", "#fe8019", "#83a598", "#d3869b"],
    vars: {},
  },
  "ink-dark": {
    name: "Ink Dark",
    dark: true,
    colors: ["#111720", "#91b6ee", "#89c5aa", "#b9a0e2"],
    vars: {},
  },
  clean: {
    name: "Clean",
    dark: false,
    colors: ["#ffffff", "#0580c4", "#007aff", "#5ac8fa"],
    vars: {},
  },
  terracotta: {
    name: "Terracotta",
    dark: false,
    colors: ["#f4f1ec", "#b06a48", "#5c2860", "#3a6a9b"],
    vars: {},
  },
  "gruvbox-light": {
    name: "Gruvbox Light",
    dark: false,
    colors: ["#f9f5d7", "#af3a03", "#076678", "#8f3f71"],
    vars: {},
  },
  sage: {
    name: "Sage",
    dark: false,
    colors: ["#f0f2ec", "#6a7d5a", "#4a3860", "#3a6a7a"],
    vars: {},
  },
  "paper-light": {
    name: "Paper Light",
    dark: false,
    colors: ["#ffffff", "#1f62d0", "#1a7f37", "#7a45c8"],
    vars: {},
  },
};

// TODO(rename->picot): cookie key kept as `pi-studio-theme` for backward compat — changing it would reset all existing users' theme preference.
const THEME_COOKIE = "pi-studio-theme";
const THEME_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365 * 10; // 10 years

function readThemeCookie() {
  try {
    const cookies = document.cookie ? document.cookie.split("; ") : [];
    for (const entry of cookies) {
      const eq = entry.indexOf("=");
      if (eq === -1) continue;
      const name = entry.slice(0, eq);
      if (name !== THEME_COOKIE) continue;
      const raw = entry.slice(eq + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  } catch {
    // document.cookie can throw in sandboxed contexts; treat as missing.
  }
  return null;
}

function writeThemeCookie(themeId) {
  try {
    const value = encodeURIComponent(themeId);
    // biome-ignore lint/suspicious/noDocumentCookie: Cookie Store API is async and not suitable for synchronous theme persistence
    document.cookie = `${THEME_COOKIE}=${value}; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax`;
  } catch {
    // ignore — same fallback as the read path
  }
}

// One-time migration: lift any previously saved value out of the per-origin
// localStorage and into the cross-port cookie. Old key is left in place so
// downgrades stay readable; new writes always go to the cookie.
function migrateLegacyLocalStorageValue() {
  try {
    if (readThemeCookie()) return;
    const legacy = localStorage.getItem(THEME_COOKIE);
    if (legacy) writeThemeCookie(legacy);
  } catch {
    // localStorage may be unavailable; nothing to migrate
  }
}

migrateLegacyLocalStorageValue();

export function applyTheme(themeId, options) {
  const root = document.documentElement;
  const id = themes[themeId] ? themeId : "night";
  const apply = () => {
    root.setAttribute("data-theme", id);
    writeThemeCookie(id);
  };
  const origin = options?.origin;
  if (origin && Number.isFinite(origin.x) && Number.isFinite(origin.y)) {
    withViewTransition(apply, origin);
  } else {
    withViewTransition(apply);
  }
}

/**
 * Fallback-first View Transitions wrapper. Synchronously runs `apply()` when
 * `document.startViewTransition` is missing or the user prefers reduced
 * motion; otherwise records the click origin (center fallback) into CSS
 * custom properties and routes through the native transition. Callers may
 * omit the origin entirely to retain the documented 50%/50% center fallback.
 */
export function withViewTransition(apply, origin) {
  const root = document.documentElement;
  const supportsTransition =
    typeof document !== "undefined" && typeof document.startViewTransition === "function";
  const prefersReducedMotion =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!supportsTransition || prefersReducedMotion) {
    apply();
    return;
  }
  const x = origin && Number.isFinite(origin.x) ? `${origin.x}px` : "50%";
  const y = origin && Number.isFinite(origin.y) ? `${origin.y}px` : "50%";
  root.style.setProperty("--theme-transition-x", x);
  root.style.setProperty("--theme-transition-y", y);
  document.startViewTransition(apply);
}

export function getCurrentTheme() {
  const saved = readThemeCookie();
  if (saved === "dark") return "night";
  if (saved === "light") return "terracotta";
  if (saved && themes[saved]) return saved;
  if (window.matchMedia?.("(prefers-color-scheme: light)").matches) return "terracotta";
  return "night";
}

// Track OS theme changes only when the user hasn't picked a theme yet.
// As soon as a cookie exists (set by applyTheme) this listener becomes a
// no-op, so the user's explicit choice wins.
if (!readThemeCookie()) {
  window.matchMedia?.("(prefers-color-scheme: light)").addEventListener("change", (e) => {
    if (!readThemeCookie()) {
      const root = document.documentElement;
      root.setAttribute("data-theme", e.matches ? "terracotta" : "night");
    }
  });
}
