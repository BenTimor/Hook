import { useEffect, useState } from "react";

import { Dialog } from "./Dialog";

/**
 * What to do when an endpoint will not tell us its models.
 *
 * The list is the normal path; this is the honest fallback. It names the
 * provider that did not answer and puts the model field where the person is
 * already looking, instead of leaving them to notice a text input appearing
 * further down the form.
 */
export function ModelFallbackDialog({
  open,
  provider,
  onClose,
  onConfirm,
  confirmLabel = "Use this model",
  multiple = false,
  className,
}: {
  open: boolean;
  provider?: string | null;
  onClose: () => void;
  onConfirm: (model: string, models: string[]) => void;
  confirmLabel?: string;
  multiple?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (open) setDraft("");
  }, [open]);

  const models = [...new Set((multiple ? draft.split(",") : [draft])
    .map((name) => name.trim()).filter(Boolean))];
  const invalid = models.some((name) => name.length > 200 || /\s|\p{Cc}/u.test(name));
  const error = invalid
    ? "Use exact model IDs without spaces. Separate models with commas."
    : models.length > 500 ? "Enter up to 500 models." : null;
  const confirm = () => {
    if (models.length && !error) onConfirm(models[0], models);
  };

  return (
    <Dialog
      open={open}
      className={className}
      title={multiple ? "Enter model names" : "Enter a model name"}
      description={
        provider
          ? `We couldn't find models from ${provider}. You can still connect it by entering ${multiple ? "model names" : "a model name"}.`
          : `We couldn't find models from this provider. You can still connect it by entering ${multiple ? "model names" : "a model name"}.`
      }
      onClose={onClose}
      width={440}
      footer={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={!models.length || Boolean(error)}
            onClick={confirm}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <label className="dlg-field">
        <span>{multiple ? "Model names (comma-separated)" : "Model name"}</span>
        <input
          className="text-input"
          spellCheck={false}
          autoComplete="off"
          placeholder={multiple ? "gpt-4o-mini, llama-3.3-70b, mistral-small" : "gpt-4o-mini"}
          value={draft}
          aria-invalid={Boolean(error)}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") confirm();
          }}
        />
      </label>
      {error ? <p className="dlg-hint bad" role="alert">{error}</p> : null}
      <p className="dlg-hint">
        {multiple
          ? "Separate model IDs with commas. All models will appear in the picker; the first is the default."
          : "Use the exact model ID from your provider."}
        {" "}If the connection details are incorrect, cancel to check the endpoint
        and API key, then try again.
      </p>
    </Dialog>
  );
}
