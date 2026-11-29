import test from "node:test";
import assert from "node:assert/strict";

import { parseSketch, niceStep, sketchBounds, sketchFrame, sketchShapes, type SketchScene } from "./sketch.ts";
import type { DataBlock } from "./blocks.ts";

/**
 * The sketch language, and the geometry it draws.
 *
 * These are the tests that matter most in the whole dialect: a drawing that is
 * *nearly* right is wrong in a way nobody notices on a screen — a force pointing
 * the wrong way, an axis flipped, an angle arc opening the long way round. So
 * the assertions are about directions and pixels, not about markup.
 */

function sketch(body: string, attrs: Record<string, string> = {}): DataBlock {
  return { kind: "sketch", caption: "", body, attrs };
}

const scene = (body: string, attrs: Record<string, string> = {}): SketchScene => parseSketch(sketch(body, attrs));

test("commands become a scene, and comments and blank lines are not commands", () => {
  const drawn = scene("# a block on a slope\n\naxes\nparticle at (3,2) label=\"2 kg\"  # the block");
  assert.equal(drawn.problem, undefined);
  assert.equal(drawn.axes, true);
  assert.deepEqual(
    drawn.items.map((item) => item.kind),
    ["particle"],
  );
  const particle = drawn.items[0];
  assert.equal(particle.kind === "particle" && particle.label, "2 kg");
});

test("a word that is not a command names itself", () => {
  const drawn = scene("axes\narroww from (0,0) to (1,1)");
  assert.match(drawn.problem ?? "", /line 2: “arroww” is not a sketch command/);
  assert.deepEqual(drawn.items, [], "a broken sketch draws nothing rather than half of it");
});

test("a setting a command does not take is named, not ignored", () => {
  assert.match(scene('text at (1,2) "x" label="y"').problem ?? "", /“label” is not a setting of text/);
  assert.match(scene("particle at (1,2) size=3").problem ?? "", /“size” is not a setting of particle/);
});

test("a force needs a direction and a length", () => {
  assert.match(scene("force at (1,2)").problem ?? "", /needs angle=/);
  assert.match(scene("force at (1,2) angle=90").problem ?? "", /needs size=/);
});

test("an angle needs two directions to run between", () => {
  assert.match(scene("angle at (1,2)").problem ?? "", /needs between=/);
  assert.match(scene("angle at (1,2) between=-90").problem ?? "", /needs between=/);
  const drawn = scene("angle at (3,2) between=-90,120 label=\"θ\"");
  assert.equal(drawn.problem, undefined);
  const arc = drawn.items[0];
  assert.equal(arc.kind === "angle" && arc.from, -90);
  assert.equal(arc.kind === "angle" && arc.to, 120);
});

test("ground is a line at a height, written either way", () => {
  const one = scene("ground 2");
  assert.equal(one.items[0].kind === "ground" && one.items[0].y, 2);
  const two = scene("ground at (0,-3)");
  assert.equal(two.items[0].kind === "ground" && two.items[0].y, -3);
  const zero = scene("ground");
  assert.equal(zero.items[0].kind === "ground" && zero.items[0].y, 0);
});

test("a hash inside a label is text, not a comment", () => {
  const drawn = scene('text at (0,0) "sphere #2"');
  const item = drawn.items[0];
  assert.equal(item.kind === "text" && item.text, "sphere #2");
});

test("text needs its words in quotes", () => {
  assert.match(scene("text at (1,1) hello").problem ?? "", /needs the words in quotes/);
});

test("a fixed extent overrides the frame the drawing would have got", () => {
  assert.deepEqual(scene("line from (0,0) to (1,1)", { extent: "-4..8,-2..6" }).extent, {
    x0: -4,
    y0: -2,
    x1: 8,
    y1: 6,
  });
  // A rectangle that is backwards or nonsense is no rectangle.
  assert.equal(scene("", { extent: "8..-4,-2..6" }).extent, null);
  assert.equal(scene("", { extent: "all of it" }).extent, null);
});

test("a frame with nothing in it is still a frame", () => {
  const bounds = sketchBounds(scene(""));
  assert.ok(bounds.x1 > bounds.x0);
  assert.ok(bounds.y1 > bounds.y0);
});

test("the world's y grows up, so the pixels' y grows down", () => {
  const shapes = sketchShapes(scene("force at (0,0) angle=90 size=1"), 400, 300);
  const line = shapes.find((shape) => shape.kind === "line");
  assert.ok(line && line.kind === "line");
  // Straight up in the world is straight up on the screen: the end of the
  // stroke is nearer the top edge than its start.
  assert.ok(line.y2 < line.y1, `${line.y2} should be above ${line.y1}`);
  assert.equal(Math.round(line.x2), Math.round(line.x1));
});

test("a force is drawn from the point, outwards, with a head at its tip", () => {
  const shapes = sketchShapes(scene("force at (1,1) angle=0 size=2"), 400, 300);
  const line = shapes.find((shape) => shape.kind === "line");
  const head = shapes.find((shape) => shape.kind === "polygon");
  assert.ok(line && line.kind === "line" && head && head.kind === "polygon");
  // angle 0 is +x: the arrow runs to the right, and the head is at that end.
  assert.ok(line.x2 > line.x1);
  assert.equal(head.points.trim().split(" ").length, 3);
  const tip = Number(head.points.split(" ")[0].split(",")[0]);
  assert.equal(Math.round(tip), Math.round(line.x2));
});

test("a dimension has a head at both ends", () => {
  const shapes = sketchShapes(scene("dimension from (0,0) to (4,0)"), 400, 200);
  assert.equal(shapes.filter((shape) => shape.kind === "polygon").length, 2);
});

test("axes draw numbers, and the grid draws the same step", () => {
  const shapes = sketchShapes(scene("axes\ngrid", { extent: "-2..2,-2..2" }), 400, 400);
  const grid = shapes.filter((shape) => shape.className === "hook-sketch-grid");
  const ticks = shapes.filter((shape) => shape.className === "hook-sketch-tick");
  assert.ok(grid.length >= 4, "a grid in both directions");
  assert.ok(ticks.length >= 4, "numbers on both axes");
  // Zero is named once, at the origin, never twice.
  assert.ok(ticks.filter((shape) => shape.kind === "text" && shape.text === "0").length <= 2);
});

test("a label is placed on the upper side of its line", () => {
  const level = sketchShapes(scene('line from (0,0) to (2,0) label="a"'), 400, 200);
  const line = level.find((shape) => shape.kind === "line");
  const text = level.find((shape) => shape.kind === "text");
  assert.ok(line && line.kind === "line" && text && text.kind === "text");
  assert.ok(text.y < line.y1, "above the line, whatever the line's direction");
  assert.equal(text.text, "a");
});

test("a circle is as round as the frame is square", () => {
  const shapes = sketchShapes(scene("circle at (0,0) radius=1", { extent: "-2..2,-2..2" }), 400, 400);
  const circle = shapes.find((shape) => shape.kind === "circle");
  assert.ok(circle && circle.kind === "circle");
  // A quarter of the frame, less its padding: a unit radius in a four-unit box.
  assert.equal(Math.round(circle.r), 93);
});

test("a frame keeps a drawing inside its box", () => {
  const frame = sketchFrame({ x0: 0, y0: 0, x1: 10, y1: 5 }, 400, 300);
  assert.ok(frame.x(0) >= 0 && frame.x(10) <= 400);
  assert.ok(frame.y(0) <= 300 && frame.y(5) >= 0);
  // The width is the tighter fit: ten units in the box's room for them.
  assert.equal(Math.round(frame.scale), 37);
});

test("ticks are round numbers", () => {
  assert.equal(niceStep(10), 2);
  assert.equal(niceStep(100), 20);
  assert.equal(niceStep(1), 0.2);
  assert.equal(niceStep(0), 1);
});

test("style=hand is a setting, not a drawing", () => {
  assert.equal(scene("", { style: "hand" }).hand, true);
  assert.equal(scene("", { style: "plain" }).hand, false);
});
