import type { ReactNode } from "react";

import { HookMark } from "@hook/ui";

/**
 * One space the rail can switch to: Hook Chat, Hook Workspace, and whatever
 * comes after them.
 */
export interface AppRailSpace {
  id: string;
  /** The name under the icon, and the word a screen reader hears: "Chat". */
  label: string;
  icon: ReactNode;
  active?: boolean;
  /** Shown beside the name in the tooltip: "Ctrl+1" or "⌘1". */
  shortcut?: string;
  /** A count drawn on the icon (pending invites, running agents). */
  badge?: number;
  onSelect: () => void;
}

/** A control at the bottom of the rail: Settings, or the account. */
export interface AppRailAction {
  label: string;
  icon: ReactNode;
  active?: boolean;
  onSelect: () => void;
}

/** The account control: a disc with the person's initials. */
export interface AppRailProfile {
  /** The tooltip: "Account & Credits". */
  label: string;
  initials: string;
  active?: boolean;
  onSelect: () => void;
}

export interface AppRailProps {
  spaces: AppRailSpace[];
  settings?: AppRailAction;
  profile?: AppRailProfile;
}

/**
 * The app rail: the narrow strip of spaces at the leading edge of the window.
 *
 * It is the one place the products are chosen — Chat, Workspace — with the
 * controls nobody thinks of as a place (Settings, the account) at the bottom.
 * Each space is its icon with its name under it, and the two draw from one
 * family (one stroke, one weight), so neither reads as a different app's logo
 * dropped beside a glyph. The Hook mark above them is the window's brand.
 *
 * Which column is beside it belongs to the space that is open: the chat list
 * for Chat, the project tree for Workspace.
 *
 * Prop-driven and store-free, like the rest of the shell: the desktop window
 * hands it its spaces and callbacks, and a tab that wants the same rail draws
 * the same component.
 */
export function AppRail({ spaces, settings, profile }: AppRailProps) {
  return (
    <nav className="app-rail" aria-label="Hook" data-tauri-drag-region>
      <span className="app-rail-mark" aria-hidden="true">
        <HookMark />
      </span>
      <div className="app-rail-group">
        {spaces.map((space) => (
          <button
            key={space.id}
            type="button"
            className="app-rail-space"
            data-active={space.active || undefined}
            title={space.shortcut ? `${space.label} (${space.shortcut})` : space.label}
            aria-current={space.active ? "page" : undefined}
            onClick={space.onSelect}
          >
            {space.icon}
            <span className="app-rail-label">
              {space.label}
              {space.badge ? (
                <span className="app-rail-badge">{space.badge > 99 ? "99+" : space.badge}</span>
              ) : null}
            </span>
          </button>
        ))}
      </div>
      <div className="app-rail-foot">
        {settings ? (
          <button
            type="button"
            className="app-rail-btn"
            data-active={settings.active || undefined}
            title={settings.label}
            aria-label={settings.label}
            onClick={settings.onSelect}
          >
            {settings.icon}
          </button>
        ) : null}
        {profile ? (
          <button
            type="button"
            className="app-rail-btn app-rail-account"
            data-active={profile.active || undefined}
            title={profile.label}
            aria-label={profile.label}
            onClick={profile.onSelect}
          >
            <span className="app-rail-avatar" aria-hidden="true">
              {profile.initials}
            </span>
          </button>
        ) : null}
      </div>
    </nav>
  );
}
