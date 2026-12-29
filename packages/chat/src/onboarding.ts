interface ProviderSettings {
  providers?: { id?: string; baseUrl: string; model: string; hasKey: boolean }[];
}

/** The part of Hook's model catalogue that says whether anything is for sale. */
export interface ProviderCatalogue {
  providers?: { models?: unknown[] }[] | null;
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

/** Hook's own models are reachable: signed in, with a catalogue and a balance. */
export function hookModelsAvailable(catalogue: ProviderCatalogue | null | undefined): boolean {
  return Boolean(catalogue?.providers?.some((provider) => (provider.models?.length ?? 0) > 0));
}

/**
 * Whether a message can be answered at all: a personal provider is complete,
 * or Hook's own models are on offer. Both are enough on their own.
 */
export function chatAvailable(
  settings: ProviderSettings | null | undefined,
  catalogue: ProviderCatalogue | null | undefined,
): boolean {
  return Boolean(settings && connectedProvider(settings)) || hookModelsAvailable(catalogue);
}

/**
 * The first-run decision. A person who already has Hook models (credits) can
 * chat without adding a provider, so setup is complete for them too.
 */
export function onboardingEntry(
  settings: ProviderSettings,
  skipped: boolean,
  hookModels = false,
): OnboardingState {
  return connectedProvider(settings) || hookModels ? "complete" : skipped ? "skipped" : "provider";
}
