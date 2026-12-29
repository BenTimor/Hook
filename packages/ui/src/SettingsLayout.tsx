import { useEffect, useRef, useState, type ReactNode } from "react";

export interface SettingsPage {
  /** Stable id, also what is remembered between openings. */
  id: string;
  label: string;
  /** A short sentence under the nav, never a paragraph. */
  description?: string;
  group: string;
  icon?: ReactNode;
  content: ReactNode;
}

/**
 * The two-pane shape every product's Settings uses: grouped categories on the
 * left, one subject on the right. The page is remembered per product, so
 * reopening Settings lands where the person left it.
 *
 * It draws only. A host supplies the modal around it and the product's pages;
 * account, sync and model behaviour stay in the product.
 */
export function SettingsLayout({
  pages,
  storageKey = "hook.settings.page",
  ariaLabel = "Settings",
  initialPage = null,
}: {
  pages: SettingsPage[];
  storageKey?: string;
  ariaLabel?: string;
  /** A page to land on when a link outside Settings asked for one ("Models"). */
  initialPage?: string | null;
}) {
  const first = pages[0]?.id ?? "";
  const [active, setActive] = useState(() => {
    if (initialPage && pages.some((page) => page.id === initialPage)) return initialPage;
    if (typeof window === "undefined") return first;
    try {
      const saved = window.localStorage.getItem(storageKey);
      return pages.some((page) => page.id === saved) ? saved! : first;
    } catch {
      return first;
    }
  });

  const selected = pages.find((page) => page.id === active) ?? pages[0];
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [selected?.id]);

  const groups: { label: string; pages: SettingsPage[] }[] = [];
  for (const page of pages) {
    const group = groups.find((candidate) => candidate.label === page.group);
    if (group) group.pages.push(page);
    else groups.push({ label: page.group, pages: [page] });
  }

  const choose = (id: string) => {
    setActive(id);
    try {
      window.localStorage.setItem(storageKey, id);
    } catch {
      // A private window still works; it only forgets the page.
    }
  };

  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label={ariaLabel}>
        {groups.map((group) => (
          <div className="settings-nav-group" key={group.label}>
            <span className="settings-nav-group-label">{group.label}</span>
            {group.pages.map((page) => (
              <button
                key={page.id}
                type="button"
                className="settings-nav-button"
                data-active={page.id === selected?.id}
                aria-current={page.id === selected?.id ? "page" : undefined}
                onClick={() => choose(page.id)}
              >
                {page.icon}
                <span>{page.label}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>

      <div
        className="settings-content"
        role="region"
        aria-label={selected?.label ?? ariaLabel}
        ref={content}
      >
        {selected?.description ? (
          <p className="settings-intro">{selected.description}</p>
        ) : null}
        {selected?.content}
      </div>
    </div>
  );
}
