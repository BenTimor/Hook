import type { AuthView, CustomProvider, SettingsView } from "./types";

export type OnboardingState = "loading" | "provider" | "complete" | "error";

export function connectedProvider(settings: Pick<SettingsView, "providers"> | null): CustomProvider | undefined {
  return settings?.providers.find((provider) =>
    provider.hasKey && Boolean(provider.baseUrl.trim()) && Boolean(provider.model.trim()),
  );
}

/** An empty local list isn't an empty account until the credential sync finishes. */
export async function onboardingSettings(
  auth: Pick<AuthView, "signedIn" | "cloudSync">,
  local: SettingsView,
  refresh: () => Promise<SettingsView>,
): Promise<SettingsView> {
  if (connectedProvider(local) || !auth.signedIn || auth.cloudSync === false) return local;
  return refresh();
}
