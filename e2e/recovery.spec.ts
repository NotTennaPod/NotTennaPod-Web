// Recovery after a server restore (PROTOCOL §6.11, §11.3, §12, §17.14,
// §17.15): a change the server acknowledged after its last backup, and this
// browser still holds with its receipt, is uploaded to the restored server
// with that receipt, and the change is back, also after the owner ended the
// server's recovery. The browser stays signed in and recovers by itself, also
// when it changed the password after the backup (its session is the current
// password's); one that logged out after the backup logs in again, and its
// earlier session stays refused, and so does one another device removed after
// the backup. A change the restored server can no longer place, its history
// compacted once the owner ended the recovery, is sent again and merged, by a
// browser whose session expired before the restore and so signs in first.
// Beside three phones recovering at the same time, an open page recovers
// without being reloaded. One change no request can carry stays here, listed
// in Diagnostics.
import { expect, test, type Page, type Route } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";
import { compacted, owner } from "./support/owner.ts";
import { Phone } from "./support/phone.ts";

const user = "owner";
const password = "correct horse battery";

/** acknowledged counts the journal's entries the server has acknowledged. */
const acknowledged = (page: Page) =>
  page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((r) => {
      const q = indexedDB.open("nottennapod");
      q.onsuccess = () => r(q.result);
    });
    const all: { receipt: unknown }[] = await new Promise((r) => {
      const q = db.transaction("journal").objectStore("journal").getAll();
      q.onsuccess = () => r(q.result);
    });
    db.close();
    return all.filter((e) => e.receipt).length;
  });

/** signIns records this page's logins (POST /v1/auth/web). */
function signIns(page: Page): string[] {
  const out: string[] = [];
  page.on("request", (r) => r.method() === "POST" && new URL(r.url()).pathname === "/v1/auth/web" && out.push(r.url()));
  return out;
}

/** protocolOf is the highest protocol version the server offers (PROTOCOL §17.1). */
async function protocolOf(server: RunningServer): Promise<number> {
  return ((await (await fetch(server.base + "/v1/info")).json()) as { protocol?: { max?: number } }).protocol?.max ?? 1;
}

/** views counts the snapshot views the server has built (its data directory's views folder). */
function views(server: RunningServer): number {
  try {
    return readdirSync(join(server.dataDir, "views"), { withFileTypes: true }).filter((f) => !f.isDirectory()).length;
  } catch {
    return 0;
  }
}

/** devices are the names the Devices list in Settings shows. */
const devices = (page: Page) =>
  page.locator("section.settings-group").filter({ has: page.getByRole("heading", { name: "Devices", exact: true }) }).locator(".device-list > li strong").allInnerTexts();

/** restoredShow serves a feed of `count` episodes. */
async function restoredShow(count = 3): Promise<{ url: string; close: () => void }> {
  const feed = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/rss+xml" });
    const items = Array.from({ length: count }, (_, i) => i + 1).map((i) => `<item><title>Restored episode ${i}</title><guid>restored-${i}</guid></item>`).join("");
    res.end(`<rss version="2.0"><channel><title>Restored Show</title>${items}</channel></rss>`);
  });
  await new Promise<void>((r) => feed.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(feed.address() as AddressInfo).port}/feed`, close: () => feed.close() };
}

/**
 * favoriteAfterBackup sets up the account with the show, makes a backup that
 * holds the subscription, and then favorites Restored episode 1: the server
 * acknowledges it while no view shows the head that holds it, so the browser
 * keeps it with its receipt. Reads stay blocked until the caller unroutes them.
 * `afterBackup` runs between the two, with the podcast's ID; `episodes` is the
 * feed's count (three by default). It answers the backup's file.
 */
async function favoriteAfterBackup(page: Page, server: RunningServer, feedURL: string, opts: { episodes?: number; afterBackup?: (podcast: string) => Promise<void> } = {}): Promise<string> {
  await page.goto(server.base);
  await page.getByLabel("Setup code").fill(server.setupCode);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("nav.drawer")).toBeVisible();
  await notNow(page);
  await page.goto(server.base + "/add");
  await page.getByLabel("Add podcast by RSS address").fill(feedURL);
  await page.getByRole("button", { name: "Episodes preview" }).click();
  await expect(page.getByRole("heading", { name: "Restored Show" })).toBeVisible();
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(page).toHaveURL(/\/subscriptions$/);
  let podcast = "";
  await expect
    .poll(async () => (podcast = (await page.evaluate(async () => (await fetch("/v1/read/subscriptions")).json())).items?.[0]?.podcast_id ?? ""), { timeout: 60_000 })
    .toBeTruthy();
  await expect
    .poll(async () => (await page.evaluate(async (id) => (await fetch(`/v1/read/podcasts/${id}/episodes?limit=10`)).json(), podcast)).items?.length ?? 0, { timeout: 70_000 })
    .toBe(opts.episodes ?? 3);
  await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
  await expect(page.locator(".episode-title", { hasText: "Restored episode 1" })).toBeVisible();

  // The backup holds the subscription; what follows is after it.
  const backup = await page.evaluate(async () => (await (await fetch("/v1/admin/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { file: string });
  expect(backup.file).toBeTruthy();
  await opts.afterBackup?.(podcast);

  const before = await acknowledged(page);
  await page.route("**/v1/read/**", (r) => r.abort());
  const row = page.locator(".episode").filter({ hasText: "Restored episode 1" });
  await row.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect.poll(() => acknowledged(page), { timeout: 20_000 }).toBeGreaterThan(before);
  return backup.file;
}

/** favoriteIsBack waits for the recovery to upload the favorite with its receipt and finish, and Favorites to hold `titles`. */
async function favoriteIsBack(page: Page, titles = ["Restored episode 1"]): Promise<void> {
  await expect
    .poll(async () => (await page.evaluate(async () => {
        // A read racing the successor handoff can meet the superseded installation (409): not yet.
        const r = await fetch("/v1/read/favorites");
        return r.ok ? (await r.json()).items.map((e: { title: string }) => e.title).sort() : [];
      })) as string[], {
      timeout: 30_000,
    })
    .toEqual(titles);
  // The finish follows the upload that made the favorite visible.
  await expect
    .poll(async () => (await page.evaluate(async () => (await (await fetch("/v1/diagnostics")).json()) as { recoveries?: { complete: boolean; counts: { joined: number } }[] })).recoveries?.[0])
    .toMatchObject({ complete: true, counts: { joined: 1 } });
}

for (const recovery of ["open", "ended by the owner"] as const) {
  test(`a change acknowledged after the backup comes back after a restore, with its receipt, and the browser stays logged in (the server's recovery ${recovery})`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
    const server = await startServer();
    const feed = await restoredShow();
    try {
      const protocol = await protocolOf(server);
      test.skip(recovery !== "open" && protocol < 2, "a protocol-1 server's recovery has no end (PROTOCOL §17.14, Closure)");
      const backup = await favoriteAfterBackup(page, server, feed.url);

      // The server is restored from the backup, as its owner would do it. Nothing
      // was logged out since the backup, so the browser's login still works.
      await restoreFrom(server, backup);
      if (recovery !== "open") {
        // The owner ends the server's recovery on the service page before this browser comes back: what it
        // kept still rejoins (PROTOCOL §17.14: answers are per entry, open recovery or closed).
        const account = await page.evaluate(async () => ((await (await fetch("/v1/session")).json()) as { account: { account_id: string } }).account.account_id);
        const ended = await page.evaluate(
          async (id) => (await fetch("/v1/admin/recovery/end", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: id }) })).json(),
          account,
        );
        expect(ended).toMatchObject({ ended: true });
      }
      const viewsBefore = views(server);
      await page.unroute("**/v1/read/**");

      const logins = signIns(page);
      const recoveryRequests: string[] = [];
      page.on("request", (r) => /\/v1\/(sync\/recovery\/|snapshot)/.test(r.url()) && recoveryRequests.push(new URL(r.url()).pathname));
      // The recovery's opening: the browser's cursor of the restored lineage and one item, answered as a prefix,
      // and never a snapshot page (PROTOCOL §17.14).
      const openings: { body: Record<string, unknown>; answer: Promise<unknown> }[] = [];
      page.on("response", (r) => {
        if (new URL(r.url()).pathname === "/v1/snapshot") openings.push({ body: r.request().postDataJSON() as Record<string, unknown>, answer: r.json().catch(() => null) });
      });
      // The first successor request is lost on its way, and the page is reloaded:
      // the planned handoff is finished by a later attempt or the next load.
      let lost = false;
      await page.route("**/v1/installations/successor", (r) => (lost ? r.continue() : ((lost = true), r.abort())));
      await page.goto(server.base + "/favorites");
      await expect(page.locator("nav.drawer")).toBeVisible();
      await expect.poll(() => lost).toBe(true);
      await page.reload();
      await expect(page.locator("nav.drawer")).toBeVisible();
      // The browser opens a recovery, uploads the favorite with its receipt, and finishes, with no login.
      await favoriteIsBack(page);
      expect(recoveryRequests).toEqual(expect.arrayContaining(["/v1/snapshot", "/v1/sync/recovery/inventory", "/v1/sync/recovery/upload", "/v1/sync/recovery/finish"]));
      expect(openings.length).toBeGreaterThan(0);
      for (const o of openings) {
        expect(o.body).toMatchObject({ mode: "recovery", limit: 1, cursor: expect.any(String) });
        expect(o.body.page).toBeUndefined();
        expect(await o.answer).toMatchObject({ prefix: true });
      }
      expect(views(server), "the recovery's opening builds no snapshot view").toBe(viewsBefore);
      await page.goto(server.base + "/settings");
      await expect(page.locator("nav.drawer")).toBeVisible();
      await expect(page.getByText(/^This browser keeps/)).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toHaveCount(0);
      // The browser's earlier identity, which its successor took over, is no device a person has.
      await expect.poll(() => devices(page)).toEqual([expect.stringMatching(/\(This browser\)$/)]);
      if (protocol >= 2) {
        // The Synchronization log tells the restore from the server's report: the backup's date, and what was recovered.
        const restored = page.locator(".sync-log > ul > li").filter({ hasText: "The server was restored from a backup" });
        await expect(restored).toContainText(/The server was restored from a backup of [^.]+\. .*1 change recovered\./);
      }
      expect(logins).toEqual([]);
    } finally {
      feed.close();
      await server.stop();
    }
  });
}

test("a browser that logged out after the backup logs in again after a restore, its earlier login stays refused, and its change comes back", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = await restoredShow();
  try {
    const backup = await favoriteAfterBackup(page, server, feed.url);
    // What the browser presented before logging out: the login the backup holds.
    const earlier = await page.context().cookies();
    // The page is inert while its reads fail, so Logout's request is made from the page as the app makes it.
    expect(await page.evaluate(async () => (await fetch("/v1/auth/web/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status)).toBeLessThan(300);
    await page.goto(server.base + "/");
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();

    await restoreFrom(server, backup);
    await page.unroute("**/v1/read/**");
    // The login from before the logout is in the restored database, and stays refused.
    await page.context().addCookies(earlier);
    await page.goto(server.base + "/favorites");
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
    expect(await page.evaluate(async () => (await fetch("/v1/session")).status)).toBe(401);
    await expect(page.locator("nav.drawer")).toHaveCount(0);

    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page.locator("nav.drawer")).toBeVisible();
    // Logged in, the browser recovers what it kept by itself.
    await favoriteIsBack(page);
  } finally {
    feed.close();
    await server.stop();
  }
});

test("a browser that changed its password after the backup stays signed in after a restore with the current password, and its change comes back", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = await restoredShow();
  const newPassword = "another horse battery";
  try {
    const backup = await favoriteAfterBackup(page, server, feed.url);
    // What the browser presented before the change: the login the backup holds.
    const earlier = await page.context().cookies();
    // The page is inert while its reads fail, so Change password's request is made from the page as the app makes it.
    const changed = await page.evaluate(
      async ({ current, next }) =>
        (await fetch("/v1/account/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ current, new: next }) })).status,
      { current: password, next: newPassword },
    );
    expect(changed).toBeLessThan(300);

    await restoreFrom(server, backup);
    await page.unroute("**/v1/read/**");
    // The session the change gave this browser is the current password's: the restore keeps it (PROTOCOL §17.15),
    // and the browser recovers what it kept, never asked to sign in.
    const logins = signIns(page);
    await page.goto(server.base + "/favorites");
    await expect(page.locator("nav.drawer")).toBeVisible();
    await favoriteIsBack(page);
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toHaveCount(0);
    expect(logins).toEqual([]);

    // What the change removed stays removed: the login from before it, and the backup's password.
    const other = await browser.newContext({ baseURL: server.base });
    try {
      await other.addCookies(earlier);
      expect((await other.request.get("/v1/session")).status()).toBe(401);
      await other.clearCookies();
      expect((await other.request.post("/v1/auth/web", { headers: { Origin: server.base }, data: { username: user, password } })).status()).toBe(401);
      expect((await other.request.post("/v1/auth/web", { headers: { Origin: server.base }, data: { username: user, password: newPassword } })).status()).toBe(200);
    } finally {
      await other.close();
    }
  } finally {
    feed.close();
    await server.stop();
  }
});

test("a change the restored server can no longer place, its history compacted once the owner ended the recovery, is sent again and merged, by a browser whose session expired before the restore", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = await restoredShow();
  try {
    test.skip((await protocolOf(server)) < 2, "the recovery floor and compaction are protocol 2's (PROTOCOL §17.4, §17.6)");
    const backup = await favoriteAfterBackup(page, server, feed.url);
    const account = await page.evaluate(async () => ((await (await fetch("/v1/session")).json()) as { account: { account_id: string } }).account.account_id);
    // The browser stays away until the account is compacted: its requests are held.
    const hold = (r: Route) => r.abort();
    await page.route("**/v1/**", hold);
    // The server is restored 40 days later by its clock, when this browser's 30-day session has expired (its daily
    // backups off for now). The restore opens the server's recovery, which holds the recovery floor where it is.
    await restoreFrom(server, backup, ["--dev-clock-offset", `${40 * 24 + 1}h`, "--backup-time", "off"]);
    // The restored server goes on: a phone signs in and subscribes to a podcast. Then the owner ends the recovery.
    const phone = await Phone.signIn(server, user, password, "iPhone");
    await phone.attach();
    expect((await phone.push([phone.change("podcast.subscribe", [], { feed_url: "http://127.0.0.1:9/after-the-restore.xml" })])).json.results?.[0]?.status).toBe("accepted");
    expect(await (await owner(server, user, password)).post("/v1/admin/recovery/end", { account_id: account })).toMatchObject({ ended: true });
    // Two days later the daily job takes the first daily backup, of the restored timeline: the recovery floor moves to
    // its head, past the browser's change, and the account is compacted (PROTOCOL §17.6, §17.4).
    await server.halt();
    await server.resume(["--dev-clock-offset", `${42 * 24 + 1}h`]);
    await compacted(await owner(server, user, password), account);

    const previews: Promise<{ results: { archive: string; before_floor: boolean }[] }>[] = [];
    const merges: { body: { stale?: unknown }; answer: Promise<{ results?: { receipt?: { outcome: string } }[] }> }[] = [];
    page.on("response", (r) => {
      const path = new URL(r.url()).pathname;
      const body = r.request().postDataJSON() as Record<string, unknown> | null;
      if (path === "/v1/sync/recovery/inventory" && body?.preview) previews.push(r.json());
      if (path === "/v1/push" && body?.stale) merges.push({ body, answer: r.json() });
    });
    await page.unroute("**/v1/**", hold);
    await page.unroute("**/v1/read/**");
    // The session expired before the restore: the browser asks to sign in, and the server refuses the session.
    await page.goto(server.base + "/favorites");
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
    expect(await page.evaluate(async () => (await fetch("/v1/session")).status)).toBe(401);
    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page.locator("nav.drawer")).toBeVisible();

    // The restored server lacks the change and can't place it before its floor: the browser sends it again with merge
    // consent, and it is applied at the head (PROTOCOL §17.14, "Merging after a restore").
    await expect.poll(async () => (await page.evaluate(async () => {
        const r = await fetch("/v1/read/favorites", { headers: { "NotTennaPod-Protocol": "2" } });
        return r.ok ? (await r.json()).items.map((e: { title: string }) => e.title) : [];
      })) as string[], { timeout: 30_000 })
      .toEqual(["Restored episode 1"]);
    expect(previews.length).toBeGreaterThan(0);
    expect((await previews[0]!).results).toEqual([expect.objectContaining({ archive: "unknown", before_floor: true })]);
    expect(merges.length).toBeGreaterThan(0);
    expect(merges[0]!.body.stale).toMatchObject({ decision: "merge" });
    expect((await merges[0]!.answer).results?.map((r) => r.receipt?.outcome)).toEqual(["applied"]);
    // The Synchronization log says so.
    await page.goto(server.base + "/settings");
    const restored = page.locator(".sync-log > ul > li").filter({ hasText: "The server was restored from a backup" });
    await expect(restored).toContainText(/The server was restored from a backup of [^.]+\. .*1 change sent again\./);
    await expect(page.getByText(/^This browser keeps/)).toHaveCount(0);
  } finally {
    feed.close();
    await server.stop();
  }
});

test("a browser another device removed after the backup stays out after a restore, and the one that removed it stays signed in", async ({ page, browser, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const other = await browser.newContext();
  try {
    await page.goto(server.base);
    await page.getByLabel("Setup code").fill(server.setupCode);
    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.locator("nav.drawer")).toBeVisible();
    await notNow(page);
    // A second browser signs in before the backup.
    const second = await other.newPage();
    await second.goto(server.base);
    await second.getByLabel("Username").fill(user);
    await second.getByLabel("Password").fill(password);
    await second.getByRole("button", { name: "Log in" }).click();
    await expect(second.locator("nav.drawer")).toBeVisible();
    await expect.poll(async () => (await second.evaluate(async () => (await (await fetch("/v1/session")).json()) as { install_id: string | null })).install_id).toBeTruthy();
    await page.goto(server.base + "/settings");
    await expect.poll(() => devices(page)).toHaveLength(2);
    const backup = await page.evaluate(async () => (await (await fetch("/v1/admin/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { file: string });
    const earlier = await other.cookies();

    // After the backup, the first browser removes the second in Settings.
    await page.reload();
    const list = page.locator("section.settings-group").filter({ has: page.getByRole("heading", { name: "Devices", exact: true }) });
    await list.locator(".device-list > li").filter({ hasNotText: "(This browser)" }).getByRole("button", { name: "Remove device" }).click();
    await page.getByRole("dialog", { name: "Remove device" }).getByRole("button", { name: "Confirm" }).click();
    await expect.poll(() => devices(page)).toEqual([expect.stringMatching(/\(This browser\)$/)]);
    await second.reload();
    await expect(second.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();

    await restoreFrom(server, backup.file);
    // The removed browser stays out: the session the backup holds is refused (PROTOCOL §17.15).
    await other.addCookies(earlier);
    await second.goto(server.base + "/home");
    await expect(second.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
    expect(await second.evaluate(async () => (await fetch("/v1/session")).status)).toBe(401);
    await expect(second.locator("nav.drawer")).toHaveCount(0);
    // The browser that removed it carries on without signing in.
    const logins = signIns(page);
    await page.goto(server.base + "/settings");
    await expect(page.locator("nav.drawer")).toBeVisible();
    await expect.poll(() => devices(page)).toEqual([expect.stringMatching(/\(This browser\)$/)]);
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toHaveCount(0);
    expect(logins).toEqual([]);
  } finally {
    await other.close();
    await server.stop();
  }
});

test("three phones and an open page recover together after a restore, and the page recovers without being reloaded", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = await restoredShow(4);
  try {
    test.skip((await protocolOf(server)) < 2, "the shared derivation is protocol 2's (PROTOCOL §17.14)");
    const phones: Phone[] = [];
    // After the backup each phone adds one more episode to favorites, and the browser the first.
    const backup = await favoriteAfterBackup(page, server, feed.url, { episodes: 4, afterBackup: async (podcast) => {
      const listed = await page.evaluate(async (id) => ((await (await fetch(`/v1/read/podcasts/${id}/episodes?limit=10`)).json()) as { items: { episode_id: string; title: string }[] }).items, podcast);
      for (const n of [2, 3, 4]) {
        const phone = await Phone.signIn(server, user, password, `Phone ${n}`);
        const id = listed.find((e) => e.title === `Restored episode ${n}`)!.episode_id;
        const { episode: e, head } = await page.evaluate(async (id) => (await fetch(`/v1/read/episodes/${encodeURIComponent(id)}`)).json(), id);
        phone.cursor = head.cursor;
        await phone.favorite({ episode_id: e.episode_id, podcast_id: e.podcast_id, generation_id: e.podcast.generation_id, occurrence: e.records.identity.value.occurrence });
        phones.push(phone);
      }
    } });

    await restoreFrom(server, backup);
    // The page stays open: it is never loaded again, and finds the restore by itself.
    let loads = 0;
    page.on("load", () => loads++);
    const logins = signIns(page);
    await page.unroute("**/v1/read/**");
    // The phones recover while the page does; everyone's favorite is back.
    const [recovered] = await Promise.all([
      Promise.all(phones.map((p) => p.recover())),
      favoriteIsBack(page, ["Restored episode 1", "Restored episode 2", "Restored episode 3", "Restored episode 4"]),
    ]);
    expect(recovered).toEqual(phones.map(() => ["joined"]));
    expect(loads).toBe(0);
    expect(logins).toEqual([]);
  } finally {
    feed.close();
    await server.stop();
  }
});

/** restoreFrom restores the server from a backup, as its owner would do it, and starts it with `args` (such as --dev-clock-offset). */
async function restoreFrom(server: RunningServer, backup: string, args: string[] = []): Promise<void> {
  await server.halt();
  const pass = join(server.dataDir, "..", "pass");
  writeFileSync(pass, "test-only backup passphrase", { mode: 0o600 });
  const keys = join(server.dataDir, "..", "keys.json");
  server.cli(["keys", "export", "--data-dir", server.dataDir, "--out", keys, "--passphrase-file", pass]);
  server.cli(["restore", "--data-dir", server.dataDir, "--from", join(server.dataDir, "backups", backup), "--keys", keys, "--passphrase-file", pass]);
  await server.resume(args);
}

test("a change no upload request can carry back stays in this browser, and Diagnostics lists it", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/rss+xml" });
    const items = [1, 2].map((i) => `<item><title>Kept episode ${i}</title><guid>kept-${i}</guid><enclosure url="https://media.example/${i}.mp3" type="audio/mpeg" length="1000"/></item>`).join("");
    res.end(`<rss version="2.0"><channel><title>Kept Show</title>${items}</channel></rss>`);
  });
  await new Promise<void>((r) => feed.listen(0, "127.0.0.1", r));
  const feedURL = `http://127.0.0.1:${(feed.address() as AddressInfo).port}/feed`;
  try {
    await page.goto(server.base);
    await page.getByLabel("Setup code").fill(server.setupCode);
    await page.getByLabel("Username").fill(user);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.locator("nav.drawer")).toBeVisible();
    await notNow(page);
    await page.goto(server.base + "/add");
    await page.getByLabel("Add podcast by RSS address").fill(feedURL);
    await page.getByRole("button", { name: "Episodes preview" }).click();
    await page.getByRole("button", { name: "Subscribe", exact: true }).click();
    await expect(page).toHaveURL(/\/subscriptions$/);
    let podcast = "";
    await expect
      .poll(async () => (podcast = (await page.evaluate(async () => (await fetch("/v1/read/subscriptions")).json())).items?.[0]?.podcast_id ?? ""), { timeout: 60_000 })
      .toBeTruthy();
    await expect
      .poll(async () => (await page.evaluate(async (id) => (await fetch(`/v1/read/podcasts/${id}/episodes?limit=10`)).json(), podcast)).items?.length ?? 0, { timeout: 70_000 })
      .toBe(2);
    await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
    const backup = await page.evaluate(async () => (await (await fetch("/v1/admin/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { file: string });

    // An add to the queue the server acknowledges after the backup, kept with its receipt: no view
    // shows it, since reads fail from its acknowledgement on (the add itself reads the queue first).
    const before = await acknowledged(page);
    let blockReads = false;
    await page.route("**/v1/read/**", (r) => (blockReads ? r.abort() : r.continue()));
    await page.route("**/v1/push", async (r) => {
      const response = await r.fetch();
      if ((r.request().postDataJSON() as { operations?: { fact?: { type: string } }[] }).operations?.some((o) => o.fact?.type === "queue.add")) blockReads = true;
      await r.fulfill({ response });
    });
    await page.locator(".episode").filter({ hasText: "Kept episode 1" }).getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Add to queue" }).click();
    await expect.poll(() => acknowledged(page), { timeout: 20_000 }).toBeGreaterThan(before);
    // Its receipt's sort values are made larger than any request can carry (a queue far longer than a test can build).
    await page.evaluate(async () => {
      const db: IDBDatabase = await new Promise((r) => {
        const q = indexedDB.open("nottennapod");
        q.onsuccess = () => r(q.result);
      });
      await new Promise<void>((resolve, reject) => {
        const t = db.transaction("journal", "readwrite");
        const store = t.objectStore("journal");
        const q = store.getAll();
        q.onsuccess = () => {
          for (const e of q.result) {
            if (e.fact.type === "queue.add" && e.receipt) {
              e.receipt.sort_values = [{ values: { title: "x".repeat(5 << 20) } }];
              store.put(e);
            }
          }
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
      db.close();
    });

    await restoreFrom(server, backup.file);
    await page.unroute("**/v1/read/**");
    await page.unroute("**/v1/push");
    const uploads: string[] = [];
    page.on("request", (r) => r.url().endsWith("/v1/sync/recovery/upload") && uploads.push(r.url()));
    const logins = signIns(page);
    await page.goto(server.base + "/settings");
    await expect(page.locator("nav.drawer")).toBeVisible();
    // The recovery finishes incomplete without sending it; the browser keeps it, and says which it is.
    await expect
      .poll(async () => (await page.evaluate(async () => (await (await fetch("/v1/diagnostics")).json()) as { recoveries?: { complete: boolean }[] })).recoveries?.[0]?.complete, { timeout: 30_000 })
      .toBe(false);
    expect(uploads).toEqual([]);
    await page.goto(server.base + "/settings");
    await expect(page.getByText(/^This browser keeps 1 changes the restored server could not take back/)).toBeVisible();
    const diagnostics = page.locator("section.settings-group").filter({ has: page.getByRole("heading", { name: "Diagnostics", exact: true }) });
    await expect(diagnostics.locator("li.recovery-problem")).toHaveText([/^queue\.add: too_large \(.+\)$/]);
    await expect(diagnostics.locator(".secondary")).toHaveCount(0);
    expect(logins).toEqual([]);
  } finally {
    feed.close();
    await server.stop();
  }
});
