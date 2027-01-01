// The shared surface of Hook's design system. Every product imports from here
// so the family resemblance is enforced by the build, not by discipline.
export { HookMark } from "./HookMark";
export { WorkspaceMark } from "./WorkspaceMark";
export { WorkspaceIcon } from "./WorkspaceIcon";
export { WindowControls } from "./WindowControls";
export { isTauri, useWindowState, win } from "./window";
export { Dialog, TextFieldDialog } from "./Dialog";
export { ModelFallbackDialog } from "./ModelFallbackDialog";
export { SettingsLayout } from "./SettingsLayout";
export type { SettingsPage } from "./SettingsLayout";
export { Switch } from "./Switch";
export { ThemeChoice } from "./ThemeChoice";
export type { Theme } from "./theme";
export { applyTheme, cachedTheme } from "./theme";
export { InstallCta } from "./InstallCta";
export { SignInCard } from "./SignInCard";
export type { SignInCardProps, SignInState } from "./SignInCard";
