import type { ReactNode } from "react";
import {
  Brain,
  Cloud,
  Cpu,
  Info,
  Laptop,
  Layers,
  Puzzle,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";
import type { SettingsPage } from "@hook/ui";

export type SettingsPageId =
  | "general"
  | "conversations"
  | "account"
  | "models"
  | "memory"
  | "data"
  | "devices"
  | "extensions"
  | "about";

/**
 * The one page directory every Hook product's Settings uses.
 *
 * The order, groups, labels, icons and one-sentence descriptions belong to the
 * product family, not to a window: Hook's desktop Settings is the reference, and
 * Hook Web, Hook Workspace and the phone present the same names in the same
 * order. A host supplies the content it can offer; a page without content is
 * simply not listed.
 */
const DEFINITIONS: Record<
  SettingsPageId,
  { label: string; description: string; group: string; icon: ReactNode }
> = {
  general: {
    label: "General",
    description: "Appearance, and how much detail a conversation shows.",
    group: "Personal",
    icon: <SlidersHorizontal strokeWidth={1.8} />,
  },
  conversations: {
    label: "Conversations",
    description: "How a long conversation is kept small enough to keep going.",
    group: "Personal",
    icon: <Layers strokeWidth={1.8} />,
  },
  account: {
    label: "Account & Credits",
    description: "Your account and prepaid balance.",
    group: "Personal",
    icon: <UserRound strokeWidth={1.8} />,
  },
  models: {
    label: "Models",
    description: "Hook's model service and any endpoint you bring yourself.",
    group: "Personal",
    icon: <Cpu strokeWidth={1.8} />,
  },
  memory: {
    label: "Memory",
    description: "What Hook remembers between conversations.",
    group: "Your data",
    icon: <Brain strokeWidth={1.8} />,
  },
  data: {
    label: "Data & Sync",
    description: "Cloud sync and history from another assistant.",
    group: "Your data",
    icon: <Cloud strokeWidth={1.8} />,
  },
  devices: {
    label: "Devices & Projects",
    description: "Computers that can run work, and where this one keeps projects.",
    group: "Your machines",
    icon: <Laptop strokeWidth={1.8} />,
  },
  extensions: {
    label: "Extensions",
    description: "Install tools, commands and hooks from extensions you trust.",
    group: "Hook",
    icon: <Puzzle strokeWidth={1.8} />,
  },
  about: {
    label: "About",
    description: "Version, updates and the license Hook is offered under.",
    group: "Hook",
    icon: <Info strokeWidth={1.8} />,
  },
};

const ORDER: SettingsPageId[] = [
  "general",
  "conversations",
  "account",
  "models",
  "memory",
  "data",
  "devices",
  "extensions",
  "about",
];

/** Builds the page list in the canonical order, keeping only the chapters a host supplied. */
export function settingsPages(
  content: Partial<Record<SettingsPageId, ReactNode>>,
): SettingsPage[] {
  return ORDER.filter((id) => content[id] !== undefined && content[id] !== null).map(
    (id) => ({
      id,
      ...DEFINITIONS[id],
      content: content[id],
    }),
  );
}

export const SETTINGS_PAGE_IDS = ORDER;
