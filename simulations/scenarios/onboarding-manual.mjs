/**
 * Hook desktop, first run — connect a provider by hand.
 *
 * The import step is there (two tools' configs were seeded), so the walk shows
 * "Add my own provider": Connect with OpenRouter above the or divider, a
 * searchable branded grid of six presets that expands in place, a preset's own
 * form, then a custom endpoint that saves and keeps setup open until Continue.
 */
import { seedForeignProviders } from "./_onboarding-seed.mjs";

export default {
  name: "onboarding-manual",
  title: "Hook desktop — connect a provider by hand: OpenRouter, a preset, or a custom endpoint",
  product: "chat",
  model: {
    reply: "Hi Ben! I can answer questions, write and edit documents and run code in a sandbox.",
  },

  async run(s) {
    const page = s.page;
    seedForeignProviders(s.dirs.home);
    const grid = page.getByRole("group", { name: "Provider presets" });

    await s.step("Welcome to Hook", async () => {
      await page.getByRole("heading", { name: "Welcome to Hook" }).waitFor();
      await s.pause(700);
    });

    await s.step("Sign in", async () => {
      await page.getByRole("button", { name: "Sign in with Google" }).click();
      await page.getByText("Finish signing in with Google in your browser.").waitFor();
      await s.pause(900);
      await s.account.approvePendingDevice();
      await page.getByText("Import from this computer").waitFor({ timeout: 30_000 });
      await page.getByText("Local Codex").waitFor({ timeout: 15_000 });
      await s.pause(900);
    });

    await s.step("Add my own provider", async () => {
      await page.getByRole("button", { name: "Add my own provider" }).click();
      await page.getByText("Choose how Hook will access your models.").waitFor();
      await page.getByRole("button", { name: /Connect with OpenRouter/ }).waitFor();
      await grid.waitFor();
      const count = await grid.getByRole("button").count();
      if (count !== 6) throw new Error("Expected six featured presets, found " + count + ".");
      await s.pause(1300);
    });

    await s.step("Search and show all providers", async () => {
      const search = page.getByLabel("Search providers");
      await search.click();
      await search.pressSequentially("anth", { delay: 90 });
      await grid.getByRole("button", { name: "Anthropic" }).waitFor();
      await s.pause(900);
      await search.fill("");
      await page.getByRole("button", { name: "Show all providers" }).waitFor();
      await s.pause(400);
      await page.getByRole("button", { name: "Show all providers" }).click();
      await page.getByRole("button", { name: "Show fewer providers" }).waitFor();
      const expanded = await grid.getByRole("button").count();
      if (expanded <= 6) throw new Error("Show all providers did not expand the grid (" + expanded + ").");
      await s.pause(1300);
      await page.getByRole("button", { name: "Show fewer providers" }).click();
      await s.pause(500);
    });

    await s.step("A preset opens its own form", async () => {
      await grid.getByRole("button", { name: "Anthropic" }).click();
      await page.getByText("Connect Anthropic").waitFor();
      await page.getByRole("button", { name: "Get an API key" }).waitFor();
      await page.getByRole("button", { name: "Change provider" }).waitFor();
      await s.pause(1500);
      await page.getByRole("button", { name: "Change provider" }).click();
      await page.getByText("Choose how Hook will access your models.").waitFor();
      await s.pause(500);
    });

    await s.step("Custom endpoint", async () => {
      await page.getByRole("button", { name: "Custom endpoint" }).click();
      await page.getByText("Connect a custom provider").waitFor();
      await page.getByLabel("Provider name").fill("Local model");
      await page.getByLabel("Endpoint URL").fill("http://127.0.0.1:8787/v1");
      await page.getByLabel("API key", { exact: true }).fill("sim-key");
      await s.pause(500);
      await page.getByRole("button", { name: "Add provider" }).click();
      await page.getByText("Want to add another provider?").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
      await s.pause(1200);
    });

    await s.step("Continue to Hook", async () => {
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByPlaceholder("Ask anything…").waitFor({ timeout: 20_000 });
      await s.pause(1200);
    });
  },
};
