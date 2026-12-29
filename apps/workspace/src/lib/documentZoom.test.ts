import test from "node:test";
import assert from "node:assert/strict";

import {
  DOCUMENT_ZOOM_KEY,
  DOCUMENT_ZOOM_MAX,
  DOCUMENT_ZOOM_MIN,
  DOCUMENT_ZOOM_STEPS,
  formatZoom,
  nearestZoom,
  readDocumentZoom,
  saveDocumentZoom,
  stepZoom,
  wheelDistance,
  wheelZoom,
} from "./documentZoom.ts";

test("the zoom ladder steps up and down and stops at its ends", () => {
  assert.deepEqual([...DOCUMENT_ZOOM_STEPS].sort((a, b) => a - b), [...DOCUMENT_ZOOM_STEPS]);
  assert.equal(stepZoom(1, 1), 1.1);
  assert.equal(stepZoom(1, -1), 0.9);
  assert.equal(stepZoom(DOCUMENT_ZOOM_MAX, 1), DOCUMENT_ZOOM_MAX);
  assert.equal(stepZoom(DOCUMENT_ZOOM_MIN, -1), DOCUMENT_ZOOM_MIN);
});

test("a stored value is snapped back onto the ladder", () => {
  assert.equal(nearestZoom(1.07), 1.1);
  assert.equal(nearestZoom(0.1), DOCUMENT_ZOOM_MIN);
  assert.equal(nearestZoom(99), DOCUMENT_ZOOM_MAX);
  assert.equal(nearestZoom(Number.NaN), 1);
  assert.equal(formatZoom(1.25), "125%");
});

test("one mouse notch is one step, and a pinch adds up to one", () => {
  // A mouse wheel reports ~100px a notch.
  const notch = wheelZoom(1, 0, -100);
  assert.equal(notch.zoom, 1.1);
  assert.equal(notch.carry, 0);
  // A trackpad pinch arrives as small deltas (negative is in, like the
  // wheel): nothing happens until the gesture has travelled a step, then the
  // zoom moves once.
  const first = wheelZoom(1, 0, -15);
  assert.equal(first.zoom, null);
  const second = wheelZoom(1, first.carry, -15);
  assert.equal(second.zoom, null);
  const third = wheelZoom(1, second.carry, -15);
  assert.equal(third.zoom, 1.1);
  // Down is out.
  assert.equal(wheelZoom(1, 0, 100).zoom, 0.9);
  // Reversing direction starts a new gesture instead of cancelling silently.
  const reversed = wheelZoom(1, 30, -100);
  assert.equal(reversed.zoom, 1.1);
  assert.deepEqual(wheelZoom(1, 20, 0), { zoom: null, carry: 20 });
});

test("line-mode wheel events are counted in pixels", () => {
  assert.equal(wheelDistance(3, 1), 120);
  assert.equal(wheelDistance(-100, 0), -100);
});

test("the reader's zoom is remembered, and junk or missing storage means 100%", () => {
  const store = new Map<string, string>();
  const previous = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  try {
    assert.equal(readDocumentZoom(), 1);
    saveDocumentZoom(1.25);
    assert.equal(store.get(DOCUMENT_ZOOM_KEY), "1.25");
    assert.equal(readDocumentZoom(), 1.25);
    store.set(DOCUMENT_ZOOM_KEY, "not a number");
    assert.equal(readDocumentZoom(), 1);
    store.set(DOCUMENT_ZOOM_KEY, "12");
    assert.equal(readDocumentZoom(), DOCUMENT_ZOOM_MAX);
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = previous;
  }
});
