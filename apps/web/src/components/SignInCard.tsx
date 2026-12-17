import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import type { DeviceFlow, DeviceOutcome } from "../lib/signin";
import { startDeviceFlow, pollDeviceFlow } from "../lib/signin";

/**
 * The sign-in card, as the settings page draws it.
 *
 * The device flow, because it is the one the desktop app already uses and the
 * only one a page can complete without a redirect URI: the tab asks for a code,
 * shows it, the person approves it in the account they are already signed into,
 * and the tab collects a token by asking.
 *
 * **Nothing is opened automatically.** A popup a page opens by itself is blocked
 * by every browser and looks like an ad; the code and the link are shown, and the
 * person clicks.
 */
export function SignInCard({ onSignedIn }: { onSignedIn: (token: string) => void }) {
  const [flow, setFlow] = useState<DeviceFlow | null>(null);
  const [status, setStatus] = useState<"idle" | "starting" | "waiting" | "expired" | "failed">(
    "idle",
  );
  const [message, setMessage] = useState<string | null>(null);
  const poll = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (poll.current !== null) {
      window.clearInterval(poll.current);
      poll.current = null;
    }
  }, []);

  const start = useCallback(async () => {
    stop();
    setStatus("starting");
    setMessage(null);
    try {
      const started = await startDeviceFlow();
      setFlow(started);
      setStatus("waiting");
    } catch (error) {
      setStatus("failed");
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [stop]);

  useEffect(() => {
    if (status !== "waiting" || !flow) return;
    poll.current = window.setInterval(() => {
      void pollDeviceFlow(flow.deviceCode)
        .then((answer: DeviceOutcome) => {
          if (answer.status === "approved" && answer.token) {
            stop();
            onSignedIn(answer.token);
            return;
          }
          if (answer.status === "expired" || answer.status === "claimed") {
            stop();
            setStatus("expired");
          }
        })
        .catch((error: unknown) => {
          stop();
          setStatus("failed");
          setMessage(error instanceof Error ? error.message : String(error));
        });
    }, flow.interval * 1000);
    return stop;
  }, [status, flow, onSignedIn, stop]);

  useEffect(() => stop, [stop]);

  if (status === "idle" || status === "starting") {
    return (
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void start()}
        disabled={status === "starting"}
      >
        {status === "starting" ? "Starting…" : "Sign in with a code"}
      </button>
    );
  }

  if (!flow) return null;

  return (
    <div className="hook-web-account">
      <p className="hook-web-code" aria-label="Your sign-in code">
        {flow.userCode}
      </p>
      <p className="provider-help">
        Enter this code at{" "}
        <a href={flow.verificationUrl || "https://hookcode.io/authorize"} target="_blank" rel="noreferrer">
          {flow.verificationUrl || "hookcode.io/authorize"}
        </a>
        . This tab picks it up by itself.
      </p>
      {status === "waiting" ? (
        <p className="provider-help" aria-live="polite">
          <RefreshCw className="spin" strokeWidth={1.9} /> Waiting for approval…
        </p>
      ) : status === "expired" ? (
        <p className="provider-help bad">
          That code expired before it was approved.{" "}
          <button type="button" className="link-btn" onClick={() => void start()}>
            Try again
          </button>
        </p>
      ) : (
        <p className="provider-help bad">Sign-in failed. {message}</p>
      )}
    </div>
  );
}
