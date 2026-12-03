/**
 * Prices and prepaid credits.
 *
 * Two rules are pinned here, because both are the kind that looks fine until
 * somebody is charged twice or goes into debt:
 *
 * - **a price is resolved for the instant the request ran**, so DeepSeek's peak
 *   window doubles the rate and its off-peak half outside it, and cache hits are
 *   charged at the cache rate rather than the input rate;
 * - **a request may not start on a balance that cannot cover it**, which is
 *   prompt plus the model's whole output ceiling, and a model with no published
 *   price is refused instead of billed at a guess.
 *
 * The ledger is a sum of integer micro-USD rows. A balance that drifts by a
 * rounding error on every request drifts forever, so the unit is asserted here
 * too.
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  balanceMicros,
  charge,
  creditRefusal,
  creditView,
  grant,
  history,
  MICROS_PER_USD,
} from "./credits.mjs";
import {
  catalogueForClient,
  costMicros,
  inPeak,
  keyed,
  model,
  minimumMicros,
  priceFor,
  provider,
  refForId,
  splitModelRef,
} from "./providers.mjs";

const MONDAY_PEAK = new Date("2026-11-30T02:00:00Z");
const MONDAY_OFF_PEAK = new Date("2026-11-30T12:00:00Z");
const SATURDAY_MIDNIGHT = new Date("2026-12-05T02:00:00Z");

function database() {
  const db = new DatabaseSync(":memory:");
  // Foreign keys are off by default in SQLite, so the account row the ledger
  // references does not have to exist for these tests.
  db.exec(`CREATE TABLE credit_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    google_subject TEXT NOT NULL,
    delta_micros INTEGER NOT NULL,
    kind TEXT NOT NULL,
    note TEXT,
    provider TEXT,
    model TEXT,
    created_at TEXT NOT NULL
  )`);
  return db;
}

test("every provider Hook serves is in the catalogue", () => {
  assert.ok(provider("deepseek"));
  assert.ok(provider("opencode"));
  // The gateway this deployment's own model is served from: `DEEPSEEK_MODEL`
  // names an id only this row answers to.
  assert.ok(provider("opencode-go"));
  assert.equal(provider("missing"), null);
  assert.ok(model("deepseek", "deepseek-flash"));
  assert.equal(model("deepseek", "nope"), null);
});

test("the deployment's own model has a price, so credits can pay for it", () => {
  // What the gateway publishes in its own /models, and the reason a deploy that
  // enforces metering still serves the default model: a row here is the only
  // thing that turns `deepseek-v4.1-flash` from "refused" into a price.
  assert.equal(refForId("deepseek-v4.1-flash"), "opencode-go/deepseek-v4.1-flash");
  const peak = priceFor("opencode-go", "deepseek-v4.1-flash", MONDAY_PEAK);
  const offPeak = priceFor("opencode-go", "deepseek-v4.1-flash", MONDAY_OFF_PEAK);
  assert.ok(peak && offPeak);
  assert.deepEqual(offPeak, { input: 0.15, cachedInput: 0.003, cachedWrite: null, output: 0.6 });
  assert.deepEqual(peak, { input: 0.3, cachedInput: 0.006, cachedWrite: null, output: 1.2 });
  // A ref is not needed to price it: the bare id the gateway speaks is enough.
  assert.ok(minimumMicros("opencode-go", "deepseek-v4.1-flash", 1_000, MONDAY_OFF_PEAK));
});

test("a bare model id finds the one ref that sells it, and ambiguity is not guessed", () => {
  assert.equal(refForId("deepseek-flash"), "deepseek/deepseek-flash");
  assert.equal(refForId("glm-5.1"), "opencode/glm-5.1");
  // Two providers sell this id; the caller has to say which one it means.
  assert.equal(refForId("deepseek-v4-pro"), null);
  assert.equal(refForId("not-a-model"), null);
  assert.equal(refForId(""), null);
});

test("the picker offers one group per credential this deployment holds", () => {
  // Both vendors, both keys: DeepSeek and OpenCode Go are separate choices.
  const env = { DEEPSEEK_API_KEY: "sk-test", OPENCODE_GO_API_KEY: "oc-test" };
  assert.equal(keyed(provider("deepseek"), env), true);
  assert.equal(keyed(provider("opencode-go"), env), true);
  // No key: every ref it sells would answer `upstream_unavailable`, so it is not
  // a choice at all.
  assert.equal(keyed(provider("opencode"), env), false);
  const groups = catalogueForClient(env).map((entry) => entry.id);
  assert.deepEqual(groups, ["deepseek", "opencode-go"]);
  // The first model of the first group is what the app labels an empty picker
  // with, so it has to be one a request can reach.
  assert.equal(catalogueForClient(env)[0].models[0].ref, "deepseek/deepseek-flash");
  // A provider whose file names no key needs none.
  assert.equal(keyed({ id: "local", keyEnv: null }), true);
});

test("provider/model is one reference, and a bare name is not", () => {
  assert.deepEqual(splitModelRef("deepseek/deepseek-flash"), {
    provider: "deepseek",
    model: "deepseek-flash",
  });
  // A model id may itself carry a slash (an OpenRouter-style name); only the
  // first one separates the provider.
  assert.deepEqual(splitModelRef("hooks/vendor/model"), {
    provider: "hooks",
    model: "vendor/model",
  });
  assert.equal(splitModelRef("deepseek-flash"), null);
  assert.equal(splitModelRef("/model"), null);
  assert.equal(splitModelRef("provider/"), null);
  assert.equal(splitModelRef(""), null);
});

test("a peak window is a clock and a weekday, in UTC", () => {
  const windows = [{ days: [1], from: "01:00", to: "04:00" }];
  assert.equal(inPeak(windows, MONDAY_PEAK), true);
  assert.equal(inPeak(windows, MONDAY_OFF_PEAK), false);
  // 02:00 on a Saturday is the same clock time on a day the window excludes.
  assert.equal(inPeak(windows, SATURDAY_MIDNIGHT), false);
  // A window that wraps past midnight still covers both halves of it.
  const overnight = [{ days: [1], from: "23:00", to: "01:00" }];
  assert.equal(inPeak(overnight, new Date("2026-11-30T23:30:00Z")), true);
  assert.equal(inPeak(overnight, new Date("2026-11-30T00:30:00Z")), true);
  assert.equal(inPeak(overnight, new Date("2026-11-30T12:00:00Z")), false);
  assert.equal(inPeak([], MONDAY_PEAK), false);
});

test("the rate depends on when the request ran", () => {
  const peak = priceFor("deepseek", "deepseek-flash", MONDAY_PEAK);
  const offPeak = priceFor("deepseek", "deepseek-flash", MONDAY_OFF_PEAK);
  assert.ok(peak && offPeak);
  assert.equal(peak.input, 0.3);
  assert.equal(peak.output, 1.2);
  // DeepSeek's off-peak is exactly half, and the test says so.
  assert.equal(offPeak.input, peak.input / 2);
  assert.equal(offPeak.output, peak.output / 2);
  // A model nobody priced is not invented.
  assert.equal(priceFor("deepseek", "not-a-model", MONDAY_PEAK), null);
});

test("a million tokens of each kind is the published price, in micro-USD", () => {
  // 1M input + 1M output at off-peak: $0.15 + $0.60 = $0.75.
  assert.equal(
    costMicros(
      "deepseek",
      "deepseek-flash",
      { prompt: 1_000_000, completion: 1_000_000, hit: 0 },
      MONDAY_OFF_PEAK,
    ),
    750_000,
  );
  // Cache hits are charged at the cache rate, not the input rate: 1M cached
  // input at off-peak is $0.003, three orders of magnitude cheaper.
  assert.equal(
    costMicros(
      "deepseek",
      "deepseek-flash",
      { prompt: 1_000_000, completion: 0, hit: 1_000_000 },
      MONDAY_OFF_PEAK,
    ),
    3_000,
  );
  // Nothing to bill for an empty request, and never a guess for an unpriced one.
  assert.equal(costMicros("deepseek", "deepseek-flash", {}, MONDAY_PEAK), 0);
  assert.equal(costMicros("deepseek", "nope", { prompt: 10 }, MONDAY_PEAK), null);
});

test("the minimum a request may start with is the prompt plus the output ceiling", () => {
  const minimum = minimumMicros("deepseek", "deepseek-flash", 1_000_000, MONDAY_OFF_PEAK);
  const card = model("deepseek", "deepseek-flash");
  assert.equal(minimum, Math.round(1_000_000 * 0.15 + card.maxOutput * 0.6));
  assert.equal(minimumMicros("deepseek", "nope", 10, MONDAY_PEAK), null);
});

test("the ledger is a sum of integers, and a grant is positive only", () => {
  const db = database();
  const subject = "subject-one";
  assert.equal(balanceMicros(db, subject), 0);
  grant(db, subject, 2 * MICROS_PER_USD, { note: "admin" });
  assert.equal(balanceMicros(db, subject), 2_000_000);
  charge(db, subject, 250_000, { provider: "deepseek", model: "deepseek-flash" });
  assert.equal(balanceMicros(db, subject), 1_750_000);
  assert.throws(() => grant(db, subject, -1), /positive/);
  // A request that cost nothing writes nothing: an empty reply is not a reason
  // for a ledger row, and a charge may never be a refund.
  charge(db, subject, 0);
  assert.equal(balanceMicros(db, subject), 1_750_000);
  // The history is newest first, and carries what the charge was for.
  const rows = history(db, subject);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "usage");
  assert.equal(rows[0].model, "deepseek-flash");
  assert.equal(rows[1].kind, "grant");
  assert.equal(creditView(db, subject).balance, 1.75);
});

test("nothing is refused until metering is turned on", () => {
  const db = database();
  const previous = process.env.HOOK_CREDITS;
  try {
    delete process.env.HOOK_CREDITS;
    assert.equal(creditRefusal(db, "subject-two", 5_000_000), null);
    assert.equal(creditView(db, "subject-two").enforced, false);

    process.env.HOOK_CREDITS = "enforce";
    const refusal = creditRefusal(db, "subject-two", 5_000_000);
    assert.equal(refusal.code, "insufficient_credits");
    // A model with no price is refused rather than billed at a guess.
    assert.equal(creditRefusal(db, "subject-two", null).code, "model_not_priced");

    grant(db, "subject-two", 5_000_000);
    assert.equal(creditRefusal(db, "subject-two", 5_000_000), null);
  } finally {
    if (previous === undefined) delete process.env.HOOK_CREDITS;
    else process.env.HOOK_CREDITS = previous;
  }
});
