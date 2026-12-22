import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * The one-line install command, with a copy button.
 *
 * This is how Hook gets onto a Windows machine from this site: the browser
 * never downloads the installer, so Windows does not tag it as a file from the
 * internet and the SmartScreen prompt never appears. The command runs
 * `public/install.ps1`, which checks the installer against the release index
 * before running it.
 */
export function InstallCommand({ command, hint = "Windows · paste into PowerShell" }: {
  command: string;
  hint?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const text = useRef<HTMLElement>(null);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      // No clipboard API on an insecure origin: select the command instead, so
      // the reader can copy it with Ctrl+C.
      const selection = window.getSelection();
      if (text.current && selection) {
        const range = document.createRange();
        range.selectNodeContents(text.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div className="install-block">
      <div className="install-command">
        <code className="install-command-text" ref={text}>{command}</code>
        <button
          type="button"
          className="install-command-copy"
          data-copied={copied || undefined}
          onClick={() => void copy()}
          aria-label={copied ? "Install command copied" : "Copy the install command"}
        >
          {copied
            ? <Check size={15} aria-hidden="true" />
            : <Copy size={15} aria-hidden="true" />}
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      {hint && <p className="install-hint">{hint}</p>}
    </div>
  );
}
