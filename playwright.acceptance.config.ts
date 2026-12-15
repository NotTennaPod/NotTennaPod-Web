// The web actor's own test (PROTOCOL §16): the actor runs as a child
// process against a real NotTennaPod-Server, with its own Chromium; the test
// needs no browser of its own.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e/acceptance",
  testMatch: /actor\.spec\.ts$/,
  globalSetup: "./e2e/support/build.ts",
  globalTimeout: 90_000,
  timeout: 0, // each wait has its own deadline
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 3, // only one serial file, so a single worker runs the actor
  forbidOnly: true,
  reporter: [["list"]],
  outputDir: ".work/acceptance-results",
  projects: [{ name: "actor" }],
});
