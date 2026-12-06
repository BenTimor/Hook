import { Moon, Sun } from "lucide-react";

import type { Theme } from "./theme";

/** The Light/Dark pair both desktop settings surfaces draw. */
export function ThemeChoice({
  value,
  onChange,
  disabled = false,
}: {
  value: Theme;
  onChange: (theme: Theme) => void;
  disabled?: boolean;
}) {
  return (
    <div className="theme-choice" role="radiogroup" aria-label="Appearance">
      <button
        type="button"
        role="radio"
        aria-checked={value === "light"}
        data-active={value === "light"}
        disabled={disabled}
        onClick={() => onChange("light")}
      >
        <Sun strokeWidth={1.8} />
        Light
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={value === "dark"}
        data-active={value === "dark"}
        disabled={disabled}
        onClick={() => onChange("dark")}
      >
        <Moon strokeWidth={1.8} />
        Dark
      </button>
    </div>
  );
}
