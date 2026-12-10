export const DEFAULT_CHAT_WIDTH = 380;
export const MIN_CHAT_WIDTH = 320;
export const MAX_CHAT_WIDTH = 760;
export const MIN_WORK_WIDTH = 360;
export const CHAT_DRAWER_BREAKPOINT = 720;

/** Keep enough room for the work, including when the window becomes a drawer. */
export function chatDockWidth(preferred: number, workbench: number): number {
  const requested = Number.isFinite(preferred) ? preferred : DEFAULT_CHAT_WIDTH;
  const available =
    Number.isFinite(workbench) && workbench > 0
      ? workbench
      : DEFAULT_CHAT_WIDTH + MIN_WORK_WIDTH;
  const maximum =
    available <= CHAT_DRAWER_BREAKPOINT
      ? Math.min(MAX_CHAT_WIDTH, available)
      : Math.min(MAX_CHAT_WIDTH, available - MIN_WORK_WIDTH);
  return Math.min(
    maximum,
    Math.max(Math.min(MIN_CHAT_WIDTH, maximum), requested),
  );
}
