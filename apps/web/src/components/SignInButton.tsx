import { useEffect, useState } from "react";
import { LogIn } from "lucide-react";
import { startWebSignIn } from "@hook/account";

/**
 * The guest's way in, in the pane's top-right corner.
 *
 * A guest can talk to their own endpoint without an account, so the way into
 * the account is a corner of the pane the conversation already has rather than
 * a card in the middle of an empty chat: it stays where it is while a first
 * message is written, and it names itself in full. A tab that cannot open
 * Google says so in the composer's error line, which is where this page puts
 * every other failure.
 */
export function SignInButton({ onError }: { onError: (message: string | null) => void }) {
  const [busy, setBusy] = useState(false);

  // Coming back to the page from Google's sheet: the browser restores it from
  // its cache with `busy` still set, and the button would never come back.
  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted) setBusy(false);
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  async function signIn() {
    setBusy(true);
    onError(null);
    try {
      await startWebSignIn();
    } catch {
      onError("We couldn’t open Google sign-in. Please try again.");
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="btn btn-primary pane-signin"
      onClick={() => void signIn()}
      disabled={busy}
      aria-busy={busy}
    >
      <LogIn strokeWidth={1.9} aria-hidden="true" />
      {busy ? "Opening Google…" : "Sign in with Google"}
    </button>
  );
}
