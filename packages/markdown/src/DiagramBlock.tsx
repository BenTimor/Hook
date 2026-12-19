import { memo, useMemo } from "react";

import type { DataBlock } from "./blocks.ts";
import { BlockShell, useElement, useMeasuredWidth } from "./BlockShell.tsx";
import { ARROW_LABEL_RATIO, diagramHeight, diagramLayout, parseDiagram } from "./diagram.ts";

/**
 * The diagram, drawn in the reader's browser: rectangles, a word in each, and a
 * curve for every arrow.
 *
 * There is no `innerHTML` here and no library: `diagram.ts` turns the body into
 * boxes and paths in pixels, and this file draws them. A label is React text, so
 * a document can never put an element in the page through a diagram.
 */
export const DiagramBlock = memo(function DiagramBlock({ block }: { block: DataBlock }) {
  const diagram = useMemo(() => parseDiagram(block.body), [block.body]);
  const [box, element] = useElement<HTMLDivElement>();
  const width = useMeasuredWidth(element);
  const cap = diagramHeight(block);
  const layout = useMemo(
    () => (width > 0 && !diagram.problem ? diagramLayout(diagram, width, cap) : null),
    [diagram, width, cap],
  );

  if (diagram.problem) {
    return (
      <BlockShell block={block} kind="diagram" className="hook-diagram" ready>
        <p className="hook-block-problem">{diagram.problem}</p>
        <pre className="hook-block-source">{block.body}</pre>
      </BlockShell>
    );
  }

  return (
    <BlockShell block={block} kind="diagram" className="hook-diagram" ready={layout !== null}>
      <div
        ref={box}
        className="hook-diagram-svg"
        style={layout ? { height: `${Math.round(layout.height)}px` } : undefined}
      >
        {layout ? (
          <svg
            viewBox={`0 0 ${Math.round(layout.width)} ${Math.round(layout.height)}`}
            width={Math.round(layout.width)}
            height={Math.round(layout.height)}
            role="img"
            aria-label={diagram.nodes.map((node) => node.label).join(", ")}
          >
            {layout.arrows.map((arrow, index) => (
              <g key={`arrow-${index}`}>
                <path className="hook-diagram-arrow" d={arrow.path} fill="none" />
                <polygon className="hook-diagram-head" points={arrow.head} />
                {arrow.label ? (
                  <text
                    className="hook-diagram-label"
                    style={{ fontSize: layout.fontSize * ARROW_LABEL_RATIO }}
                    x={arrow.labelX}
                    y={arrow.labelY}
                    textAnchor="middle"
                  >
                    {arrow.label}
                  </text>
                ) : null}
              </g>
            ))}
            {layout.boxes.map((node) => (
              <g key={node.node.id}>
                <rect
                  className="hook-diagram-box"
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx={8}
                />
                {node.lines.map((line, index) => (
                  <text
                    key={index}
                    className="hook-diagram-node"
                    // The type is the layout's, because the drawing may have
                    // been scaled to fit: a label that kept 12.5px inside a box
                    // scaled to 15px tall is the overlap this avoids. A style,
                    // not a `fontSize` attribute — a presentation attribute
                    // loses to the class's own `font-size`.
                    style={{ fontSize: layout.fontSize }}
                    x={node.x + node.width / 2}
                    y={
                      node.y +
                      node.height / 2 +
                      (index - (node.lines.length - 1) / 2) * layout.lineHeight +
                      layout.fontSize * 0.34
                    }
                    textAnchor="middle"
                  >
                    {line}
                  </text>
                ))}
              </g>
            ))}
          </svg>
        ) : null}
      </div>
    </BlockShell>
  );
});