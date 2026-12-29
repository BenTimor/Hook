import test from "node:test";
import assert from "node:assert/strict";

import { diagramLayout, parseDiagram, wrapLabel } from "./diagram.ts";

/**
 * The diagram's two halves: the lines a person writes, and the columns they
 * become. Mermaid's layout engine is not here and never will be — it is
 * copyleft — so these tests are the layout's whole specification: a box sits to
 * the right of what feeds it, a fan-in lands on the same box, and nothing is
 * drawn outside the room the block has.
 */

test("a line of arrows is a chain of boxes", () => {
  const diagram = parseDiagram("User --> Gateway\nGateway --> Service");
  assert.equal(diagram.problem, undefined);
  assert.deepEqual(
    diagram.nodes.map((node) => node.label),
    ["User", "Gateway", "Service"],
  );
  assert.deepEqual(diagram.edges, [
    { from: "User", to: "Gateway", label: undefined },
    { from: "Gateway", to: "Service", label: undefined },
  ]);
});

test("one into several, and several into one", () => {
  const out = parseDiagram("Gateway --> Service, Cache");
  assert.deepEqual(
    out.edges.map((edge) => `${edge.from}>${edge.to}`),
    ["Gateway>Service", "Gateway>Cache"],
  );
  const into = parseDiagram("Auth, Gateway --> Service");
  assert.deepEqual(
    into.edges.map((edge) => `${edge.from}>${edge.to}`),
    ["Auth>Service", "Gateway>Service"],
  );
  const both = parseDiagram("A, B --> C, D");
  assert.equal(both.edges.length, 4);
});

test("an edge can say what it carries", () => {
  const diagram = parseDiagram("User --> Gateway : https");
  assert.equal(diagram.edges[0].label, "https");
});

test("a node is its word, or `id[Label]` when the words differ", () => {
  const diagram = parseDiagram("gw[Gateway] --> auth[Authentication]");
  assert.deepEqual(
    diagram.nodes.map((node) => `${node.id}=${node.label}`),
    ["gw=Gateway", "auth=Authentication"],
  );
  // A label written on a later line still settles the words.
  const later = parseDiagram("gateway\nother --> gateway[The gateway]");
  assert.equal(later.nodes.find((node) => node.id === "gateway")?.label, "The gateway");
});

test("a comment is not a node, and a blank line is nothing", () => {
  const diagram = parseDiagram("# the request path\n\nA --> B  # the first hop");
  assert.equal(diagram.nodes.length, 2);
  assert.equal(diagram.edges.length, 1);
});

test("a body with nothing in it says so", () => {
  assert.match(parseDiagram("   \n\n").problem ?? "", /at least one node/);
});

test("a line that cannot be a node names it and shows the corrected line", () => {
  // Words with no grammar in them are a box of their own (see below); what
  // still cannot be one is told how to be written, with an id to use.
  const problem = parseDiagram("A --> B\nTime: 10:30 --> B").problem ?? "";
  assert.match(problem, /line 2: “Time: 10:30” is not a node\./);
  assert.match(problem, /Write it as n1\[Time: 10:30\]: n1\[Time: 10:30\] --> B\./);
});

test("the suggestion names an id no box uses yet", () => {
  const problem = parseDiagram("n1 --> B\nTime: 1 --> B").problem ?? "";
  assert.match(problem, /Write it as n2\[Time: 1\]: n2\[Time: 1\] --> B\./);
});

test("a phrase with no arrow is a box of its own, spaces and all", () => {
  // The diagram from the report: a whole sentence where a single word was
  // expected failed with “שקע אבחון OBD-II” is not a node.
  const diagram = parseDiagram(
    ["שקע אבחון OBD-II --> שער", "שער --> מנוע, תיבת הילוכים, ABS, כריות אוויר"].join("\n"),
  );
  assert.equal(diagram.problem, undefined);
  assert.deepEqual(
    diagram.nodes.map((node) => node.label),
    ["שקע אבחון OBD-II", "שער", "מנוע", "תיבת הילוכים", "ABS", "כריות אוויר"],
  );
  assert.equal(diagram.edges.length, 5);
  assert.deepEqual(
    diagram.edges.slice(0, 2).map((edge) => `${edge.from}>${edge.to}`),
    ["שקע אבחון OBD-II>שער", "שער>מנוע"],
  );
  // The phrase's own words are its id, so it can also be a line by itself.
  const alone = parseDiagram("שקע אבחון OBD-II\nשקע אבחון OBD-II --> שער");
  assert.equal(alone.problem, undefined);
  assert.equal(alone.nodes.length, 2);
});

test("a quoted label is a node in its own right", () => {
  const diagram = parseDiagram('"שקע אבחון OBD-II" --> שער');
  assert.equal(diagram.problem, undefined);
  assert.deepEqual(
    diagram.nodes.map((node) => node.label),
    ["שקע אבחון OBD-II", "שער"],
  );
  // Quotes only delimit the words: the same words bare are the same box.
  const both = parseDiagram('"שקע אבחון OBD-II"\nשקע אבחון OBD-II --> שער');
  assert.equal(both.nodes.length, 2);
  assert.equal(both.edges.length, 1);
  // Inside quotes a comma, a colon and an arrow are prose, not grammar.
  const prose = parseDiagram('"א, ב" --> "x: y --> z"');
  assert.equal(prose.problem, undefined);
  assert.deepEqual(
    prose.nodes.map((node) => node.label),
    ["א, ב", "x: y --> z"],
  );
  assert.equal(prose.edges[0].label, undefined);
});

test("an arrow with no box on one side is an error that shows the fix", () => {
  assert.equal(
    parseDiagram("שער -->").problem,
    "line 1: “שער -->” has no box on its right. Write שער --> n1[Label].",
  );
  assert.equal(
    parseDiagram("--> שער").problem,
    "line 1: “--> שער” has no box on its left. Write n1[Label] --> שער.",
  );
  // A colon with nothing before it is the same hole on the right.
  assert.equal(
    parseDiagram("A --> : label").problem,
    "line 1: “A --> : label” has no box on its right. Write A --> n1[Label].",
  );
});

test("a hash inside a label or quotes is text, not a comment", () => {
  const diagram = parseDiagram('a[Issue #5] --> b\n"#1: first" --> a');
  assert.equal(diagram.problem, undefined);
  assert.equal(diagram.nodes.find((node) => node.id === "a")?.label, "Issue #5");
  assert.ok(diagram.nodes.some((node) => node.label === "#1: first"));
});

test("a box sits one column to the right of whatever feeds it", () => {
  const layout = diagramLayout(parseDiagram("A --> B\nB --> C"), 600);
  const at = (id: string) => layout.boxes.find((box) => box.node.id === id)!;
  assert.ok(at("A").x < at("B").x, "A is left of B");
  assert.ok(at("B").x < at("C").x, "B is left of C");
  // The columns are the same height, so a chain has one row.
  assert.equal(Math.round(at("A").y), Math.round(at("B").y));
});

test("a fan-in puts its sources in one column, above and below each other", () => {
  const layout = diagramLayout(parseDiagram("Auth --> Service\nGateway --> Service"), 600);
  const at = (id: string) => layout.boxes.find((box) => box.node.id === id)!;
  // One column, so the boxes share a centre line even though they are as wide as
  // their own words.
  const centre = (id: string) => at(id).x + at(id).width / 2;
  assert.ok(Math.abs(centre("Auth") - centre("Gateway")) < 1);
  assert.notEqual(Math.round(at("Auth").y), Math.round(at("Gateway").y));
  assert.ok(at("Service").x > at("Auth").x);
});

test("an arrow leaves one box and arrives at the next, with a head at the end", () => {
  const layout = diagramLayout(parseDiagram("A --> B"), 600);
  const [arrow] = layout.arrows;
  const [a, b] = [layout.boxes[0], layout.boxes[1]];
  assert.ok(arrow.path.startsWith(`M ${Math.round(a.x + a.width)}`));
  const end = arrow.path.split(" ").at(-2) ?? "";
  assert.equal(Math.round(Number(end)), Math.round(b.x));
  assert.equal(arrow.head.trim().split(" ").length, 3);
});

test("a drawing wider than its box is scaled down, not cut off", () => {
  const wide = diagramLayout(parseDiagram("A --> B\nB --> C\nC --> D\nD --> E"), 260);
  assert.ok(wide.scale < 1);
  const right = Math.max(...wide.boxes.map((box) => box.x + box.width));
  assert.ok(right <= 260, `${right} is inside the block's width`);
});

test("a block that names a height is drawn inside it", () => {
  const tall = diagramLayout(parseDiagram("A --> B\nA --> C\nA --> D\nA --> E"), 600, 120);
  assert.ok(tall.height <= 120, `${tall.height} fits in 120`);
});

test("a loop is a diagram, not a hang", () => {
  const layout = diagramLayout(parseDiagram("A --> B\nB --> C\nC --> A"), 600);
  assert.equal(layout.boxes.length, 3);
  assert.equal(layout.arrows.length, 3);
  assert.equal(layout.arrows.filter((arrow) => arrow.to.x <= arrow.from.x).length, 1, "one arrow goes back");
});

test("a box sits after every box that feeds it, not just the first", () => {
  // The funnel that caught this: Session is fed by a source (Auth) and by a
  // box in the middle (Gateway), so it belongs to the right of both.
  const layout = diagramLayout(
    parseDiagram("User --> Gateway\nGateway --> Service\nAuth --> Session\nGateway --> Session"),
    600,
  );
  const at = (id: string) => layout.boxes.find((box) => box.node.id === id)!;
  assert.ok(at("Session").x > at("Gateway").x, "Session is right of Gateway, its longest path");
  assert.ok(at("Session").x > at("Auth").x);
});

test("a label is prose: a comma in it is a comma, not another node", () => {
  // The diagram that found this: a real one, stitched from blog posts, with
  // `ets[Member list, roles, presence in ETS]` on line 9.
  const diagram = parseDiagram(
    [
      "client --> gw",
      "api, gw --> guild[Guild process - one per server]",
      "guild --> ets[Member list, roles, presence in ETS]",
      "api --> data[Rust data services]",
    ].join("\n"),
  );
  assert.equal(diagram.problem, undefined);
  assert.equal(diagram.nodes.length, 6);
  // client -> gw, api -> guild, gw -> guild, guild -> ets, api -> data.
  assert.equal(diagram.edges.length, 5);
  assert.equal(diagram.nodes.find((node) => node.id === "ets")?.label, "Member list, roles, presence in ETS");
  // Two sources still fans in, and the comma inside the label is untouched.
  assert.equal(diagram.edges.filter((edge) => edge.to === "guild").length, 2);
});

test("a colon in a label does not become the words on an arrow", () => {
  const diagram = parseDiagram("a[Client: app] --> b");
  assert.equal(diagram.problem, undefined);
  assert.equal(diagram.nodes[0].label, "Client: app");
  assert.equal(diagram.edges[0].label, undefined);
  // ...and a colon outside a label still does.
  const labelled = parseDiagram("a --> b : 12:30");
  assert.equal(labelled.edges[0].label, "12:30");
});

test("a comma outside the brackets still splits a fan-out", () => {
  const diagram = parseDiagram("a, b[Two, words] --> c, d");
  // `b` is a node whose label happens to hold a comma; it stays one node.
  assert.deepEqual(
    diagram.nodes.map((node) => node.label),
    ["a", "Two, words", "c", "d"],
  );
  assert.equal(diagram.edges.length, 4);
});

test("a label wraps inside its box instead of widening the drawing", () => {
  const layout = diagramLayout(parseDiagram("a[Member list, roles, presence in ETS] --> b"), 640);
  const box = layout.boxes.find((candidate) => candidate.node.id === "a")!;
  assert.ok(box.lines.length > 1, "the label is broken over lines");
  assert.ok(box.height > 34, "and the box is taller for it");
  assert.ok(box.width < 170, `${box.width} is a box, not a sentence`);
  assert.equal(layout.scale, 1, "two boxes do not have to be shrunk");
});

test("words past the last line are cut, and say so", () => {
  const lines = wrapLabel("one two three four five six seven eight nine ten eleven twelve");
  assert.equal(lines.length, 3);
  assert.ok(lines[2].endsWith("…"), "a reader can tell there were more");
});

test("a box is named in the script the reply is written in", () => {
  // The diagram that found this: a reply in Hebrew about an ESP32 board, whose
  // first line was `מחשב, טלפון --> esp[ESP32]`. It failed as `line 1: “מחשב” is
  // not a node` and drew nothing, because a name was only allowed to be ASCII.
  const diagram = parseDiagram(
    [
      "מחשב, טלפון --> esp[ESP32 · Wi-Fi AP + WebSocket + BLE + OTA]",
      "esp --> rp[RP2040 · PIO]",
      "fe --> rp",
      "fe --> dut[לוח בקרה · ראש מתחלף עם ID]",
    ].join("\n"),
  );
  assert.equal(diagram.problem, undefined);
  assert.deepEqual(
    diagram.nodes.map((node) => node.label),
    ["מחשב", "טלפון", "ESP32 · Wi-Fi AP + WebSocket + BLE + OTA", "RP2040 · PIO", "fe", "לוח בקרה · ראש מתחלף עם ID"],
  );
  // Two sources fan into the board, and `fe` reaches both of the boxes below it.
  assert.equal(diagram.edges.filter((edge) => edge.to === "esp").length, 2);
  assert.equal(diagram.edges.filter((edge) => edge.from === "fe").length, 2);
});

test("a vocalised word is one name, not two", () => {
  const diagram = parseDiagram("שָׁלוֹם --> עוֹלָם");
  assert.equal(diagram.problem, undefined);
  assert.deepEqual(
    diagram.nodes.map((node) => node.id),
    ["שָׁלוֹם", "עוֹלָם"],
  );
});

test("the type shrinks with the drawing, so a label stays inside its box", () => {
  const wide = diagramLayout(
    parseDiagram(["a --> b", "b --> c", "c --> d", "d --> e", "e --> f"].join("\n")),
    260,
  );
  assert.ok(wide.scale < 1);
  assert.ok(wide.fontSize < 12.5, `${wide.fontSize} is scaled`);
  assert.ok(Math.abs(wide.fontSize - 12.5 * wide.scale) < 0.01, "the type keeps its proportion");
});

test("the words on an arrow stay in the gap, not over the boxes on either side", () => {
  // The diagram that found this: a four-box chain whose arrows carried the
  // whole sentence of what each step did, drawn over the boxes it ran between.
  const layout = diagramLayout(
    parseDiagram(
      [
        "Agent --> Watcher : writes and starts detail.exe",
        "Watcher --> Setup : detail.exe gone → /P /UPDATE /R",
        "Setup --> Hook : relaunch",
      ].join("\n"),
    ),
    640,
  );
  for (const arrow of layout.arrows) {
    const left = arrow.from.x + arrow.from.width;
    const right = arrow.to.x;
    assert.ok(
      arrow.labelX - arrow.labelWidth / 2 >= left && arrow.labelX + arrow.labelWidth / 2 <= right,
      `“${arrow.label}” (${arrow.labelWidth}) is drawn inside the ${left}–${right} gap`,
    );
  }
});

test("a label on a fan is read once, not stamped over itself", () => {
  const layout = diagramLayout(parseDiagram("Gateway --> Service, Cache : https"), 600);
  assert.equal(layout.arrows.length, 2);
  assert.equal(layout.arrows.filter((arrow) => arrow.label === "https").length, 1);
  const into = diagramLayout(parseDiagram("Auth, Gateway --> Service : https"), 600);
  assert.equal(into.arrows.length, 2);
  assert.equal(into.arrows.filter((arrow) => arrow.label === "https").length, 1);
});
