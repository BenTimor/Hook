import { nodeText, readTree, type MdastNode } from "./parse.ts";
import type { DataBlock } from "./blocks.ts";

/**
 * A chart of a table.
 *
 * The body is a plain Markdown table — the format a person can read, fix and
 * diff, and the one an agent writes best — and the attributes say how to draw
 * it. That is the whole grammar: there is no chart configuration language, no
 * per-series script and nothing to execute, which is what keeps a graph in a
 * document a thing the document's own text still contains.
 *
 * Everything here is a pure function over strings, so the reader is tested
 * without a browser, and a block that cannot be read says why in words the
 * agent can act on.
 */

export const CHART_TYPES = ["bar", "line", "area", "scatter", "pie"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

/** The dialect's own colours (`tokens.css`), so a chart looks like Hook. */
export const CHART_COLORS = ["#283b31", "#365f88", "#b58a3a", "#386349", "#a4423a", "#775187"] as const;

export interface ChartSeries {
  name: string;
  /** One per label. `null` is a gap in the line, not a zero. */
  values: (number | null)[];
}

export interface ChartData {
  type: ChartType;
  labels: string[];
  series: ChartSeries[];
  /** What the values are, drawn on the vertical axis: `$k`, `ms`, `%`. */
  unit: string;
  stacked: boolean;
  legend: boolean;
  /** Why the body could not be read; a block that cannot be read draws this. */
  problem?: string;
}

const DEFAULT_TYPE: ChartType = "bar";

export function readChart(block: DataBlock): ChartData {
  const asked = (block.attrs.type ?? "").toLowerCase();
  const type = (CHART_TYPES as readonly string[]).includes(asked) ? (asked as ChartType) : DEFAULT_TYPE;
  const unit = block.attrs.unit ?? "";
  const legend = block.attrs.legend === undefined ? null : !/^(?:off|false|no|0)$/i.test(block.attrs.legend);
  const stacked = block.attrs.stacked === undefined ? false : !/^(?:off|false|no|0)$/i.test(block.attrs.stacked);
  const empty: ChartData = { type, labels: [], series: [], unit, stacked, legend: legend ?? true };

  const table = firstTable(block.body);
  if (!table) {
    return { ...empty, problem: "a chart's body must be a Markdown table (a header row, a | --- | row, then the data)." };
  }
  if (table.length < 2) {
    return { ...empty, problem: "the table needs a heading row and at least one row of values." };
  }

  const header = table[0];
  if (header.length < 2) {
    return { ...empty, problem: "the table needs a label column and at least one column of numbers." };
  }

  const labels: string[] = [];
  const columns: (number | null)[][] = header.slice(1).map(() => []);
  for (let row = 1; row < table.length; row += 1) {
    const cells = table[row];
    labels.push(cells[0] ?? "");
    for (let column = 1; column < header.length; column += 1) {
      const text = cells[column] ?? "";
      const value = readNumber(text);
      if (value === undefined) {
        const heading = (header[column] ?? `column ${column + 1}`).trim();
        const name = (cells[0] ?? "").trim() || `row ${row}`;
        return {
          ...empty,
          problem: `“${text}” is not a number: it is in the row “${name}”, column “${heading}”. Leave the cell empty for a gap, or write plain digits.`,
        };
      }
      columns[column - 1].push(value);
    }
  }

  const series: ChartSeries[] = columns.map((values, index) => ({
    name: (header[index + 1] || `Series ${index + 1}`).trim(),
    values,
  }));

  if (series.every((one) => one.values.every((value) => value === null))) {
    return { ...empty, problem: "every cell in the value columns is empty, so there is nothing to draw." };
  }

  return {
    type,
    labels,
    series: type === "pie" ? [series[0]] : series,
    unit,
    stacked,
    legend: legend ?? series.length > 1,
  };
}

/** The first GFM table in the body, as rows of cell text. */
function firstTable(body: string): string[][] | null {
  const table = find(readTree(body), "table");
  if (!table) return null;
  const rows = (table.children ?? []).filter((row) => row.type === "tableRow");
  const cells = rows.map((row) =>
    (row.children ?? [])
      .filter((cell) => cell.type === "tableCell")
      .map((cell) => nodeText(cell).replace(/\s+/g, " ").trim()),
  );
  return cells.length > 0 ? cells : null;
}

function find(node: MdastNode, type: string): MdastNode | null {
  if (node.type === type) return node;
  for (const child of node.children ?? []) {
    const found = find(child, type);
    if (found) return found;
  }
  return null;
}

/**
 * A cell as a number: `undefined` when it is not one at all, `null` when it is
 * deliberately empty (a gap in the series).
 *
 * Tolerant about the characters a person types around a number — a thousands
 * comma, a percent sign, a currency mark, a typographic minus — and strict
 * about everything else, so an `n/a` in the middle of a series is reported
 * rather than read as zero.
 */
export function readNumber(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/[\u2212\u2013]/g, "-")
    .replace(/[,\s%$€£]/g, "")
    .replace(/^\+/, "");
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

export interface ChartPalette {
  ink: string;
  grid: string;
  paper: string;
  colors: readonly string[];
}

export function chartConfig(data: ChartData, palette?: ChartPalette) {
  const ink = palette?.ink ?? "#5f5a51";
  const grid = palette?.grid ?? "rgba(63, 57, 43, 0.08)";
  const colors = palette?.colors.length ? palette.colors : CHART_COLORS;
  const stacked = data.stacked && (data.type === "bar" || data.type === "area" || data.type === "line");

  const datasets = data.series.map((series, index) => {
    const color = colors[index % colors.length];
    if (data.type === "pie") {
      return {
        data: series.values.map((value) => value ?? 0),
        backgroundColor: data.labels.map((_, at) => colors[at % colors.length]),
        borderColor: palette?.paper ?? "#fffdf9",
        borderWidth: 1,
      };
    }
    if (data.type === "scatter") {
      return {
        label: series.name,
        data: series.values.map((value, at) => ({
          x: numericLabel(data.labels[at], at),
          y: value ?? Number.NaN,
        })),
        borderColor: color,
        backgroundColor: color,
        pointRadius: 3,
      };
    }
    const area = data.type === "area";
    return {
      label: series.name,
      data: series.values,
      borderColor: color,
      backgroundColor: area ? `${color}33` : color,
      borderWidth: data.type === "bar" ? 0 : 2,
      fill: area,
      tension: data.type === "bar" ? 0 : 0.25,
      pointRadius: data.type === "bar" ? 0 : 2,
      spanGaps: false,
    };
  });

  const kind = data.type === "area" ? "line" : data.type;
  const axis = { grid: { color: grid }, ticks: { color: ink, maxRotation: 0 } };

  return {
    type: kind,
    data: { labels: data.labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: 2,
      plugins: {
        legend: data.legend
          ? { display: true, labels: { color: ink, boxWidth: 10, boxHeight: 10, usePointStyle: true } }
          : { display: false },
        tooltip: { enabled: false },
      },
      scales:
        kind === "pie"
          ? undefined
          : {
              x: { ...axis, stacked, offset: kind !== "scatter" },
              y: {
                ...axis,
                stacked,
                beginAtZero: kind !== "scatter",
                title: data.unit ? { display: true, text: data.unit, color: ink } : { display: false },
              },
            },
    },
  };
}

function numericLabel(label: string | undefined, fallback: number): number {
  const text = (label ?? "").trim();
  if (!text) return fallback;
  const value = Number(text.replace(/[,\s]/g, ""));
  return Number.isFinite(value) ? value : fallback;
}
