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
}: {
  open: boolean;
  provider?: string | null;
  onClose: () => void;
  onConfirm: (model: string) => void;
}) {
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (open) setDraft("");
  }, [open]);

  const confirm = () => {
    const model = draft.trim();
    if (model) onConfirm(model);
  };

  return (
    <Dialog
      open={open}
      title="No models came back"
      description={
        provider
          ? `${provider} did not return a model list. Enter the model name you want to use.`
          : "The provider did not return a model list. Enter the model name you want to use."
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
            disabled={!draft.trim()}
            onClick={confirm}
          >
            Use this model
          </button>
        </>
      }
    >
      <label className="dlg-field">
        <span>Model name</span>
        <input
          className="text-input"
          spellCheck={false}
          autoComplete="off"
          placeholder="gpt-4o-mini"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") confirm();
          }}
        />
      </label>
      <p className="dlg-hint">
        You can also fix the endpoint or key and try <strong>Find models</strong>{" "}
        again.
      </p>
    </Dialog>
  );
}
