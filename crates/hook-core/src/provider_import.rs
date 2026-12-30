//! Finding model-provider credentials other tools on this computer already have.
//!
//! The scan is read-only and stays on this machine: it never executes another
//! tool's configuration (a `!command` secret is skipped). Only API keys and
//! OpenAI-compatible base URLs are offered — another harness's OAuth token is
//! bound to that harness and is not something Hook can use or should copy.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;
use toml::Value;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderImport {
    /// Stable id of the tool the credential came from (`opencode`, `pi`, `env`, …).
    pub source: String,
    /// What a person reads beside the candidate (`OpenCode`, `Pi`, …).
    pub source_label: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

struct Known {
    id: &'static str,
    name: &'static str,
    /// The OpenAI-compatible chat-completions base URL Hook saves.
    base: &'static str,
    env: &'static [&'static str],
    aliases: &'static [&'static str],
}

/// The providers Hook offers a preset for. Importers map other tools' ids onto
/// these; a provider not listed here is skipped rather than guessed.
static KNOWN: &[Known] = &[
    Known { id: "openrouter", name: "OpenRouter", base: "https://openrouter.ai/api/v1", env: &["OPENROUTER_API_KEY"], aliases: &["open-router", "open_router"] },
    Known { id: "anthropic", name: "Anthropic", base: "https://api.anthropic.com/v1", env: &["ANTHROPIC_API_KEY"], aliases: &["claude"] },
    Known { id: "openai", name: "OpenAI", base: "https://api.openai.com/v1", env: &["OPENAI_API_KEY"], aliases: &["open-ai", "openai-native", "openai_native"] },
    Known { id: "google", name: "Google Gemini", base: "https://generativelanguage.googleapis.com/v1beta/openai", env: &["GEMINI_API_KEY", "GOOGLE_API_KEY"], aliases: &["gemini", "google-gemini", "google-ai-studio", "google_genai", "google-genai"] },
    Known { id: "deepseek", name: "DeepSeek", base: "https://api.deepseek.com", env: &["DEEPSEEK_API_KEY"], aliases: &["deep-seek"] },
    Known { id: "xai", name: "xAI", base: "https://api.x.ai/v1", env: &["XAI_API_KEY"], aliases: &["x-ai", "grok"] },
    Known { id: "groq", name: "Groq", base: "https://api.groq.com/openai/v1", env: &["GROQ_API_KEY"], aliases: &[] },
    Known { id: "mistral", name: "Mistral", base: "https://api.mistral.ai/v1", env: &["MISTRAL_API_KEY"], aliases: &["mistralai"] },
    Known { id: "cerebras", name: "Cerebras", base: "https://api.cerebras.ai/v1", env: &["CEREBRAS_API_KEY"], aliases: &[] },
    Known { id: "together", name: "Together AI", base: "https://api.together.xyz/v1", env: &["TOGETHER_API_KEY"], aliases: &["togetherai", "together-ai"] },
    Known { id: "fireworks", name: "Fireworks AI", base: "https://api.fireworks.ai/inference/v1", env: &["FIREWORKS_API_KEY"], aliases: &["fireworks-ai", "fireworksai"] },
    Known { id: "moonshot", name: "Moonshot Kimi", base: "https://api.moonshot.ai/v1", env: &["MOONSHOT_API_KEY", "KIMI_API_KEY"], aliases: &["moonshotai", "moonshot-ai", "kimi", "kimi-code"] },
    Known { id: "zai", name: "Z.ai", base: "https://api.z.ai/api/paas/v4", env: &["ZAI_API_KEY", "ZHIPU_API_KEY", "ZHIPUAI_API_KEY"], aliases: &["z-ai", "zhipu", "zhipuai", "zhipu-ai", "glm", "bigmodel"] },
    Known { id: "alibaba", name: "Qwen", base: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", env: &["DASHSCOPE_API_KEY"], aliases: &["qwen", "dashscope", "alibaba-cloud", "qwen-code", "qwencloud"] },
    Known { id: "opencode", name: "OpenCode", base: "https://opencode.ai/inference/openai/v1", env: &["OPENCODE_API_KEY"], aliases: &["opencode-go", "opencode-zen", "opencode-console"] },
    Known { id: "huggingface", name: "Hugging Face", base: "https://router.huggingface.co/v1", env: &["HF_TOKEN", "HUGGINGFACE_API_KEY"], aliases: &["hugging-face", "hugging-face-hub", "hf"] },
    Known { id: "nvidia", name: "NVIDIA NIM", base: "https://integrate.api.nvidia.com/v1", env: &["NVIDIA_API_KEY"], aliases: &["nvidia-nim", "nim"] },
    Known { id: "minimax", name: "MiniMax", base: "https://api.minimax.io/v1", env: &["MINIMAX_API_KEY"], aliases: &[] },
    Known { id: "vercel", name: "Vercel AI Gateway", base: "https://ai-gateway.vercel.sh/v1", env: &["AI_GATEWAY_API_KEY"], aliases: &["vercel-ai-gateway", "ai-gateway", "gateway"] },
];

fn normalize_id(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace('_', "-")
}

fn known_for_provider(raw: &str) -> Option<&'static Known> {
    let id = normalize_id(raw);
    if id.is_empty() {
        return None;
    }
    KNOWN
        .iter()
        .find(|known| known.id == id || known.aliases.contains(&id.as_str()))
}

fn known_for_base(raw: &str) -> Option<&'static Known> {
    let base = clean_base(raw).to_ascii_lowercase();
    if base.is_empty() {
        return None;
    }
    KNOWN.iter().find(|known| known.base.eq_ignore_ascii_case(&base))
}

fn clean_base(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

#[derive(Default)]
struct Collector {
    out: Vec<ProviderImport>,
    seen: HashSet<String>,
}

impl Collector {
    fn push(
        &mut self,
        source: &str,
        label: &str,
        name: &str,
        base_url: &str,
        api_key: &str,
        models: Vec<String>,
        model: &str,
        detail: Option<String>,
    ) {
        let base = clean_base(base_url);
        let key = api_key.trim();
        if key.is_empty() || key.len() > 400 || base.is_empty() || base.len() > 300 {
            return;
        }
        if !(base.starts_with("https://") || base.starts_with("http://")) {
            return;
        }
        if key.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return;
        }
        let dedupe = format!("{}|{}", base.to_ascii_lowercase(), key);
        if !self.seen.insert(dedupe) {
            return;
        }
        let name = name.trim();
        self.out.push(ProviderImport {
            source: source.to_string(),
            source_label: label.to_string(),
            name: if name.is_empty() { "Provider".to_string() } else { name.to_string() },
            base_url: base,
            api_key: key.to_string(),
            models,
            model: model.trim().to_string(),
            detail,
        });
    }

    fn push_known(
        &mut self,
        source: &str,
        label: &str,
        known: &Known,
        key: &str,
        detail: Option<String>,
    ) {
        self.push(source, label, known.name, known.base, key, Vec::new(), "", detail);
    }
}

fn home_dir() -> Option<PathBuf> {
    // `HOOK_SIM_HOME` is the simulation runner's empty home: the scan then finds
    // no other tool's credentials and the person's own keys never reach a video.
    std::env::var_os("HOOK_SIM_HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn read_text(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn obj(value: &serde_json::Value) -> Option<&serde_json::Map<String, serde_json::Value>> {
    value.as_object()
}

fn str_at<'a>(value: &'a serde_json::Value, key: &str) -> &'a str {
    value.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

/// `KEY=value` lines, with quotes and a leading `export` handled.
fn parse_dotenv(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let mut value = value.trim().to_string();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = value[1..value.len() - 1].to_string();
        }
        if value.is_empty() {
            continue;
        }
        out.insert(name.to_string(), value);
    }
    out
}

/// JSON with comments and trailing commas — the shape VS Code-family settings use.
fn strip_jsonc(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let c = bytes[i] as char;
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        out.push(c);
        i += 1;
    }
    let chars: Vec<char> = out.chars().collect();
    let mut cleaned = String::with_capacity(out.len());
    let mut in_string = false;
    let mut escaped = false;
    for (index, ch) in chars.iter().enumerate() {
        if in_string {
            cleaned.push(*ch);
            if escaped {
                escaped = false;
            } else if *ch == '\\' {
                escaped = true;
            } else if *ch == '"' {
                in_string = false;
            }
            continue;
        }
        if *ch == '"' {
            in_string = true;
            cleaned.push(*ch);
            continue;
        }
        if *ch == ',' {
            let next = chars[index + 1..].iter().find(|c| !c.is_whitespace());
            if matches!(next, Some('}') | Some(']')) {
                continue;
            }
        }
        cleaned.push(*ch);
    }
    cleaned
}

fn env_lookup(name: &str, extra: &HashMap<String, String>) -> Option<String> {
    if let Some(value) = extra.get(name) {
        if !value.trim().is_empty() {
            return Some(value.trim().to_string());
        }
    }
    std::env::var(name).ok().filter(|value| !value.trim().is_empty()).map(|v| v.trim().to_string())
}

fn collect_known_env(
    c: &mut Collector,
    source: &str,
    label: &str,
    extra: &HashMap<String, String>,
    detail: Option<&str>,
) {
    for known in KNOWN {
        for var in known.env {
            if let Some(value) = env_lookup(var, extra) {
                let detail = detail
                    .map(|d| d.to_string())
                    .or_else(|| Some(format!("From {var}")));
                c.push_known(source, label, known, &value, detail);
                break;
            }
        }
    }
}

fn looks_like_env_name(raw: &str) -> bool {
    raw.len() >= 3
        && raw.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && raw.chars().any(|c| c.is_ascii_uppercase())
}

/// A secret written the way Pi allows: a literal, an env var name (or `$NAME`),
/// or a `!command`. The scan never runs a command.
fn resolve_reference_secret(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() || value.starts_with('!') {
        return None;
    }
    let reference = value
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| value.strip_prefix('$'))
        .unwrap_or("");
    if !reference.is_empty() && looks_like_env_name(reference) {
        return std::env::var(reference)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
    }
    if looks_like_env_name(value) && std::env::var(value).is_ok() {
        return std::env::var(value).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    }
    if looks_like_env_name(value) {
        // An env reference whose variable is not set — not a literal key.
        return None;
    }
    Some(value.to_string())
}

// ── OpenCode ───────────────────────────────────────────────────────────

fn opencode_value_key(value: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(value).ok()?;
    let kind = str_at(&parsed, "type");
    if kind == "oauth" {
        return None;
    }
    let key = str_at(&parsed, "key").trim();
    if key.is_empty() {
        return None;
    }
    Some(key.to_string())
}

fn read_opencode_db(path: &Path) -> Vec<(String, String)> {
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return Vec::new();
    };
    let query = |sql: &str| -> Vec<(String, String)> {
        let Ok(mut stmt) = conn.prepare(sql) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok).collect()
    };
    let active = query("SELECT integration_id, value FROM credential WHERE active = 1");
    if !active.is_empty() {
        return active;
    }
    query("SELECT integration_id, value FROM credential")
}

fn collect_opencode(c: &mut Collector, home: &Path) {
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"))
        .join("opencode");
    let mut from_db = false;
    let db = data.join("opencode.db");
    if db.is_file() {
        for (provider, value) in read_opencode_db(&db) {
            let Some(key) = opencode_value_key(&value) else {
                continue;
            };
            let Some(known) = known_for_provider(&provider) else {
                continue;
            };
            from_db = true;
            c.push_known("opencode", "OpenCode", known, &key, Some("Saved in OpenCode".into()));
        }
    }
    if from_db {
        return;
    }
    // OpenCode 1 kept the same entries in auth.json.
    let Some(text) = read_text(&data.join("auth.json")) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else {
        return;
    };
    let Some(map) = obj(&parsed) else {
        return;
    };
    for (provider, entry) in map {
        let kind = str_at(entry, "type");
        if kind == "oauth" {
            continue;
        }
        let key = str_at(entry, "key").trim();
        if key.is_empty() {
            continue;
        }
        if let Some(known) = known_for_provider(provider) {
            c.push_known("opencode", "OpenCode", known, key, Some("Saved in OpenCode".into()));
        }
    }
}

// ── Cline ──────────────────────────────────────────────────────────────

static CLINE_KEYS: &[(&str, &str)] = &[
    ("openRouterApiKey", "openrouter"),
    ("openAiApiKey", "openai"),
    ("openAiNativeApiKey", "openai"),
    ("geminiApiKey", "google"),
    ("deepSeekApiKey", "deepseek"),
    ("xaiApiKey", "xai"),
    ("groqApiKey", "groq"),
    ("mistralApiKey", "mistral"),
    ("cerebrasApiKey", "cerebras"),
    ("togetherApiKey", "together"),
    ("fireworksApiKey", "fireworks"),
    ("qwenApiKey", "alibaba"),
    ("moonshotApiKey", "moonshot"),
    ("zaiApiKey", "zai"),
    ("huggingFaceApiKey", "huggingface"),
    ("minimaxApiKey", "minimax"),
];

fn collect_cline(c: &mut Collector, home: &Path) {
    let data = home.join(".cline").join("data");
    let Some(secrets_text) = read_text(&data.join("secrets.json")) else {
        return;
    };
    let Ok(secrets) = serde_json::from_str::<serde_json::Value>(&secrets_text) else {
        return;
    };
    let Some(secrets) = obj(&secrets) else {
        return;
    };
    let state = read_text(&data.join("globalState.json"))
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let secret = |name: &str| -> Option<String> {
        secrets
            .get(name)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    for (secret_name, provider) in CLINE_KEYS {
        let Some(key) = secret(secret_name) else {
            continue;
        };
        if let Some(known) = known_for_provider(provider) {
            c.push_known("cline", "Cline", known, &key, Some("Saved in Cline".into()));
        }
    }
    if let Some(key) = secret("apiKey") {
        let provider = state.as_ref().map(|s| str_at(s, "apiProvider")).unwrap_or("");
        if let Some(known) = known_for_provider(provider) {
            c.push_known("cline", "Cline", known, &key, Some("Saved in Cline".into()));
        } else if provider == "openai-compatible" || provider == "openai_compatible" {
            let base = state
                .as_ref()
                .map(|s| {
                    let direct = str_at(s, "openAiBaseUrl");
                    if direct.is_empty() { str_at(s, "openaiBaseUrl") } else { direct }
                })
                .unwrap_or("");
            if !base.is_empty() {
                let model = state.as_ref().map(|s| str_at(s, "apiModelId")).unwrap_or("");
                c.push(
                    "cline",
                    "Cline",
                    "Cline endpoint",
                    base,
                    &key,
                    Vec::new(),
                    model,
                    Some("Saved in Cline".into()),
                );
            }
        }
    }
}

// ── Codex CLI ──────────────────────────────────────────────────────────

fn collect_codex(c: &mut Collector, home: &Path) {
    let dir = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let auth_key = read_text(&dir.join("auth.json"))
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .map(|json| str_at(&json, "OPENAI_API_KEY").trim().to_string())
        .filter(|key| !key.is_empty());
    let Some(text) = read_text(&dir.join("config.toml")) else {
        if let Some(key) = auth_key.as_deref() {
            if let Some(known) = known_for_provider("openai") {
                c.push_known("codex", "Codex", known, key, Some("From Codex login".into()));
            }
        }
        return;
    };
    let Ok(root) = toml::from_str::<toml::Value>(&text) else {
        return;
    };
    let default_model = root.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let chosen_provider = root.get("model_provider").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(Value::Table(providers)) = root.get("model_providers") {
        for (id, def) in providers {
            let Some(def) = def.as_table() else {
                continue;
            };
            let wire = def.get("wire_api").and_then(|v| v.as_str()).unwrap_or("chat");
            if wire == "responses" {
                continue;
            }
            let base = def.get("base_url").and_then(|v| v.as_str()).unwrap_or("");
            if base.is_empty() {
                continue;
            }
            let env_key = def.get("env_key").and_then(|v| v.as_str()).unwrap_or("");
            let key = if env_key.is_empty() {
                if id == "openai" { auth_key.clone() } else { None }
            } else {
                env_lookup(env_key, &HashMap::new())
            }
            .or_else(|| {
                def.get("experimental_bearer_token")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
            });
            let Some(key) = key else {
                continue;
            };
            let name = def
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|v| !v.trim().is_empty())
                .or_else(|| known_for_provider(id).map(|k| k.name))
                .unwrap_or(id.as_str());
            let model = if !chosen_provider.is_empty() && chosen_provider == id {
                default_model
            } else {
                ""
            };
            let detail = Some(if env_key.is_empty() {
                "Custom provider in Codex".to_string()
            } else {
                format!("Custom provider in Codex ({env_key})")
            });
            c.push("codex", "Codex", name, base, &key, Vec::new(), model, detail);
        }
    }
    if let Some(base) = root.get("openai_base_url").and_then(|v| v.as_str()).filter(|v| !v.is_empty()) {
        let fallback = env_lookup("OPENAI_API_KEY", &HashMap::new());
        if let Some(key) = auth_key.as_deref().or(fallback.as_deref()) {
            c.push("codex", "Codex", "OpenAI", base, key, Vec::new(), default_model, Some("Custom OpenAI base URL in Codex".into()));
        }
    }
    if let Some(key) = auth_key.as_deref() {
        if let Some(known) = known_for_provider("openai") {
            c.push_known("codex", "Codex", known, key, Some("From Codex login".into()));
        }
    }
}

// ── Claude Code ────────────────────────────────────────────────────────

fn claude_gateway(base: &str) -> Option<(String, String)> {
    let lower = base.trim().trim_end_matches('/').to_ascii_lowercase();
    if lower.is_empty() || lower.contains("api.anthropic.com") {
        let known = known_for_provider("anthropic")?;
        return Some((known.name.to_string(), known.base.to_string()));
    }
    if lower.contains("z.ai") || lower.contains("bigmodel.cn") {
        let base = if lower.contains("/coding/") {
            if lower.contains("bigmodel.cn") {
                "https://open.bigmodel.cn/api/coding/paas/v4"
            } else {
                "https://api.z.ai/api/coding/paas/v4"
            }
        } else if lower.contains("bigmodel.cn") {
            "https://open.bigmodel.cn/api/paas/v4"
        } else {
            "https://api.z.ai/api/paas/v4"
        };
        return Some(("Z.ai".to_string(), base.to_string()));
    }
    if lower.contains("kimi") || lower.contains("moonshot") {
        let base = if lower.contains("api.kimi.com") || lower.contains("/coding/") {
            "https://api.kimi.com/coding/v1"
        } else {
            "https://api.moonshot.ai/v1"
        };
        return Some(("Moonshot Kimi".to_string(), base.to_string()));
    }
    if lower.contains("deepseek") {
        return Some(("DeepSeek".to_string(), "https://api.deepseek.com".to_string()));
    }
    if lower.contains("openrouter") {
        return Some(("OpenRouter".to_string(), "https://openrouter.ai/api/v1".to_string()));
    }
    if lower.contains("dashscope") {
        let base = if lower.contains("dashscope-intl") {
            "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
        } else {
            "https://dashscope.aliyuncs.com/compatible-mode/v1"
        };
        return Some(("Qwen".to_string(), base.to_string()));
    }
    // Any other Anthropic-protocol gateway cannot be used by Hook's
    // OpenAI-compatible transport; importing its key would only mislead.
    None
}

fn collect_claude_code(c: &mut Collector, home: &Path) {
    let Some(text) = read_text(&home.join(".claude").join("settings.json")) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else {
        return;
    };
    let Some(env) = parsed.get("env").and_then(obj) else {
        return;
    };
    let field = |name: &str| env.get(name).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let key = {
        let api_key = field("ANTHROPIC_API_KEY");
        if api_key.is_empty() { field("ANTHROPIC_AUTH_TOKEN") } else { api_key }
    };
    if key.is_empty() {
        return;
    }
    let base = field("ANTHROPIC_BASE_URL");
    if let Some((name, url)) = claude_gateway(&base) {
        c.push("claude-code", "Claude Code", &name, &url, &key, Vec::new(), "", Some("From Claude Code settings".into()));
    }
}

// ── Gemini CLI / Antigravity ───────────────────────────────────────────

fn collect_gemini_cli(c: &mut Collector, home: &Path) {
    let dir = home.join(".gemini");
    if let Some(text) = read_text(&dir.join(".env")) {
        let env = parse_dotenv(&text);
        collect_known_env(c, "gemini-cli", "Gemini CLI", &env, None);
    }
    let path = dir.join("antigravity-cli").join("settings.json");
    if let Some(text) = read_text(&path) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&strip_jsonc(&text)) {
            if let Some(env) = parsed.get("env").and_then(obj) {
                let mut map = HashMap::new();
                for (k, v) in env {
                    if let Some(v) = v.as_str() {
                        map.insert(k.clone(), v.to_string());
                    }
                }
                collect_known_env(c, "antigravity", "Antigravity", &map, None);
            }
        }
    }
}

// ── Continue ───────────────────────────────────────────────────────────

fn split_yaml_pair(line: &str) -> Option<(String, String)> {
    let (key, value) = line.split_once(':')?;
    let key = key.trim().trim_matches('"').trim_matches('\'').to_string();
    let mut value = value.trim().to_string();
    if value.len() >= 2
        && ((value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\'')))
    {
        value = value[1..value.len() - 1].to_string();
    }
    if key.is_empty() {
        return None;
    }
    Some((key, value))
}

fn yaml_model_items(text: &str) -> Vec<HashMap<String, String>> {
    let mut items: Vec<HashMap<String, String>> = Vec::new();
    let mut current: Option<(usize, HashMap<String, String>)> = None;
    fn flush(current: &mut Option<(usize, HashMap<String, String>)>, items: &mut Vec<HashMap<String, String>>) {
        if let Some((_, map)) = current.take() {
            if !map.is_empty() {
                items.push(map);
            }
        }
    }
    let mut in_models = false;
    for raw in text.lines() {
        let line = raw.trim_end();
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        let trimmed = line.trim_start();
        if indent == 0 && !trimmed.starts_with('-') {
            let top_key = trimmed.split_once(':').map(|(key, _)| key.trim()).unwrap_or("");
            in_models = top_key == "models";
            if !in_models {
                flush(&mut current, &mut items);
            }
            continue;
        }
        if !in_models {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            flush(&mut current, &mut items);
            let mut map = HashMap::new();
            if let Some((k, v)) = split_yaml_pair(rest) {
                if matches!(k.as_str(), "provider" | "model" | "apiBase" | "apiKey") {
                    map.insert(k, v);
                }
            }
            current = Some((indent, map));
            continue;
        }
        if let Some((dash_indent, map)) = current.as_mut() {
            if indent <= *dash_indent {
                flush(&mut current, &mut items);
                continue;
            }
            if let Some((k, v)) = split_yaml_pair(trimmed) {
                if matches!(k.as_str(), "provider" | "model" | "apiBase" | "apiKey") {
                    map.insert(k, v);
                }
            }
        }
    }
    flush(&mut current, &mut items);
    items
}

fn resolve_continue_secret(raw: &str, extra: &HashMap<String, String>) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    if let Some(name) = secret_template_name(value) {
        return env_lookup(&name, extra);
    }
    Some(value.to_string())
}

fn secret_template_name(value: &str) -> Option<String> {
    let start = value.find("${")?;
    let rest = &value[start + 2..];
    let end = rest.find("}}")?;
    let inner = rest[..end].trim();
    let name = inner.strip_prefix("secrets.").or_else(|| inner.strip_prefix("inputs."))?;
    Some(name.trim().to_string())
}

fn collect_continue(c: &mut Collector, home: &Path) {
    let dir = home.join(".continue");
    let env = read_text(&dir.join(".env")).map(|t| parse_dotenv(&t)).unwrap_or_default();
    let Some(text) = read_text(&dir.join("config.yaml")) else {
        return;
    };
    let mut grouped: Vec<(String, String, String, String, Vec<String>)> = Vec::new();
    for item in yaml_model_items(&text) {
        let provider = item.get("provider").cloned().unwrap_or_default();
        if provider.is_empty() {
            continue;
        }
        let declared_base = item.get("apiBase").map(|v| clean_base(v)).unwrap_or_default();
        let known = known_for_provider(&provider);
        let base = if !declared_base.is_empty() {
            declared_base
        } else if let Some(known) = known {
            known.base.to_string()
        } else {
            continue;
        };
        let Some(api_key) = item.get("apiKey").and_then(|v| resolve_continue_secret(v, &env)) else {
            continue;
        };
        let model = item.get("model").cloned().unwrap_or_default();
        let name = known.map(|k| k.name.to_string()).unwrap_or_else(|| provider.clone());
        if let Some(existing) = grouped
            .iter_mut()
            .find(|(b, k, _, _, _)| b.eq_ignore_ascii_case(&base) && k == &api_key)
        {
            if !model.is_empty() && !existing.4.contains(&model) {
                existing.4.push(model);
            }
            continue;
        }
        let models = if model.is_empty() { Vec::new() } else { vec![model.clone()] };
        grouped.push((base, api_key, name, model, models));
    }
    for (base, api_key, name, model, models) in grouped {
        c.push("continue", "Continue", &name, &base, &api_key, models, &model, Some("From Continue config".into()));
    }
}

// ── Aider ──────────────────────────────────────────────────────────────

fn collect_aider(c: &mut Collector, home: &Path) {
    for path in [home.join(".env"), home.join(".aider").join(".env"), home.join(".aider").join("oauth-keys.env")] {
        if let Some(text) = read_text(&path) {
            let env = parse_dotenv(&text);
            collect_known_env(c, "aider", "Aider", &env, None);
        }
    }
    if let Some(text) = read_text(&home.join(".aider.conf.yml")) {
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = split_yaml_pair(line) else {
                continue;
            };
            let Some(provider) = key.strip_suffix("-api-key").or_else(|| key.strip_suffix("_api_key")) else {
                continue;
            };
            let value = value.trim();
            if value.is_empty() || value.starts_with("env:") {
                continue;
            }
            if let Some(known) = known_for_provider(provider) {
                c.push_known("aider", "Aider", known, value, Some("From .aider.conf.yml".into()));
            }
        }
    }
}

// ── OpenClaw ───────────────────────────────────────────────────────────

fn collect_openclaw(c: &mut Collector, home: &Path) {
    let dir = std::env::var_os("OPENCLAW_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".openclaw"));
    if let Some(text) = read_text(&dir.join(".env")) {
        let env = parse_dotenv(&text);
        collect_known_env(c, "openclaw", "OpenClaw", &env, None);
    }
    let agents = dir.join("agents");
    let Ok(entries) = std::fs::read_dir(&agents) else {
        return;
    };
    for entry in entries.flatten() {
        let profile_path = entry.path().join("agent").join("auth-profiles.json");
        let Some(text) = read_text(&profile_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some(profiles) = parsed.get("profiles").and_then(obj) {
            for (_, profile) in profiles {
                let kind = str_at(profile, "type");
                if kind != "api_key" {
                    continue;
                }
                let key = str_at(profile, "key").trim();
                let provider = str_at(profile, "provider");
                if key.is_empty() {
                    continue;
                }
                if let Some(known) = known_for_provider(provider) {
                    c.push_known("openclaw", "OpenClaw", known, key, Some("Saved in OpenClaw".into()));
                }
            }
        } else if let Some(map) = obj(&parsed) {
            // Legacy flat map: { "<provider>": { "apiKey": "…" } }
            for (provider, entry) in map {
                let key = str_at(entry, "apiKey").trim();
                if key.is_empty() {
                    continue;
                }
                if let Some(known) = known_for_provider(provider) {
                    c.push_known("openclaw", "OpenClaw", known, key, Some("Saved in OpenClaw".into()));
                }
            }
        }
    }
}

// ── Kimi Code CLI ──────────────────────────────────────────────────────

fn collect_kimi(c: &mut Collector, home: &Path) {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(custom) = std::env::var_os("KIMI_CODE_HOME") {
        dirs.push(PathBuf::from(custom));
    }
    dirs.push(home.join(".kimi-code"));
    dirs.push(home.join(".kimi"));
    for dir in dirs {
        let Some(text) = read_text(&dir.join("config.toml")) else {
            continue;
        };
        let Ok(root) = toml::from_str::<toml::Value>(&text) else {
            continue;
        };
        let default_model = root.get("default_model").and_then(|v| v.as_str()).unwrap_or("");
        let Some(Value::Table(providers)) = root.get("providers") else {
            continue;
        };
        for (provider_name, def) in providers {
            let Some(def) = def.as_table() else {
                continue;
            };
            let kind = def.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(kind, "kimi" | "openai") {
                continue;
            }
            let declared_base = def.get("base_url").and_then(|v| v.as_str()).unwrap_or("");
            let base = if declared_base.is_empty() {
                if kind == "kimi" { "https://api.moonshot.ai/v1" } else { "" }
            } else {
                declared_base
            };
            if base.is_empty() {
                continue;
            }
            let key = def
                .get("api_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|v| !v.is_empty() && !v.starts_with('!'))
                .map(str::to_string)
                .or_else(|| {
                    def.get("api_key_env")
                        .and_then(|v| v.as_str())
                        .and_then(|name| env_lookup(name, &HashMap::new()))
                });
            let Some(key) = key else {
                continue;
            };
            let mut models: Vec<String> = Vec::new();
            if let Some(Value::Table(models_table)) = root.get("models") {
                for (model_id, model_def) in models_table {
                    let owner = model_def.get("provider").and_then(|v| v.as_str()).unwrap_or("");
                    if owner == provider_name {
                        models.push(model_id.clone());
                    }
                }
            }
            let model = if !default_model.is_empty() && (models.is_empty() || models.iter().any(|m| m == default_model)) {
                default_model.to_string()
            } else {
                models.first().cloned().unwrap_or_default()
            };
            let known = known_for_base(base).or_else(|| known_for_provider(provider_name)).or_else(|| {
                if kind == "kimi" { known_for_provider("moonshot") } else { None }
            });
            let name = known
                .map(|k| k.name.to_string())
                .unwrap_or_else(|| if kind == "kimi" { "Kimi".to_string() } else { provider_name.clone() });
            c.push("kimi", "Kimi CLI", &name, base, &key, models, &model, Some("From Kimi CLI config".into()));
        }
    }
}

// ── Qwen Code ──────────────────────────────────────────────────────────

fn collect_qwen(c: &mut Collector, home: &Path) {
    let dir = std::env::var_os("QWEN_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".qwen"));
    let mut env: HashMap<String, String> = HashMap::new();
    if let Some(text) = read_text(&dir.join(".env")) {
        env.extend(parse_dotenv(&text));
    }
    let settings = read_text(&dir.join("settings.json"))
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&strip_jsonc(&text)).ok());
    if let Some(settings_env) = settings.as_ref().and_then(|s| s.get("env")).and_then(obj) {
        for (k, v) in settings_env {
            if let Some(v) = v.as_str() {
                env.insert(k.clone(), v.to_string());
            }
        }
    }
    if env.is_empty() && settings.is_none() {
        return;
    }
    collect_known_env(c, "qwen", "Qwen Code", &env, None);
    let Some(settings) = settings else {
        return;
    };
    let default_model = settings
        .get("model")
        .and_then(|m| {
            let name = m.get("name").and_then(|v| v.as_str());
            if name.is_some() { name } else { m.as_str() }
        })
        .unwrap_or("")
        .to_string();
    let Some(providers) = settings.get("modelProviders").and_then(obj) else {
        return;
    };
    let mut grouped: Vec<(String, String, Vec<String>)> = Vec::new();
    if let Some(entries) = providers.get("openai").and_then(|v| v.as_array()) {
        for entry in entries {
            let wire = str_at(entry, "wireApi");
            if wire == "responses" {
                continue;
            }
            let base = str_at(entry, "baseUrl").trim();
            if base.is_empty() {
                continue;
            }
            let env_key = str_at(entry, "envKey");
            let Some(key) = env_lookup(env_key, &env) else {
                continue;
            };
            let id = str_at(entry, "id").trim().to_string();
            if let Some(existing) = grouped.iter_mut().find(|(b, k, _)| b.eq_ignore_ascii_case(base) && k == &key) {
                if !id.is_empty() && !existing.2.contains(&id) {
                    existing.2.push(id);
                }
                continue;
            }
            let models = if id.is_empty() { Vec::new() } else { vec![id] };
            grouped.push((clean_base(base), key, models));
        }
    }
    for (base, key, models) in grouped {
        let known = known_for_base(&base);
        let name = known.map(|k| k.name.to_string()).unwrap_or_else(|| "Qwen Code".to_string());
        let model = if !default_model.is_empty() && (models.is_empty() || models.iter().any(|m| m == &default_model)) {
            default_model.clone()
        } else {
            models.first().cloned().unwrap_or_default()
        };
        c.push("qwen", "Qwen Code", &name, &base, &key, models, &model, Some("From Qwen Code settings".into()));
    }
}

// ── Pi coding agent ────────────────────────────────────────────────────

fn collect_pi(c: &mut Collector, home: &Path) {
    let dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".pi").join("agent"));
    if let Some(text) = read_text(&dir.join("auth.json")) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(map) = obj(&parsed) {
                for (provider, cred) in map {
                    if str_at(cred, "type") != "api_key" {
                        continue;
                    }
                    let raw = str_at(cred, "key");
                    let Some(key) = resolve_reference_secret(raw) else {
                        continue;
                    };
                    if let Some(known) = known_for_provider(provider) {
                        c.push_known("pi", "Pi", known, &key, Some("Saved in Pi".into()));
                    }
                }
            }
        }
    }
    if let Some(text) = read_text(&dir.join("models.json")) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&strip_jsonc(&text)) {
            if let Some(providers) = parsed.get("providers").and_then(obj) {
                for (id, def) in providers {
                    let api = str_at(def, "api");
                    if !api.is_empty() && api != "openai-completions" {
                        continue;
                    }
                    let base = str_at(def, "baseUrl").trim();
                    if base.is_empty() {
                        continue;
                    }
                    let Some(key) = resolve_reference_secret(str_at(def, "apiKey")) else {
                        continue;
                    };
                    let mut models: Vec<String> = Vec::new();
                    if let Some(list) = def.get("models").and_then(|v| v.as_array()) {
                        for entry in list {
                            let model_id = entry
                                .as_str()
                                .or_else(|| entry.get("id").and_then(|v| v.as_str()))
                                .unwrap_or("")
                                .trim();
                            if !model_id.is_empty() {
                                models.push(model_id.to_string());
                            }
                        }
                    }
                    let known = known_for_base(base);
                    let declared_name = str_at(def, "name").trim();
                    let name = if !declared_name.is_empty() {
                        declared_name
                    } else if let Some(known) = known {
                        known.name
                    } else {
                        id.as_str()
                    };
                    let model = models.first().cloned().unwrap_or_default();
                    c.push("pi", "Pi", name, base, &key, models, &model, Some("Custom provider in Pi".into()));
                }
            }
        }
    }
}

// ── local servers ──────────────────────────────────────────────────────

async fn probe_models(base: &str) -> Vec<String> {
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_millis(600))
        .timeout(std::time::Duration::from_millis(1800))
        .build()
    else {
        return Vec::new();
    };
    let Ok(response) = client
        .get(format!("{base}/models"))
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
    else {
        return Vec::new();
    };
    if !response.status().is_success() {
        return Vec::new();
    }
    let Ok(body) = response.json::<serde_json::Value>().await else {
        return Vec::new();
    };
    let Some(list) = body.get("data").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut models: Vec<String> = list
        .iter()
        .filter_map(|entry| entry.get("id").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .map(str::to_string)
        .collect();
    models.sort();
    models.dedup();
    models.truncate(200);
    models
}

// ── the scan ───────────────────────────────────────────────────────────

pub async fn scan() -> Vec<ProviderImport> {
    let mut c = Collector::default();
    if let Some(home) = home_dir() {
        collect_opencode(&mut c, &home);
        collect_cline(&mut c, &home);
        collect_codex(&mut c, &home);
        collect_pi(&mut c, &home);
        collect_kimi(&mut c, &home);
        collect_qwen(&mut c, &home);
        collect_continue(&mut c, &home);
        collect_claude_code(&mut c, &home);
        collect_gemini_cli(&mut c, &home);
        collect_openclaw(&mut c, &home);
        collect_aider(&mut c, &home);
    }
    collect_known_env(&mut c, "env", "Environment", &HashMap::new(), None);

    let (ollama, lm_studio) = tokio::join!(
        probe_models("http://127.0.0.1:11434/v1"),
        probe_models("http://127.0.0.1:1234/v1")
    );
    if !ollama.is_empty() {
        let model = ollama[0].clone();
        c.push(
            "ollama",
            "Ollama",
            "Ollama",
            "http://127.0.0.1:11434/v1",
            "ollama",
            ollama,
            &model,
            Some("Running on this computer".into()),
        );
    }
    if !lm_studio.is_empty() {
        let model = lm_studio[0].clone();
        c.push(
            "lm-studio",
            "LM Studio",
            "LM Studio",
            "http://127.0.0.1:1234/v1",
            "lm-studio",
            lm_studio,
            &model,
            Some("Running on this computer".into()),
        );
    }
    c.out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dotenv_reads_exports_and_quotes() {
        let env = parse_dotenv("OPENROUTER_API_KEY=\"sk-or-123\"\nexport GROQ_API_KEY='gsk_456'\n# comment\nBAD LINE\n");
        assert_eq!(env.get("OPENROUTER_API_KEY").map(String::as_str), Some("sk-or-123"));
        assert_eq!(env.get("GROQ_API_KEY").map(String::as_str), Some("gsk_456"));
        assert_eq!(env.len(), 2);
    }

    #[test]
    fn jsonc_strips_comments_and_trailing_commas() {
        let text = "{\n  // note\n  \"a\": \"x // not a comment\",\n  /* block */ \"b\": [1, 2,],\n}";
        let parsed: serde_json::Value = serde_json::from_str(&strip_jsonc(text)).unwrap();
        assert_eq!(parsed["a"], "x // not a comment");
        assert_eq!(parsed["b"][1], 2);
    }

    #[test]
    fn opencode_values_resolve_api_keys_only() {
        assert_eq!(opencode_value_key("{\"type\":\"api\",\"key\":\"sk-1\"}").as_deref(), Some("sk-1"));
        assert_eq!(opencode_value_key("{\"type\":\"key\",\"key\":\"sk-2\"}").as_deref(), Some("sk-2"));
        assert_eq!(opencode_value_key("{\"type\":\"oauth\",\"access\":\"x\"}"), None);
    }

    #[test]
    fn known_providers_map_aliases() {
        assert_eq!(known_for_provider("openrouter").unwrap().id, "openrouter");
        assert_eq!(known_for_provider("openai-native").unwrap().id, "openai");
        assert_eq!(known_for_provider("gemini").unwrap().id, "google");
        assert_eq!(known_for_provider("zhipuai").unwrap().id, "zai");
        assert_eq!(known_for_provider("opencode-go").unwrap().id, "opencode");
        assert!(known_for_provider("some-unknown").is_none());
        assert_eq!(known_for_base("https://openrouter.ai/api/v1/").unwrap().id, "openrouter");
    }

    #[test]
    fn pi_secrets_skip_commands_and_resolve_references() {
        assert_eq!(resolve_reference_secret("!op read op://vault/key"), None);
        let literal = "sk-pi-literal-key";
        assert_eq!(resolve_reference_secret(literal).as_deref(), Some(literal));
        let env_name = "HOOK_TEST_UNSET_PI_KEY";
        std::env::remove_var(env_name);
        assert_eq!(resolve_reference_secret(env_name), None);
        std::env::set_var(env_name, "sk-from-env");
        assert_eq!(resolve_reference_secret(env_name).as_deref(), Some("sk-from-env"));
        assert_eq!(resolve_reference_secret("$HOOK_TEST_UNSET_PI_KEY").as_deref(), Some("sk-from-env"));
        std::env::remove_var(env_name);
    }

    #[test]
    fn continue_items_parse_from_yaml() {
        let text = "name: My Config\nversion: 1.0.0\nmodels:\n  - name: code\n    provider: openrouter\n    model: deepseek/deepseek-v4\n    apiKey: ${ secrets.OPENROUTER_KEY }}\n  - name: other\n    provider: groq\n    model: llama\n    apiKey: gsk-literal\n";
        let items = yaml_model_items(text);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].get("provider").map(String::as_str), Some("openrouter"));
        assert_eq!(items[1].get("model").map(String::as_str), Some("llama"));
        let mut env = HashMap::new();
        env.insert("OPENROUTER_KEY".to_string(), "sk-or-test".to_string());
        assert_eq!(resolve_continue_secret("${ secrets.OPENROUTER_KEY }}", &env).as_deref(), Some("sk-or-test"));
        assert_eq!(resolve_continue_secret("gsk-literal", &env).as_deref(), Some("gsk-literal"));
        assert_eq!(resolve_continue_secret("${ secrets.MISSING }}", &env), None);
    }

    #[test]
    fn claude_gateways_map_to_openai_compatible_bases() {
        let (name, base) = claude_gateway("https://api.z.ai/api/anthropic").unwrap();
        assert_eq!(name, "Z.ai");
        assert_eq!(base, "https://api.z.ai/api/paas/v4");
        let (_, base) = claude_gateway("https://api.z.ai/api/coding/anthropic").unwrap();
        assert_eq!(base, "https://api.z.ai/api/coding/paas/v4");
        let (_, base) = claude_gateway("https://api.kimi.com/coding/").unwrap();
        assert_eq!(base, "https://api.kimi.com/coding/v1");
        let (name, base) = claude_gateway("").unwrap();
        assert_eq!((name.as_str(), base.as_str()), ("Anthropic", "https://api.anthropic.com/v1"));
        assert!(claude_gateway("https://gateway.example.com/anthropic").is_none());
    }

    #[test]
    fn yaml_models_stop_at_the_next_top_level_section() {
        let text = "models:\n  - provider: openai\n    apiKey: sk-a\n    model: gpt-x\nother:\n  - provider: ignored\n    apiKey: sk-b\n";
        let items = yaml_model_items(text);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].get("apiKey").map(String::as_str), Some("sk-a"));
    }
}