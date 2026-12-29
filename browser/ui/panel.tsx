/**
 * The Hook chat panel, mounted into `chrome://hook` and `chrome://hook-panel`.
 *
 * This is the Step 2 surface of docs/browser-poc-plan.md: not a browser-only
 * chat, but `ChatDock` from `packages/chat` on `packages/ui` tokens, built by
 * Vite into the static bundle the overlay serves from its pak. Chromium's own
 * WebUI pipeline is Lit and ships no React; rewriting the dock in Lit would fork
 * the surface all three Hook products share.
 *
 * Which transport it gets is decided here, once: a running Hook app means the
 * user's real conversations (over mojom, through the app's loopback channel);
 * no app means a local conversation that says so.
 */
import { StrictMode, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

// The component, not the package index: `@hook/chat` also re-exports the
// preview, the machines list and the remote-chat picker, and a WebUI bundle is
// a committed file, so it carries only what this page draws.
import { ChatDock } from "../../packages/chat/src/ChatDock";
import { SignInCard, applyTheme, cachedTheme, type SignInCardProps } from "@hook/ui";
import "@hook/ui/tokens.css";

import { mountSettings } from "./settings";

import { serveCode } from "./code";
import { activeTab, hookHandler, type HookPageHandler } from "./mojom";
import { channelTransport, localTransport } from "./transport";
import "./panel.css";

const NO_APP = "Hook is not running on this computer.";

/**
 * The sign-in card, mounted by `hook.ts` when the page has no session.
 *
 * Exported from this bundle rather than built as a second one: Vite would split
 * the React runtime into a chunk the pak would also have to carry, and a WebUI
 * resource is addressed by a path, not by a chunk graph.
 *
 * The flow belongs to the page, not to the card: `chrome://hook` is what can ask
 * the browser process for the state and poll the running app's channel, and the
 * card is only the face of it.
 */
export interface MountedSignIn {
  update(props: SignInCardProps): void;
}

export function mountSignIn(
  host: HTMLElement,
  props: SignInCardProps,
): MountedSignIn {
  const root = createRoot(host);
  const draw = (next: SignInCardProps) => {
    root.render(
      <StrictMode>
        <SignInCard {...next} />
      </StrictMode>,
    );
  };
  draw(props);
  return { update: draw };
}

/**
 * What a page read means, said where the question is typed.
 *
 * The dock can read the tab it is attached to, and any other tab of this
 * browser, on demand — which is a real thing to tell someone before they type,
 * not after. The line names the page it would read (an address is concrete; "a
 * page" is not), and the `?` opens the one paragraph a person needs: what
 * travels with every message, what only travels when the answer needs it, and
 * that a read ends up in the conversation's history.
 *
 * It is drawn only when a Hook host is answering. A dock that cannot read
 * anything should not advertise reading.
 */
function ReadNotice({ handler }: { handler: HookPageHandler }) {
  const [domain, setDomain] = useState("");
  const [open, setOpen] = useState(false);
  const popover = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);

  // The address is decoration, so a failed read leaves the line plain rather
  // than showing an error nobody can act on.
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      try {
        const { tabs } = await handler.getTabs();
        const tab = activeTab(tabs);
        if (live) setDomain(tab?.domain ?? "");
      } catch {
        if (live) setDomain("");
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener("focus", refresh);
    };
  }, [handler]);

  // A popover is dismissed the way every other one is: Esc, or a click outside.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && popover.current?.contains(target)) return;
      if (target && button.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  return (
    <div className="read-notice">
      <span className="read-notice-line">
        <span className="read-notice-dot" aria-hidden="true" />
        I can read this page{domain ? ` — ${domain}` : ""}
      </span>
      <button
        ref={button}
        type="button"
        className="read-notice-help"
        aria-label="What reading this page means"
        aria-expanded={open}
        aria-controls={open ? "read-notice-note" : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        ?
      </button>
      {open ? (
        <div
          ref={popover}
          id="read-notice-note"
          className="read-notice-popover"
          role="dialog"
          aria-label="What reading this page means"
        >
          <h2>Reading pages</h2>
          <p>
            Every message carries the tab you are on: its id, title, address, and
            anything you have highlighted.
          </p>
          <p>
            The page&rsquo;s text is only read when the answer needs it — for
            example when you ask about &ldquo;this page&rdquo;. I read the tab as
            it is at that moment, and I can read your other open tabs by id.
          </p>
          <p className="read-notice-warn">
            Whatever I read stays in this conversation&rsquo;s history, and
            syncs with it if cloud sync is on.
          </p>
          <button
            type="button"
            className="read-notice-close"
            onClick={() => {
              setOpen(false);
              button.current?.focus();
            }}
          >
            Got it
          </button>
        </div>
      ) : null}
    </div>
  );
}

// How long the dock keeps asking for a channel before it settles for the local
// conversation: 20 x 1.5 s. The browser launches its host on demand and a fresh
// Windows process takes a second or two to bind, so the first answer is often
// "not yet" — and a panel that turns that into a permanent mock is a panel that
// says "Hook is not listening on this computer" to someone looking at Hook.
const CONNECT_ATTEMPTS = 20;
const CONNECT_DELAY_MS = 1500;

async function boot(): Promise<void> {
  // chrome://hook-settings: the browser's Settings page for Hook. Its own
  // document (settings.html) and the same bundle; the page draws itself.
  if (location.host === "hook-settings") {
    const settings = document.getElementById("settings");
    if (settings) await mountSettings(settings);
    return;
  }

  const host = document.getElementById("dock");
  if (!host) return;

  // The first frame is painted in the last theme this page saw; the host's
  // settings answer the real one a moment later (syncTheme below).
  applyTheme(cachedTheme());

  const root = createRoot(host);
  // chrome://hook-panel and chrome://hook serve one bundle. Only the panel has
  // something above it to close; in a tab the pane is the page.
  const inPanel = location.host === "hook-panel";
  const draw = (
    transport: ReturnType<typeof channelTransport> | ReturnType<typeof localTransport>,
    notice?: ReactNode,
  ) => {
    root.render(
      <StrictMode>
        <ChatDock
          transport={transport}
          notice={notice}
          open
          onClose={
            inPanel
              ? () => {
                  void handler?.closeUI();
                }
              : undefined
          }
          suggestions={[
            "What is this page for?",
            "Which tab am I on?",
            "What is left in Step 1?",
          ]}
          blurb="The chat from Hook, in the browser."
          onOpenSettings={() => {
            window.open("chrome://hook-settings/", "_blank");
          }}
        />
      </StrictMode>,
    );
  };

  const handler = await hookHandler();
  if (!handler) {
    draw(localTransport(NO_APP));
    return;
  }

  // Before connecting, and not gated on a session: a script the host queues for
  // this browser should have somewhere to run whatever the dock is showing.
  // Registering is what makes this page the browser's sandbox; a page that never
  // registers is a browser the host answers with its own.
  void serveCode();

  // A side panel entry stays hidden until its page says it is ready; in a tab
  // this is a no-op. Said before connecting, or the panel would stay hidden for
  // as long as the retry loop runs.
  handler.showUI();

  // Theme comes from the host's own settings (the same theme the browser's
  // Settings page writes). Cheap enough to re-read whenever the page regains
  // focus, which is the moment a change made in the settings tab arrives here.
  const syncTheme = () => {
    void handler
      .getPreferences?.()
      .then(({ json, error }) => {
        if (error || !json) return;
        const theme = (JSON.parse(json) as { theme?: string }).theme;
        if (theme) applyTheme(theme);
      })
      .catch(() => {});
  };
  syncTheme();
  window.addEventListener("focus", syncTheme);

  // Draw immediately, then keep asking: the dock is a live surface and a stale
  // descriptor, a host that is still starting or a restart with a new port are
  // all answered by asking again a moment later (`docs/browser-host.md`).
  draw(localTransport("Starting Hook…"));
  let reason = "";
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    try {
      const channel = await handler.getChannel();
      if (channel.available) {
        draw(channelTransport(handler), <ReadNotice handler={handler} />);
        return;
      }
      reason = channel.reason || "";
    } catch (failure) {
      // A mojo call can reject while the page is still binding its handler. That
      // is a "not yet", not the end of the dock.
      reason = String(failure);
    }
    // Nothing will ever answer: a refused launch is not a slow launch.
    if (attempt > 0 && /not installed|not running/i.test(reason)) break;
    await new Promise((done) => setTimeout(done, CONNECT_DELAY_MS));
  }
  draw(localTransport(reason || NO_APP));
}

void boot();
