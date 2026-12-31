/**
 * Hook desktop, first run: the welcome screen → sign in to a (local) account →
 * connect a provider → say hello and watch the scripted model answer.
 *
 * The account is the real account API running on this machine; the provider is
 * the scripted model endpoint the sim config points at.
 */
export default {
  name: "chat-desktop",
  title: "Hook desktop — sign in, connect a provider, send a message",
  product: "chat",
  model: {
    reply:
      "Hi Ben! I can answer questions, write and edit documents, run code in a sandbox, and work in your Workspace projects. What would you like to start with?",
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
      // What the browser's authorize page does: approve the code the app is
      // showing, on the local account service.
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

    await s.step("Continue to Hook", async () => {
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByPlaceholder("Ask anything…").waitFor();
      await s.pause(800);
    });

    await s.step("Send a message", async () => {
      const composer = page.getByPlaceholder("Ask anything…");
      await composer.click();
      await composer.pressSequentially("Hey Hook — what can you help me with?", { delay: 28 });
      await s.pause(300);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("run code in a sandbox").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Send", exact: true }).waitFor({ timeout: 20_000 });
      await s.pause(1200);
    });
  },
};