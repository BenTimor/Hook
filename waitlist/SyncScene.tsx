import { useEffect, useRef } from "react";
import { useReducedMotion } from "motion/react";
import hookDesktop from "./scene/hook-desktop.jpg?no-inline";
import hookPhone from "./scene/hook-phone.jpg?no-inline";

/** How long one message takes to travel between the two screens. */
const FLIGHT_MS = 1800;
/** The pause between the question arriving and the answer leaving. */
const PAUSE_MS = 700;
/** How long the scene rests before the exchange starts again. */
const HOLD_MS = 2600;
/** How long the scene waits before its first exchange. */
const OPEN_MS = 1600;

const EASE_OUT = "cubic-bezier(.16,.84,.44,1)";
const EASE_IN_OUT = "cubic-bezier(.5,0,.5,1)";
const EASE_IN = "cubic-bezier(.55,0,.85,.6)";

type Point = { x: number; y: number };

/**
 * The stand the desktop sits on: a slim neck and a flat plate. Both are drawn
 * in the frame's dark metal, and both are children of the frame, so the
 * desktop's chin covers the neck and the two read as one object.
 */
function PcStand() {
  return (
    <>
      <svg
        className="pc-neck"
        viewBox="0 0 400 100"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id="pc-neck-fill" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#080906" />
            <stop offset=".3" stopColor="#21231b" />
            <stop offset=".46" stopColor="#3d3f34" />
            <stop offset=".62" stopColor="#1d1f17" />
            <stop offset="1" stopColor="#070805" />
          </linearGradient>
        </defs>
        <path d="M185 0 H215 L221 100 H179 Z" fill="url(#pc-neck-fill)" />
        <path d="M191 0 H196 L194 100 H184 Z" fill="#fff" opacity=".1" />
      </svg>
      <svg
        className="pc-plate"
        viewBox="0 0 400 26"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id="pc-plate-top" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#4c4e41" />
            <stop offset=".55" stopColor="#2a2c23" />
            <stop offset="1" stopColor="#13140e" />
          </linearGradient>
          <linearGradient id="pc-plate-rim" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#1b1c14" />
            <stop offset="1" stopColor="#060705" />
          </linearGradient>
          <filter id="pc-stand-shadow" x="-30%" y="-200%" width="160%" height="500%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        </defs>
        <ellipse
          cx="200"
          cy="20"
          rx="118"
          ry="5"
          fill="#2a2b22"
          opacity=".5"
          filter="url(#pc-stand-shadow)"
        />
        <ellipse cx="200" cy="13" rx="130" ry="6" fill="url(#pc-plate-rim)" />
        <ellipse cx="200" cy="7" rx="130" ry="9" fill="url(#pc-plate-top)" />
        <ellipse cx="200" cy="5" rx="44" ry="1.6" fill="#fff" opacity=".08" />
      </svg>
    </>
  );
}

export function SyncScene() {
  const reduced = useReducedMotion();
  const stageRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const pcGlowRef = useRef<HTMLSpanElement>(null);
  const phoneGlowRef = useRef<HTMLSpanElement>(null);
  const flyingRef = useRef(false);

  // A question leaves the desktop and lands on the phone; the answer comes
  // back. The Web Animations API drives both, so a message never waits for a
  // frame callback.
  useEffect(() => {
    if (reduced) return;
    const stage = stageRef.current;
    const ask = askRef.current;
    const answer = answerRef.current;
    const pcGlow = pcGlowRef.current;
    const phoneGlow = phoneGlowRef.current;
    if (!stage || !ask || !answer || !pcGlow || !phoneGlow) return;

    let cancelled = false;
    let timer = 0;
    let running: Animation[] = [];

    const point = (selector: string): Point | null => {
      const element = stage.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      return {
        x: rect.left - stageRect.left + rect.width / 2,
        y: rect.top - stageRect.top + rect.height / 2,
      };
    };

    // Where a message sits in a screen, and how wide it is there.
    const target = (selector: string) => {
      const element = stage.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      return {
        x: rect.left - stageRect.left + rect.width / 2,
        y: rect.top - stageRect.top + rect.height / 2,
        width: rect.width,
      };
    };

    const flight = (
      element: HTMLElement,
      from: Point,
      to: Point & { width: number },
      glow: HTMLElement,
      glowAt: number,
    ) => {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      // The bubble is placed by its centre, so it lands on the message, and it
      // shrinks to the size of the message it becomes.
      const halfW = element.offsetWidth / 2;
      const halfH = element.offsetHeight / 2;
      const land = Math.min(1, Math.max(0.34, to.width / element.offsetWidth));
      const frame = (
        x: number,
        y: number,
        at: number,
        opacity: number,
        scale: number,
        easing: string,
      ) => ({
        offset: at,
        opacity,
        easing,
        transform: `translate3d(${x - halfW}px, ${y - halfH}px, 0) scale(${scale})`,
      });
      running.push(
        element.animate(
          [
            frame(from.x, from.y, 0, 0, 1, EASE_OUT),
            frame(from.x, from.y, 0.12, 1, 1, EASE_IN_OUT),
            frame(
              from.x + dx * 0.5,
              from.y + dy * 0.5 - 14,
              0.55,
              1,
              1 + (land - 1) * 0.6,
              EASE_IN_OUT,
            ),
            frame(to.x, to.y, 0.88, 1, land, EASE_IN),
            frame(to.x, to.y, 1, 0, land, EASE_IN),
          ],
          { duration: FLIGHT_MS, fill: "none" },
        ),
      );
      running.push(
        glow.animate(
          [
            { opacity: 0, offset: 0 },
            { opacity: 0, offset: glowAt },
            { opacity: 1, offset: glowAt + 0.05 },
            { opacity: 0, offset: 1 },
          ],
          { duration: FLIGHT_MS, fill: "none" },
        ),
      );
    };

    const play = async () => {
      if (cancelled) return;
      const pcAsk = point(".scene-anchor-pc-ask");
      const pcAnswer = target(".scene-anchor-pc-answer");
      const phoneAsk = target(".scene-anchor-phone-ask");
      const phoneAnswer = target(".scene-anchor-phone-answer");
      if (!pcAsk || !pcAnswer || !phoneAsk || !phoneAnswer) {
        timer = window.setTimeout(play, 1500);
        return;
      }

      // The desktop asks; the phone answers. The question shrinks on the way
      // over and becomes the message the phone already shows.
      flyingRef.current = true;
      flight(ask, pcAsk, phoneAsk, phoneGlow, 0.72);
      await Promise.all(
        running.map((run) => run.finished.catch(() => undefined)),
      );
      if (cancelled) return;
      timer = window.setTimeout(() => {
        flyingRef.current = true;
        flight(answer, phoneAnswer, pcAnswer, pcGlow, 0.72);
        void Promise.all(
          running.map((run) => run.finished.catch(() => undefined)),
        ).then(() => {
          flyingRef.current = false;
          if (!cancelled) timer = window.setTimeout(play, HOLD_MS);
        });
      }, PAUSE_MS);
    };

    timer = window.setTimeout(play, OPEN_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      running.forEach((run) => run.cancel());
    };
  }, [reduced]);

  // The devices drift a little towards the pointer. A shift, not a turn: the
  // screens stay square to the reader and stay sharp. The drift holds still
  // where it would fight the reader — under the pointer, and while a message
  // is in flight, whose landing is measured against the devices.
  const lean = (event: React.PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage || reduced) return;
    const under = event.target as HTMLElement | null;
    if (under?.closest?.(".device-pc, .device-phone")) return;
    if (flyingRef.current) return;
    const rect = stage.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width - 0.5;
    const y = (event.clientY - rect.top) / rect.height - 0.5;
    stage.style.setProperty("--shift-x", `${(-x * 10).toFixed(1)}px`);
    stage.style.setProperty("--shift-y", `${(y * 7).toFixed(1)}px`);
  };

  const settle = () => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.style.setProperty("--shift-x", "0px");
    stage.style.setProperty("--shift-y", "0px");
  };

  return (
    <figure className="sync-scene">
      <figcaption className="sync-title">
        In your home and in your pocket.
      </figcaption>
      <div
        className="sync-stage"
        ref={stageRef}
        onPointerMove={lean}
        onPointerLeave={settle}
      >
        <span className="sync-halo" aria-hidden="true" />
        <span className="sync-ring" aria-hidden="true" />
        <div className="sync-devices" aria-hidden="true">
          <div className="device-pc">
            <div className="pc-frame">
              <PcStand />
              <div className="pc-screen">
                <img
                  className="pc-shot"
                  src={hookDesktop}
                  alt=""
                  width={1440}
                  height={901}
                  decoding="async"
                />
                <span className="scene-anchor scene-anchor-pc-ask" />
                <span className="scene-anchor scene-anchor-pc-answer" />
                <span className="scene-glow scene-glow-pc" ref={pcGlowRef} />
              </div>
            </div>
          </div>
          <div className="device-phone">
            <div className="phone-body">
              <div className="phone-screen">
                <img
                  className="phone-shot"
                  src={hookPhone}
                  alt=""
                  width={760}
                  height={1400}
                  decoding="async"
                />
                <span className="scene-anchor scene-anchor-phone-ask" />
                <span className="scene-anchor scene-anchor-phone-answer" />
                <span className="scene-glow scene-glow-phone" ref={phoneGlowRef} />
              </div>
              <span className="phone-glare" />
            </div>
          </div>
        </div>
        <div className="scene-bubble scene-bubble-ask" ref={askRef} aria-hidden="true">
          What has to ship before the Q1 launch?
        </div>
        <div
          className="scene-bubble scene-bubble-answer"
          ref={answerRef}
          aria-hidden="true"
        >
          Two cards are still open.
        </div>
      </div>
    </figure>
  );
}
