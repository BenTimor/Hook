import { Brain, Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import "./chat.css";

/**
 * The names offered when a model's card says nothing about its levels.
 *
 * `none` is not a level the endpoint has to know: it is sent as no level at all,
 * which is how every thinking model here is switched off. The rest are the words
 * DeepSeek, OpenAI and the gateways between them already understand, so a model
 * whose `/models` is silent still gets a usable control instead of none.
 */
export const DEFAULT_THINKING_LEVELS = ["none", "low", "medium", "high", "max"];

export interface ThinkingPickerProps {
  /** The chat's level; `null` asks for the model's own default. */
  value?: string | null;
  /** What this model's card published, or the standard names. */
  levels?: string[];
  /** A level was picked. `null` is the model's default. */
  onPick: (level: string | null) => void;
  disabled?: boolean;
}

function title(level: string): string {
  return level.length === 0 ? level : level[0].toUpperCase() + level.slice(1);
}

/**
 * How hard the model thinks before it answers, when advanced mode is on.
 *
 * It sits beside the model pill because the two are one decision: which model,
 * and how much of its thinking to spend. The simple view has no control and
 * sends no level, so a person who never opened advanced mode gets exactly what
 * the build and the provider would have chosen anyway.
 */
export function ThinkingPicker({
  value = null,
  levels = DEFAULT_THINKING_LEVELS,
  onPick,
  disabled = false,
}: ThinkingPickerProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // A card that published nothing leaves the list empty; the standard names
  // still give the control something to offer.
  const offered = levels.length ? levels : DEFAULT_THINKING_LEVELS;

  // A level the card no longer publishes still shows, so a chat that kept one is
  // not labelled with a level the list silently dropped.
  const options = useMemo(() => {
    if (!value || offered.includes(value)) return offered;
    return [value, ...offered];
  }, [offered, value]);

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

  const label = value ? title(value) : "Default";

  return (
    <div className="model-picker thinking-picker" ref={root}>
      <button
        type="button"
        className={`model-picker-btn${open ? " is-open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={value ? `Thinking: ${title(value)}` : "Thinking: the model's default"}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Brain strokeWidth={1.9} size={13} />
        <span className="model-picker-name">{label}</span>
        <ChevronDown strokeWidth={2} size={14} />
      </button>

      {open ? (
        <div className="thinking-picker-panel" role="listbox" aria-label="Thinking level">
          <button
            type="button"
            role="option"
            aria-selected={value === null}
            className={`model-row${value === null ? " is-active" : ""}`}
            onClick={() => {
              close();
              onPick(null);
            }}
          >
            <span className="model-row-text">
              <span className="model-row-name">Provider default</span>
              <span className="model-row-hint">Whatever this model chooses itself</span>
            </span>
            {value === null ? <Check strokeWidth={2.4} size={15} /> : null}
          </button>
          {options.map((level) => (
            <button
              type="button"
              role="option"
              key={level}
              aria-selected={value === level}
              className={`model-row${value === level ? " is-active" : ""}`}
              onClick={() => {
                close();
                onPick(level);
              }}
            >
              <span className="model-row-text">
                <span className="model-row-name">{title(level)}</span>
              </span>
              {value === level ? <Check strokeWidth={2.4} size={15} /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
