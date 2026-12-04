import { useReducedMotion } from "motion/react";
// The site's image policy allows same-origin files, so keep these as URLs.
import deepseek from "./model-icons/deepseek-color.svg?no-inline";
import qwen from "./model-icons/qwen-color.svg?no-inline";
import kimi from "./model-icons/kimi-color.svg?no-inline";
import mistral from "./model-icons/mistral-color.svg?no-inline";
import minimax from "./model-icons/minimax-color.svg?no-inline";
import zhipu from "./model-icons/zhipu-color.svg?no-inline";
import ai2 from "./model-icons/ai2-color.svg?no-inline";
import ibm from "./model-icons/ibm.svg?no-inline";
import microsoft from "./model-icons/microsoft-color.svg?no-inline";
import huggingface from "./model-icons/huggingface-color.svg?no-inline";

// The rail shows the family, not the release: a number in the name is a
// version, and versions turn over faster than the rail does.
const models = [
  { name: "Qwen3", label: "Qwen", icon: qwen },
  { name: "DeepSeek R1", label: "DeepSeek", icon: deepseek },
  { name: "Kimi K2", label: "Kimi", icon: kimi },
  { name: "Mistral Small", label: "Mistral Small", icon: mistral },
  { name: "GLM-4.5", label: "GLM", icon: zhipu },
  { name: "MiniMax M2", label: "MiniMax", icon: minimax },
  { name: "Devstral", label: "Devstral", icon: mistral },
  { name: "Qwen3 Coder", label: "Qwen Coder", icon: qwen },
  { name: "Olmo 3", label: "Olmo", icon: ai2 },
  { name: "Granite 4", label: "Granite", icon: ibm },
  { name: "Phi-4", label: "Phi", icon: microsoft },
  { name: "SmolLM3", label: "SmolLM", icon: huggingface },
];

export function ModelRail({ visible }: { visible: boolean }) {
  const reduceMotion = useReducedMotion();
  // One pass is repeated so the loop can travel exactly half the track.
  const passes = reduceMotion ? 1 : 2;

  return (
    <section
      className="model-rail"
      aria-labelledby="model-rail-title"
      data-paused={!visible || reduceMotion}
    >
      <h2 id="model-rail-title">Plays well with the open models you love</h2>
      <div className="model-rail-viewport">
        <div className="model-rail-track">
          {Array.from({ length: passes }, (_, pass) => (
            <ul
              key={pass}
              className="model-rail-group"
              aria-hidden={pass > 0 ? "true" : undefined}
            >
              {models.map(({ name, label, icon }) => (
                <li key={`${pass}-${name}`}>
                  <img src={icon} alt="" width="22" height="22" />
                  <span>{label}</span>
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>
      <p className="model-rail-sr">
        Compatible with open-weight models such as{" "}
        {models.map(({ name }) => name).join(", ")}.
      </p>
    </section>
  );
}
