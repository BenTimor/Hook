import { useEffect, useState } from "react";
import { startWebSignIn } from "@hook/account";

export function SignInCard({ error: initialError }: { error?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);

  useEffect(() => {
    function restore(event: PageTransitionEvent) { if (event.persisted) setBusy(false); }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      await startWebSignIn();
    } catch {
      setError("We couldn’t open Google sign-in. Please try again.");
      setBusy(false);
    }
  }

  return (
    <div>
      <button type="button" className="btn btn-primary" onClick={() => void signIn()} disabled={busy} aria-busy={busy}>
        {busy ? "Opening Google…" : "Sign in with Google"}
      </button>
      {error && <p className="provider-help bad" role="alert">{error}</p>}
    </div>
  );
}
