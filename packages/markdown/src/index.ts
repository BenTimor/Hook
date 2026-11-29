export { RULES, ruleFor, canonical, familyRule } from "./rules.ts";
export type { Rule, RuleScope } from "./rules.ts";

export { parseInline, blockConstructs, blockTitle, firstLine, readTree } from "./parse.ts";
export type { Construct, DocumentBlock, MdastNode } from "./parse.ts";

export { declaredDirection, declaredPages, metaLine, metaPages, readDocumentMeta } from "./meta.ts";
export type { DocumentMeta, TextDirection } from "./meta.ts";

/**
 * Pages: the paper a document is laid out on (`::meta{pages=a4}`), the
 * `::pagebreak` marker, and where a page fills up by itself.
 */
export {
  PAGE_BREAK_NAME,
  PAPERS,
  PX_PER_MM,
  PAGE_MARGIN_BLOCK_MM,
  PAGE_MARGIN_INLINE_MM,
  PAGE_SEAM_PX,
  isPageBreakLine,
  pageBreakLine,
  pageBreakMarks,
  pageMetrics,
} from "./pages.ts";
export type { PageMetrics, PageSize, Paper } from "./pages.ts";
export { pageStarts } from "./pagination.ts";
export type { PagePlan, PageSource } from "./pagination.ts";

/**
 * What Copy puts on the clipboard for a reply: the message, without the
 * direction markers that are structure rather than text.
 */
export { copyableMarkdown } from "./copy.ts";

export { documentImageSource } from "./images.ts";

/**
 * Pictures by id: `hook:picture/pic_…` in a document, resolved to a data URL by
 * whichever product registered its loader. `pictureRef` is the grammar, and
 * `PictureImage` is the picture itself.
 */
export {
  PICTURE_PREFIX,
  cachedPicture,
  clearPictures,
  documentImageUrl,
  ensurePictures,
  pictureIdsIn,
  pictureMissing,
  pictureRef,
  pictureRefFor,
  rememberPicture,
  setPictureLoader,
  usePictureSource,
} from "./pictures.ts";
export { PictureImage } from "./PictureImage.tsx";
export type { PictureImageProps } from "./PictureImage.tsx";

export { DocumentMarkdown } from "./DocumentMarkdown.tsx";
export type { DocumentMarkdownProps } from "./DocumentMarkdown.tsx";

/**
 * The read view's plugins, for a surface that draws the dialect itself: a chat
 * reply goes through exactly these, so a callout in an answer is the callout a
 * document draws. `remarkDirective` is re-exported from here because this
 * package is the one place that owns the directive grammar; a surface should
 * never bring its own copy.
 */
export { documentBreaks, documentDirectives } from "./remark.ts";
export { default as remarkDirective } from "remark-directive";

/**
 * LaTeX: the syntax is TeX's own, and the output is MathML so no stylesheet or
 * font has to travel with it (`math.ts` for the why).
 */
export {
  MATH_REHYPE,
  latexFractions,
  mathFractions,
  mathProse,
  normalizeDisplayMath,
  proseMath,
  remarkMath,
  renderMath,
} from "./math.ts";

export {
  MARK_FORMATS,
  activeFormats,
  applyRule,
  constructsBetween,
  decorationsFor,
  documentDirection,
  documentPages,
  enterHeading,
  formatAssist,
  insertPageBreak,
  linkAt,
  livePreview,
  protectMeta,
  repairTransaction,
  ruleFormat,
  setDocumentDirection,
  setDocumentPages,
  toggleDirection,
  toggleInline,
  toggleLinePrefix,
  wrapBlock,
} from "./live.ts";
export type { InlineFormat, LinePrefix, LiveDecorations, LiveOptions } from "./live.ts";
