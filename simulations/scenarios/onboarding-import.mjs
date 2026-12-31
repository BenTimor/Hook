/**
 * Hook desktop, first run — bring a provider over from another tool.
 *
 * The run's home holds a Codex config and a Cline config, both aimed at the
 * scripted model endpoint. After sign-in the provider stage opens on
 * "Import from this computer": select one row (Select -> Selected), then
 * Import selected — which saves it, finishes onboarding and lands in chat.
 */
import { seedForeignProviders } from "./_onboarding-seed.mjs";

export default {
  name: "onboarding-import",
  title: "Hook desktop — import a provider found on this computer",
  product: "chat",
  model: {
    reply: "Hi Ben! I can answer questions, write and edit documents and run code in a sandbox.",
  },

  async run(s) {
    const page = s.page;
    seedForeignProviders(s.dirs.home);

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
      await s.pause(600);
    });

    await s.step("Providers found on this computer", async () => {
      await page.getByText("Local Codex").waitFor({ timeout: 15_000 });
      await page.getByText("Cline endpoint").waitFor();
      await s.pause(1100);
      const row = page.locator(".provider-import-row").filter({ hasText: "Local Codex" });
      await row.getByRole("button", { name: "Select", exact: true }).click();
      await row.getByRole("button", { name: "Selected", exact: true }).waitFor();
      await s.pause(900);
    });

    await s.step("Import selected", async () => {
      await page.getByRole("button", { name: "Import selected (1)" }).click();
      await page.getByPlaceholder("Ask anything…").waitFor({ timeout: 30_000 });
      await s.pause(500);
      const state = await page.evaluate(() => ({
        card: document.querySelectorAll(".chat-setup-card").length,
        focused: document.activeElement?.tagName ?? "",
      }));
      if (state.card !== 0) throw new Error("The setup checklist was still on screen after the import.");
      if (state.focused !== "TEXTAREA") throw new Error("The composer was not focused after the import (" + state.focused + ").");
      await s.pause(1200);
    });
  },
};
