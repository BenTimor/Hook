/**
 * An image's width, in the Markdown title: `![alt](src "w=60")` is 60% of the
 * text column.
 *
 * Word and Docs resize a picture by dragging its corner, and the size is a
 * property of the picture. A document is Markdown, so the size has to be text;
 * the image's title is the one place standard Markdown already keeps a string
 * beside the address, which is why the dialect spends it on the width instead
 * of a tooltip. A percentage rather than pixels keeps the picture the same size
 * relative to the page — the editor's pages, the preview panel, the phone and
 * the PDF all show it at that share of their own column.
 */
const IMAGE_WIDTH = /^\s*w=(\d{1,3})\s*$/i;

/** The width a title asks for, or null when the title is not one. */
export function parseImageWidth(title: string | null | undefined): number | null {
  if (!title) return null;
  const match = IMAGE_WIDTH.exec(title);
  if (!match) return null;
  const percent = Number(match[1]);
  return percent >= 1 && percent <= 100 ? percent : null;
}

/** The title that sets an image to a width, as the editor writes it. */
export function imageWidthTitle(percent: number): string {
  return `w=${Math.max(1, Math.min(100, Math.round(percent)))}`;
}

/**
 * Only an absolute web address or an embedded raster image is a document image.
 * The read view and the editor both go through here, so a document cannot make
 * the window load anything else.
 */
export function documentImageSource(source: string): string | undefined {
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(source)) return source;
  try {
    const url = new URL(source);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    // Only absolute web URLs and embedded raster images are supported.
  }
  return undefined;
}
