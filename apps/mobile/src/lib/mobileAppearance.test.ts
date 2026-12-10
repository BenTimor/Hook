import test from "node:test";
import assert from "node:assert/strict";
import { appearanceColor, mobileAppearance } from "./mobileAppearance.ts";

test("dark app chrome and its keyboard backing follow the actual canvas", () => {
  const dark = mobileAppearance("dark", false, "#1a1a1a");
  assert.equal(dark.style, "light");
  assert.equal(dark.colorScheme, "dark");
  assert.deepEqual(dark.background, [26, 26, 26]);
  assert.equal(dark.themeColor, "#1a1a1a");
});

test("leaving sign-in follows the selected palette rather than forcing light mode", () => {
  assert.equal(mobileAppearance("light", true, "#f5efe5").style, "light");
  const light = mobileAppearance("light", false, "rgb(245, 239, 229)");
  assert.equal(light.style, "dark");
  assert.deepEqual(light.background, [245, 239, 229]);
  assert.equal(light.themeColor, "#f5efe5");
  assert.equal(mobileAppearance("dark", true, "#1a1a1a").style, "light");
  assert.equal(mobileAppearance("dark", false, "#1a1a1a").style, "light");
});

test("native colors are validated opaque RGB values, with no guessed fallback", () => {
  assert.deepEqual(appearanceColor(" #A1B2C3 "), [161, 178, 195]);
  assert.deepEqual(appearanceColor("rgb(0, 1, 255)"), [0, 1, 255]);
  for (const color of [
    "",
    "transparent",
    "rgba(0, 0, 0, 0)",
    "rgb(256, 0, 0)",
    "#xyzxyz",
  ]) {
    assert.equal(appearanceColor(color), undefined);
  }
  assert.equal(
    mobileAppearance("dark", false, "transparent").themeColor,
    undefined,
  );
});
