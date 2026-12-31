/**
 * Hook Workspace, first run: the welcome screen → sign in to the local account →
 * connect a provider → create a project → create a document → write in it.
 */
export default {
  name: "workspace-desktop",
  title: "Hook Workspace — sign in, connect a provider, create a project and a document",
  product: "workspace",
  video: { width: 1280, height: 820 },
  model: {
    reply: "Workspace's scripted model endpoint — used here only to pass the provider check.",
  },

  async run(s) {
    const page = s.page;

    await s.step("Welcome to Hook Workspace", async () => {
      await page.getByRole("heading", { name: "Welcome to Hook Workspace" }).waitFor();
      await s.pause(700);
    });

    await s.step("Sign in", async () => {
      await page.getByRole("button", { name: "Sign in with Google" }).click();
      await page.getByText("Finish signing in with Google in your browser.").waitFor();
      await s.pause(900);
      await s.account.approvePendingDevice();
      await page.getByText("Choose how Hook will access your models.").waitFor({ timeout: 30_000 });
      await s.pause(500);
    });

    await s.step("Connect a provider", async () => {
      await page.getByRole("button", { name: "Custom endpoint" }).click();
      await page.getByLabel("Provider name").fill("Local model");
      await page.getByLabel("Endpoint URL").fill("http://127.0.0.1:8787/v1");
      await page.getByLabel("API key", { exact: true }).fill("sim-key");
      await s.pause(400);
      await page.getByRole("button", { name: "Add provider" }).click();
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
      await s.pause(700);
    });

    await s.step("Continue to Workspace", async () => {
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByRole("heading", { name: "What are we working on?" }).waitFor();
      await s.pause(900);
    });

    await s.step("Create a project", async () => {
      await page.getByRole("button", { name: "Create a project" }).click();
      const dialog = page.getByRole("dialog", { name: "New project" });
      await dialog.waitFor();
      await dialog.getByRole("textbox").fill("Website redesign");
      await s.pause(400);
      await dialog.getByRole("button", { name: "Create project" }).click();
      await page.getByRole("heading", { name: "Website redesign" }).waitFor();
      await page.getByRole("button", { name: "New document" }).waitFor();
      await s.pause(900);
    });

    await s.step("Create a document", async () => {
      await page.getByRole("button", { name: "New document" }).click();
      const dialog = page.getByRole("dialog", { name: "New document" });
      await dialog.waitFor();
      await dialog.getByRole("textbox").fill("Launch plan");
      await s.pause(400);
      await dialog.getByRole("button", { name: "Create document" }).click();
      await page.locator(".cm-content").waitFor();
      await s.pause(900);
    });

    await s.step("Write the document", async () => {
      await page.locator(".cm-content").click();
      await page.keyboard.type(
        "We are getting Hook ready for a first demo.\n\n- Polish the onboarding\n- Record the walkthrough\n- Share it with the team",
        { delay: 18 },
      );
      await page.locator('.ws-document-state[data-dirty="true"]').waitFor({ timeout: 5_000 }).catch(() => {});
      await page.locator('.ws-document-state[data-dirty="false"]').waitFor({ timeout: 15_000 });
      await s.pause(1200);
    });
  },
};