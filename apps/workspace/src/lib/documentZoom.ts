/**
 * Reader zoom for a Workspace document.
 *
 * The zoom belongs to the person reading, never to the document: it is not a
 * directive, nothing is written into the Markdown, and another reader sees the
 * document at their own zoom. The steps are a browser's, so Ctrl + wheel,
 * Ctrl + `+` and Ctrl + `-` walk the same short ladder, and 100% is always one
 * gesture away (Ctrl + 0, or pressing the percentage).
 */

/** The zoom ladder, as factors. 1 is 100%. */
export const DOCUMENT_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

export const DOCUMENT_ZOOM_MIN = DOCUMENT_ZOOM_STEPS[0];
export const DOCUMENT_ZOOM_MAX = DOCUMENT_ZOOM_STEPS[DOCUMENT_ZOOM_STEPS.length - 1];

/** Remembered for this reader on this machine; never part of the document. */
export const DOCUMENT_ZOOM_KEY = "hook.workspace.document.zoom";

/** How far a wheel (or a trackpad pinch) travels before the next step. */
export const WHEEL_STEP_PX = 40;

/** The nearest step on the ladder, clamped to its ends: never a value between steps. */
export function nearestZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  let nearest: number = 1;
  let distance = Infinity;
  for (const step of DOCUMENT_ZOOM_STEPS) {
    const gap = Math.abs(step - value);
    if (gap < distance) {
      distance = gap;
      nearest = step;
    }
  }
  return nearest;
}

/** One step up or down the ladder from any value. */
export function stepZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    return DOCUMENT_ZOOM_STEPS.find((step) => step > current + 0.0001) ?? DOCUMENT_ZOOM_MAX;
  }
  return [...DOCUMENT_ZOOM_STEPS].reverse().find((step) => step < current - 0.0001) ?? DOCUMENT_ZOOM_MIN;
}

/** The whole percent the indicator and a screen reader say: 125, not 1.25. */
export function zoomPercent(zoom: number): number {
  return Math.round(zoom * 100);
}

export function formatZoom(zoom: number): string {
  return `${zoomPercent(zoom)}%`;
}

/**
 * A wheel event's distance in pixels. A wheel that reports lines or pages
 * (Firefox and some trackpads) is counted as pixels, so one notch still moves
 * one step.
 */
export function wheelDistance(deltaY: number, deltaMode = 0): number {
  return deltaY * (deltaMode === 1 ? WHEEL_STEP_PX : deltaMode === 2 ? 400 : 1);
}

export interface WheelZoom {
  /** The zoom to set, or null while the gesture has not yet travelled a step. */
  zoom: number | null;
  /** The distance carried toward the next step. */
  carry: number;
}

/**
 * One wheel event against the reader's zoom.
 *
 * One mouse notch moves one step, and a trackpad's pinch (which arrives as a
 * stream of small ctrl+wheel deltas) adds up until it has travelled a step —
 * so the zoom moves in the same steps either way instead of racing down the
 * ladder. Reversing direction starts a new gesture.
 */
export function wheelZoom(current: number, carry: number, delta: number): WheelZoom {
  if (!delta) return { zoom: null, carry };
  const swept = Math.sign(delta) !== Math.sign(carry) ? delta : carry + delta;
  if (Math.abs(swept) < WHEEL_STEP_PX) return { zoom: null, carry: swept };
  return { zoom: stepZoom(current, swept < 0 ? 1 : -1), carry: 0 };
}

/** The reader's remembered zoom, or 100% when there is none (or storage is shut). */
export function readDocumentZoom(): number {
  try {
    const stored = Number(localStorage.getItem(DOCUMENT_ZOOM_KEY));
    return Number.isFinite(stored) && stored > 0 ? nearestZoom(stored) : 1;
  } catch {
    return 1;
  }
}

export function saveDocumentZoom(zoom: number): void {
  try {
    localStorage.setItem(DOCUMENT_ZOOM_KEY, String(nearestZoom(zoom)));
  } catch {
    // Remembering the zoom is a convenience, not a requirement.
  }
}
