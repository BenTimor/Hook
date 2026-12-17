/**
 * What an empty conversation shows: the mark, the greeting, the composer and a
 * few ways to start.
 *
 * The greeting comes from `greeting.ts`, the one catalog every Hook home screen
 * uses, so a tab and the desktop say the same thing at the same hour.
 */

import type { ReactNode } from "react";

import { HookMark } from "@hook/ui";
import { greeting } from "../greeting";
import type { ShellSuggestion } from "./types";

interface Props {
  /** The signed-in person's first name, when there is one. */
  name?: string | null;
  blurb?: string;
  /** The composer, drawn inside the hero. */
  composer?: ReactNode;
  suggestions?: ShellSuggestion[];
  /** A suggestion was clicked: put it in the draft and focus the field. */
  onSuggestion?: (label: string) => void;
}

export function Hero({
  name,
  blurb = "Ask anything. Every conversation is stored on this machine.",
  composer,
  suggestions,
  onSuggestion,
}: Props) {
  return (
    <div className="hero">
      <div className="hero-inner">
        <HookMark className="hero-mark" />
        <h1>{greeting(name ?? undefined)}</h1>
        <p>{blurb}</p>
        {composer}
        {suggestions?.length ? (
          <div className="chips">
            {suggestions.map(({ icon: Icon, label }) => (
              <button key={label} className="chip" onClick={() => onSuggestion?.(label)}>
                <Icon strokeWidth={1.7} />
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
