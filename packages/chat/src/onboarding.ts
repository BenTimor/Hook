interface ProviderSettings {
  providers?: { id?: string; baseUrl: string; model: string; hasKey: boolean }[];
}

export type OnboardingState = "loading" | "provider" | "complete" | "skipped" | "error";

export function connectedProvider<T extends ProviderSettings>(settings: T | null): NonNullable<T["providers"]>[number] | undefined {
  return settings?.providers?.find((provider) =>
    provider.hasKey && Boolean(provider.baseUrl.trim()) && Boolean(provider.model.trim()),
  );
}

/** An empty local list isn't an empty account until the credential sync finishes. */
export async function onboardingSettings<T extends ProviderSettings>(
  auth: { signedIn: boolean; cloudSync?: boolean | null },
  local: T,
  refresh: () => Promise<T>,
): Promise<T> {
  if (connectedProvider(local) || !auth.signedIn || auth.cloudSync === false) return local;
  return refresh();
}

/** Only a device preference, scoped to product and account; never a credential. */
export function onboardingSkipKey(product: "chat" | "workspace" | "mobile", auth: { signedIn: boolean; email?: string | null }): string {
  return `hook.${product}.provider-skipped.${auth.signedIn ? `account:${auth.email ?? ""}` : "local"}`;
}

export function providerSetupSkipped(key: string): boolean {
  try { return localStorage.getItem(key) === "true"; } catch { return false; }
}

export function rememberProviderSkip(key: string, skipped: boolean): void {
  try { if (skipped) localStorage.setItem(key, "true"); else localStorage.removeItem(key); } catch { /* The current session still works without storage. */ }
}

export function onboardingEntry(settings: ProviderSettings, skipped: boolean): OnboardingState {
  return connectedProvider(settings) ? "complete" : skipped ? "skipped" : "provider";
}
