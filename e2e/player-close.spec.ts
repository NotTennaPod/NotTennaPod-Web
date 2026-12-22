// Closing the only tab while it plays (PROTOCOL §12, §8.2): the page cannot
// wait for anything once it goes, and no other tab of the profile is open to
// send what it left.
//
// Hidden first, as when the person switches away: the player journals where it
// is (a checkpoint, not pushed) and prepares the departure's push with it in
// the same transaction; closing the tab then sends it with keepalive.
//
// Closed while it is shown: the browser runs pagehide and nothing after it, so
// what the server has is what the tab recorded before, a checkpoint every 15 s
// of playing, each pushed as it is journaled.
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
  await expect.poll(async () => (await read<{ items: unknown[] }>(page, "/v1/read/episodes?limit=10")).items.length, { timeout: 60_000 }).toBe(1);
  await page.close();
});

test.afterAll(async () => {
  await context?.close();
  await publisher?.stop();
  await server?.stop();
});

async function read<T = Record<string, any>>(p: Page, path: string): Promise<T> {
  return p.evaluate(async (u) => (await fetch(u, { cache: "no-store" })).json(), path) as Promise<T>;
}

/** hiddenCheckpoint is the newest unsent checkpoint's position in the journal (null: none). */
function hiddenCheckpoint(p: Page): Promise<number | null> {
  return p.evaluate(async () => {
    const db: IDBDatabase = await new Promise((r) => {
      const q = indexedDB.open("nottennapod");
      q.onsuccess = () => r(q.result);
    });
    const all: { receipt: unknown; fact: { type: string; payload: { position: number } } }[] = await new Promise((r) => {
      const q = db.transaction("journal").objectStore("journal").getAll();
      q.onsuccess = () => r(q.result);
    });
    db.close();
    const cps = all.filter((e) => !e.receipt && e.fact.type === "session.checkpoint");
    return cps.length ? cps[cps.length - 1]!.fact.payload.position : null;
  });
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

/** playing opens the episode in the profile's only tab and plays it, until everything so far has reached the server. */
async function playing(context: BrowserContext): Promise<{ page: Page; id: string }> {
  const page = await context.newPage();
  await page.goto(server.base + "/");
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
  // Everything so far has reached the server; it plays on, with a checkpoint every 15 s.
  await expect.poll(() => unsent(page), { timeout: 20_000 }).toBe(0);
  return { page, id };
}

test("hidden, then closed: the server has where it was hidden", async () => {
  const { page, id } = await playing(context);
  // Hidden, as when the person switches away (headless pages stay visible), once the server is at least 5 s behind
  // (its last checkpoint is older): compared and hidden in one step. The position is journaled, not pushed.
  let before = 0;
  let at: number | null = null;
  await expect
    .poll(
      async () => {
        before = (await read(page, `/v1/read/episodes/${encodeURIComponent(id)}`)).episode.position as number;
        at = await page.evaluate((server) => {
          const t = Math.round(document.querySelector("audio")!.currentTime * 1000);
          if (t - server < 5_000) return null;
          Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
          Object.defineProperty(document, "hidden", { value: true, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
          return t;
        }, before);
        return at;
      },
      { timeout: 60_000 },
    )
    .not.toBeNull();
  const hiddenAt = at as unknown as number;
  expect(before, "the server does not have it yet").toBeLessThanOrEqual(hiddenAt - 5_000);
  // The hidden save's checkpoint is durable (its transaction also prepared the departure's push).
  await expect.poll(() => hiddenCheckpoint(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(hiddenAt);
  // The tab is closed: the browser runs pagehide and nothing after it (HTML: closing a tab unloads its document, which
  // fires pagehide). A plain close: with runBeforeUnload, Playwright's WebKit returns before the page goes and runs no
  // pagehide while the test waits.
  await page.close();
  // Another page of the server, not the app (it opens no player that could send the journal): the read API only.
  const reader = await context.newPage();
  await reader.goto(server.base + "/healthz");
  // One position, both bounds: where it was hidden (playback went on for the moment before the close).
  let position = -1;
  await expect
    .poll(async () => (position = (await read(reader, `/v1/read/episodes/${encodeURIComponent(id)}`)).episode.position as number), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(hiddenAt - 1_000);
  expect(position, "not past the moment it closed").toBeLessThanOrEqual(hiddenAt + 3_000);
  await reader.close();
});

test("closed while it is shown: the server has a checkpoint of at most 15 s before", async () => {
  const { page, id } = await playing(context);
  const playback = () => page.evaluate(() => ({ t: Math.round(document.querySelector("audio")!.currentTime * 1000), rate: document.querySelector("audio")!.playbackRate }));
  const { t: from } = await playback();
  // Closed after the first 15 s checkpoint and before the second.
  await expect.poll(async () => (await playback()).t - from, { timeout: 60_000 }).toBeGreaterThan(17_000);
  const { t: at, rate } = await playback();
  expect(rate, "1× playback").toBe(1);
  expect(at - from, "closed before a second checkpoint").toBeLessThan(29_000);
  // The tab is closed while it is shown and playing: no switch away first, nothing waited for.
  await page.close();
  // Another page of the server, not the app (it opens no player that could send what the tab left): the read API only.
  const reader = await context.newPage();
  await reader.goto(server.base + "/healthz");
  // One position, both bounds: at most one interval and a save behind where it played (at 1×), never ahead.
  let position = -1;
  await expect
    .poll(async () => (position = (await read(reader, `/v1/read/episodes/${encodeURIComponent(id)}`)).episode.position as number), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(at - 15_500);
  expect(position, "not ahead of where it played").toBeLessThanOrEqual(at + 1_000);
  await reader.close();
});
