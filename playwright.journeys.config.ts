// The journeys: the built app against a real NotTennaPod-Server, in
// Chromium, Firefox and WebKit.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: /(journeys|selection|recovery|recovery-key|import|replace|refresh|heads|sessions|export|settings|protocol2)\.spec\.ts$/,
  globalSetup: "./e2e/support/build.ts",
  globalTimeout: 780_000,
  timeout: 0, // each wait has its own deadline
  fullyParallel: false,
  workers: 3,
  reporter: [["list"]],
  // A failing test keeps its trace: the action log, DOM and ARIA snapshots,
  // network and console, without screen images. Recording those (a screencast
  // of every test) saturates WebKit's main thread, and every action waits behind it.
  use: { trace: { mode: "retain-on-failure", screenshots: false, snapshots: { dom: true, aria: true, screen: false } } },
  outputDir: ".work/journeys-results",
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
