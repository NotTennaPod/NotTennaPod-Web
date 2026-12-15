// The push a page sends as it goes away (pagehide) follows the journal: once
// Use the server's library has given the waiting changes their discard (in
// this tab or another tab of the profile), a page that goes away sends them
// with it, never without it, which the server would apply (PROTOCOL §17.9).
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDB } from "../src/journal/db.ts";
import { append, entries, newAuthor } from "../src/journal/journal.ts";
import { negotiate } from "../src/api/http.ts";
import { FakeChannel, cursor, lineage, registered, tabSync } from "./profile.ts";

(globalThis as Record<string, unknown>).BroadcastChannel = FakeChannel;

const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "Content-Type": "application/json" } });
/** The keepalive pushes the pages sent; until `up`, the server can't be reached otherwise, so the changes wait. */
const keepalive: Record<string, unknown>[] = [];
let up = false;
globalThis.fetch = (async (path: string, init?: { body?: string; keepalive?: boolean }) => {
  if (path === "/v1/info") return json({ protocol: { min: 1, max: 2 } });
  if (path === "/v1/push" && init?.keepalive) keepalive.push(JSON.parse(init.body!) as Record<string, unknown>);
  if (!up || path !== "/v1/push") throw new TypeError("The network connection was lost.");
  const ops = (JSON.parse(init!.body!) as { operations: { install_seq: number; fact: { op_id: string } }[] }).operations;
  return json({
    head: cursor(2),
    install_watermark: Math.max(0, ...ops.map((o) => o.install_seq)),
    results: ops.map((o) => ({ install_seq: o.install_seq, status: "accepted", receipt: { op_id: o.fact.op_id, content_hash: "h", outcome: "rejected", reason: "discarded", normalized_time: 0, epoch: 1, seq: 2, index: 0, key_id: "k", mac: "m" } })),
  });
}) as unknown as typeof fetch;

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (await check()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`never: ${what}`);
}

/** leave is the tab's page going away: the push it sends, or null. */
function leave(tab: { leaving(): void }): Record<string, unknown> | null {
  const before = keepalive.length;
  tab.leaving();
  return keepalive.length > before ? keepalive.at(-1)! : null;
}

test("once Use the server's library discards the waiting change, a page that goes away sends it with the discard, in this tab and in the profile's other tab", async () => {
  await negotiate();
  const account = crypto.randomUUID();
  const db = await openDB(indexedDB, "departure");
  await registered(db, account, { cursor: cursor(), lineage });
  const author = await newAuthor(db, account);
  await append(db, account, author.author_id, { type: "favorite.set", targets: [{ entity: "episode", id: "e1" }], payload: { on: true } });
  const here = await tabSync(db, account, author);
  const other = await tabSync(db, account, await newAuthor(db, account));
  await here.prepare();
  await other.prepare();
  assert.equal(leave(here)!.stale, undefined, "before the choice, as any push");

  await here.useServerLibrary();
  assert.deepEqual(leave(here)!.stale, { decision: "discard", through_install_seq: 1 }, "this tab");
  await until(() => (leave(other)?.stale as { decision?: string } | undefined)?.decision === "discard", "the other tab's departure carries the discard");
  assert.deepEqual(leave(other)!.stale, { decision: "discard", through_install_seq: 1 });

  // The server is back: the discard is pushed, and no push is left waiting.
  up = true;
  here.schedule(0);
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "the discard is pushed");
});

test("a stamp a view brings is presented by the push a page sends as it goes away", async () => {
  await negotiate();
  const account = crypto.randomUUID();
  const db = await openDB(indexedDB, "departure-stamp");
  await registered(db, account, { cursor: cursor(), lineage });
  const author = await newAuthor(db, account);
  await append(db, account, author.author_id, { type: "favorite.set", targets: [{ entity: "episode", id: "e1" }], payload: { on: true } });
  const tab = await tabSync(db, account, author);
  await tab.prepare();
  assert.equal(leave(tab)!.sync_stamp, undefined);
  const stamp = { account_id: account, log_id: lineage.log_id, head_seq: 1, time: 1, key_id: "k1", mac: "m" };
  tab.applied({ cursor: cursor(), ...lineage, seq: 1, stamp } as never, undefined, false);
  await until(() => JSON.stringify(leave(tab)?.sync_stamp) === JSON.stringify(stamp), "the departure push presents the fresh stamp");
  up = true;
  tab.schedule(0);
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "pushed");
  up = false;
});
