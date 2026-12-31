export { RULES, ruleFor, canonical, familyRule } from "./rules.ts";
export type { DataKind, Rule, RuleScope } from "./rules.ts";

export { parseInline, blockConstructs, blockTitle, firstLine, readTree, nodeText } from "./parse.ts";
export type { Construct, DocumentBlock, MdastNode } from "./parse.ts";

export {
  declaredDirection,
  declaredLayout,
  declaredPages,
  metaLayout,
  metaLine,
  metaPages,
  readDocumentMeta,
} from "./meta.ts";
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
  documentLayouts,
  insertPageBreaks,
  isPageBreakLine,
  pageBreakLayout,
  pageBreakLine,
  pageBreakMarks,
  pageMetrics,
} from "./pages.ts";
export type { PageMetrics, PageOrientation, PageSize, Paper } from "./pages.ts";
export { pageStarts } from "./pagination.ts";
export type { PagePlan, PageSource } from "./pagination.ts";
export {
  exportFileName,
  pageList,
  pageSelectionSummary,
  paginateMarkdown,
  parsePageSelection,
  splitMarkdownPages,
  withDocumentMeta,
} from "./export.ts";
export type { MarkdownPage, PageSelection } from "./export.ts";

/**
 * What Copy puts on the clipboard for a reply: the message, without the
 * direction markers that are structure rather than text.
 */
export { copyableMarkdown } from "./copy.ts";

export { documentImageSource, imageWidthTitle, parseImageWidth } from "./images.ts";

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
 * The three data blocks: a chart of a table, a sketch written as commands, and
 * a diagram in Mermaid's text. Their bodies are not Markdown — they are data for
 * a renderer that ships with Hook — so they are read here, never executed.
 */
export { BlockElement, DataBlockView } from "./BlockElement.tsx";
export {
  blockBody,
  blockHeight,
  dataBlockFrom,
  declaredAttributes,
  embedsReady,
  readAttributes,
} from "./blocks.ts";
export type { DataBlock } from "./blocks.ts";
export { CHART_COLORS, CHART_TYPES, readChart, readNumber } from "./chart.ts";
export type { ChartData, ChartSeries, ChartType } from "./chart.ts";
export { SKETCH_COMMANDS, niceStep, parseSketch, sketchBounds, sketchFrame, sketchShapes } from "./sketch.ts";
export type { SketchFrame, SketchItem, SketchPoint, SketchRect, SketchScene, SketchShape } from "./sketch.ts";
export { diagramHeight, diagramLayout, parseDiagram } from "./diagram.ts";
export type { Diagram, DiagramArrow, DiagramBox, DiagramEdge, DiagramLayout, DiagramNode } from "./diagram.ts";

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

export { closesCount, normalizeContainerFences } from "./fences.ts";

export { ALIGN_VALUES, readAlign, writeAlign } from "./align.ts";
export type { Align, WritableAlign } from "./align.ts";

export {
  MARK_FORMATS,
  activeFormats,
  alignmentAt,
  applyRule,
  automaticTextDirection,
  blockDecorations,
  constructsBetween,
  decorationsFor,
  documentDirection,
  documentLayout,
  documentPages,
  enterHeading,
  enterInline,
  formatAssist,
  insertPageBreak,
  linkAt,
  livePreview,
  nativePointerSelection,
  protectMeta,
  repairBlockDelete,
  repairTransaction,
  ruleFormat,
  setAlignment,
  setBlockDirection,
  setDocumentDirection,
  setDocumentLayout,
  setDocumentPages,
  setPageLayouts,
  toggleDirection,
  toggleInline,
  toggleLinePrefix,
  wrapBlock,
} from "./live.ts";
export type { InlineFormat, LinePrefix, LiveDecorations, LiveOptions, PageLayoutStart } from "./live.ts";
