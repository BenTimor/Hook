import { memo, useId, useMemo } from "react";

import type { DataBlock } from "./blocks.ts";
import { BlockShell, useElement, useMeasuredWidth } from "./BlockShell.tsx";
import { parseSketch, sketchHeight, sketchShapes, type SketchShape } from "./sketch.ts";

/**
 * A sketch, drawn in the reader's browser from the commands in the body.
 *
 * No HTML and no script: the scene is a list of lines, polygons and words, and
 * this file is the only place that turns it into SVG. Labels are React text, so
 * they are escaped by React rather than by a sanitiser, and a sketch cannot draw
 * anything that is not one of the shapes `sketchShapes` returns.
 */
export const SketchBlock = memo(function SketchBlock({ block }: { block: DataBlock }) {
  const signature = `${JSON.stringify(block.attrs)}
${block.body}`;
  const scene = useMemo(() => parseSketch(block), [signature]);
  const height = sketchHeight(block);
  const [box, element] = useElement<HTMLDivElement>();
  const width = useMeasuredWidth(element);
  const shapes = useMemo(
    () => (width > 0 && !scene.problem ? sketchShapes(scene, width, height) : []),
    [scene, width, height],
  );

  if (scene.problem) {
    return (
      <BlockShell block={block} kind="sketch" className="hook-sketch" ready>
        <p className="hook-block-problem">{scene.problem}</p>
        <pre className="hook-block-source">{block.body}</pre>
      </BlockShell>
    );
  }

  return (
    <BlockShell block={block} kind="sketch" className="hook-sketch" ready={width > 0}>
      <div ref={box} className="hook-sketch-frame" style={{ height: `${height}px` }}>
        {width > 0 ? <SketchSvg shapes={shapes} width={width} height={height} hand={scene.hand} /> : null}
      </div>
    </BlockShell>
  );
});

function SketchSvg({
  shapes,
  width,
  height,
  hand,
}: {
  shapes: SketchShape[];
  width: number;
  height: number;
  hand: boolean;
}) {
  const raw = useId();
  const id = `hook-hand-${raw.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      className="hook-sketch-svg"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {hand ? (
        <defs>
          {/* A hand-drawn waver, and nothing else: a displacement map over the
              strokes, deterministic so the same sketch draws the same way in
              the window and in the PDF. */}
          <filter id={id} x="-5%" y="-5%" width="110%" height="110%">
            <feTurbulence type="fractalNoise" baseFrequency="0.02" numOctaves="2" seed="7" result="noise" />
            <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.5" xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      ) : null}
      <g filter={hand ? `url(#${id})` : undefined}>
        {shapes.map((shape, index) => {
          switch (shape.kind) {
            case "line":
              return (
                <line
                  key={index}
                  x1={shape.x1}
                  y1={shape.y1}
                  x2={shape.x2}
                  y2={shape.y2}
                  className={shape.className}
                  strokeDasharray={shape.dash}
                />
              );
            case "path":
              return <path key={index} d={shape.d} className={shape.className} fill="none" />;
            case "polygon":
              return <polygon key={index} points={shape.points} className={shape.className} />;
            case "circle":
              return <circle key={index} cx={shape.cx} cy={shape.cy} r={shape.r} className={shape.className} />;
            case "text":
              return (
                <text key={index} x={shape.x} y={shape.y} className={shape.className} textAnchor={shape.anchor}>
                  {shape.text}
                </text>
              );
          }
        })}
      </g>
    </svg>
  );
}
