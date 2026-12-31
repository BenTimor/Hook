import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The scripted model endpoint: an OpenAI-compatible server that a tool config can point at. */
const MODEL_BASE = "http://127.0.0.1:8787/v1";
const MODEL_ID = "hook-sim-1";

/**
 * Seed the run's throwaway home folder with two other tools' provider configs,
 * aimed at the scripted model endpoint so an import really passes discovery.
 * The desktop's import scan reads HOOK_SIM_HOME, which the launcher points here.
 */
export function seedForeignProviders(home) {
  const write = (relative, text) => {
    const path = join(home, ...relative.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  write(
    ".codex/config.toml",
    [
      'model = "' + MODEL_ID + '"',
      'model_provider = "local"',
      "",
      "[model_providers.local]",
      'name = "Local Codex"',
      'base_url = "' + MODEL_BASE + '"',
      'wire_api = "chat"',
      'experimental_bearer_token = "sk-demo-codex-key"',
      "",
    ].join("\n"),
  );
  write(".cline/data/secrets.json", JSON.stringify({ apiKey: "sk-demo-cline-key" }));
  write(
    ".cline/data/globalState.json",
    JSON.stringify({ apiProvider: "openai-compatible", openAiBaseUrl: MODEL_BASE, apiModelId: MODEL_ID }),
  );
}
