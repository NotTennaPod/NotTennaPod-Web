// The browser tests: the built app against a real NotTennaPod-Server, each
// spec with its own server, publisher and profiles, so specs run beside each
// other. Chromium runs them all. Firefox and WebKit run the ones about what
// differs between browsers: media playback, storage, keyboard and focus, and
// how each parses a publisher's HTML.
import { defineConfig, devices } from "@playwright/test";

const browsers = /(player|player-(close|races|start)|feed|journeys|keyboard|shownotes)\.spec\.ts$/;

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/support/build.ts",
  timeout: 0, // each wait has its own deadline; scripts/check.ts holds the run's limit
  expect: { timeout: 15_000 },
  forbidOnly: true,
  workers: Number(process.env.JOBS) || undefined,
  reporter: [["list"], ["./scripts/reporter.ts"]],
  // A failing test keeps its trace: the action log, DOM and ARIA snapshots,
  // network and console, without screen images. Recording those (a screencast
  // of every test) saturates WebKit's main thread, and every action waits behind it.
  use: { trace: { mode: "retain-on-failure", screenshots: false, snapshots: { dom: true, aria: true, screen: false } }, ignoreHTTPSErrors: true },
  outputDir: ".work/browser-results",
  // The two with the longest specs start first, and Chromium's many short ones fill the end.
  projects: [
    { name: "webkit", use: { ...devices["Desktop Safari"] }, testMatch: browsers },
    { name: "firefox", use: { ...devices["Desktop Firefox"] }, testMatch: browsers },
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  ],
});
