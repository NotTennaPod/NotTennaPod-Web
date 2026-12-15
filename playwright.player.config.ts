// The player journeys, the player's races and its MediaSource feed: the built app against a
// real NotTennaPod-Server, with media from the fixture publisher, in
// Chromium, Firefox and WebKit.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: /(player(-races|-start|-chapters|-close|-close-visible)?|feed)\.spec\.ts$/,
  globalSetup: "./e2e/support/build.ts",
  globalTimeout: 420_000,
  timeout: 0, // each wait has its own deadline
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 4,
  forbidOnly: true,
  reporter: [["list"]],
  // A failing test keeps its trace: the action log, DOM and ARIA snapshots,
  // network and console, without screen images. Recording those (a screencast
  // of every test) saturates WebKit's main thread, and every action waits behind it.
  use: { trace: { mode: "retain-on-failure", screenshots: false, snapshots: { dom: true, aria: true, screen: false } }, ignoreHTTPSErrors: true },
  outputDir: ".work/player-results",
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
