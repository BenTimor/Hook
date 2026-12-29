import test from "node:test";
import assert from "node:assert/strict";
import { chatAvailable, connectedProvider, hookModelsAvailable, onboardingSettings, onboardingEntry, onboardingSkipKey } from "./onboarding.ts";
import type { CustomProvider, SettingsView } from "./types.ts";

const provider: CustomProvider = {
  id: "example", name: "Example", baseUrl: "https://api.example.test/v1",
  model: "example-model", hasKey: true, models: ["example-model"],
};
const settings = (providers: CustomProvider[] = []) => ({ providers }) as SettingsView;

test("a signed-in account waits for providers from another device", async () => {
  let resolve!: (value: SettingsView) => void;
  const remote = new Promise<SettingsView>((done) => { resolve = done; });
  let settled = false;
  const loading = onboardingSettings({ signedIn: true, cloudSync: true }, settings(), () => remote)
    .then((value) => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false, "the empty local list must not open the form yet");
  resolve(settings([provider]));
  assert.equal(connectedProvider(await loading)?.id, provider.id);
});

test("only a successful empty account lookup leads to provider setup", async () => {
  const empty = await onboardingSettings({ signedIn: true, cloudSync: true }, settings(), async () => settings());
  assert.equal(connectedProvider(empty), undefined);
  await assert.rejects(onboardingSettings({ signedIn: true, cloudSync: true }, settings(), async () => {
    throw new Error("Account unavailable");
  }), /Account unavailable/);
});

test("local mode and sync-off accounts never fetch account credentials", async () => {
  for (const auth of [{ signedIn: false, cloudSync: null }, { signedIn: true, cloudSync: false }]) {
    let called = false;
    const local = settings();
    assert.equal(await onboardingSettings(auth, local, async () => { called = true; return settings([provider]); }), local);
    assert.equal(called, false);
  }
});

test("an existing complete provider opens Hook without waiting for the network", async () => {
  const local = settings([provider]);
  assert.equal(await onboardingSettings({ signedIn: true, cloudSync: true }, local, async () => {
    throw new Error("Must not need the network to use an existing key");
  }), local);
});

test("an incomplete provider cannot bypass setup", () => {
  assert.equal(connectedProvider(null), undefined);
  for (const incomplete of [
    { ...provider, hasKey: false }, { ...provider, model: " " }, { ...provider, baseUrl: " " },
  ]) assert.equal(connectedProvider(settings([incomplete])), undefined);
  assert.equal(connectedProvider(settings([{ ...provider, hasKey: false }, provider])), provider);
});

test("skipping opens the shell without making the chat provider-ready", () => {
  assert.equal(onboardingEntry(settings(), false), "provider");
  assert.equal(onboardingEntry(settings(), true), "skipped");
  assert.equal(connectedProvider(settings()), undefined);
  assert.equal(onboardingEntry(settings([provider]), true), "complete");
});

test("Hook's own models (credits) are enough to chat without a personal provider", () => {
  const withModels = { providers: [{ models: [{ ref: "deepseek/deepseek-flash" }] }] };
  assert.equal(hookModelsAvailable(withModels), true);
  assert.equal(hookModelsAvailable({ providers: [] }), false);
  assert.equal(hookModelsAvailable({ providers: [{ models: [] }] }), false);
  assert.equal(hookModelsAvailable(null), false);
  assert.equal(chatAvailable(settings(), withModels), true);
  assert.equal(chatAvailable(settings([provider]), null), true);
  assert.equal(chatAvailable(settings(), { providers: [] }), false);
  assert.equal(chatAvailable(null, null), false);
  // An account that can spend credits opens Hook without provider setup.
  assert.equal(onboardingEntry(settings(), false, true), "complete");
  assert.equal(onboardingEntry(settings(), false, false), "provider");
  assert.equal(onboardingEntry(settings([provider]), false, false), "complete");
});

test("skip preferences are isolated between products, accounts and local mode", () => {
  const keys = [
    onboardingSkipKey("chat", { signedIn: false }),
    onboardingSkipKey("workspace", { signedIn: false }),
    onboardingSkipKey("workspace", { signedIn: true, email: "first@example.test" }),
    onboardingSkipKey("workspace", { signedIn: true, email: "second@example.test" }),
    onboardingSkipKey("mobile", { signedIn: false }),
    onboardingSkipKey("mobile", { signedIn: true, email: "first@example.test" }),
  ];
  assert.equal(new Set(keys).size, keys.length);
});
