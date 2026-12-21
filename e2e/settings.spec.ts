import { expect, test } from "@playwright/test";
import { startServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";

test.use({ viewport: { width: 1280, height: 1100 } });

test("Devices distinguishes recent deliveries, stale devices and an older server", async ({ page }) => {
  const server = await startServer();
  try {
    await page.clock.install();
    await page.goto(server.base + "/");
    await page.getByLabel("Setup code").fill(server.setupCode);
    await page.getByLabel("Username").fill("owner");
    await page.getByLabel("Password").fill("correct horse battery");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.locator("nav.drawer")).toBeVisible();
    await notNow(page);
    const now = Date.now();
    await page.route("**/v1/read/summary*", async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      const phone = (name: string, hours: number, at_head: boolean) => ({
        name, install_id: name, sync_status: { sent_at: now - hours * 3600000, at_head },
      });
      json.installations.push(phone("Main phone", 1, true), phone("Tablet", 2, false), phone("Spare", 25, false),
        { name: "New phone", install_id: "new", sync_status: null }, { name: "Older", install_id: "old", last_synced_at: now - 48 * 3600000 },
        { name: "Legacy", install_id: "v1", last_seen_at: now }, phone("Future", -2, true),
        { ...phone("Removed", 1, true), revoked: true });
      await route.fulfill({ response, json });
    });
    await page.goto(server.base + "/settings");
    const devices = page.locator(".device-list").first();
    const row = (name: string) => devices.locator("li").filter({ has: page.locator("strong", { hasText: name }) });
    await expect(row("This browser")).toContainText("Fully synced");
    await expect(row("Main phone")).toContainText("Fully synced");
    await expect(row("Legacy")).toContainText("Last seen");
    await expect(row("Legacy").locator(".device-sync")).toHaveCount(0);
    await expect(row("Future")).toContainText("Not fully synced");
    await expect(row("Tablet")).toContainText("Fully synced");
    await expect(row("Tablet")).not.toContainText("Hasn't picked up the newest changes yet");
    await expect(row("Spare")).toContainText("Not fully synced");
    await expect(row("Spare")).toContainText("Hasn't picked up the newest changes yet");
    await expect(row("New phone")).toContainText("Never synchronized");
    await expect(row("Older")).toContainText("Last up to date");
    await expect(row("Removed")).toHaveCount(0);
    await devices.evaluate((list) => list.scrollIntoView({ block: "center", behavior: "instant" }));
    await devices.locator("..").screenshot({ path: test.info().outputPath("devices.png") });
    // The computer slept with the page open: no red x while the first answers are on their way.
    await row("This browser").evaluate((li) => {
      const shown: string[] = [];
      Object.assign(window, { shown });
      new MutationObserver(() => shown.push(li.textContent ?? "")).observe(li, { subtree: true, childList: true, characterData: true });
    });
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    const reading = page.waitForRequest("**/v1/read/summary*");
    await page.route("**/v1/read/**", async (route) => {
      await held;
      await route.fallback();
    });
    await page.clock.fastForward("08:00:00");
    await reading;
    await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
    release();
    await expect.poll(() => page.evaluate(() => (window as unknown as { shown: string[] }).shown.length)).toBeGreaterThan(0);
    await expect(row("This browser")).toContainText("Fully synced");
    expect(await page.evaluate(() => (window as unknown as { shown: string[] }).shown.filter((text) => text.includes("Not fully")))).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    await server.stop();
  }
});
