/**
 * Hook desktop, first run — nothing to import.
 *
 * The run's home folder is empty (no other tool has a provider on this
 * computer), so the import scan finds nothing: the provider stage skips the
 * import step entirely and opens on the manual "Connect a provider" screen —
 * no "Add my own provider" link and no "Import from this computer" link.
 */
export default {
  name: "onboarding-empty",
  title: "Hook desktop — no provider on this computer: straight to Connect a provider",
  product: "chat",
  model: {
    reply: "Hi Ben! I can answer questions, write and edit documents and run code in a sandbox.",
  },

  async run(s) {
    const page = s.page;

    await s.step("Welcome to Hook", async () => {
      await page.getByRole("heading", { name: "Welcome to Hook" }).waitFor();
      await s.pause(700);
    });

    await s.step("Sign in", async () => {
      await page.getByRole("button", { name: "Sign in with Google" }).click();
      await page.getByText("Finish signing in with Google in your browser.").waitFor();
      await s.pause(900);
      await s.account.approvePendingDevice();
      // The home is empty, so the scan finds nothing and the stage opens on
      // the manual screen itself.
      await page.getByText("Choose how Hook will access your models.").waitFor({ timeout: 30_000 });
      await s.pause(700);
    });

    await s.step("No import step: Connect a provider directly", async () => {
      const found = await page.evaluate(() => {
        const labels = [...document.querySelectorAll("button")].map((button) =>
          (button.innerText || button.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
        );
        return {
          title: document.querySelector(".provider-setup-title")?.textContent?.trim() ?? "",
          addMyOwn: labels.filter((label) => /Add my own provider/i.test(label)).length,
          importLink: labels.filter((label) => /^Import from this computer$/i.test(label)).length,
          importRows: document.querySelectorAll(".provider-import-row").length,
          openRouter: labels.some((label) => /Connect with OpenRouter/i.test(label)),
          presets: document.querySelectorAll('[aria-label="Provider presets"] button').length,
        };
      });
      if (found.title !== "Connect a provider") throw new Error("Expected the manual heading, got: " + found.title);
      if (found.addMyOwn !== 0) throw new Error("Add my own provider appeared with an empty scan.");
      if (found.importLink !== 0) throw new Error("The import link appeared with an empty scan.");
      if (found.importRows !== 0) throw new Error("Import rows appeared with an empty scan.");
      if (!found.openRouter) throw new Error("The OpenRouter button is missing.");
      if (found.presets !== 6) throw new Error("Expected six featured presets, found " + found.presets + ".");
      await page.getByRole("button", { name: "Show all providers" }).waitFor();
      await s.pause(1600);
    });

    await s.step("Connect a provider", async () => {
      await page.getByRole("button", { name: "Custom endpoint" }).click();
      await page.getByText("Connect a custom provider").waitFor();
      await page.getByLabel("Provider name").fill("Local model");
      await page.getByLabel("Endpoint URL").fill("http://127.0.0.1:8787/v1");
      await page.getByLabel("API key", { exact: true }).fill("sim-key");
      await s.pause(500);
      await page.getByRole("button", { name: "Add provider" }).click();
      await page.getByText("Want to add another provider?").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
      await s.pause(1100);
    });

    await s.step("Continue to Hook", async () => {
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByPlaceholder("Ask anything…").waitFor({ timeout: 20_000 });
      await s.pause(1100);
    });
  },
};
