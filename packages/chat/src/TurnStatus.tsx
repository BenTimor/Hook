import { Monitor } from "lucide-react";

import "./chat.css";

/**
 * The line that says which machine is answering this conversation's turn.
 *
 * A conversation is one file on the account, and more than one of the person's
 * machines can run it. While another machine holds the turn's lease this says
 * so, so nobody sits waiting on a reply their phone is not writing. When that
 * machine stops renewing its lease the same line says it went away, and on a
 * machine that can take the turn over it says the reply continues here.
 *
 * Nothing is drawn for the machine that owns the turn (its own stream is what
 * the thread is showing) or when no lease is held.
 */
export interface TurnStatusProps {
  /** The machine running the turn, or null when nobody is. */
  ownerName?: string | null;
  /** Its lease is still live (it is running the turn right now). */
  live?: boolean;
  /** This machine holds the lease (or the chat has none). */
  mine?: boolean;
  /** This machine could take an abandoned turn over. */
  canAdopt?: boolean;
}

export function TurnStatus({
  ownerName,
  live = false,
  mine = true,
  canAdopt = false,
}: TurnStatusProps) {
  if (!ownerName || mine) return null;
  return (
    <div
      className="turn-status"
      role="status"
      data-live={live || undefined}
    >
      <Monitor strokeWidth={1.8} size={13} aria-hidden="true" />
      {live ? (
        <span>Running on {ownerName}</span>
      ) : canAdopt ? (
        <span>{ownerName} went away — continuing here</span>
      ) : (
        <span>{ownerName} went away</span>
      )}
    </div>
  );
}
