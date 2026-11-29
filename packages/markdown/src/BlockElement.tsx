import { memo, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from "react";

import { dataBlockFrom, type DataBlock } from "./blocks.ts";
import { ChartBlock } from "./ChartBlock.tsx";
import { DiagramBlock } from "./DiagramBlock.tsx";
import { SketchBlock } from "./SketchBlock.tsx";

/**
 * The `div` a data block arrives as, in every surface that draws the dialect.
 *
 * `remark.ts` gives a chart, a sketch and a diagram the same element and three
 * attributes (`data-block`, `data-caption`, `data-body`); this is where those
 * become the right drawing. A reply in a chat and a page in Workspace go through
 * it, so a graph is the same graph in both — and any other `div` is a `div`.
 */
/**
 * The drawing a block names. One place chooses it, so a chart in the editor, in
 * a document and in a reply is the same component and cannot drift.
 */
export const DataBlockView = memo(function DataBlockView({ block }: { block: DataBlock }) {
  switch (block.kind) {
    case "chart":
      return <ChartBlock block={block} />;
    case "sketch":
      return <SketchBlock block={block} />;
    default:
      return <DiagramBlock block={block} />;
  }
});

/**
 * The `div` the read view hands over: a data block's three attributes become
 * `DataBlockView`, and every other `div` is the `div` it was.
 */
export const BlockElement = memo(function BlockElement(
  props: ComponentPropsWithoutRef<"div">,
): ReactElement {
  const { node, ...rest } = props as unknown as Record<string, unknown> & { children?: ReactNode };
  const block = dataBlockFrom(rest);
  if (!block) return <div {...(rest as ComponentPropsWithoutRef<"div">)} />;
  return <DataBlockView block={block} />;
});
