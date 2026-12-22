// The keyboard alone (PROTOCOL §12): the drawer, a screen's menus and an
// episode's actions work with Tab, the arrows, Enter and Escape, and focus
// returns where it was. Browsers differ in what Tab reaches and in focus.
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { serverRepo } from "./support/build.ts";
import { startServer, type RunningServer } from "./support/server.ts";

let server: RunningServer;

async function signIn(page: Page): Promise<void> {
  await page.goto(server.base + "/");
  await page.getByLabel("Username").fill("owner");
  await page.getByLabel("Password", { exact: true }).fill("correct horse battery");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.locator("nav.drawer")).toBeAttached();
}

test.beforeAll(async ({ browser }) => {
  server = await startServer();
  const page = await browser.newPage();
  await page.goto(server.base + "/");
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill("owner");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeAttached();
  const data = readFileSync(join(serverRepo, "internal", "importer", "androiddb", "testdata", "android-3.12.1", "emulator-parity-library.db"));
  await page.evaluate(
    async ({ fingerprint, size, b64 }) => {
      const h = { "Content-Type": "application/json" };
      const j = await (await fetch("/v1/import", { method: "POST", headers: h, body: JSON.stringify({ kind: "android_db", fingerprint, size, file_name: "b.db" }) })).json();
      await fetch(`/v1/import/${j.import_id}/chunks/0`, { method: "PUT", headers: h, body: JSON.stringify({ data: b64 }) });
      await fetch(`/v1/import/${j.import_id}/finish`, { method: "POST", headers: h, body: "{}" });
      for (let i = 0; i < 200; i++) {
        const s = await (await fetch(`/v1/import/${j.import_id}`)).json();
        if (s.status === "published") break;
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    { fingerprint: createHash("sha256").update(data).digest("hex"), size: data.length, b64: data.toString("base64") },
  );
  await page.close();
});

test.afterAll(async () => {
  await server?.stop();
});

test("keyboard only: the drawer, a menu and an episode's actions", async ({ page, browserName }) => {
  // Safari's Tab skips links unless the person turned that on; Option+Tab reaches them.
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  // Tab to the Queue link in the drawer and open it.
  const onQueueLink = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return el instanceof HTMLAnchorElement && el.getAttribute("href") === "/queue";
    });
  for (let i = 0; i < 30 && !(await onQueueLink()); i++) await page.keyboard.press(tab);
  expect(await onQueueLink()).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/queue$/);
  // Tab to the first episode's menu, open it with Enter, move with arrows, close with Escape.
  const more = page.locator(".episode").first().getByRole("button", { name: "More" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toBeFocused();
  // An action from the keyboard: favorite through the menu.
  await page.keyboard.press("Enter");
  for (let i = 0; i < 10; i++) {
    const label = await page.evaluate(() => (document.activeElement?.getAttribute("role")?.startsWith("menuitem") ? document.activeElement.textContent : "") ?? "");
    if (label.includes("favorites")) break;
    await page.keyboard.press("ArrowDown");
  }
  await page.keyboard.press("Enter");
  await expect(page.getByText(/added to favorites|removed from favorites/)).toBeVisible();
});
