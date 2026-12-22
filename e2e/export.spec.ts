// Settings' Backup & restore against a real server (PROTOCOL §11.7, §15.6):
// Android's composition; Database export, whose file opens as AntennaPod
// 3.12.1's database and holds what the server's views show, including a change
// made just before the press; OPML export; two tabs exporting both kinds at
// once; the Export error (a change the server refuses, a file that expired)
// and pressing again; the keyboard, Escape and the rows' names; the dialogs
// and the player bar while the server cannot be reached; and the section and
// its dialogs at 360 and 1280 px, left-to-right and right-to-left.
import { expect, test, type BrowserContext, type Download, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { root, serverRepo } from "./support/build.ts";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";
import { startPublisher } from "./support/player.ts";

test.describe.configure({ mode: "serial" });

let server: RunningServer;
let context: BrowserContext;
let page: Page;

const user = "owner";
const password = "correct horse battery";

test.beforeAll(async ({ browser }) => {
  server = await startServer();
  context = await browser.newContext();
  page = await context.newPage();
  await page.goto(server.base + "/");
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  // The library: AntennaPod 3.12.1's emulator library, imported through the API.
  const data = readFileSync(join(serverRepo, "internal", "importer", "androiddb", "testdata", "android-3.12.1", "emulator-parity-library.db"));
  const published = await page.evaluate(
    async ({ fingerprint, size, b64 }) => {
      const h = { "Content-Type": "application/json" };
      const j = await (await fetch("/v1/import", { method: "POST", headers: h, body: JSON.stringify({ kind: "android_db", fingerprint, size, file_name: "b.db" }) })).json();
      await fetch(`/v1/import/${j.import_id}/chunks/0`, { method: "PUT", headers: h, body: JSON.stringify({ data: b64 }) });
      await fetch(`/v1/import/${j.import_id}/finish`, { method: "POST", headers: h, body: "{}" });
      for (let i = 0; i < 600; i++) {
        const s = await (await fetch(`/v1/import/${j.import_id}`)).json();
        if (s.status === "published") return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    },
    { fingerprint: createHash("sha256").update(data).digest("hex"), size: data.length, b64: data.toString("base64") },
  );
  expect(published).toBe(true);
});

test.afterAll(async () => {
  await context?.close();
  await server?.stop();
});

/** read calls the read API from the page (its session cookie). */
async function read<T = Record<string, unknown>>(p: Page, path: string): Promise<T> {
  return p.evaluate(async (x) => (await fetch(x)).json(), path) as Promise<T>;
}

interface Row {
  episode_id: string;
  title: string | null;
  favorite: boolean;
  play_state: "new" | "unplayed" | "played";
  position: number;
  podcast: { title: string | null };
}

const list = async (p: Page, path: string) => (await read<{ items: Row[] }>(p, `${path}${path.includes("?") ? "&" : "?"}limit=500`)).items;

/** The browser's date now in its own zone, as the export's file name has it (yyyy-MM-dd). */
const today = (p: Page) => p.evaluate(() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
});

const row = (p: Page, name: string) => p.getByRole("button", { name, exact: true });

/** toSettings opens Settings from the drawer, within the page (a reload would send the journal's push as the page goes). */
async function toSettings(p: Page): Promise<void> {
  const link = p.locator("nav.drawer").getByRole("link", { name: "Settings" });
  if (!(await link.isVisible())) await p.getByRole("button", { name: "Open menu" }).click();
  await link.click();
  await expect(p.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
}

/** favorite adds the episode to the favorites from its screen, and waits until the change is journaled (not yet acknowledged). */
async function favorite(p: Page, episodeId: string): Promise<void> {
  await p.goto(server.base + `/episode/${encodeURIComponent(episodeId)}`);
  await p.locator(".toolbar").getByRole("button", { name: "More" }).click();
  await p.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect
    .poll(() =>
      p.evaluate(async () => {
        const db: IDBDatabase = await new Promise((r) => {
          const q = indexedDB.open("nottennapod");
          q.onsuccess = () => r(q.result);
        });
        const all: { receipt: unknown; fact: { type: string } }[] = await new Promise((r) => {
          const q = db.transaction("journal").objectStore("journal").getAll();
          q.onsuccess = () => r(q.result);
        });
        db.close();
        return all.some((e) => !e.receipt && e.fact.type.startsWith("favorite"));
      }),
    )
    .toBe(true);
}

/** exportFrom presses an export row and returns the download, after "Please wait…" and "Export successful". */
async function exportFrom(p: Page, name: "Database export" | "OPML export"): Promise<Download> {
  const download = p.waitForEvent("download", { timeout: 120_000 });
  await row(p, name).click();
  const got = await download;
  await expect(p.getByRole("dialog", { name: "Please wait…" })).toHaveCount(0);
  await expect(p.locator(".snackbar", { hasText: "Export successful" })).toBeVisible();
  return got;
}

/** saved is the downloaded file's path, kept under .work. */
async function saved(d: Download, browserName: string, name: string): Promise<string> {
  const path = join(root, ".work", "export-downloads", browserName, name);
  await d.saveAs(path);
  return path;
}

const readState = { new: -1, unplayed: 0, played: 1 } as const;

test("Backup & restore: Android's categories and rows; the imports only for an empty account, with the explanation and Replace library otherwise", async ({ browser }) => {
  await page.goto(server.base + "/settings");
  const section = page.locator(".settings-group").filter({ has: page.getByRole("heading", { name: "Backup & restore", level: 2 }) });
  await expect(section).toBeVisible();
  // Android's preferences_import_export.xml, without Automatic database export and the HTML category;
  // an account with a library also has Replace library (PROTOCOL §17.16), once the account is read.
  await expect(row(page, "Replace library…")).toBeEnabled();
  await expect(row(page, "Replace library…")).toHaveAccessibleDescription("Replace the library on the server with an AntennaPod database backup or a podcast list (OPML)");
  expect(await section.locator("h3, .preference-title").allInnerTexts()).toEqual(["Database", "Database export", "Database import", "Replace library…", "OPML", "OPML export", "OPML import"]);
  await expect(row(page, "Database export")).toHaveAccessibleDescription("Transfer subscriptions, listened episodes and queue to NotTennaPod on another device");
  await expect(row(page, "OPML export")).toHaveAccessibleDescription("Transfer your subscriptions to another podcast app");
  const explanation = "Import into an empty account: a podcast list (OPML) or an AntennaPod database backup, with its queue, history and statistics.";
  for (const name of ["Database import", "OPML import"]) {
    await expect(row(page, name)).toBeDisabled();
    await expect(row(page, name)).toHaveAccessibleDescription(new RegExp(`${name === "OPML import" ? "Import your subscriptions from another podcast app" : "Import NotTennaPod database from another device"} ${explanation.replace(/[().]/g, "\\$&")}`));
  }
  await expect(section.getByText(explanation)).toBeVisible();

  // An empty account: the imports are offered, and each opens its file chooser.
  const name = `empty-${test.info().project.name}`;
  expect(await page.evaluate(async (u) => (await fetch("/v1/admin/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: "another horse battery" }) })).status, name)).toBe(201);
  const other = await browser.newContext();
  const p = await other.newPage();
  await p.goto(server.base + "/");
  await p.getByLabel("Username").fill(name);
  await p.getByLabel("Password").fill("another horse battery");
  await p.getByRole("button", { name: "Log in" }).click();
  await expect(p.locator("nav.drawer")).toBeVisible();
  await p.goto(server.base + "/settings");
  for (const [rowName, accept] of [["Database import", /^\.db/], ["OPML import", /^\.opml/]] as const) {
    await expect(row(p, rowName)).toBeEnabled();
    const chooser = p.waitForEvent("filechooser");
    await row(p, rowName).click();
    expect(await (await chooser).element().getAttribute("accept")).toMatch(accept);
  }
  await expect(p.getByText(explanation)).toHaveCount(0);
  await expect(row(p, "Replace library…")).toHaveCount(0);
  await other.close();
});

test("Database export: an AntennaPod 3.12.1 database with what the server's views show, including a change made just before the press", async ({ browserName }) => {
  // A favorite made just before the press, its push held for 5 s: the export waits for its acknowledgement.
  const episode = (await list(page, "/v1/read/episodes")).find((e) => !e.favorite)!;
  const order: string[] = [];
  await page.route("**/v1/push", async (r) => {
    await new Promise((x) => setTimeout(x, 5000));
    await r.continue();
  });
  page.on("response", (r) => {
    if (r.url().endsWith("/v1/push")) order.push("push answered");
  });
  page.on("request", (r) => {
    if (r.url().endsWith("/v1/export") && r.method() === "POST") order.push(`export asked ${JSON.stringify(r.postDataJSON())}`);
  });
  await favorite(page, episode.episode_id);
  // Within the page (no reload), so the held push is the one this page sent.
  await toSettings(page);
  const date = await today(page);
  const offset = await page.evaluate(() => -new Date().getTimezoneOffset());
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await row(page, "Database export").click();
  await expect(page.getByRole("dialog", { name: "Please wait…" })).toBeVisible();
  const d = await download;
  await expect(page.locator(".snackbar", { hasText: "Export successful" })).toBeVisible();
  await page.unroute("**/v1/push");
  expect(order.indexOf("push answered"), order.join(", ")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("push answered")).toBeLessThan(order.findIndex((x) => x.startsWith("export asked")));
  expect(order).toContain(`export asked ${JSON.stringify({ kind: "android_db", utc_offset_minutes: offset })}`);
  expect(d.suggestedFilename()).toBe(`NotTennaPodBackup-${date}.db`);

  const db = new DatabaseSync(await saved(d, browserName, d.suggestedFilename()), { readOnly: true });
  try {
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3110000);
    expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    // Normalized: podcast title, episode title, Android's read state, position.
    type Item = [string | null, string | null, number, number];
    const rows = (sql: string) => (db.prepare(sql).all() as { f: string | null; t: string | null; r: number; p: number | null }[]).map((x): Item => [x.f, x.t, x.r, x.p ?? 0]);
    const item = `SELECT f.title AS f, i.title AS t, i.read AS r, m.position AS p FROM FeedItems i JOIN Feeds f ON f.id = i.feed
      JOIN ntp_export x ON x.id = i.id AND x.role = 'episode' LEFT JOIN FeedMedia m ON m.feeditem = i.id`;
    const view = (rs: Row[]): Item[] => rs.map((e) => [e.podcast.title, e.title, readState[e.play_state], e.position]);
    const sorted = (xs: Item[]) => xs.map((x) => JSON.stringify(x)).sort();
    // Subscriptions.
    const subscribed = (await read<{ items: { title: string | null; state: string }[] }>(page, "/v1/read/subscriptions?limit=500")).items.filter((x) => x.state === "subscribed");
    expect((db.prepare("SELECT title FROM Feeds WHERE state = 0").all() as { title: string | null }[]).map((x) => x.title).sort()).toEqual(subscribed.map((x) => x.title).sort());
    // The queue in order; favorites (with the one just made), the Inbox and the history as sets.
    expect(rows(`${item} JOIN Queue q ON q.feeditem = i.id ORDER BY q.id`)).toEqual(view(await list(page, "/v1/read/queue")));
    const favorites = rows(`${item} JOIN Favorites v ON v.feeditem = i.id`);
    expect(sorted(favorites)).toEqual(sorted(view(await list(page, "/v1/read/favorites"))));
    expect(favorites.map((x) => x[1])).toContain(episode.title);
    expect(sorted(rows(`${item} WHERE i.read = -1`))).toEqual(sorted(view(await list(page, "/v1/read/inbox"))));
    expect(sorted(rows(`${item} WHERE m.playback_completion_date > 0`))).toEqual(sorted(view(await list(page, "/v1/read/history"))));
  } finally {
    db.close();
  }
});

test("OPML export: the subscribed podcasts as OPML, named for today", async ({ browserName }) => {
  await page.goto(server.base + "/settings");
  const date = await today(page);
  const d = await exportFrom(page, "OPML export");
  expect(d.suggestedFilename()).toBe(`nottennapod-feeds-${date}.opml`);
  const text = readFileSync(await saved(d, browserName, d.suggestedFilename()), "utf8");
  expect(text).toContain("<opml");
  const outlines = [...text.matchAll(/<outline [^>]*text="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&apos;/g, "'"));
  const subscribed = (await read<{ items: { display_title: string; state: string }[] }>(page, "/v1/read/subscriptions?limit=500")).items.filter((x) => x.state === "subscribed");
  expect(outlines.sort()).toEqual(subscribed.map((x) => x.display_title).sort());
});

test("two tabs, one exporting the database and the other OPML at once: each downloads its own kind", async ({ browserName }) => {
  const second = await context.newPage();
  try {
    await page.goto(server.base + "/settings");
    await second.goto(server.base + "/settings");
    const busy: number[] = [];
    context.on("response", (r) => {
      if (r.url().endsWith("/v1/export") && r.status() === 409) busy.push(409);
    });
    const [db, opml] = await Promise.all([page.waitForEvent("download", { timeout: 120_000 }), second.waitForEvent("download", { timeout: 120_000 }), row(page, "Database export").click(), row(second, "OPML export").click()]);
    expect(db.suggestedFilename()).toMatch(/^NotTennaPodBackup-\d{4}-\d{2}-\d{2}\.db$/);
    expect(opml.suggestedFilename()).toMatch(/^nottennapod-feeds-\d{4}-\d{2}-\d{2}\.opml$/);
    const dbFile = new DatabaseSync(await saved(db, browserName, "two-tabs.db"), { readOnly: true });
    expect((dbFile.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3110000);
    dbFile.close();
    expect(readFileSync(await saved(opml, browserName, "two-tabs.opml"), "utf8")).toContain("<opml");
    for (const p of [page, second]) await expect(p.locator(".snackbar", { hasText: "Export successful" })).toBeVisible();
    test.info().annotations.push({ type: "export_busy answers", description: String(busy.length) });
  } finally {
    await second.close();
  }
});

test("Export error: a change the server refuses stops the export before it is asked for; pressing again once it is taken works", async () => {
  await page.route("**/v1/push", (r) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_request", message: "Refused here." }) }));
  const episode = (await list(page, "/v1/read/episodes")).find((e) => !e.favorite)!;
  await favorite(page, episode.episode_id);
  await toSettings(page);
  const asked: string[] = [];
  const onRequest = (r: import("@playwright/test").Request) => {
    if (r.url().endsWith("/v1/export")) asked.push(r.method());
  };
  page.on("request", onRequest);
  await row(page, "Database export").click();
  const error = page.getByRole("alertdialog", { name: "Export error" });
  await expect(error).toBeVisible();
  await expect(error).toHaveAccessibleDescription("The server refused this browser's changes: Refused here. They are kept, and sent again later.");
  expect(asked).toEqual([]);
  await error.getByRole("button", { name: "OK" }).click();
  await expect(error).toHaveCount(0);
  await page.unroute("**/v1/push");
  const d = await exportFrom(page, "Database export");
  page.off("request", onRequest);
  expect(asked).toContain("POST");
  expect(d.suggestedFilename()).toMatch(/\.db$/);
  await expect.poll(async () => (await list(page, "/v1/read/favorites")).map((e) => e.episode_id)).toContain(episode.episode_id);
});

test("an export whose file expired or was replaced before the download shows the Export error; pressing again works", async () => {
  await page.goto(server.base + "/settings");
  let held: Route | undefined;
  await page.route(/\/v1\/export\/[^/]+\/file$/, async (r) => {
    if (!held) held = r;
    else await r.continue();
  });
  await row(page, "OPML export").click();
  await expect.poll(() => !!held, { timeout: 60_000 }).toBe(true);
  // Meanwhile another export of the same kind becomes ready, replacing this one's file.
  const api = page.request;
  const started = await api.post(server.base + "/v1/export", { headers: { Origin: server.base }, data: { kind: "opml", utc_offset_minutes: 0 } });
  expect(started.status()).toBe(200);
  const id = (await started.json()).export.export_id as string;
  await expect.poll(async () => (await (await api.get(`${server.base}/v1/export/${id}`)).json()).export.status, { timeout: 60_000 }).toBe("ready");
  await held!.continue();
  const error = page.getByRole("alertdialog", { name: "Export error" });
  await expect(error).toBeVisible();
  await expect(error).toHaveAccessibleDescription("A newer export replaced this one. Export again.");
  await error.getByRole("button", { name: "OK" }).click();
  const d = await exportFrom(page, "OPML export");
  expect(d.suggestedFilename()).toMatch(/\.opml$/);
  await page.unroute(/\/v1\/export\/[^/]+\/file$/);
});

test("keyboard: the rows are reached with Tab and named; Enter exports; Escape stops an export before it is asked for", async ({ browserName }) => {
  // Safari's Tab skips buttons unless the person turned that on; Option+Tab reaches them.
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.goto(server.base + "/settings");
  await page.getByRole("heading", { name: "Backup & restore" }).click();
  for (const name of ["Database export", "OPML export"]) {
    const r = row(page, name);
    for (let i = 0; i < 40 && !(await r.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press(tab);
    await expect(r).toBeFocused();
  }
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.keyboard.press("Enter");
  expect((await download).suggestedFilename()).toMatch(/\.opml$/);
  await expect(page.locator(".snackbar", { hasText: "Export successful" })).toBeVisible();

  // A change whose push is held: the export waits; Escape closes the dialog and nothing is asked for.
  const pushes: Route[] = [];
  await page.route("**/v1/push", (r) => void pushes.push(r));
  const episode = (await list(page, "/v1/read/episodes")).find((e) => !e.favorite)!;
  await favorite(page, episode.episode_id);
  await toSettings(page);
  const asked: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/v1/export")) asked.push(r.method());
  });
  await row(page, "Database export").focus();
  await page.keyboard.press("Enter");
  const wait = page.getByRole("dialog", { name: "Please wait…" });
  await expect(wait).toBeVisible();
  await expect.poll(() => pushes.length).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(wait).toHaveCount(0);
  await page.unroute("**/v1/push");
  for (const r of pushes) await r.continue().catch(() => {});
  await expect.poll(async () => (await list(page, "/v1/read/favorites")).map((e) => e.episode_id)).toContain(episode.episode_id);
  expect(asked).toEqual([]);
  await expect(page.getByRole("alertdialog", { name: "Export error" })).toHaveCount(0);
});

test("while the server cannot be reached: Escape closes Please wait…, OK closes the Export error, and the player plays and pauses throughout", async ({ browser }) => {
  test.setTimeout(120_000);
  const publisher = await startPublisher("Export Show", [{ title: "Export episode", seconds: 900 }]);
  const name = `listener-${test.info().project.name}`;
  expect(await page.evaluate(async (u) => (await fetch("/v1/admin/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: "another horse battery" }) })).status, name)).toBe(201);
  const c = await browser.newContext({ ignoreHTTPSErrors: true });
  const p = await c.newPage();
  try {
    await p.goto(server.base + "/");
    await p.getByLabel("Username").fill(name);
    await p.getByLabel("Password").fill("another horse battery");
    await p.getByRole("button", { name: "Log in" }).click();
    await expect(p.locator("nav.drawer")).toBeVisible();
    await p.goto(server.base + "/add");
    await p.getByLabel("Add podcast by RSS address").fill(publisher.feedURL);
    await p.getByRole("button", { name: "Episodes preview" }).click();
    await p.getByRole("button", { name: "Subscribe" }).click();
    let id = "";
    await expect
      .poll(async () => (id = (await list(p, "/v1/read/episodes")).find((e) => e.title === "Export episode")?.episode_id ?? ""), { timeout: 60_000 })
      .not.toBe("");
    await p.evaluate((u) => {
      history.pushState(null, "", u);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/episode/${encodeURIComponent(id)}`);
    await p.locator(".episode-buttons").getByRole("button", { name: "Stream" }).click();
    const bar = p.locator(".player-bar");
    const paused = () => p.evaluate(() => document.querySelector("audio")!.paused);
    await expect(bar.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    /** toggled: the player pauses and plays again (by the bar's button, or by its keyboard shortcut while a dialog is open). */
    const toggled = async (how: "bar" | "key") => {
      if (how === "bar") await bar.getByRole("button", { name: "Pause", exact: true }).click();
      else await p.keyboard.press("p");
      await expect(bar.getByRole("button", { name: "Play", exact: true })).toBeVisible();
      await expect.poll(paused).toBe(true);
      if (how === "bar") await bar.getByRole("button", { name: "Play", exact: true }).click();
      else await p.keyboard.press("p");
      await expect(bar.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await expect.poll(paused).toBe(false);
    };
    await toSettings(p);

    const banner = p.getByRole("alert").filter({ hasText: "Cannot reach the NotTennaPod server." });
    const wait = p.getByRole("dialog", { name: "Please wait…" });
    const interrupt = async (kind: "Database export" | "OPML export", url: string) => {
      const pending = Promise.withResolvers<Route>();
      await p.route(url, (r) => pending.resolve(r), { times: 1 });
      await row(p, kind).click();
      await expect(wait).toBeVisible();
      const request = await pending.promise;
      await p.route("**/v1/**", (r) => r.abort());
      return request;
    };
    const offline = async () => {
      await expect(banner).toBeVisible({ timeout: 30_000 });
      await expect(p.locator(".content")).toHaveAttribute("inert", "");
    };
    const reachable = async () => {
      await p.unroute("**/v1/**");
      await expect(banner).toHaveCount(0, { timeout: 30_000 });
    };

    // Losing the connection during the push leaves Escape and the player working.
    const push = await interrupt("Database export", "**/v1/push");
    await push.abort();
    await offline();
    await toggled("key");
    await p.keyboard.press("Escape");
    await expect(wait).toHaveCount(0);
    await toggled("bar");
    await reachable();

    // This time the push succeeds. Hold the export response while sync loses
    // the connection, then return a terminal error. exportJob.test.ts drives
    // the full retry schedule and timeout on a manual clock.
    const request = await interrupt("OPML export", "**/v1/export");
    await toggled("key");
    await offline();
    const message = "The server cannot be reached. Check the address and your network connection.";
    await request.fulfill({ status: 503, json: { error: "unavailable", message } });
    const error = p.getByRole("alertdialog", { name: "Export error" });
    await expect(error).toBeVisible();
    await expect(error).toHaveAccessibleDescription(message);
    await expect(wait).toHaveCount(0);
    await toggled("key");
    await error.getByRole("button", { name: "OK" }).click({ timeout: 5_000 });
    await expect(error).toHaveCount(0);
    await expect(banner).toBeVisible();
    await toggled("bar");
    await reachable();
  } finally {
    await c.close();
    await publisher.stop();
  }
});

for (const dir of ["ltr", "rtl"] as const) {
  test.describe(dir, () => {
    test.use({ locale: dir === "rtl" ? "ar" : "en-US" });
    test(`the section and its dialogs at 360 and 1280 px, ${dir}`, async ({ browser, browserName }) => {
      const c = await browser.newContext({ locale: dir === "rtl" ? "ar" : "en-US" });
      const p = await c.newPage();
      try {
        await p.goto(server.base + "/");
        await p.getByLabel("Username").fill(user);
        await p.getByLabel("Password", { exact: true }).fill(password);
        await p.getByRole("button", { name: "Log in" }).click();
        await expect(p.locator("nav.drawer")).toBeAttached();
        expect(await p.evaluate(() => document.documentElement.dir)).toBe(dir);
        const found: string[] = [];
        const shot = (name: string) => join(root, ".work", "layout-shots", browserName, `${dir}-${name}.png`);
        /** inside lists what is outside the window, and a row whose text does not start at its start edge. */
        const inside = (what: string) =>
          p.evaluate((what) => {
            const out: string[] = [];
            const vw = document.documentElement.clientWidth;
            if (document.documentElement.scrollWidth > vw + 1) out.push(`${what}: the page is ${document.documentElement.scrollWidth}px wide in ${vw}px`);
            for (const el of document.querySelectorAll(".backup-restore .preference-row, dialog[open]")) {
              const r = el.getBoundingClientRect();
              if (r.left < -1 || r.right > vw + 1) out.push(`${what}: ${el.className} spans ${r.left}..${r.right}`);
            }
            const rtl = document.documentElement.dir === "rtl";
            for (const el of document.querySelectorAll(".backup-restore .preference-row")) {
              const r = el.getBoundingClientRect();
              const title = el.querySelector(".preference-title")!.getBoundingClientRect();
              const gap = rtl ? r.right - title.right : title.left - r.left;
              if (Math.abs(gap - 16) > 1.5) out.push(`${what}: a row's title starts ${gap}px from its start edge`);
            }
            // A category's title starts where its rows' titles do, as Android's PreferenceCategory.
            for (const h of document.querySelectorAll(".backup-restore .preference-category")) {
              const title = h.nextElementSibling!.querySelector(".preference-title bdi")!.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(h);
              const own = range.getBoundingClientRect();
              const off = rtl ? title.right - own.right : own.left - title.left;
              if (Math.abs(off) > 1.5) out.push(`${what}: the category "${h.textContent}" starts ${off}px from its rows' titles`);
            }
            return out;
          }, what);
        /** check looks at what is shown at both widths: the window is resized. */
        const check = async (what: string, take: (path: string) => Promise<unknown>) => {
          for (const width of [360, 1280]) {
            await p.setViewportSize({ width, height: 800 });
            found.push(...(await inside(`${width} ${what}`)));
            await take(shot(`${width}-${what}`));
          }
        };
        const wholePage = (path: string) => p.screenshot({ path });
        await p.goto(server.base + "/settings");
        const section = p.locator(".backup-restore");
        await section.scrollIntoViewIfNeeded();
        await expect(row(p, "Database export")).toBeVisible();
        await check("backup-restore", (path) => section.screenshot({ path }));
        // "Please wait…", held at the barrier by a push that does not answer.
        const pushes: Route[] = [];
        const refuse = (r: Route) => r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_request", message: "Refused here." }) });
        let refusing = false;
        await p.route("**/v1/push", (r) => (refusing ? refuse(r) : void pushes.push(r)));
        const episode = (await list(p, "/v1/read/episodes")).find((e) => !e.favorite)!;
        await favorite(p, episode.episode_id);
        await toSettings(p);
        await row(p, "Database export").click();
        await expect(p.getByRole("dialog", { name: "Please wait…" })).toBeVisible();
        await check("export-please-wait", wholePage);
        // The Export error: the pushes are refused, the one the export asked for included.
        refusing = true;
        for (const r of pushes) await refuse(r).catch(() => {});
        const error = p.getByRole("alertdialog", { name: "Export error" });
        await expect(error).toBeVisible({ timeout: 60_000 });
        await check("export-error", wholePage);
        await error.getByRole("button", { name: "OK" }).click();
        await p.unroute("**/v1/push");
        await expect.poll(async () => (await list(p, "/v1/read/favorites")).map((e) => e.episode_id), { timeout: 90_000 }).toContain(episode.episode_id);
        expect(found).toEqual([]);
      } finally {
        await c.close();
      }
    });
  });
}
