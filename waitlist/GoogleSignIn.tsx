import type { Profile } from "./onboarding";

const callbackErrors = new Map([
  ["cancelled", "Google sign-in was canceled. Try again whenever you’re ready."],
  ["expired", "Your sign-in session expired. Please try again."],
  ["unverified", "Please use a Google account with a verified email address."],
  ["failed", "We couldn’t complete Google sign-in. Please try again."],
]);

export function googleCallbackError(signup: string | null) {
  return signup ? callbackErrors.get(signup) ?? "" : "";
}

export function GoogleSignInButton({ onSignIn, busy, checking = false }: {
  onSignIn: () => void;
  busy: boolean;
  checking?: boolean;
}) {
  return (
    <button
      type="button"
      className="google-signin"
      onClick={onSignIn}
      disabled={checking || busy}
      aria-busy={checking || busy}
      aria-label={busy ? "Opening Google…" : "Sign in or sign up with Google"}
    >
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path fill="#4285F4" d="M21.6 12.23c0-.71-.06-1.39-.18-2.05H12v3.88h5.38a4.6 4.6 0 0 1-2 3.02v2.51h3.24c1.9-1.75 2.98-4.33 2.98-7.36Z" />
        <path fill="#34A853" d="M12 22c2.7 0 4.96-.9 6.62-2.41l-3.24-2.51c-.9.6-2.05.96-3.38.96-2.6 0-4.8-1.76-5.59-4.12H3.07v2.59A10 10 0 0 0 12 22Z" />
        <path fill="#FBBC05" d="M6.41 13.92A6 6 0 0 1 6.1 12c0-.67.11-1.32.31-1.92V7.49H3.07A10 10 0 0 0 2 12c0 1.61.39 3.14 1.07 4.51l3.34-2.59Z" />
        <path fill="#EA4335" d="M12 5.96c1.47 0 2.79.5 3.82 1.5l2.87-2.87A9.6 9.6 0 0 0 12 2a10 10 0 0 0-8.93 5.49l3.34 2.59A5.99 5.99 0 0 1 12 5.96Z" />
      </svg>
      <span className="google-signin-label">{busy ? "Opening Google…" : "Sign in / Sign up"}</span>
      <span className="google-signin-compact">{busy ? "Opening…" : "Sign in"}</span>
    </button>
  );
}

export async function startGoogleOnboarding(next?: string): Promise<{ profile: Profile } | { url: string } | { error: string }> {
  try {
    const response = await fetch("/api/waitlist/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "onboarding", next }),
      signal: AbortSignal.timeout(12000),
    });
    if (response.status === 503) {
      return { error: "Google sign-in is unavailable right now. Please try again later." };
    }
    if (response.ok) {
      const result = await response.json();
      if (result.authenticated && result.profile) return { profile: result.profile };
      if (typeof result.url === "string" && result.url) return { url: result.url };
    }
  } catch {
    // The same message covers timeouts and unreachable signup services.
  }
  return { error: "We couldn’t open Google sign-in. Please try again." };
}
