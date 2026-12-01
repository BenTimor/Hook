import { useEffect, useRef, useState } from "react";
import { animate, motion, useReducedMotion } from "motion/react";
// The site's image policy allows same-origin files, so keep these as URLs.
import claude from "./model-icons/claude-color.svg?no-inline";
import gemini from "./model-icons/gemini-color.svg?no-inline";
import deepseek from "./model-icons/deepseek-color.svg?no-inline";
import openai from "./model-icons/openai.svg?no-inline";
import qwen from "./model-icons/qwen-color.svg?no-inline";
import kimi from "./model-icons/kimi-color.svg?no-inline";
import mistral from "./model-icons/mistral-color.svg?no-inline";
import meta from "./model-icons/meta-color.svg?no-inline";
import grok from "./model-icons/grok.svg?no-inline";
import minimax from "./model-icons/minimax-color.svg?no-inline";
import zhipu from "./model-icons/zhipu-color.svg?no-inline";
import "./hero.css";

const models = [
  { name: "Claude", icon: claude },
  { name: "Gemini", icon: gemini },
  { name: "DeepSeek", icon: deepseek },
  { name: "ChatGPT", icon: openai },
  { name: "Qwen", icon: qwen },
  { name: "Kimi", icon: kimi },
  { name: "Mistral", icon: mistral },
  { name: "Llama", icon: meta },
  { name: "Grok", icon: grok },
  { name: "MiniMax", icon: minimax },
  { name: "GLM", icon: zhipu },
];

export function HeroHeadline({ visible }: { visible: boolean }) {
  const reducedMotion = useReducedMotion();
  const index = useRef(0);
  const [frame, setFrame] = useState({ index: 0, letters: models[0].name.length });
  const running = visible && !reducedMotion;

  useEffect(() => {
    if (!running) return;

    let playback: ReturnType<typeof animate> | undefined;
    function type(from: number, to: number, secondsPerLetter: number, delay: number, onComplete: () => void) {
      const modelIndex = index.current;
      let letters = from;
      playback = animate(from, to, {
        delay,
        duration: Math.abs(to - from) * secondsPerLetter,
        ease: "linear",
        onUpdate: (value) => {
          const next = Math.round(value);
          if (next === letters) return;
          letters = next;
          setFrame({ index: modelIndex, letters });
        },
        onComplete,
      });
    }

    function hold() {
      type(models[index.current].name.length, 0, 0.045, 2.45, () => {
        index.current = (index.current + 1) % models.length;
        setFrame({ index: index.current, letters: 0 });
        type(0, models[index.current].name.length, 0.088, 0.12, hold);
      });
    }

    setFrame({ index: index.current, letters: models[index.current].name.length });
    hold();
    return () => playback?.stop();
  }, [running]);

  const model = models[frame.index];
  return (
    <div className="hero-title">
      <h1 tabIndex={-1} aria-label={`Hook your chat with ${models.map(({ name }) => name).join(", ")}`}>
        <span aria-hidden="true">Hook your chat with</span>
        <span className="hero-model" aria-hidden="true">
          <span className="hero-model-icon">
            <motion.img
              key={model.name}
              src={model.icon}
              alt=""
              initial={running ? { opacity: 0, scale: 0.86 } : false}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.22, ease: "easeOut" }}
            />
          </span>
          <span className="hero-model-word">
            {running ? model.name.slice(0, frame.letters) : model.name}
            {running && <span className="hero-model-caret" />}
          </span>
        </span>
      </h1>
    </div>
  );
}
