import { PlugZap } from "lucide-react";

/**
 * The one explanation a person needs when nothing can answer: no provider of
 * their own, and no Hook models to spend credits on. It sits above a disabled
 * composer, so the two ways forward — the guided provider setup and the Models
 * settings page — are one click away.
 */
export function ProviderNeeded({
  onSetUp,
  onOpenSettings,
  note,
}: {
  /** Reopen the interactive provider onboarding (products that have one). */
  onSetUp?: () => void;
  /** Open Settings on the Models page. */
  onOpenSettings?: () => void;
  note?: string;
}) {
  return (
    <div className="provider-needed" role="status">
      <span className="provider-needed-mark" aria-hidden="true">
        <PlugZap size={18} strokeWidth={1.8} />
      </span>
      <div className="provider-needed-copy">
        <strong>Add a model provider to start chatting</strong>
        <span>
          {note ?? "Connect your own provider with an API key, or use Hook's models with credits."}
        </span>
      </div>
      {onSetUp || onOpenSettings ? (
        <div className="provider-needed-actions">
          {onSetUp ? (
            <button type="button" className="btn btn-primary" onClick={onSetUp}>
              Set up a provider
            </button>
          ) : null}
          {onOpenSettings ? (
            <button type="button" className="btn" onClick={onOpenSettings}>
              Open Settings
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
