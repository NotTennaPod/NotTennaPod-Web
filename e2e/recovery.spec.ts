// Recovery after a server restore (PROTOCOL §6.11, §11.3, §12): a change the
// server acknowledged after its last backup, and this browser still holds with
// its receipt, is uploaded to the restored server with that receipt, and the
// change is back. The browser stays logged in and recovers by itself, unless
// it logged out or the password changed after the backup: then it logs in
// again, with the current password, and recovers. One change no request can
// carry stays here, listed in Diagnostics.
import { expect, test, type Page } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer, type RunningServer } from "./support/server.ts";
import { notNow } from "./support/offer.ts";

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

/** restoredShow serves a feed of three episodes. */
async function restoredShow(): Promise<{ url: string; close: () => void }> {
  const feed = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/rss+xml" });
    const items = [1, 2, 3].map((i) => `<item><title>Restored episode ${i}</title><guid>restored-${i}</guid></item>`).join("");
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
 * It answers the backup's file.
 */
async function favoriteAfterBackup(page: Page, server: RunningServer, feedURL: string): Promise<string> {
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
    .toBe(3);
  await page.goto(`${server.base}/podcast/${encodeURIComponent(podcast)}`);
  await expect(page.locator(".episode-title", { hasText: "Restored episode 1" })).toBeVisible();

  // The backup holds the subscription; what follows is after it.
  const backup = await page.evaluate(async () => (await (await fetch("/v1/admin/backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { file: string });
  expect(backup.file).toBeTruthy();

  const before = await acknowledged(page);
  await page.route("**/v1/read/**", (r) => r.abort());
  const row = page.locator(".episode").filter({ hasText: "Restored episode 1" });
  await row.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  await expect.poll(() => acknowledged(page), { timeout: 20_000 }).toBeGreaterThan(before);
  return backup.file;
}

/** favoriteIsBack waits for the recovery to upload the favorite with its receipt and finish. */
async function favoriteIsBack(page: Page): Promise<void> {
  await expect
    .poll(async () => (await page.evaluate(async () => {
        // A read racing the successor handoff can meet the superseded installation (409): not yet.
        const r = await fetch("/v1/read/favorites");
        return r.ok ? (await r.json()).items.map((e: { title: string }) => e.title) : [];
      })) as string[], {
      timeout: 30_000,
    })
    .toEqual(["Restored episode 1"]);
  // The finish follows the upload that made the favorite visible.
  await expect
    .poll(async () => (await page.evaluate(async () => (await (await fetch("/v1/diagnostics")).json()) as { recoveries?: { complete: boolean; counts: { joined: number } }[] })).recoveries?.[0])
    .toMatchObject({ complete: true, counts: { joined: 1 } });
}

test("a change acknowledged after the backup comes back after a restore, with its receipt, and the browser stays logged in", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
  const server = await startServer();
  const feed = await restoredShow();
  try {
    const backup = await favoriteAfterBackup(page, server, feed.url);

    // The server is restored from the backup, as its owner would do it. Nothing
    // was logged out since the backup, so the browser's login still works.
    await restoreFrom(server, backup);
    await page.unroute("**/v1/read/**");

    const logins = signIns(page);
    const recovery: string[] = [];
    page.on("request", (r) => /\/v1\/(sync\/recovery\/|snapshot)/.test(r.url()) && recovery.push(new URL(r.url()).pathname));
    // The recovery's opening: the browser's cursor of the restored lineage is answered as a prefix, with no snapshot view built.
    const openings: Promise<unknown>[] = [];
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === "/v1/snapshot") openings.push(r.json().catch(() => null));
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
    expect(recovery).toEqual(expect.arrayContaining(["/v1/snapshot", "/v1/sync/recovery/inventory", "/v1/sync/recovery/upload", "/v1/sync/recovery/finish"]));
    const opened = await Promise.all(openings);
    expect(opened.length).toBeGreaterThan(0);
    for (const o of opened) expect(o).toMatchObject({ prefix: true });
    await page.goto(server.base + "/settings");
    await expect(page.locator("nav.drawer")).toBeVisible();
    await expect(page.getByText(/^This browser keeps/)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toHaveCount(0);
    expect(logins).toEqual([]);
  } finally {
    feed.close();
    await server.stop();
  }
});

for (const removal of ["logged out", "changed its password"] as const) {
  test(`a browser that ${removal} after the backup logs in again after a restore, and its change comes back`, async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "the recovery logic is the same in every engine");
    const server = await startServer();
    const feed = await restoredShow();
    const newPassword = "another horse battery";
    try {
      const backup = await favoriteAfterBackup(page, server, feed.url);
      // What the browser presented before the removal: the login the backup holds.
      const earlier = await page.context().cookies();
      // The page is inert while its reads fail, so the browser's requests for
      // Logout and Change password are made from the page as the app makes them.
      const status = await page.evaluate(
        async ({ logOut, current, next }) =>
          (await fetch(logOut ? "/v1/auth/web/sign-out" : "/v1/account/password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: logOut ? "{}" : JSON.stringify({ current, new: next }),
          })).status,
        { logOut: removal === "logged out", current: password, next: newPassword },
      );
      expect(status).toBeLessThan(300);
      if (removal === "logged out") {
        await page.goto(server.base + "/");
        await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
      }

      await restoreFrom(server, backup);
      await page.unroute("**/v1/read/**");
      // The login from before the removal is in the restored database, and stays refused.
      if (removal === "logged out") await page.context().addCookies(earlier);
      await page.goto(server.base + "/favorites");
      await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
      expect(await page.evaluate(async () => (await fetch("/v1/session")).status)).toBe(401);
      await expect(page.locator("nav.drawer")).toHaveCount(0);

      // The password is the current one, not the backup's.
      if (removal === "changed its password") {
        const refused = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/auth/web");
        await page.getByLabel("Username").fill(user);
        await page.getByLabel("Password").fill(password);
        await page.getByRole("button", { name: "Log in" }).click();
        expect((await refused).status()).toBe(401);
        await expect(page.getByRole("heading", { name: "Log in to NotTennaPod" })).toBeVisible();
      }
      await page.getByLabel("Username").fill(user);
      await page.getByLabel("Password").fill(removal === "logged out" ? password : newPassword);
      await page.getByRole("button", { name: "Log in" }).click();
      await expect(page.locator("nav.drawer")).toBeVisible();
      // Logged in, the browser recovers what it kept by itself.
      await favoriteIsBack(page);
    } finally {
      feed.close();
      await server.stop();
    }
  });
}

/** restoreFrom restores the server from a backup, as its owner would do it. */
async function restoreFrom(server: RunningServer, backup: string): Promise<void> {
  await server.halt();
  const pass = join(server.dataDir, "..", "pass");
  writeFileSync(pass, "test-only backup passphrase", { mode: 0o600 });
  const keys = join(server.dataDir, "..", "keys.json");
  server.cli(["keys", "export", "--data-dir", server.dataDir, "--out", keys, "--passphrase-file", pass]);
  server.cli(["restore", "--data-dir", server.dataDir, "--from", join(server.dataDir, "backups", backup), "--keys", keys, "--passphrase-file", pass]);
  await server.resume();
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
