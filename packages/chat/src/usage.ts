import type { ChatUsage, ContextUsage } from "./types";

/**
 * The numbers a completed turn reports, dressed for a reader.
 *
 * Everything here is pure so the same rounding is used by the chat window, the
 * dock and the phone, and so the rules can be tested without a DOM
 * (`usage.test.ts`).
 */

/** `1240` → "1,240". Exact, for a tooltip. */
export function exactCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString("en-US");
}

/** `131072` → "131k", `1048576` → "1.05M", `820` → "820". */
export function shortTokens(value: number): string {
  const n = Math.max(0, value);
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) {
    const k = n / 1000;
    return `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  const m = n / 1_000_000;
  return `${m.toFixed(m < 10 ? 2 : 1).replace(/\.?0+$/, "")}M`;
}

/**
 * Average tokens generated per second across the turn's streaming time.
 *
 * Only the provider's stream is counted (`streamMs`), never the time scripts
 * spent running, so a turn full of long scripts does not claim the model was
 * slow. `null` when there is nothing honest to divide: no stream time, or no
 * output tokens reported.
 */
export function tokensPerSecond(usage: ChatUsage | null | undefined): number | null {
  if (!usage) return null;
  const ms = usage.streamMs ?? 0;
  const tokens = usage.completionTokens ?? 0;
  if (ms <= 0 || tokens <= 0) return null;
  return tokens / (ms / 1000);
}

/** `42.27` → "42.3 tok/s"; `210.4` → "210 tok/s". */
export function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return "";
  const rounded = tps >= 100 ? Math.round(tps).toString() : tps.toFixed(1);
  return `${rounded} tok/s`;
}

/** `29400` → "29.4s"; `800` → "0.8s"; `95000` → "1m 35s". */
export function formatStreamTime(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 60_000) {
    const seconds = value / 1000;
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  }
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** The whole of a turn's speed, as a tooltip reads it. */
export function turnStatsTitle(usage: ChatUsage): string {
  const tps = tokensPerSecond(usage);
  const parts = [
    `${exactCount(usage.completionTokens)} output tokens in ${formatStreamTime(usage.streamMs ?? 0)} of streaming`,
  ];
  if (tps !== null) parts.push(`${formatTps(tps)} average`);
  parts.push("Script time is not counted");
  return `${parts[0]} · ${parts[1]}.${parts[2] ? ` ${parts[2]}.` : ""}`;
}

/** Whole percent of the window in use, clamped to 0–100. */
export function contextPercent(usedTokens: number, windowTokens: number): number {
  if (!(windowTokens > 0)) return 0;
  const share = (usedTokens / windowTokens) * 100;
  if (!Number.isFinite(share)) return 0;
  return Math.min(100, Math.max(0, Math.round(share)));
}

export type ContextLevel = "ok" | "near" | "full";

/**
 * How the meter should read: calm below the fold mark, amber once the context
 * is at or past where Hook folds older turns, red when the window is spent.
 */
export function contextLevel(context: ContextUsage): ContextLevel {
  const percent = contextPercent(context.usedTokens, context.windowTokens);
  if (percent >= 100) return "full";
  if (context.auto && context.thresholdPercent && percent >= context.thresholdPercent) {
    return "near";
  }
  if (percent >= 90) return "near";
  return "ok";
}

/** The meter's hover text: what is used, of what, and where the fold happens. */
export function contextTitle(context: ContextUsage): string {
  const percent = contextPercent(context.usedTokens, context.windowTokens);
  const used = exactCount(context.usedTokens);
  const window = exactCount(context.windowTokens);
  const head = `${used} of ${window} tokens in context (${percent}%).`;
  if (context.auto && context.thresholdPercent) {
    const mark = Math.round((context.windowTokens * context.thresholdPercent) / 100);
    return `${head} Older turns fold into a summary at ${context.thresholdPercent}% (${exactCount(mark)} tokens).`;
  }
  return `${head} Automatic folding is off.`;
}
