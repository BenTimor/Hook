export type AppearanceColor = [number, number, number];

/** Resolve the palette's opaque canvas; never guess a native fallback color. */
export function appearanceColor(canvas: string): AppearanceColor | undefined {
  const color = canvas.trim();
  const hex = /^#([\da-f]{6})$/i.exec(color);
  if (hex)
    return [0, 2, 4].map((offset) =>
      parseInt(hex[1].slice(offset, offset + 2), 16),
    ) as AppearanceColor;
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(color);
  if (!rgb) return undefined;
  const channels = rgb.slice(1).map(Number);
  return channels.every((value) => value >= 0 && value <= 255)
    ? (channels as AppearanceColor)
    : undefined;
}

export function mobileAppearance(
  theme: "light" | "dark",
  signIn: boolean,
  canvas: string,
) {
  const background = appearanceColor(canvas);
  return {
    style: signIn || theme === "dark" ? ("light" as const) : ("dark" as const),
    colorScheme: theme,
    background,
    themeColor: background
      ? `#${background.map((value) => value.toString(16).padStart(2, "0")).join("")}`
      : undefined,
  };
}
