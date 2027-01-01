/**
 * The chat product's shell, shared by the window and the tab.
 *
 * `window.css` (beside this file, one level up) is the stylesheet for it: the
 * classes these components render are the desktop window's own, so a product
 * cannot draw a second, slightly different sidebar.
 */
export { AppRail, type AppRailAction, type AppRailProfile, type AppRailProps, type AppRailSpace } from "./AppRail";
export { ChatList } from "./ChatList";
export { ChatRow, type RowActions } from "./ChatRow";
export { Hero } from "./Hero";
export { groupChats } from "./types";
export type { ShellChat, ShellGroup, ShellHit, ShellSuggestion } from "./types";
