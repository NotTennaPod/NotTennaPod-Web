// Closing a visible tab while it plays (PROTOCOL §12, §8.2): a person often closes
// the tab they are listening to without switching away first. The browser runs
// pagehide and nothing after it, so what the server has is what the tab recorded
// before: a checkpoint every 15 s of playing, each pushed as it is journaled and
// carried again by the closing push while unanswered. At 1×, without a seek, the
// server is then at most one interval (and a five-second save) behind where the
// tab was playing, with no other tab of the profile open to send it.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";
import { startPublisher, type Publisher } from "./support/player.ts";

const show = "Close Show";

let server: RunningServer;
let publisher: Publisher;
let context: BrowserContext;

test.beforeAll(async ({ browser }) => {
  server = await startServer();
  publisher = await startPublisher(show, [{ title: "Close episode", seconds: 600 }]);
  context = await browser.newContext({ ignoreHTTPSErrors: true });
});

test.afterAll(async () => {
  await context?.close();
  await publisher?.stop();
  await server?.stop();
});

async function read<T = Record<string, any>>(p: Page, path: string): Promise<T> {
  return p.evaluate(async (u) => (await fetch(u, { cache: "no-store" })).json(), path) as Promise<T>;
}

/** unsent counts the journal's entries without a receipt. */
function unsent(p: Page): Promise<number> {
  return p.evaluate(async () => {
    const db: IDBDatabase = await new Promise((r) => {
      const q = indexedDB.open("nottennapod");
      q.onsuccess = () => r(q.result);
    });
    const all: { receipt: unknown }[] = await new Promise((r) => {
      const q = db.transaction("journal").objectStore("journal").getAll();
      q.onsuccess = () => r(q.result);
    });
    db.close();
    return all.filter((e) => !e.receipt).length;
  });
}

const bar = (p: Page) => p.locator(".player-bar");

test("closing the only tab while it plays and is shown sends where it was playing", async () => {
  const page = await context.newPage();
  await page.goto(server.base + "/");
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill("listener");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  await page.goto(server.base + "/add");
  await page.getByLabel("Add podcast by RSS address").fill(publisher.feedURL);
  await page.getByRole("button", { name: "Episodes preview" }).click();
  await page.getByRole("button", { name: "Subscribe" }).click();
  let id = "";
  await expect
    .poll(async () => (id = (await read<{ items: { title: string; episode_id: string }[] }>(page, "/v1/read/episodes?limit=10")).items.find((e) => e.title === "Close episode")?.episode_id ?? ""), { timeout: 60_000 })
    .not.toBe("");
  await page.evaluate((u) => {
    history.pushState(null, "", u);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/episode/${encodeURIComponent(id)}`);
  await page.locator(".episode-buttons").getByRole("button", { name: "Stream" }).click();
  await expect(bar(page).getByRole("button", { name: "Pause" })).toBeVisible();
  // The start has reached the server; the tab plays on continuously at 1×, without a seek.
  await expect.poll(() => unsent(page), { timeout: 20_000 }).toBe(0);
  const playing = () => page.evaluate(() => ({ t: Math.round(document.querySelector("audio")!.currentTime * 1000), rate: document.querySelector("audio")!.playbackRate }));
  // Closed after more than 30 s of playing and well before a minute (when a once-a-minute checkpoint would come).
  await expect.poll(async () => (await playing()).t, { timeout: 60_000 }).toBeGreaterThan(32_000);
  const { t: at, rate } = await playing();
  expect(rate, "1× playback").toBe(1);
  expect(at, "closed before a minute of playing").toBeLessThan(50_000);
  // The tab is closed while it is shown and playing: no switch away first, nothing waited for.
  await page.close();
  // Another page of the server, not the app (it opens no player that could send what the tab left): the read API only.
  const reader = await context.newPage();
  await reader.goto(server.base + "/healthz");
  // One position, both bounds: at most one interval and a save behind where it played (at 1×), never ahead.
  let position = -1;
  await expect
    .poll(async () => (position = (await read(reader, `/v1/read/episodes/${encodeURIComponent(id)}`)).episode.position as number), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(at - 20_000);
  expect(position, "not ahead of where it played").toBeLessThanOrEqual(at + 1_000);
  await reader.close();
});
