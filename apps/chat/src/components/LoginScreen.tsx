import { openExternal } from "../lib/bridge";
import { isMac } from "../lib/utils";
import { useChatStore } from "../store/useChatStore";
import { HookMark, SignInCard, WindowControls } from "@hook/ui";

/**
 * The window before there is an account — or instead of one.
 *
 * Hook runs on its own. Signing in is what buys the things that have to travel:
 * chats, settings and model providers on the other devices, Workspace, and the
 * models and credits Hook itself serves. Anyone who does not want that — and
 * brings their own provider — chooses the second button and keeps everything on
 * this computer, with no request to hookcode.io at all.
 */
export function LoginScreen({ maximized }: { maximized: boolean }) {
  const auth = useChatStore((s) => s.auth);
  const busy = useChatStore((s) => s.authBusy);
  const error = useChatStore((s) => s.authError);
  const signIn = useChatStore((s) => s.signIn);
  const cancel = useChatStore((s) => s.cancelSignIn);
  const useLocally = useChatStore((s) => s.useLocally);

  const pending = auth?.state === "pending";
  const checking = auth === null;

  return (
    <div className="login-screen" data-maximized={maximized}>
      <header className="login-head" data-tauri-drag-region>
        <div className="login-wordmark" data-tauri-drag-region>
          <HookMark />
          <span>Hook</span>
        </div>
        {!isMac && <WindowControls />}
      </header>

      <main className="login-main">
        <SignInCard
          surface={false}
          state={checking ? "checking" : pending ? "pending" : "idle"}
          code={auth?.state === "pending" ? (auth.userCode ?? undefined) : undefined}
          busy={busy}
          error={error ?? undefined}
          signInLabel="Sign in to sync"
          title={pending ? undefined : "Sign in, or stay on this computer"}
          copy={
            pending
              ? undefined
              : "Signing in puts your chats, settings and model providers on all your devices, and unlocks Hook's own models and your credits. Hook works without it: a computer with no account keeps everything local and talks to no server of ours."
          }
          hint="This window finishes by itself as soon as you approve."
          onSignIn={() => void signIn()}
          onOpenPage={
            pending && auth.verificationUrl
              ? () => void openExternal(auth.verificationUrl!)
              : undefined
          }
          onCancel={() => void cancel()}
          secondaryAction={
            pending ? undefined : (
              <div className="login-local">
                <button
                  className="btn btn-ghost login-local-button"
                  onClick={() => void useLocally(true)}
                  disabled={busy}
                >
                  Continue without an account
                </button>
                <p className="login-local-note">
                  Everything stays on this computer and nothing is sent to
                  hookcode.io. Bring your own model provider in Settings to
                  chat; sync, Workspace and your other computers stay off until
                  you sign in.
                </p>
              </div>
            )
          }
          alternate={{
            label: "Need an account? Join the list",
            onClick: () => void openExternal("https://hookcode.io/"),
          }}
        />
      </main>

      <footer className="login-foot">
        <span>Hook · open models, your keys</span>
        <span>hookcode.io</span>
      </footer>
    </div>
  );
}
