import test from "node:test";
import assert from "node:assert/strict";

import { CHART_COLORS, chartConfig, readChart, readNumber } from "./chart.ts";
import type { DataBlock } from "./blocks.ts";

/**
 * A chart is a table and a few settings, so the reader is where every rule of
 * the block lives: what a column is, what an empty cell means, and what a block
 * whose numbers are not numbers says about it.
 */

function chart(body: string, attrs: Record<string, string> = {}): DataBlock {
  return { kind: "chart", caption: "", body, attrs };
}

const SALES = [
  "| Quarter | 2024 | 2025 |",
  "| --- | --- | --- |",
  "| Q1 | 12 | 18 |",
  "| Q2 | 14 |  |",
  "| Q3 | 9 | 26 |",
].join("\n");

test("a table is a label column and a series per value column", () => {
  const data = readChart(chart(SALES));
  assert.equal(data.problem, undefined);
  assert.deepEqual(data.labels, ["Q1", "Q2", "Q3"]);
  assert.deepEqual(
    data.series.map((series) => series.name),
    ["2024", "2025"],
  );
  assert.deepEqual(data.series[0].values, [12, 14, 9]);
  // An empty cell is a gap, never a zero.
  assert.deepEqual(data.series[1].values, [18, null, 26]);
  assert.equal(data.type, "bar");
  assert.equal(data.legend, true, "two series get a legend");
  assert.equal(data.stacked, false);
});

test("bars are the default and a block can ask for anything else", () => {
  assert.equal(readChart(chart(SALES, { type: "line" })).type, "line");
  assert.equal(readChart(chart(SALES, { type: "AREA" })).type, "area");
  // An unknown word is the default rather than a broken block.
  assert.equal(readChart(chart(SALES, { type: "sankey" })).type, "bar");
});

test("one series needs no legend unless it asks", () => {
  const one = ["| Year | Value |", "| --- | --- |", "| 2024 | 3 |"].join("\n");
  assert.equal(readChart(chart(one)).legend, false);
  assert.equal(readChart(chart(one, { legend: "on" })).legend, true);
  assert.equal(readChart(chart(SALES, { legend: "off" })).legend, false);
});

test("stacked is off unless it is asked for", () => {
  assert.equal(readChart(chart(SALES, { stacked: "on" })).stacked, true);
  assert.equal(readChart(chart(SALES, { stacked: "false" })).stacked, false);
  assert.equal(readChart(chart(SALES, { unit: "$k" })).unit, "$k");
});

test("a pie keeps the labels and the first value column", () => {
  const data = readChart(chart(SALES, { type: "pie" }));
  assert.equal(data.series.length, 1);
  assert.deepEqual(data.series[0].values, [12, 14, 9]);
});

test("the table is read as Markdown, not as raw text", () => {
  const body = ["| Label | Value |", "| --- | --- |", "| Q**1** | **7** |"].join("\n");
  const data = readChart(chart(body));
  assert.deepEqual(data.labels, ["Q1"]);
  assert.deepEqual(data.series[0].values, [7]);
});

test("a body with no table says so", () => {
  const data = readChart(chart("just some words"));
  assert.match(data.problem ?? "", /Markdown table/);
});

test("a table with no value column says so", () => {
  const data = readChart(chart(["| Label |", "| --- |", "| a |"].join("\n")));
  assert.match(data.problem ?? "", /label column and at least one column/);
});

test("a cell that is not a number names its row and column", () => {
  const body = ["| Label | Value |", "| --- | --- |", "| a | 1 |", "| b | n/a |"].join("\n");
  const data = readChart(chart(body));
  assert.match(data.problem ?? "", /not a number/);
  assert.match(data.problem ?? "", /“n\/a”/);
  // The row's own label and the column's heading: the two things a person can
  // find in the table without counting lines.
  assert.match(data.problem ?? "", /“b”/);
  assert.match(data.problem ?? "", /“Value”/);
});

test("a table whose values are all empty draws nothing and says so", () => {
  const body = ["| Label | Value |", "| --- | --- |", "| a |  |"].join("\n");
  assert.match(readChart(chart(body)).problem ?? "", /nothing to draw/);
});

test("a number is read the way people write them", () => {
  assert.equal(readNumber("12"), 12);
  assert.equal(readNumber(" 12.5 "), 12.5);
  assert.equal(readNumber("1,200"), 1200);
  assert.equal(readNumber("12%"), 12);
  assert.equal(readNumber("$5"), 5);
  assert.equal(readNumber("\u22123"), -3, "a typographic minus is a minus");
  assert.equal(readNumber("1e3"), 1000);
  assert.equal(readNumber(""), null, "empty is a gap");
  assert.equal(readNumber("   "), null);
  assert.equal(readNumber("n/a"), undefined, "not a number at all");
  assert.equal(readNumber("12 kg"), undefined);
});

// ── What Chart.js is asked to draw ───────────────────────────────────────────

test("the config carries the series, and nothing that makes a graph a program", () => {
  const config = chartConfig(readChart(chart(SALES, { type: "line", unit: "$k" })));
  assert.equal(config.type, "line");
  assert.deepEqual(config.data.labels, ["Q1", "Q2", "Q3"]);
  assert.equal(config.data.datasets.length, 2);
  assert.equal(config.data.datasets[0].label, "2024");
  // No animation, no tooltip, no click: a document's graph is a picture.
  assert.equal(config.options.animation, false);
  assert.equal(config.options.plugins.tooltip.enabled, false);
  // Print is at 96 CSS pixels an inch, so a 1× canvas prints soft.
  assert.equal(config.options.devicePixelRatio, 2);
  assert.equal(config.options.scales?.y.title.text, "$k");
});

test("a pie has no axes, and a stacked bar is stacked", () => {
  const pie = chartConfig(readChart(chart(SALES, { type: "pie" })));
  assert.equal(pie.type, "pie");
  assert.equal(pie.options.scales, undefined);
  const stacked = chartConfig(readChart(chart(SALES, { stacked: "on" }))).options.scales as {
    x: { stacked: boolean };
    y: { stacked: boolean };
  };
  assert.equal(stacked.x.stacked, true);
  assert.equal(stacked.y.stacked, true);
  // Stacking nothing is not a setting: bars sit side by side unless asked.
  const plain = chartConfig(readChart(chart(SALES))).options.scales as { y: { stacked: boolean } };
  assert.equal(plain.y.stacked, false);
});

test("every series gets a colour from the dialect", () => {
  const config = chartConfig(readChart(chart(SALES)));
  const colours = config.data.datasets.map((dataset) => dataset.borderColor);
  assert.equal(new Set(colours).size, colours.length);
  assert.ok(colours.every((colour) => (CHART_COLORS as readonly string[]).includes(colour)));
});

test("a screen palette colours labels, grid and series without changing print defaults", () => {
  const palette = { ink: "#bcbcbc", grid: "#383838", paper: "#242424", colors: ["#a3b899", "#9dbfe8"] };
  const data = readChart(chart(SALES, { unit: "$k" }));
  const dark = chartConfig(data, palette);
  assert.equal(dark.options.scales?.x.ticks.color, palette.ink);
  assert.equal(dark.options.scales?.y.title.color, palette.ink);
  assert.equal(dark.options.scales?.y.grid.color, palette.grid);
  assert.deepEqual(dark.data.datasets.map((series) => series.borderColor), palette.colors);
  const pie = chartConfig(readChart(chart(SALES, { type: "pie" })), palette);
  assert.equal(pie.data.datasets[0].borderColor, palette.paper);
  assert.deepEqual(pie.data.datasets[0].backgroundColor, [palette.colors[0], palette.colors[1], palette.colors[0]]);
  assert.equal(chartConfig(data).options.scales?.x.ticks.color, "#5f5a51");
  assert.equal(chartConfig(data, { ...palette, colors: [] }).data.datasets[0].borderColor, CHART_COLORS[0]);
});
