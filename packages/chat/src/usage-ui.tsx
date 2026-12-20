import type { ChatUsage, ContextUsage } from "./types";
import {
  contextLevel,
  contextPercent,
  contextTitle,
  formatTps,
  shortTokens,
  tokensPerSecond,
  turnStatsTitle,
} from "./usage";

/**
 * The line under a finished reply: how fast the model streamed this turn.
 *
 * Deliberately quiet — a muted caption at the foot of the answer, not a badge
 * on every bubble. Only the turn's final message gets one, and only when
 * advanced mode is on: the products that draw a conversation pass `showStats`
 * from the account's setting, and with it off this line is not there at all.
 */
export function TurnStats({ usage }: { usage: ChatUsage | undefined }) {
  if (!usage) return null;
  const tps = tokensPerSecond(usage);
  const output = usage.completionTokens ?? 0;
  // Nothing measured, nothing shown: a provider that reports no usage or a
  // turn that never generated a token must not draw "0 tok/s".
  if (tps === null || output <= 0) return null;
  return (
    <div className="turn-stats" title={turnStatsTitle(usage)}>
      <span className="turn-stats-tps">{formatTps(tps)}</span>
      <span className="turn-stats-sep" aria-hidden="true">·</span>
      <span className="turn-stats-tokens">{shortTokens(output)} tokens</span>
    </div>
  );
}

export interface ContextMeterProps {
  context: ContextUsage | null | undefined;
}

/**
 * A small context reading beside the composer: how much of the model's window
 * this conversation is using. The products place it under the input box (a
 * `composer-context` row) and only in advanced mode.
 *
 * A short track, the used share filled from the start and a tick at the fold
 * mark, with the percentage and the two token counts beside it. Hovering says
 * it in full and names the fold point. Nothing is drawn until the backend has
 * answered with a real window, so an older backend or a mock never shows a
 * made-up figure.
 */
export function ContextMeter({ context }: ContextMeterProps) {
  if (!context || !(context.windowTokens > 0)) return null;
  const percent = contextPercent(context.usedTokens, context.windowTokens);
  const level = contextLevel(context);
  const mark =
    context.auto && context.thresholdPercent
      ? Math.min(100, Math.max(0, context.thresholdPercent))
      : null;
  return (
    <div
      className="context-meter"
      data-level={level}
      title={contextTitle(context)}
      role="status"
      aria-label={`Context ${percent}% used, ${contextTitle(context)}`}
    >
      <span className="context-meter-track" aria-hidden="true">
        <span className="context-meter-fill" style={{ width: `${percent}%` }} />
        {mark !== null ? (
          <span className="context-meter-mark" style={{ left: `${mark}%` }} />
        ) : null}
      </span>
      <span className="context-meter-percent">{percent}%</span>
      <span className="context-meter-count">
        {shortTokens(context.usedTokens)} / {shortTokens(context.windowTokens)}
      </span>
    </div>
  );
}
