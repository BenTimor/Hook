/**
 * Hook's palette.
 *
 * The setting is this product's (`settings.rs::theme`), but the window has to
 * be painted before that read finishes, so the last choice is cached here. The
 * backend is still the source of truth: every settings read calls
 * `applyTheme`, and the cache only supplies the first frame.
 */
export type Theme = "light" | "dark";

const CACHE_KEY = "hook.theme";

export function cachedTheme(): Theme {
  try {
    return window.localStorage.getItem(CACHE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function applyTheme(theme: string | null | undefined): Theme {
  const value: Theme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = value;
  try {
    window.localStorage.setItem(CACHE_KEY, value);
  } catch {
    // A window that refuses storage still gets the palette for this session.
  }
  return value;
}
