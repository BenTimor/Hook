/**
 * The page's shell: the account, then Workspace.
 *
 * The desktop's `App` does this inside a window — it reads the account, paints
 * the stored palette and draws the sign-in card. A page needs the same three
 * things and no window chrome, so the order is copied here rather than a second
 * `App` being grown in the product's tree.
 */

import { useEffect, useState } from "react";
import { InstallCta, SignInCard, WorkspaceMark, applyTheme } from "@hook/ui";
import { reloadOnAccountChange, takeSignupError } from "@hook/account";

import { Workspace } from "../../workspace/src/App";
import { api, openExternal, type AuthView } from "../../workspace/src/lib/bridge";
import { stopPolling } from "../../workspace/src/store/useWorkspaceStore";

/** Where the chat product is, for the rail's Chat row. */
const CHAT_HREF = "https://chat.hookcode.io/";

/** Where the installed Workspace is described and downloaded. */
const WORKSPACE_PAGE = "https://hookcode.io/workspace";

export function WorkspaceRoot() {
  const [auth, setAuth] = useState<AuthView | null>(null);
  const [busy, setBusy] = useState(false);
  const [callbackError, setCallbackError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const error = takeSignupError();
    if (error) setCallbackError(error);
    void api.authStatus().then((view) => {
      if (!alive) return;
      setAuth(view);
      // The palette this account chose, applied before Settings is opened.
      void api.getSettings().then((settings) => applyTheme(settings.theme));
    });
    const stop = reloadOnAccountChange();
    function restore(event: PageTransitionEvent) { if (event.persisted) setBusy(false); }
    window.addEventListener("pageshow", restore);
    return () => {
      alive = false;
      stop();
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  const signedIn = Boolean(auth?.signedIn);
  useEffect(() => {
    // Signed out, nothing is on screen to keep current, and a poll without a
    // token is a 401 every five seconds that nobody asked for.
    if (!signedIn) stopPolling();
  }, [signedIn]);

  async function signIn() {
    setCallbackError(null);
    setBusy(true);
    const result = await api.authLogin();
    setAuth(result);
    if (result.message) setBusy(false);
  }

  if (!auth) {
    return <div className="shell" data-maximized="true" aria-busy="true" />;
  }

  if (!auth.signedIn) {
    return (
      <div className="shell ws-signin-shell" data-maximized="true">
        <header className="ws-drag">
          <span className="ws-drag-title">Hook Workspace</span>
        </header>
        <main className="ws-signin ws-signin-web">
          <SignInCard
            title="Hook Workspace"
            mark={<WorkspaceMark />}
            copy="Projects, boards, tasks and documents — shared with the same account as Hook, and synced between your computers. New here? Signing in creates your account."
            signInLabel="Sign in with Google"
            state="idle"
            busy={busy}
            error={callbackError ?? auth.message ?? undefined}
            onSignIn={() => void signIn()}
            // A guest deciding whether to sign in should also see that this
            // product has a window of its own, on the computer the tab is on.
            secondaryAction={
              <InstallCta
                href={WORKSPACE_PAGE}
                label="Get Hook Workspace for desktop"
                shape="pill"
              />
            }
          />
        </main>
      </div>
    );
  }

  return (
    <Workspace
      // A different account is a different tree; nothing from the last one may
      // be on screen while the new bootstrap runs.
      key={auth.email ?? "account"}
      auth={auth}
      setAuth={setAuth}
      // A page is never "maximized": the shell drops its rounded corners and
      // hairline, which is what a window that fills the screen does.
      maximized
      windowControls={false}
      // The dock needs an engine beside it; this product has the chat tab.
      chat={false}
      onChat={() => void openExternal(CHAT_HREF)}
    />
  );
}
