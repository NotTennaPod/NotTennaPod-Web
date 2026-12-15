import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // Show notes only, rendered by their own small server: every other suite needs a real
  // NotTennaPod-Server and runs with its own config (journeys, player, layout, acceptance).
  testMatch: /shownotes\.spec\.ts$/,
  forbidOnly: true,
  workers: 3,
  outputDir: ".work/shownotes-results",
  globalTimeout: 140_000,
  timeout: 0, // each wait has its own deadline
  reporter: [["list"]],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
