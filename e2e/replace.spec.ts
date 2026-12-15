// Replace library in the browser (PROTOCOL §17.16), on a fresh server per
// test: Settings' Replace library… with its confirmation (each device listed,
// the exact username typed), the upload and the replacement, every browser and
// phone signed out, and the result after logging in again; and a browser whose
// session a Replace elsewhere ended: the sign-in screen with its reason, and
// its unsent change kept, never sent to the new library.
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { startFeeds, startServer, type Feeds, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";

const user = "owner";
const password = "correct horse battery";

interface World {
  server: RunningServer;
  feeds: Feeds;
  contexts: BrowserContext[];
}

let world: World | undefined;

test.afterEach(async () => {
  const w = world;
  world = undefined;
  for (const c of w?.contexts ?? []) await c.close();
  await w?.feeds.stop();
  await w?.server.stop();
});

const opml = (...urls: string[]) =>
  Buffer.from(`<?xml version="1.0"?><opml version="2.0"><head><title>Subscriptions</title></head><body>${urls.map((u, i) => `<outline type="rss" text="Show ${i}" xmlUrl="${u}"/>`).join("")}</body></opml>`);

/** setUp starts a server, creates the account in a first browser and imports a library holding Journey Show, with its episodes. */
async function setUp(browser: Browser): Promise<World & { page: Page }> {
  const server = await startServer();
  const feeds = await startFeeds();
  const context = await browser.newContext();
  world = { server, feeds, contexts: [context] };
  const page = await context.newPage();
  await page.goto(server.base + "/");
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  await importFile(page, opml(feeds.url));
  await expect.poll(async () => (await read<{ items: unknown[] }>(page, "/v1/read/episodes?limit=5")).items.length, { timeout: 70_000 }).toBeGreaterThan(0);
  return { ...world, page };
}

async function read<T>(page: Page, path: string): Promise<T> {
  const { status, body } = await page.evaluate(async (p) => {
    const r = await fetch(p);
    return { status: r.status, body: await r.json() };
  }, path);
  if (status !== 200) throw new Error(`${path}: ${status} ${JSON.stringify(body)}`);
  return body as T;
}

/**
 * importFile imports a file through the API from the page (one chunk) and waits until it is published;
 * a replace, confirmed with the username, returns once finished: its publication signs the page out.
 */
async function importFile(page: Page, data: Buffer, replace = false): Promise<void> {
  await page.evaluate(
    async ({ fingerprint, size, b64, replace }) => {
      const h = { "Content-Type": "application/json" };
      const j = await (await fetch("/v1/import", { method: "POST", headers: h, body: JSON.stringify({ kind: "opml", fingerprint, size, file_name: "list.opml", replace }) })).json();
      await fetch(`/v1/import/${j.import_id}/chunks/0`, { method: "PUT", headers: h, body: JSON.stringify({ data: b64 }) });
      await fetch(`/v1/import/${j.import_id}/finish`, { method: "POST", headers: h, body: JSON.stringify(replace ? { confirm: "owner" } : {}) });
      while (!replace && (await (await fetch(`/v1/import/${j.import_id}`)).json()).status !== "published") await new Promise((res) => setTimeout(res, 200));
    },
    { fingerprint: createHash("sha256").update(data).digest("hex"), size: data.length, b64: data.toString("base64"), replace },
  );
}

/** signInDevice signs a phone in through the API and returns its token. */
async function signInDevice(server: RunningServer, name: string): Promise<string> {
  const r = await fetch(server.base + "/v1/auth/device", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: user, password, install_id: randomUUID(), instance_nonce: randomUUID(), device: { name, platform: "ios", app_version: "1.0", capabilities: [] } }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { token: string }).token;
}

async function logIn(page: Page): Promise<void> {
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
}

/**
 * journal is the browser's pending-write journal (and, with "aside", the changes it set aside for another
 * library of the account): each entry's op_id and whether the server acknowledged it.
 */
async function journal(page: Page, stores = ["journal"]): Promise<{ op_id: string; receipt: unknown }[]> {
  return page.evaluate(async (stores) => {
    const db: IDBDatabase = await new Promise((r) => {
      const q = indexedDB.open("nottennapod");
      q.onsuccess = () => r(q.result);
    });
    const all: { op_id: string; receipt: unknown }[] = [];
    for (const store of stores) {
      all.push(...(await new Promise<{ op_id: string; receipt: unknown }[]>((r) => {
        const q = db.transaction(store).objectStore(store).getAll();
        q.onsuccess = () => r(q.result);
      })));
    }
    db.close();
    return all.map((e) => ({ op_id: e.op_id, receipt: e.receipt }));
  }, stores);
}

const signInScreen = (page: Page) => page.getByRole("heading", { name: "Log in to NotTennaPod" });
const loggedOut = "You were logged out. Log in again to continue.";

test("WebReplaceFlowAndConfirmation: Replace library… confirms with each device and the username, replaces the library and signs everyone out", async ({ browser }) => {
  const { page, server, feeds } = await setUp(browser);
  const phone = await signInDevice(server, "iPad");
  // This browser's last synchronization: a change it pushes presents the cursor of a view it showed, which
  // acknowledges that view's stamp (PROTOCOL §17.8); the server then has it.
  await page.goto(server.base + "/episodes");
  await page.locator(".episode").first().getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  let synced = 0;
  await expect
    .poll(async () => (synced = (await read<{ installations: { current: boolean; last_synced_at: number | null }[] }>(page, "/v1/installations")).installations.find((i) => i.current)?.last_synced_at ?? 0), { timeout: 30_000 })
    .toBeGreaterThan(0);
  const syncedText = await page.evaluate((ms) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(ms)), synced);
  await page.goto(server.base + "/settings");
  // An account with a library: the imports wait for an empty account; Replace library is offered.
  await expect(page.getByRole("button", { name: "Database import" })).toBeDisabled();
  const row = page.getByRole("button", { name: "Replace library…" });
  await expect(row).toBeEnabled();
  // From the keyboard: Enter on the row opens the file chooser.
  const chooser = page.waitForEvent("filechooser");
  await row.focus();
  await page.keyboard.press("Enter");
  await (await chooser).setFiles({ name: "new-library.opml", mimeType: "text/x-opml", buffer: opml(feeds.breakable.url) });
  const dialog = page.getByRole("dialog", { name: "Replace library" });
  await expect(dialog).toContainText("Replace the library on the server with new-library.opml?");
  await expect(dialog).toContainText("Deleted: every podcast, episode state, the queue, favorites, history and statistics on the server.");
  await expect(dialog).toContainText("Kept: your username and password.");
  await expect(dialog).toContainText("Phones and browsers, this one included, will be signed out;");
  await expect(dialog.locator(".device-list li").filter({ hasText: "iPad" })).toContainText("Never synchronized");
  await expect(dialog.locator(".device-list li").filter({ hasText: "(This browser)" })).toContainText(`Last synchronized ${syncedText}`);
  // Only the exact username replaces.
  const replace = dialog.getByRole("button", { name: "Replace library" });
  const typed = dialog.getByLabel("Type your username to confirm.");
  await expect(replace).toBeDisabled();
  await typed.fill("Owner");
  await expect(replace).toBeDisabled();
  await typed.fill(user);
  await expect(replace).toBeEnabled();
  const finished = page.waitForRequest((r) => r.url().endsWith("/finish"));
  await typed.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect((await finished).postDataJSON()).toEqual({ confirm: user });
  // Published: this browser is signed out with the rest, and says why.
  await expect(signInScreen(page)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(loggedOut)).toBeVisible();
  expect((await fetch(server.base + "/v1/installations", { headers: { Authorization: `Bearer ${phone}` } })).status).toBe(401);
  // Logged in again: the new library, the replacement's report, and a note of when it happened.
  await logIn(page);
  await expect(page.getByText(/^The library on the server was replaced on .+\. This browser now shows the new library\.$/)).toBeVisible({ timeout: 30_000 });
  // The new library holds the replacing file's one podcast (its views may be busy a moment while they are built).
  await expect
    .poll(() => read<{ items: { display_title: string }[] }>(page, "/v1/read/subscriptions?limit=50").then((r) => r.items.map((p) => p.display_title), (e: Error) => e.message), { timeout: 30_000 })
    .toEqual(["Breakable Show"]);
  await page.goto(server.base + "/settings");
  // The replacement's report (GET /v1/import) can take longer than 5 s to show on a loaded machine.
  await expect(page.getByText("The podcast list replaced the library.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Imported 1 podcasts and 0 episodes/)).toBeVisible();
});

/** signedOutElsewhere: a second browser favorites an episode while its push is held; the first replaces the library; the push meets the ended session. */
async function signedOutElsewhere(browser: Browser): Promise<{ other: Page; opId: string; pushed: { op: string; library: string }[]; server: RunningServer; feeds: Feeds; page: Page }> {
  const { page, server, feeds } = await setUp(browser);
  const context = await browser.newContext();
  world!.contexts.push(context);
  const other = await context.newPage();
  await other.goto(server.base + "/");
  await logIn(other);
  // Every operation the second browser pushes, by op_id, with the library its push names (its cursor's log_id).
  const pushed: { op: string; library: string }[] = [];
  other.on("request", (r) => {
    if (!r.url().endsWith("/v1/push") || r.method() !== "POST") return;
    const body = r.postDataJSON() as { cursor?: string; operations?: { fact?: { op_id: string } }[] };
    const library = body.cursor ? (JSON.parse(Buffer.from(body.cursor, "base64url").toString("utf8")) as { log_id: string }).log_id : "";
    for (const o of body.operations ?? []) if (o.fact) pushed.push({ op: o.fact.op_id, library });
  });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let seen!: () => void;
  const arrived = new Promise<void>((r) => (seen = r));
  await other.route("**/v1/push", async (route) => {
    seen();
    await held;
    await route.continue().catch(() => {});
  });
  await other.goto(server.base + "/episodes");
  await other.locator(".episode").first().getByRole("button", { name: "More" }).click();
  await other.getByRole("menuitem", { name: "Add to favorites" }).click();
  await arrived;
  const entries = await journal(other);
  expect(entries.filter((e) => !e.receipt)).toHaveLength(1);
  const opId = entries.find((e) => !e.receipt)!.op_id;
  // The library is replaced from the first browser meanwhile: its publication signs that browser out too.
  await importFile(page, opml(feeds.breakable.url), true);
  await expect(signInScreen(page)).toBeVisible({ timeout: 60_000 });
  release();
  await other.unroute("**/v1/push");
  await expect(signInScreen(other)).toBeVisible({ timeout: 60_000 });
  return { other, opId, pushed, server, feeds, page };
}

test("WebSignedOutByReplaceElsewhere: the sign-in screen says why, and the unsent change is kept", async ({ browser }) => {
  const { other, opId } = await signedOutElsewhere(browser);
  await expect(other.getByText(loggedOut)).toBeVisible();
  // Nothing the person did is lost: the change waits in this browser's journal, unsent.
  expect((await journal(other)).filter((e) => e.op_id === opId && !e.receipt)).toHaveLength(1);
});

// The earlier library's change never reaches the new library after logging in again: a new
// log_id is another library (PROTOCOL §6.3, §11.6, §17.16), whose changes the browser sets aside.
test("WebSignedOutByReplaceElsewhere: after logging in, the earlier library's change is kept and never sent to the new library", async ({ browser }) => {
  const { other, opId, pushed } = await signedOutElsewhere(browser);
  const before = pushed.length;
  await logIn(other);
  // A change in the new library, acknowledged: pushes go in order, so the earlier change was sent first or set aside.
  // Sign-in returns to Episodes. A separate API read can race the installation handoff.
  const episode = other.locator(".episode").first();
  await expect(episode).toBeVisible({ timeout: 70_000 });
  await episode.getByRole("button", { name: "More" }).click();
  await other.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect.poll(async () => (await read<{ items: unknown[] }>(other, "/v1/read/favorites")).items.length, { timeout: 30_000 }).toBe(1);
  // A push the browser sends before it knows of the new library names the earlier one, and the server refuses it
  // (409 lineage_unknown) and takes nothing: what matters is that no push to the new library carries the change.
  const replaced = (await read<{ head: { log_id: string } }>(other, "/v1/read/summary")).head.log_id;
  expect(pushed.slice(before).filter((p) => p.library === replaced).map((p) => p.op)).not.toContain(opId);
  // Kept, unsent: set aside with the earlier library, sent again if that library comes back.
  expect((await journal(other, ["journal", "aside"])).filter((e) => e.op_id === opId && !e.receipt)).toHaveLength(1);
});
