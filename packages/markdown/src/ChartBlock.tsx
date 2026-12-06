import { memo, useEffect, useMemo, useState } from "react";

import { blockHeight, type DataBlock } from "./blocks.ts";
import { chartConfig, readChart, type ChartData } from "./chart.ts";
import { BlockShell, useMeasuredWidth, useElement } from "./BlockShell.tsx";

/**
 * The chart, drawn by Chart.js into a canvas.
 *
 * Canvas rather than SVG because a chart is a drawing of hundreds of points, not
 * a document an outline should see; it prints at twice the pixel density so a
 * page of paper does not get a soft graph (`devicePixelRatio: 2`), and there is
 * no animation, no tooltip and no click — a document's graph is a picture of the
 * numbers above it, not a program.
 *
 * The library is imported when the first chart is drawn, never with the app:
 * most documents have none, and the browser's dock bundle shares this code.
 */

let loading: Promise<typeof import("chart.js").Chart> | null = null;

function loadChart(): Promise<typeof import("chart.js").Chart> {
  loading ??= import("chart.js").then((module) => {
    // The controllers this dialect can ask for, and nothing else: a chart with
    // tooltips and animations turned off needs no plugins beyond these.
    module.Chart.register(
      module.BarController,
      module.LineController,
      module.ScatterController,
      module.PieController,
      module.CategoryScale,
      module.LinearScale,
      module.PointElement,
      module.LineElement,
      module.BarElement,
      module.ArcElement,
      module.Filler,
      module.Legend,
    );
    return module.Chart;
  });
  return loading;
}

export const ChartBlock = memo(function ChartBlock({ block }: { block: DataBlock }) {
  // Keyed on the block's text rather than the object: a reply arrives a few
  // characters at a time, and a fresh object every delta would destroy and
  // rebuild the chart on each one.
  const signature = `${block.caption}
${JSON.stringify(block.attrs)}
${block.body}`;
  const data = useMemo(() => readChart(block), [signature]);
  const height = blockHeight(block, 240, 120, 900);
  const [box, element] = useElement<HTMLDivElement>();
  const width = useMeasuredWidth(element);
  const [drawn, setDrawn] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (data.problem) return;
    const canvas = element?.querySelector("canvas");
    if (!canvas) return;
    let instance: { destroy: () => void } | null = null;
    let cancelled = false;
    let repaint: (() => void) | null = null;
    let print: (() => void) | null = null;
    const observer = new MutationObserver(() => repaint?.());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const beforePrint = () => print?.();
    const afterPrint = () => repaint?.();
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    void loadChart()
      .then((Chart) => {
        if (cancelled) return;
        const draw = (printing = false) => {
          instance?.destroy();
          const css = getComputedStyle(canvas);
          const token = (name: string) => css.getPropertyValue(name).trim();
          const dark = !printing && css.colorScheme === "dark";
          const palette = dark ? {
            ink: token("--ink-2"),
            grid: token("--line"),
            paper: token("--ivory"),
            colors: ["--accent", "--info", "--warning", "--ok", "--danger", "--semantic-purple"].map(token),
          } : undefined;
          instance = new Chart(canvas, chartConfig(data, palette) as never) as unknown as { destroy: () => void };
          setDrawn(true);
        };
        repaint = () => draw();
        print = () => draw(true);
        draw();
      })
      .catch((error: unknown) => {
        // Never a silent blank box: a chart that cannot draw says why.
        if (!cancelled) setFailure(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      observer.disconnect();
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
      instance?.destroy();
    };
  }, [data, element]);

  const problem = data.problem ?? failure;
  if (problem) {
    return (
      <BlockShell block={block} kind="chart" className="hook-chart" ready>
        <p className="hook-block-problem">{problem}</p>
        <pre className="hook-block-source">{block.body}</pre>
      </BlockShell>
    );
  }

  // Drawn means drawn *at a width*: the print copy is measured off screen
  // before it prints, and a chart built into a zero-width box is not a chart.
  return (
    <BlockShell block={block} kind="chart" className="hook-chart" ready={drawn && width > 0}>
      <div ref={box} className="hook-chart-canvas" style={{ height: `${height}px` }}>
        <canvas role="img" aria-label={describe(block, data)} />
      </div>
    </BlockShell>
  );
});

/** What a reader who cannot see the canvas is told it says. */
function describe(block: DataBlock, data: ChartData): string {
  const title = block.caption ? `${block.caption}: ` : "";
  const series = data.series.map((one) => `${one.name} (${one.values.length} points)`).join(", ");
  return `${title}a ${data.type} chart of ${data.labels.length} rows, ${series}`;
}
