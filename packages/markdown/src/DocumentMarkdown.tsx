import { memo, useMemo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkDirective from "remark-directive";

import {
  MATH_REHYPE,
  mathFractions,
  mathProse,
  normalizeDisplayMath,
  remarkMath,
} from "./math.ts";
import { normalizeContainerFences } from "./fences.ts";
import { documentBreaks, documentDirectives } from "./remark.ts";
import { BlockElement } from "./BlockElement.tsx";
import { documentImageSource, parseImageWidth } from "./images.ts";
import { documentImageUrl, pictureRef } from "./pictures.ts";
import { PictureImage } from "./PictureImage.tsx";
import { readDocumentMeta } from "./meta.ts";

/**
 * A Hook Workspace document, on any surface.
 *
 * The desktop's dashboard tile, the chat side panel and the phone's sheet all
 * draw documents through here, so the same Markdown is the same page
 * everywhere. The root carries `hook-doc` (tokens.css), whose numbers are the
 * formatted editor's, so the page a person reads matches the one they wrote —
 * including its line breaks: a single newline is one, as in the editor, never
 * the space CommonMark would put there.
 *
 * Raw HTML is not parsed at all: the dialect is the only formatting language,
 * and a document can never inject an element.
 *
 * The document's direction is its own too: `::meta{direction=rtl}` on the top
 * line flips the page, and the line itself never reaches the output.
 */
export interface DocumentMarkdownProps {
  markdown: string;
  /** Where a link should open, when the surface can open one. */
  onOpen?: (url: string) => void;
  /**
   * What opens a link. Reading a document never navigates on its own, so the
   * desktop asks for Ctrl+click (⌘ on a Mac) — the gesture the formatted editor
   * already uses. A phone has no such modifier, so its sheet opens on a tap.
   */
  linkMode?: "ctrl" | "tap";
  /** Extra class for a surface that sizes the page down, such as a tile. */
  className?: string;
  /**
   * How the pictures load. A page that is about to be printed asks for
   * `eager`: a lazy picture is one the browser may decide not to fetch for a
   * page that has no viewport yet, and a PDF with an empty box in it is worse
   * than a page that took a moment longer.
   */
  imageLoading?: "lazy" | "eager";
  /**
   * Carry the source's blank lines into the marks the print sheet reads
   * (`index.css`, `.ws-print[data-pages] [data-gap]`). A page whose cuts came
   * from the formatted editor needs them: there a blank line is a line box the
   * editor measured its cuts with, not the paragraph gap the read view invents.
   * `DocumentPage`'s print copy is the caller; the chat panel and the phone
   * paginate from an estimate that never saw those cuts.
   */
  pageGaps?: boolean;
}

/**
 * The read view's pipeline. `documentDirectives` has one option and it is only
 * for the print copy, so the gap marks are a second array rather than a flag
 * the surface has to remember to clear.
 */
function pluginsFor(pageGaps: boolean) {
  const directives = pageGaps ? () => documentDirectives({ gaps: true }) : documentDirectives;
  return [
    remarkGfm,
    remarkDirective,
    remarkMath,
    mathProse as never,
    mathFractions as never,
    directives as never,
    documentBreaks as never,
  ];
}

/** MathML: no stylesheet, no fonts, nothing to inline. */
const rehypePlugins = MATH_REHYPE as never;

export const DocumentMarkdown = memo(function DocumentMarkdown({
  markdown,
  onOpen,
  linkMode = "ctrl",
  className,
  imageLoading = "lazy",
  pageGaps = false,
}: DocumentMarkdownProps) {
  const direction = useMemo(() => readDocumentMeta(markdown).direction, [markdown]);
  const source = useMemo(
    () => normalizeContainerFences(normalizeDisplayMath(markdown)),
    [markdown],
  );
  const remarkPlugins = useMemo(() => pluginsFor(pageGaps), [pageGaps]);
  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        // A document is read, not navigated: a plain click must never take the
        // window anywhere, so a link opens only while the reader holds Ctrl
        // (⌘ on a Mac) — the same gesture the formatted editor uses. A
        // surface with nowhere to open a link draws it as the text it is.
        if (!onOpen || !href) return <span className="hook-doc-link">{children}</span>;
        return (
          <a
            href={href}
            className="hook-doc-link"
            data-openable="true"
            title={linkMode === "ctrl" ? "Ctrl+click to open" : undefined}
            onClick={(event) => {
              event.preventDefault();
              if (linkMode === "ctrl" && !event.ctrlKey && !event.metaKey) return;
              onOpen(href);
            }}
            onAuxClick={(event) => {
              // The middle button is the same gesture with one hand.
              if (event.button !== 1) return;
              event.preventDefault();
              onOpen(href);
            }}
          >
            {children}
          </a>
        );
      },
      img({ alt, src, title }) {
        // The title is the image's width in this dialect (`images.ts`), not a
        // tooltip: a picture sized by dragging its corner keeps that size on
        // every surface that draws the page.
        const width = parseImageWidth(title);
        // A picture Hook holds: the id is the whole address, and the bytes come
        // from the picture store — this machine's, or the document's project.
        const id = typeof src === "string" ? pictureRef(src) : null;
        if (id) {
          return (
            <PictureImage
              id={id}
              alt={alt}
              className="hook-doc-image"
              loading={imageLoading}
              width={width}
            />
          );
        }
        const source = typeof src === "string" ? documentImageSource(src) : undefined;
        if (!source) return <span>{alt || "Image"}</span>;
        return (
          <img
            className="hook-doc-image"
            src={source}
            alt={alt ?? ""}
            loading={imageLoading}
            referrerPolicy="no-referrer"
            style={width ? { width: `${width}%`, height: "auto" } : undefined}
          />
        );
      },
      input({ checked }) {
        return <span className="hook-doc-checkbox">{checked ? "☑" : "☐"}</span>;
      },
      // A chart, a sketch or a diagram arrives as a `div` carrying its own body:
      // the body is data for a renderer, never Markdown.
      div: BlockElement,
    }),
    [onOpen, imageLoading, linkMode],
  );

  return (
    <div
      className={className ? `hook-doc ${className}` : "hook-doc"}
      // A document with no `::meta` is left to right even when the product's
      // own interface is Hebrew: its direction is in the text, not inherited
      // from the window around it.
      dir={direction}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins as never}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={(url, key, node) =>
          key === "src" && node.tagName === "img"
            ? documentImageUrl(url, documentImageSource)
            : defaultUrlTransform(url)
        }
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
