import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // Show notes only, rendered by their own small server: every other suite needs a real
  // NotTennaPod-Server and runs with its own config (journeys, player, layout, acceptance).
  testMatch: /shownotes\.spec\.ts$/,
  forbidOnly: true,
  timeout: 0, // no time limit on a test; each wait has its own
  reporter: [["list"]],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
