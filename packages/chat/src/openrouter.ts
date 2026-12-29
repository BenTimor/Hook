import type { OpenRouterFlow } from "./ModelProviders";

const AUTHORIZE_URL = "https://openrouter.ai/auth";
const EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function challengeFor(verifier: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("This browser cannot complete the OpenRouter sign-in. Add OpenRouter with an API key instead.");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/**
 * The headless "Connect with OpenRouter" flow for a browser tab or phone WebView:
 * OpenRouter shows a code after the person approves, and that code is exchanged
 * here for a normal API key. No client secret exists; PKCE is the proof.
 */
export async function startOpenRouterHeadless(): Promise<OpenRouterFlow> {
  const verifier = randomVerifier();
  const challenge = await challengeFor(verifier);
  const url =
    `${AUTHORIZE_URL}?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&key_label=Hook`;
  return {
    url,
    submit: async (rawCode: string): Promise<string> => {
      const code = rawCode.trim();
      if (!code) throw new Error("Paste the code OpenRouter showed you.");
      let response: Response;
      try {
        response = await fetch(EXCHANGE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
        });
      } catch {
        throw new Error("Could not reach OpenRouter. Check your connection and try again.");
      }
      if (!response.ok) {
        throw new Error(
          response.status === 429
            ? "OpenRouter is busy right now. Wait a moment and try again."
            : "OpenRouter did not accept that sign-in code. Start again and use a new code.",
        );
      }
      const body = (await response.json().catch(() => null)) as { key?: unknown } | null;
      const key = typeof body?.key === "string" ? body.key.trim() : "";
      if (!key) throw new Error("OpenRouter returned no key. Try again.");
      return key;
    },
  };
}
