/**
 * Hook on a phone, first run: the welcome screen → sign in with a device code to
 * the local account → connect a provider → say hello.
 *
 * The sign-in screen is the phone's own. "Use a code instead" is the real
 * device-code flow the desktop uses: the app shows its code, the runner approves
 * it on the local account service the way the browser page would, and the phone
 * finishes on its own. The browser Android opened for the code page is brought
 * back to Hook immediately (the recording is the app's WebView).
 */
import { adb, ACTIVITY } from "../lib/mobile.mjs";

export default {
  name: "mobile",
  title: "Hook on a phone — sign in, connect a provider, send a message",
  product: "mobile",
  video: { width: 1080, height: 2400 },
  model: {
    reply:
      "Hi Ben! I'm right here on your phone, with your chats, settings and model providers. What would you like to do?",
  },

  async run(s) {
    const page = s.page;

    await s.step("Welcome to Hook", async () => {
      await page.getByText("Use a code instead").waitFor();
      await s.pause(900);
    });

    await s.step("Sign in", async () => {
      await page.getByText("Use a code instead").click();
      await page.getByText("Approve Hook in your browser.").waitFor();
      // Android opened the code page in the browser; bring Hook back to the
      // front so the pending screen (and the recording) is what is on screen.
      adb(s.app.serial, ["shell", "am", "start", "-n", ACTIVITY]);
      await s.pause(900);
      // What the browser's authorize page would do: approve the code shown.
      await s.account.approvePendingDevice();
      await page.getByText("Connect a provider").waitFor({ timeout: 30_000 });
      await s.pause(600);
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
      await page.getByPlaceholder("Ask Hook anything...").waitFor();
      await s.pause(800);
    });

    await s.step("Send a message", async () => {
      const composer = page.getByPlaceholder("Ask Hook anything...");
      await composer.click();
      await composer.pressSequentially("Hey Hook — what can you do?", { delay: 28 });
      await s.pause(300);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("right here on your phone").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Send", exact: true }).waitFor({ timeout: 20_000 });
      await s.pause(1200);
    });
  },
};