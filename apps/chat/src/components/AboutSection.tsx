import { AboutSection as SharedAboutSection } from "@hook/chat";

import { openExternal } from "../lib/bridge";

/** Where the license lives in the product. */
export function AboutSection({ version }: { version?: string }) {
  return (
    <SharedAboutSection
      version={version}
      onOpenUrl={(url) => void openExternal(url)}
    />
  );
}
