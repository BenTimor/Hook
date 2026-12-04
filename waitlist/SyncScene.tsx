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

export function SyncScene() {
  const reduced = useReducedMotion();
  const stageRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const pcGlowRef = useRef<HTMLSpanElement>(null);
  const phoneGlowRef = useRef<HTMLSpanElement>(null);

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

    const flight = (
      element: HTMLElement,
      from: Point,
      to: Point,
      scale: number,
      glow: HTMLElement,
      glowAt: number,
    ) => {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      // The bubbles are placed by their centre, so they land on the message.
      const halfW = element.offsetWidth / 2;
      const halfH = element.offsetHeight / 2;
      const frame = (
        x: number,
        y: number,
        at: number,
        opacity: number,
        easing: string,
      ) => ({
        offset: at,
        opacity,
        easing,
        transform: `translate3d(${x - halfW}px, ${y - halfH}px, 0) scale(${at > 0.5 ? scale : 1})`,
      });
      running.push(
        element.animate(
          [
            frame(from.x, from.y, 0, 0, EASE_OUT),
            frame(from.x, from.y, 0.18, 1, EASE_IN_OUT),
            frame(from.x + dx * 0.45, from.y + dy * 0.45 - 42, 0.72, 1, EASE_IN),
            frame(to.x, to.y, 0.92, 1, EASE_IN),
            frame(to.x, to.y, 1, 0, EASE_IN),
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
      const pcAnswer = point(".scene-anchor-pc-answer");
      const phoneAsk = point(".scene-anchor-phone-ask");
      const phoneAnswer = point(".scene-anchor-phone-answer");
      if (!pcAsk || !pcAnswer || !phoneAsk || !phoneAnswer) {
        timer = window.setTimeout(play, 1500);
        return;
      }

      // The desktop asks; the phone answers.
      flight(ask, pcAsk, phoneAsk, 0.5, phoneGlow, 0.72);
      await Promise.all(
        running.map((run) => run.finished.catch(() => undefined)),
      );
      if (cancelled) return;
      timer = window.setTimeout(() => {
        flight(answer, phoneAnswer, pcAnswer, 0.85, pcGlow, 0.72);
        void Promise.all(
          running.map((run) => run.finished.catch(() => undefined)),
        ).then(() => {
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
  // screens stay square to the reader and stay sharp.
  const lean = (event: React.PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage || reduced) return;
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
            <span className="pc-neck" />
            <span className="pc-base" />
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
