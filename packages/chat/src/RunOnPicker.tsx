import { Check, ChevronDown, Monitor, Smartphone } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import "./chat.css";

/**
 * Which of the person's machines answers a new message.
 *
 * A conversation is one file on the account, and any of the person's own
 * computers running Hook can run its turn. This little control in the composer
 * row says where the next message goes: this device (the default), or one of
 * the account's hosts that is online right now. A host that is off is not
 * offered — sending to it would only fall back here.
 *
 * It belongs to the device, not the conversation: a phone that hands its work
 * to the laptop keeps doing so until told otherwise.
 */
export interface RunOnMachine {
  id: string;
  name: string;
  canHost: boolean;
  hostOnline: boolean;
  remoteAllowed: boolean;
}

export interface RunOnPickerProps {
  /** The chosen machine, or null to run on this device. */
  value: string | null;
  /** This device's own id, so the same machine is not offered twice. */
  selfId: string;
  machines: RunOnMachine[];
  onPick: (deviceId: string | null) => void;
  /** Signed out, or the relay is offline: the control still shows "This device". */
  disabled?: boolean;
}

export function RunOnPicker({
  value,
  selfId,
  machines,
  onPick,
  disabled = false,
}: RunOnPickerProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // Only a host that is on right now, and never this device: a machine that is
  // offline cannot take a turn, and this one is already where the message is.
  const hosts = useMemo(
    () =>
      machines.filter(
        (machine) =>
          machine.id !== selfId &&
          machine.canHost &&
          machine.hostOnline &&
          machine.remoteAllowed,
      ),
    [machines, selfId],
  );
  const current = hosts.find((machine) => machine.id === value) ?? null;

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  // A chosen host that is no longer there reads as this device: the choice was
  // made for a machine that is off, and the next message simply runs here.
  const label = current ? current.name : "This device";

  return (
    <div className="run-on" ref={root}>
      <button
        type="button"
        className={`run-on-btn${open ? " is-open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={
          current
            ? `Next message runs on ${current.name}`
            : "Next message runs on this device"
        }
        onClick={() => setOpen((was) => !was)}
      >
        {current ? (
          <Monitor strokeWidth={1.9} size={13} />
        ) : (
          <Smartphone strokeWidth={1.9} size={13} />
        )}
        <span className="run-on-name">{label}</span>
        <ChevronDown strokeWidth={2} size={14} />
      </button>
      {open ? (
        <div className="run-on-panel" role="listbox" aria-label="Run on">
          <button
            type="button"
            role="option"
            aria-selected={!current}
            className={`run-on-row${!current ? " is-active" : ""}`}
            onClick={() => {
              close();
              onPick(null);
            }}
          >
            <span className="run-on-row-name">This device</span>
            {!current ? <Check strokeWidth={2.4} size={15} /> : null}
          </button>
          {hosts.map((host) => {
            const active = current?.id === host.id;
            return (
              <button
                type="button"
                role="option"
                key={host.id}
                aria-selected={active}
                className={`run-on-row${active ? " is-active" : ""}`}
                onClick={() => {
                  close();
                  onPick(host.id);
                }}
              >
                <span className="run-on-row-name">{host.name}</span>
                {active ? <Check strokeWidth={2.4} size={15} /> : null}
              </button>
            );
          })}
          {hosts.length === 0 ? (
            <p className="run-on-empty">
              No other computer is running Hook right now.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
