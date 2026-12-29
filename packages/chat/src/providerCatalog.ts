/**
 * Providers a person can add with one click instead of typing an endpoint.
 *
 * Every base URL here is the OpenAI-compatible chat-completions root Hook
 * saves. A provider without one (Anthropic, Google) is reached through its
 * official OpenAI-compatibility endpoint; later base URLs follow models.dev's
 * provider list. Local servers need no key, but a stored provider needs a
 * non-empty one — they get a placeholder the server ignores.
 */
export interface ProviderPreset {
  id: string;
  name: string;
  /** Two letters on the provider's mark. */
  mark: string;
  baseUrl: string;
  /** Where a person creates a key. Absent for a local server. */
  keyUrl?: string;
  /** Placeholder shown in an empty API key field. */
  keyHint?: string;
  /** A short note shown under the form for this provider. */
  note?: string;
  /** Local server: the placeholder key saved with it (the server ignores it). */
  localKey?: string;
}

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openrouter",
    name: "OpenRouter",
    mark: "OR",
    baseUrl: OPENROUTER_BASE_URL,
    keyUrl: "https://openrouter.ai/settings/keys",
    keyHint: "sk-or-v1-…",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    mark: "AN",
    baseUrl: "https://api.anthropic.com/v1",
    keyUrl: "https://platform.claude.com/keys/api-keys",
    keyHint: "sk-ant-…",
    note: "Uses Anthropic's OpenAI-compatible endpoint (API keys from Claude Console).",
  },
  {
    id: "openai",
    name: "OpenAI",
    mark: "OA",
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    keyHint: "sk-…",
  },
  {
    id: "google",
    name: "Google Gemini",
    mark: "GM",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyUrl: "https://aistudio.google.com/apikey",
    keyHint: "AIza…",
    note: "Gemini API keys from Google AI Studio.",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    mark: "DS",
    baseUrl: "https://api.deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
    keyHint: "sk-…",
  },
  {
    id: "moonshot",
    name: "Moonshot Kimi",
    mark: "KM",
    baseUrl: "https://api.moonshot.ai/v1",
    keyUrl: "https://platform.moonshot.ai/console/api-keys",
    keyHint: "sk-…",
  },
  {
    id: "zai",
    name: "Z.ai (GLM)",
    mark: "ZA",
    baseUrl: "https://api.z.ai/api/paas/v4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    keyHint: "…",
    note: "Using a GLM Coding Plan key? Set the endpoint to https://api.z.ai/api/coding/paas/v4",
  },
  {
    id: "qwen",
    name: "Qwen",
    mark: "QW",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    keyUrl: "https://modelstudio.console.alibabacloud.com/?apiKey=1",
    keyHint: "sk-…",
    note: "Alibaba Cloud Model Studio (international) endpoint.",
  },
  {
    id: "xai",
    name: "xAI",
    mark: "XA",
    baseUrl: "https://api.x.ai/v1",
    keyUrl: "https://console.x.ai",
    keyHint: "xai-…",
  },
  {
    id: "groq",
    name: "Groq",
    mark: "GQ",
    baseUrl: "https://api.groq.com/openai/v1",
    keyUrl: "https://console.groq.com/keys",
    keyHint: "gsk_…",
  },
  {
    id: "mistral",
    name: "Mistral",
    mark: "MI",
    baseUrl: "https://api.mistral.ai/v1",
    keyUrl: "https://console.mistral.ai/api-keys",
    keyHint: "…",
  },
  {
    id: "cerebras",
    name: "Cerebras",
    mark: "CE",
    baseUrl: "https://api.cerebras.ai/v1",
    keyUrl: "https://cloud.cerebras.ai",
    keyHint: "csk-…",
  },
  {
    id: "together",
    name: "Together AI",
    mark: "TG",
    baseUrl: "https://api.together.xyz/v1",
    keyUrl: "https://api.together.ai/settings/api-keys",
    keyHint: "…",
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    mark: "FW",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    keyUrl: "https://fireworks.ai/account/api-keys",
    keyHint: "fw_…",
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    mark: "NV",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keyUrl: "https://build.nvidia.com/settings/api-keys",
    keyHint: "nvapi-…",
  },
  {
    id: "minimax",
    name: "MiniMax",
    mark: "MM",
    baseUrl: "https://api.minimax.io/v1",
    keyUrl: "https://platform.minimax.io",
    keyHint: "…",
  },
  {
    id: "opencode",
    name: "OpenCode",
    mark: "OC",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    keyUrl: "https://opencode.ai/auth",
    keyHint: "Paste the key from opencode.ai/auth",
    note: "Sign in at opencode.ai/auth, then paste the API key it shows.",
  },
  {
    id: "vercel",
    name: "Vercel AI Gateway",
    mark: "VE",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    keyUrl: "https://vercel.com/dashboard/ai-gateway/api-keys",
    keyHint: "…",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    mark: "HF",
    baseUrl: "https://router.huggingface.co/v1",
    keyUrl: "https://huggingface.co/settings/tokens",
    keyHint: "hf_…",
  },
  {
    id: "ollama",
    name: "Ollama",
    mark: "OL",
    baseUrl: "http://localhost:11434/v1",
    localKey: "ollama",
    keyHint: "No key needed",
    note: "Runs on this computer — start Ollama first. No API key needed.",
  },
  {
    id: "lm-studio",
    name: "LM Studio",
    mark: "LM",
    baseUrl: "http://localhost:1234/v1",
    localKey: "lm-studio",
    keyHint: "No key needed",
    note: "Runs on this computer — start the Local Server in LM Studio first. No API key needed.",
  },
];

function rootOf(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").toLowerCase();
}

export function presetForBase(baseUrl: string): ProviderPreset | undefined {
  const wanted = rootOf(baseUrl);
  return PROVIDER_PRESETS.find((preset) => rootOf(preset.baseUrl) === wanted);
}

export function presetForId(id: string | null | undefined): ProviderPreset | undefined {
  if (!id) return undefined;
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}
