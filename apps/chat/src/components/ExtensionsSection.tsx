import { useState } from "react";
import { FolderOpen, PackagePlus, Trash2 } from "lucide-react";
import { Switch } from "@hook/ui";

import { api } from "../lib/bridge";
import type { InstalledExtension } from "../lib/types";
import { useChatStore } from "../store/useChatStore";

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

function schemaProperties(extension: InstalledExtension): Array<[string, Record<string, unknown>]> {
  const schema = extension.settingsSchema;
  if (!schema || typeof schema !== "object") return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object") return [];
  return Object.entries(properties as Record<string, unknown>).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      Boolean(entry[1]) && typeof entry[1] === "object",
  );
}

/**
 * Installed extensions, their declared permissions and the switch that starts
 * them. Installing copies to this computer disabled; enabling is the consent
 * step. The backend still enforces every permission at the host boundary.
 */
export function ExtensionsSection() {
  const settings = useChatStore((s) => s.settings);
  const extensions = settings?.extensions ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = (next: Awaited<ReturnType<typeof api.installExtension>>) => {
    useChatStore.setState({ settings: next });
  };

  const run = async (id: string, work: () => Promise<void>) => {
    setBusy(id);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(null);
    }
  };

  const install = (kind: "folder" | "archive") =>
    run("install", async () => {
      const path = await api.pickExtensionSource(kind);
      if (!path) return;
      apply(await api.installExtension(path));
    });

  const setEnabled = (extension: InstalledExtension, enabled: boolean) =>
    run(extension.id, async () => {
      if (enabled) {
        const declared = extension.permissions.length
          ? extension.permissions.join(", ")
          : "no special permissions beyond API discovery";
        const warning =
          "Installed extensions are code and a security risk. Only enable extensions you trust.\n\n" +
          extension.name +
          " declares: " +
          declared +
          ".\n\nEnable it?";
        if (!window.confirm(warning)) return;
      }
      apply(await api.setExtensionEnabled(extension.id, enabled));
    });

  const remove = (extension: InstalledExtension) =>
    run(extension.id, async () => {
      if (
        !window.confirm(
          "Remove " +
            extension.name +
            "? This deletes its installed files and saved settings from this computer.",
        )
      ) {
        return;
      }
      apply(await api.removeExtension(extension.id));
    });

  return (
    <>
      <section className="sheet-section">
        <div className="sheet-label">
          <span>Extensions</span>
          <span className="status">{extensions.length}</span>
        </div>
        <p className="sheet-help">
          Extensions add tools, slash commands, settings and lifecycle hooks to
          Hook. Installed code is a security risk: only install from sources you
          trust. Extensions run in a sandbox and every host call is checked
          against the permissions in their manifest. A <code>full</code>{" "}
          permission means shell access and every Hook function with your
          permissions. Extensions are installed for this computer only.
        </p>
        <div className="update-settings-row">
          <div className="update-settings-copy">
            <strong>Install an extension</strong>
            <span>From a folder or a packaged .zip. It starts disabled until you enable it.</span>
          </div>
          <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => void install("folder")}
            >
              <FolderOpen size={16} strokeWidth={1.8} />
              Install folder...
            </button>
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => void install("archive")}
            >
              <PackagePlus size={16} strokeWidth={1.8} />
              Install .zip...
            </button>
          </div>
        </div>
        {error ? <p className="sheet-help" style={{ color: "var(--danger, #b42318)" }}>{error}</p> : null}
      </section>

      {extensions.length === 0 ? (
        <section className="sheet-section">
          <p className="sheet-help muted">
            No extensions installed. The extension manifest is{" "}
            <code>hook-extension.json</code>; the entry is bundled JavaScript
            exporting a function that receives the Hook extension API.
          </p>
        </section>
      ) : (
        extensions.map((extension) => (
          <section className="sheet-section" key={extension.id}>
            <div className="sheet-label">
              <span>
                {extension.name}
                {extension.version ? " · " + extension.version : ""}
              </span>
              <span className="status" data-on={extension.enabled}>
                {extension.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
            <p className="sheet-help">
              <code>{extension.id}</code>
              {extension.description ? " — " + extension.description : ""}
            </p>
            {extension.warnings.map((warning) => (
              <p className="sheet-help" key={warning} style={{ color: "var(--danger, #b42318)" }}>
                {warning}
              </p>
            ))}
            {extension.error ? (
              <p className="sheet-help" style={{ color: "var(--danger, #b42318)" }}>
                Error: {extension.error}
              </p>
            ) : null}
            {extension.status ? <p className="sheet-help">Status: {extension.status}</p> : null}
            <p className="sheet-help">
              <strong>Permissions:</strong>{" "}
              {extension.permissions.length ? extension.permissions.join(", ") : "none declared"}
            </p>
            {extension.tools.length ? (
              <p className="sheet-help">
                <strong>Tools:</strong>{" "}
                {extension.tools.map((tool) => tool.name).join(", ")}
              </p>
            ) : null}
            {extension.commands.length ? (
              <p className="sheet-help">
                <strong>Commands:</strong>{" "}
                {extension.commands.map((command) => "/" + command.name).join(", ")}
              </p>
            ) : null}
            {extension.hooks.length ? (
              <p className="sheet-help">
                <strong>Hooks:</strong> {extension.hooks.join(", ")}
              </p>
            ) : null}

            {schemaProperties(extension).map(([key, property]) => {
              const label = String(property.title ?? key);
              const value = extension.settings[key] ?? property.default;
              if (property.type === "boolean") {
                return (
                  <label className="settings-toggle-row" key={key}>
                    <span className="settings-toggle-copy">{label}</span>
                    <Switch
                      label={label}
                      checked={Boolean(value)}
                      onChange={(checked) =>
                        void run(extension.id, async () => {
                          apply(await api.setExtensionSetting(extension.id, key, checked));
                        })
                      }
                    />
                  </label>
                );
              }
              return (
                <label className="sheet-help" key={key} style={{ display: "block" }}>
                  {label}
                  <input
                    className="input"
                    type={property.type === "number" || property.type === "integer" ? "number" : "text"}
                    defaultValue={value === undefined || value === null ? "" : String(value)}
                    onBlur={(event) => {
                      const raw = event.target.value;
                      const next =
                        property.type === "number" || property.type === "integer"
                          ? Number(raw)
                          : raw;
                      if (next === value) return;
                      void run(extension.id, async () => {
                        apply(await api.setExtensionSetting(extension.id, key, next));
                      });
                    }}
                  />
                </label>
              );
            })}

            <label className="settings-toggle-row">
              <span className="settings-toggle-copy">
                Enable {extension.name}
              </span>
              <Switch
                label={"Enable " + extension.name}
                checked={extension.enabled}
                onChange={(checked) => void setEnabled(extension, checked)}
              />
            </label>
            <button
              className="btn"
              disabled={busy === extension.id}
              onClick={() => void remove(extension)}
            >
              <Trash2 size={16} strokeWidth={1.8} />
              Remove
            </button>
          </section>
        ))
      )}
    </>
  );
}
