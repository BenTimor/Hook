/**
 * The page's shell: the account, then Workspace.
 *
 * The desktop's `App` does this inside a window — it reads the account, paints
 * the stored palette and draws the sign-in card. A page needs the same three
 * things and no window chrome, so the order is copied here rather than a second
 * `App` being grown in the product's tree.
 */

import { useEffect, useState } from "react";
import { SignInCard, WorkspaceMark, applyTheme } from "@hook/ui";

import { Workspace } from "../../workspace/src/App";
import { api, onAuthEvent, openExternal, type AuthView } from "../../workspace/src/lib/bridge";
import { stopPolling } from "../../workspace/src/store/useWorkspaceStore";

/** Where the chat product is, for the rail's Chat row. */
const CHAT_HREF = "https://chat.hookcode.io/";

export function WorkspaceRoot() {
  const [auth, setAuth] = useState<AuthView | null>(null);

  useEffect(() => {
    let alive = true;
    void api.authStatus().then((view) => {
      if (alive) setAuth(view);
    });
    // The palette this account chose, applied before Settings is ever opened.
    void api.getSettings().then((settings) => applyTheme(settings.theme));
    const off = onAuthEvent((view) => {
      if (alive) setAuth(view);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const signedIn = Boolean(auth?.signedIn);
  useEffect(() => {
    // Signed out, nothing is on screen to keep current, and a poll without a
    // token is a 401 every five seconds that nobody asked for.
    if (!signedIn) stopPolling();
  }, [signedIn]);

  if (!auth) {
    return <div className="shell" data-maximized="true" aria-busy="true" />;
  }

  if (!auth.signedIn) {
    return (
      <div className="shell ws-signin-shell" data-maximized="true">
        <header className="ws-drag">
          <span className="ws-drag-title">Hook Workspace</span>
        </header>
        <main className="ws-signin">
          <SignInCard
            title="Hook Workspace"
            mark={<WorkspaceMark />}
            copy="Projects, boards, tasks and documents — shared with the same account as Hook, and synced between your computers. New here? Signing in creates your account."
            signInLabel="Sign in with your Hook account"
            state={auth.state === "pending" && auth.userCode ? "pending" : "idle"}
            code={auth.userCode ?? undefined}
            error={auth.message ?? undefined}
            hint="Approve it on hookcode.io, on this computer or any other — the account is the same one Hook uses."
            onSignIn={() => void api.authLogin().then(setAuth)}
            onOpenPage={
              auth.verificationUrl
                ? () => void openExternal(auth.verificationUrl as string)
                : undefined
            }
            onCancel={() => void api.authCancelLogin().then(setAuth)}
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
