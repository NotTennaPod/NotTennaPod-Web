// Protocol 2 against the server (PROTOCOL §17): the browser declares it,
// keeps the stamp its views bring and presents it; Use the server's library
// discards a waiting change on the server; after 40 days without the server a
// change made meanwhile is merged by itself, whether the server answers its
// push with the absence or as late; a change made in the browser while a phone
// was away 40 days is merged with the phone's, the later change winning where
// both changed the same thing; and a server put back to an older copy
// keeps every browser signed in, also one that signed in after the copy.
// Nothing is ever asked; the Synchronization log says what happened.
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { embedded } from "./support/build.ts";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";
import { compacted, owner } from "./support/owner.ts";
import { Phone } from "./support/phone.ts";

const user = "owner";
const password = "correct horse battery";
const day = 86_400_000;

let server: RunningServer;
let feed: Show;

test.beforeEach(async () => {
  server = await startServer();
  feed = await show();
  const info = (await (await fetch(server.base + "/v1/info")).json()) as { protocol?: { max?: number } };
  if (embedded) expect(info.protocol?.max).toBeGreaterThanOrEqual(2);
  else test.skip((info.protocol?.max ?? 1) < 2, "the server speaks protocol 1 only");
});

test.afterEach(async () => {
  feed?.close();
  await server?.stop();
});

interface Show {
  url: string;
  /** add publishes one more episode. */
  add: () => void;
  close: () => void;
}

/** show serves a podcast of three episodes, to which add publishes more. */
async function show(title = "Protocol Show"): Promise<Show> {
  let count = 3;
  const s: Server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/rss+xml" });
    const items = Array.from({ length: count }, (_, i) => `<item><title>Protocol episode ${i + 1}</title><guid>protocol-${i + 1}</guid>` +
      `<pubDate>${new Date(Date.UTC(2026, 8, i + 1)).toUTCString()}</pubDate><enclosure url="https://media.example/${i + 1}.mp3" type="audio/mpeg" length="1000"/></item>`).join("");
    res.end(`<rss version="2.0"><channel><title>${title}</title>${items}</channel></rss>`);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/feed`, add: () => void count++, close: () => s.close() };
}

/** setUp creates the account and subscribes to the show, and answers the podcast's ID once its episodes are on the server. */
async function setUp(page: Page): Promise<string> {
  await page.goto(server.base);
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  return subscribe(page, feed.url);
}

/** subscribe subscribes to a show by its address, and answers the podcast's ID once its episodes are on the server. */
async function subscribe(page: Page, url: string): Promise<string> {
  const subscribed = async () => (await read<{ items?: { podcast_id: string }[] }>(page, "/v1/read/subscriptions")).items?.map((p) => p.podcast_id) ?? [];
  const before = await subscribed();
  await page.goto(server.base + "/add");
  await page.getByLabel("Add podcast by RSS address").fill(url);
  await page.getByRole("button", { name: "Episodes preview" }).click();
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(page).toHaveURL(/\/subscriptions$/);
  let podcast = "";
  await expect.poll(async () => (podcast = (await subscribed()).find((id) => !before.includes(id)) ?? ""), { timeout: 60_000 }).toBeTruthy();
  await expect.poll(async () => (await episodes(page, podcast)).length, { timeout: 70_000 }).toBe(3);
  return podcast;
}

/** read calls the read API from the page, in protocol 2 as the app does (a compacted account answers protocol 1 with 426). */
async function read<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async (p) => (await fetch(p, { headers: { "NotTennaPod-Protocol": "2" } })).json(), path) as Promise<T>;
}

const episodes = async (page: Page, podcast: string) =>
  (await read<{ items?: { title: string }[] }>(page, `/v1/read/podcasts/${encodeURIComponent(podcast)}/episodes?limit=10`)).items?.map((e) => e.title) ?? [];
const favorites = async (page: Page) => (await read<{ items?: { title: string }[] }>(page, "/v1/read/favorites")).items?.map((e) => e.title) ?? [];
const accountOf = async (page: Page) => (await read<{ account: { account_id: string } }>(page, "/v1/session")).account.account_id;

/** local reads the browser's installation row for the account, and its journal, from IndexedDB. */
function local(page: Page, account: string): Promise<{ inst: { install_id: string; sync_stamp?: { stamp: { time: number } & Record<string, unknown> } } | undefined; journal: { receipt: unknown }[] }> {
  return page.evaluate(async (account) => {
    const db: IDBDatabase = await new Promise((r) => {
      const q = indexedDB.open("nottennapod");
      q.onsuccess = () => r(q.result);
    });
    const get = <T,>(store: string, f: (s: IDBObjectStore) => IDBRequest): Promise<T> =>
      new Promise((r) => {
        const q = f(db.transaction(store).objectStore(store));
        q.onsuccess = () => r(q.result as T);
      });
    const inst = await get<never>("installations", (s) => s.get(account));
    const journal = await get<never[]>("journal", (s) => s.getAll());
    db.close();
    return { inst, journal };
  }, account);
}

/** favorite favorites an episode of the podcast page shown, and waits until it is journaled. */
async function favorite(page: Page, account: string, title: string): Promise<void> {
  const row = page.locator(".episode").filter({ hasText: title });
  await row.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect.poll(async () => (await local(page, account)).journal.filter((e) => !e.receipt).length).toBeGreaterThan(0);
}

/** busy makes the server's answer to every push "busy, try again in 10 minutes": changes wait in the journal. */
const busy = (page: Page) =>
  page.context().route("**/v1/push", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"server_busy","message":"Busy.","retry_after":600}' }));

/** pushes records the browser's pushes with their answers. */
function pushes(page: Page): { body: Record<string, unknown>; status: number; answer: Record<string, unknown> }[] {
  const out: { body: Record<string, unknown>; status: number; answer: Record<string, unknown> }[] = [];
  page.on("response", async (r) => {
    if (new URL(r.url()).pathname !== "/v1/push" || r.request().method() !== "POST") return;
    out.push({ body: r.request().postDataJSON() as Record<string, unknown>, status: r.status(), answer: ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown> });
  });
  return out;
}

/** logLines are the Synchronization log's lines in Settings. */
async function logLines(page: Page): Promise<string[]> {
  await page.goto(server.base + "/settings");
  const log = page.locator(".sync-log");
  await expect(log.getByRole("heading", { name: "Synchronization log" })).toBeVisible();
  return page.locator(".sync-log > ul > li").allInnerTexts();
}

/**
 * comeBack starts the halted server `days` days later by its clock. Its daily
 * job, overdue by then, takes the daily backup, builds the account's replay
 * base and runs its first compaction (PROTOCOL §17.4, §17.17): the horizon 30
 * days before the server's now, history at or before the recovery floor
 * removed, and the log cut at its floor. The page's requests are held until
 * the account is compacted, so the browser meets the compacted server: its
 * requests are checked for absence, and a change older than the horizon is
 * late (§17.7, §17.9).
 */
async function comeBack(page: Page, account: string, days: number): Promise<void> {
  const offset = days * day + 3_600_000;
  const hold = (r: Route) => r.abort();
  await page.route("**/v1/**", hold);
  await server.resume(["--dev-clock-offset", `${offset / 3_600_000}h`]);
  await compacted(await owner(server, user, password), account);
  await page.unroute("**/v1/**", hold);
}

/** logIn signs in again: 40 days without the server end a browser's session (its lifetime is 30 days). */
async function logIn(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
}

test("the browser speaks protocol 2: declared, the views' stamp kept and presented, and Use the server's library discards a waiting change", async ({ page }) => {
  const requests: Request[] = [];
  page.on("request", (r) => /^\/v1\/(push|read\/)/.test(new URL(r.url()).pathname) && requests.push(r));
  const issued: unknown[] = [];
  page.on("response", async (r) => {
    const stamp = new URL(r.url()).pathname.startsWith("/v1/read/") && ((await r.json().catch(() => ({}))) as { sync_stamp?: unknown }).sync_stamp;
    if (stamp) issued.push(stamp);
  });
  const sent = pushes(page);
  const podcast = await setUp(page);
  const account = await accountOf(page);

  // Every push and read names protocol 2, and the server records it for the browser's installation.
  expect(sent.length).toBeGreaterThan(0);
  for (const r of requests) expect(await r.headerValue("NotTennaPod-Protocol"), new URL(r.url()).pathname).toBe("2");
  const { inst } = await local(page, account);
  const declared = () => {
    const db = new DatabaseSync(join(server.dataDir, "nottennapod.db"), { readOnly: true });
    try {
      return db.prepare("SELECT protocol FROM installations WHERE account_id = ? AND install_id = ?").get(account, inst!.install_id)?.protocol;
    } finally {
      db.close();
    }
  };
  await expect.poll(declared).toBe(2);

  // The browser keeps a stamp the server issued on a view, and a push presents it.
  await expect.poll(async () => (await local(page, account)).inst?.sync_stamp?.stamp).toBeTruthy();
  const kept = (await local(page, account)).inst!.sync_stamp!.stamp;
  expect(issued).toContainEqual(kept);
  // Install the route before the podcast's reads start so we see every stamp.
  // Keep the favorite unacknowledged until we have seen it in the journal.
  const release = Promise.withResolvers<void>();
  let presented: unknown;
  await page.route("**/v1/push", async (r) => {
    presented = (r.request().postDataJSON() as { sync_stamp?: unknown }).sync_stamp;
    await release.promise;
    await r.continue();
  }, { times: 1 });
  try {
    await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
    await favorite(page, account, "Protocol episode 1");
  } finally {
    release.resolve();
  }
  await expect.poll(async () => (await local(page, account)).journal.filter((e) => !e.receipt).length).toBe(0);
  expect(presented, "the push presents a stamp").toBeTruthy();
  expect(issued, "the push presents a stamp a view brought").toContainEqual(presented);
  await expect.poll(() => favorites(page)).toEqual(["Protocol episode 1"]);

  // A change waits (the server is busy), and the person chooses Use the server's library in one tab while
  // another tab of the browser is open. The pages stay (a page that goes away sends its unsent changes as it goes).
  await busy(page);
  await favorite(page, account, "Protocol episode 2");
  const slot = Math.max(...(await local(page, account)).journal.map((e) => (e as unknown as { install_seq: number }).install_seq));
  const other = await page.context().newPage();
  await other.goto(server.base + "/home");
  await expect(other.locator("nav.drawer")).toBeVisible();
  await page.locator("nav.drawer").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Use the server's library" }).click();
  const confirm = page.getByRole("dialog", { name: "Discard 1 change?" });
  await expect(confirm.getByText("Favorites: 1 added")).toBeVisible();
  await confirm.getByRole("button", { name: "Discard" }).click();
  await expect(confirm).toHaveCount(0);
  // The server takes pushes again, and the other tab is closed first: the push it sends as it goes carries the discard too.
  await page.context().unroute("**/v1/push");
  await other.close();
  const consumed = () => {
    const db = new DatabaseSync(join(server.dataDir, "nottennapod.db"), { readOnly: true });
    try {
      return Number(db.prepare("SELECT consumed_seq FROM installations WHERE account_id = ? AND install_id = ?").get(account, inst!.install_id)?.consumed_seq);
    } finally {
      db.close();
    }
  };
  await expect.poll(consumed, { message: "the closing tab's push reached the server" }).toBeGreaterThanOrEqual(slot);
  await page.reload();
  // The change goes to the server with discard consent through its own slot, and the server discards it.
  await expect.poll(() => sent.filter((p) => p.status === 200 && p.body.stale).length).toBeGreaterThan(0);
  const discard = sent.find((p) => p.status === 200 && p.body.stale)!;
  const slots = (discard.body.operations as { install_seq: number }[]).map((o) => o.install_seq);
  expect(discard.body.stale).toEqual({ decision: "discard", through_install_seq: Math.max(...slots) });
  expect((discard.answer.results as { receipt?: { outcome: string; reason?: string } }[]).map((r) => r.receipt)).toEqual([expect.objectContaining({ outcome: "rejected", reason: "discarded" })]);
  await expect.poll(async () => (await local(page, account)).journal.filter((e) => !e.receipt).length).toBe(0);
  expect(await favorites(page)).toEqual(["Protocol episode 1"]);
  await page.goto(server.base + "/favorites");
  await expect(page.locator(".episode")).toHaveText([/Protocol episode 1/]);
  expect(await logLines(page)).toEqual([expect.stringMatching(/1 change made in this browser were discarded\.[^]*Favorites: 1 added/)]);
});

test("after 40 days without the server, a change made meanwhile is merged by itself when its push meets the absence, and the log says so", async ({ page }) => {
  const sent = pushes(page);
  const podcast = await setUp(page);
  const account = await accountOf(page);
  await expect.poll(async () => (await local(page, account)).inst?.sync_stamp).toBeTruthy();
  await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
  await expect(page.locator(".episode")).toHaveCount(3);

  // The server stops, the person favorites an episode, and the server comes back 40 days later.
  await server.halt();
  await favorite(page, account, "Protocol episode 1");
  // Its views wait, so the push comes first and presents the 40-day-old stamp (a view first brings a fresh one: the next test).
  await page.context().route("**/v1/read/**", (r) => r.abort());
  await comeBack(page, account, 40);
  await logIn(page);

  // The absence is answered, and the change goes again with merge consent through its own slot; nothing is asked.
  await expect.poll(() => sent.filter((p) => p.status === 200 && p.body.stale).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const absence = sent.find((p) => p.status === 410)!;
  expect(absence.answer).toMatchObject({ error: "history_expired", reason: "outage", days: 40, unavailable_days: 40 });
  const merge = sent.find((p) => p.status === 200 && p.body.stale)!;
  const slots = (merge.body.operations as { install_seq: number }[]).map((o) => o.install_seq);
  expect(merge.body.stale).toEqual({ decision: "merge", through_install_seq: Math.max(...slots) });
  expect((merge.answer.results as { receipt?: { outcome: string } }[]).map((r) => r.receipt?.outcome)).toEqual(["applied"]);
  await page.context().unroute("**/v1/read/**");
  await expect.poll(() => favorites(page)).toEqual(["Protocol episode 1"]);
  expect(await logLines(page)).toEqual([
    expect.stringContaining("The server was unavailable for 40 of the 40 days since this browser last synchronized; its 1 change were merged."),
  ]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("after 40 days without the server, a change made meanwhile is merged by itself when the server answers it as late, and the log says so", async ({ page }) => {
  const sent = pushes(page);
  const podcast = await setUp(page);
  const account = await accountOf(page);
  await expect.poll(async () => (await local(page, account)).inst?.sync_stamp).toBeTruthy();
  await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
  await expect(page.locator(".episode")).toHaveCount(3);

  await server.halt();
  await favorite(page, account, "Protocol episode 1");
  // Its pushes wait until a view has brought a fresh stamp, so the push is not an absence: the change itself is older than the horizon.
  await busy(page);
  await comeBack(page, account, 40);
  await logIn(page);
  await expect.poll(async () => (await local(page, account)).inst?.sync_stamp?.stamp.time ?? 0).toBeGreaterThan(Date.now() + 39 * day);
  await page.context().unroute("**/v1/push");
  await page.reload();

  // Late, then sent again at once with merge consent through its own slot.
  await expect.poll(() => sent.filter((p) => p.status === 200 && p.body.stale).length, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(sent.filter((p) => p.status === 410)).toEqual([]);
  const late = sent.find((p) => p.status === 200 && !p.body.stale && (p.answer.results as { status: string }[] | undefined)?.some((r) => r.status === "late"));
  expect(late, "the server answered the change late").toBeTruthy();
  const merge = sent.find((p) => p.status === 200 && p.body.stale)!;
  const slots = (merge.body.operations as { install_seq: number }[]).map((o) => o.install_seq);
  expect(merge.body.stale).toEqual({ decision: "merge", through_install_seq: Math.max(...slots) });
  expect((merge.answer.results as { receipt?: { outcome: string } }[]).map((r) => r.receipt?.outcome)).toEqual(["applied"]);
  await expect.poll(() => favorites(page)).toEqual(["Protocol episode 1"]);
  expect(await logLines(page)).toEqual([expect.stringContaining("1 change older than 30 days was merged.")]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a change made in the browser on a quiet account while a phone was away is merged with the phone's changes, and where both changed the same thing the later change wins", async ({ page }) => {
  const first = await setUp(page);
  const secondShow = await show("Second Show");
  try {
    const second = await subscribe(page, secondShow.url);
    const account = await accountOf(page);
    // A phone pulls to the head, and then goes away.
    const phone = await Phone.signIn(server, user, password, "iPhone");
    phone.cursor = (await read<{ head: { cursor: string } }>(page, "/v1/read/summary")).head.cursor;
    await phone.pull();
    expect(phone.stamp, "the phone's pull brought a stamp").toBeTruthy();
    const target = async (podcast: string) => {
      const p = (await read<{ podcast: { podcast_id: string; generation_id: string } }>(page, `/v1/read/podcasts/${encodeURIComponent(podcast)}`)).podcast;
      return [{ entity: "podcast", id: p.podcast_id, generation: p.generation_id }];
    };
    const action = (label: string) => page.getByRole("menuitemcheckbox", { name: `New episodes action: ${label}` });
    const settings = async (podcast: string) => {
      await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
      await page.locator(".toolbar").getByRole("button", { name: "More" }).click();
    };

    // Away, the phone sends the first podcast's new episodes to the queue; it can't send that yet.
    const earlier = phone.change("podcast.set_policy", await target(first), { new_episodes_action: "queue" });
    // Then, in the browser, new episodes of both podcasts are to do nothing.
    for (const podcast of [first, second]) {
      await settings(podcast);
      await action("Nothing").click();
      await expect.poll(async () => (await local(page, account)).journal.filter((e) => !e.receipt).length).toBe(0);
      await settings(podcast);
      await expect(action("Nothing")).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("Escape");
    }
    // 20 days into its absence the phone sends the second podcast's to the queue.
    const later = phone.change("podcast.set_policy", await target(second), { new_episodes_action: "queue" }, Date.now() + 20 * day);

    // Nothing else changes on the account. 40 days later the server has compacted it, and the phone comes back:
    // its push meets the absence, and it pushes again with merge consent (PROTOCOL §17.9).
    await server.halt();
    await comeBack(page, account, 40);
    const absent = await phone.push([earlier, later]);
    expect(absent.status).toBe(410);
    expect(absent.json.error).toBe("history_expired");
    const merged = await phone.push([earlier, later], { decision: "merge", through_install_seq: later.install_seq });
    expect(merged.status).toBe(200);
    expect(merged.json.results?.map((r) => r.status)).toEqual(["accepted", "accepted"]);

    // The browser shows the later change of each: its own for the first podcast, the phone's for the second.
    await logIn(page);
    for (const [podcast, label] of [[first, "Nothing"], [second, "Add to queue"]] as const) {
      await settings(podcast);
      await expect(action(label)).toHaveAttribute("aria-checked", "true");
      await page.keyboard.press("Escape");
    }
  } finally {
    secondShow.close();
  }
});

test("a server put back to an older copy keeps both browsers signed in: one signed in before the copy, and one that signed in after it", async ({ page, browser }) => {
  const podcast = await setUp(page);
  const account = await accountOf(page);
  const head = async (p: Page) => (await read<{ head?: { epoch: number } }>(p, "/v1/read/summary")).head;
  // Everything sent is shown, so neither browser holds a change to recover.
  await expect.poll(async () => (await local(page, account)).journal.length).toBe(0);

  // A copy of the server's database is taken, as a VM snapshot would hold it.
  const copy = join(server.dataDir, "..", "copy");
  const files = () => readdirSync(server.dataDir).filter((f) => f.startsWith("nottennapod.db"));
  await server.halt();
  mkdirSync(copy);
  for (const f of files()) copyFileSync(join(server.dataDir, f), join(copy, f));
  await server.resume();

  // A second browser signs in after the copy; its session is bound to its installation.
  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await second.goto(server.base);
    await second.getByLabel("Username").fill(user);
    await second.getByLabel("Password").fill(password);
    await second.getByRole("button", { name: "Log in" }).click();
    await expect(second.locator("nav.drawer")).toBeVisible();
    await expect.poll(async () => (await local(second, account)).inst?.install_id).toBeTruthy();
    const secondInstall = (await local(second, account)).inst!.install_id;
    await expect.poll(async () => (await read<{ install_id: string | null }>(second, "/v1/session")).install_id).toBe(secondInstall);

    // The server commits after the copy (a new episode), and then the copy is put back: a rollback the server detects.
    feed.add();
    const before = (await head(page))!;
    expect((await page.evaluate(async (id) => (await fetch("/v1/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ podcast_id: id }) })).status, podcast))).toBeLessThan(300);
    await expect.poll(async () => (await episodes(page, podcast)).length, { timeout: 30_000 }).toBe(4);
    await server.halt();
    for (const f of files()) rmSync(join(server.dataDir, f));
    for (const f of readdirSync(copy)) copyFileSync(join(copy, f), join(server.dataDir, f));
    await server.resume();

    // Both browsers carry on without signing in: the first's session is in the copy, the second's comes back with its installation.
    const signIns: string[] = [];
    for (const p of [page, second]) p.on("request", (r) => new URL(r.url()).pathname === "/v1/auth/web" && signIns.push(r.url()));
    await page.reload();
    await second.reload();
    for (const p of [page, second]) {
      await expect(p.locator("nav.drawer")).toBeVisible();
      await expect(p.getByRole("heading", { name: "Log in to NotTennaPod" })).toHaveCount(0);
    }
    // A read racing a browser's successor handoff after the restore can meet the installation it leaves (409): read until settled.
    await expect.poll(async () => (await head(page))?.epoch, { message: "the server took the copy as a restore" }).toBeGreaterThan(before.epoch);
    await expect.poll(async () => (await episodes(page, podcast)).length).toBe(3);
    // Its session is bound to the installation it now has (a restore gives it a successor).
    await expect
      .poll(async () => (await read<{ install_id: string | null }>(second, "/v1/session")).install_id === (await local(second, account)).inst?.install_id)
      .toBe(true);
    expect(await page.evaluate(async () => (await fetch("/v1/session")).status)).toBe(200);
    expect(signIns).toEqual([]);
  } finally {
    await other.close();
  }
});
