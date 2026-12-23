import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

import { highlight } from "./highlight";
import { copyText } from "./clipboard";

interface Props {
  code: string;
  lang: string;
  streaming: boolean;
}

/**
 * The highlighted code, as a value a chrome:// page will accept.
 *
 * Shiki's output is escaped text inside its own `<pre><code>` — ours, not the
 * model's. But a WebUI enforces Trusted Types, where assigning a plain string
 * to innerHTML (which is how React draws `dangerouslySetInnerHTML`) is refused
 * with a SecurityError, and one refused render takes the whole thread down.
 * The string is therefore minted by a policy that only accepts that one shape.
 * Desktop windows have no `trustedTypes` and keep the plain string.
 */
let codePolicy:
  | { createHTML(html: string): TrustedHTML }
  | null
  | undefined;

function trustedCodeHtml(html: string): string | TrustedHTML | null {
  if (codePolicy === undefined) {
    const factory = (
      globalThis as {
        trustedTypes?: {
          createPolicy(
            name: string,
            rules: { createHTML(html: string): string },
          ): { createHTML(html: string): TrustedHTML };
        };
      }
    ).trustedTypes;
    try {
      codePolicy = factory
        ? factory.createPolicy("hook-code", {
            createHTML: (value) => {
              const trimmed = value.trim();
              if (!trimmed.startsWith("<pre") || !trimmed.endsWith("</pre>")) {
                throw new TypeError("highlighted code is a <pre> block");
              }
              return value;
            },
          })
        : null;
    } catch {
      // A page whose policy list refuses the name draws the plain block below.
      codePolicy = null;
    }
  }
  return codePolicy ? codePolicy.createHTML(html) : html;
}

export function CodeBlock({ code, lang, streaming }: Props) {
  const [html, setHtml] = useState<string | TrustedHTML>("");
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (streaming) {
      setHtml("");
      return;
    }
    let alive = true;
    void highlight(code, lang).then((result) => {
      if (!alive) return;
      const trusted = trustedCodeHtml(result);
      setHtml(trusted ?? "");
    });
    return () => {
      alive = false;
    };
  }, [code, lang, streaming]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    if (await copyText(code)) {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || "text"}</span>
        <button className="copy-btn" onClick={() => void copy()}>
          {copied ? <Check strokeWidth={2.2} /> : <Copy strokeWidth={1.9} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {html ? (
        <div dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre>
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}
