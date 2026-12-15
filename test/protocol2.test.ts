// Protocol 2 in the browser (PROTOCOL §17), against a fake server: the tab
// speaks protocol 2 only once the server offers it, and protocol 1 is
// unchanged; a view's stamp is kept in IndexedDB and presented by pushes; an
// absence and a late change are merged by themselves and logged, also after a
// reload; Use the server's library discards with consent and keeps its list;
// after a restore each change goes where the preview says, and what couldn't
// be recovered is told by the answers, with the status line's note; and the
// client rules of §17.20 (a busy answer, a timeout, a small first request).
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDB, type Receipt } from "../src/journal/db.ts";
import { acknowledge, append, entries, installation, newAuthor, refusal, updateInstallation } from "../src/journal/journal.ts";
import { decodeCursor, pushAll, type PushResponse } from "../src/journal/pusher.ts";
import { takeSuccessor, retainedEntries } from "../src/journal/successor.ts";
import { recover, recoveryProblems, type RecoveryTransport } from "../src/journal/recovery.ts";
import { markSeen, readLog, unseenLost } from "../src/journal/synclog.ts";
import { negotiate, protocolVersion } from "../src/api/http.ts";
import { reads } from "../src/api/views.ts";
import { cursor as cursorAt, lineage, registered, tabSync } from "./profile.ts";
import { ManualClock } from "./clock.ts";
import { formatAbbrev } from "../src/ui/format.ts";

(globalThis as Record<string, unknown>).BroadcastChannel = undefined;

const cursor = cursorAt(5);
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
const note = (text = "") => ({ type: "test.note", targets: [], payload: { text } });
const receipt = (op: string, extra: Partial<Receipt> = {}): Receipt => ({ op_id: op, content_hash: "h", outcome: "applied", normalized_time: 0, epoch: 1, seq: 6, index: 0, key_id: "k", mac: "m", ...extra });
const stampOf = (seq: number) => ({ account_id: "a", log_id: lineage.log_id, head_seq: seq, time: seq, key_id: "k1", mac: `m${seq}` });

type Call = { path: string; body: Record<string, any>; headers: Record<string, string> };
const calls: Call[] = [];
/** answer is the fake server: a test sets it; info offers `offered` as the protocol range's max. */
let answer: (c: Call) => Response | Promise<Response> = () => json({});
let offered = 2;
globalThis.fetch = (async (path: string, init?: { body?: string; headers?: Record<string, string>; signal?: AbortSignal }) => {
  const c: Call = { path, body: init?.body ? JSON.parse(init.body) : {}, headers: init?.headers ?? {} };
  if (path === "/v1/info") return json({ protocol: { min: 1, max: offered } });
  calls.push(c);
  // A request cancelled before its answer ends as the browser ends it.
  return Promise.race([answer(c), new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))))]);
}) as unknown as typeof fetch;

const pushes = () => calls.filter((c) => c.path === "/v1/push");

/** accepted answers a push: every operation accepted, or as `status` says for an operation. */
function accepted(c: Call, status: (seq: number) => Record<string, unknown> | null = () => null): Response {
  const ops = c.body.operations as { install_seq: number; fact: { op_id: string } }[];
  const results: Record<string, unknown>[] = [];
  for (const o of ops) {
    const s = status(o.install_seq);
    if (s) {
      results.push({ install_seq: o.install_seq, ...s });
      if (s.status === "late") break; // it stops processing (PROTOCOL §17.7)
      continue;
    }
    results.push({ install_seq: o.install_seq, status: "accepted", receipt: receipt(o.fact.op_id) });
  }
  return json({ head: cursor, install_watermark: Math.max(0, ...ops.map((o) => o.install_seq)), results });
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`never: ${what}`);
}

let n = 0;
async function profile(facts: number) {
  calls.length = 0;
  const account = crypto.randomUUID();
  const db = await openDB(indexedDB, `protocol2-${++n}`);
  await registered(db, account, { cursor, lineage });
  const author = await newAuthor(db, account);
  for (let i = 0; i < facts; i++) await append(db, account, author.author_id, note(String(i)));
  return { db, account, author };
}

const inst = (db: IDBDatabase, account: string) => installation(db, account);

/**
 * run moves a manual clock by ms a second at a time, letting the journal's
 * IndexedDB work (which runs on real time) finish between steps; it stops
 * early once `stop` holds.
 */
async function run(clock: ManualClock, ms: number, stop: () => boolean = () => false): Promise<void> {
  for (let left = ms; left > 0 && !stop(); left -= 1000) {
    await clock.advance(Math.min(1000, left), stop);
    await new Promise((r) => setTimeout(r, 1));
  }
}
const unsent = async (db: IDBDatabase, account: string) => (await entries(db, account)).filter((e) => !e.receipt);

test("protocol 2 only once the server offers it: protocol 1's pushes and requests are unchanged", async () => {
  offered = 1;
  assert.equal(await negotiate(), 1);
  const { db, account, author } = await profile(2);
  await updateInstallation(db, account, (r) => (r.sync_stamp = { head: { ...lineage, seq: 5 }, stamp: stampOf(5) }));
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "pushed");
  for (const p of pushes()) {
    assert.equal(p.headers["NotTennaPod-Protocol"], undefined, "no protocol header");
    assert.equal(p.body.sync_stamp, undefined, "no stamp");
    assert.equal(p.body.stale, undefined, "no consent");
  }
  offered = 2;
  assert.equal(await negotiate(), 2);
  assert.equal(protocolVersion(), 2);
});

test("a view's stamp at the head is kept in IndexedDB and presented by the next push; an older view's never replaces it", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  const tab = await tabSync(db, account, author);
  answer = (c) => {
    if (c.path === "/v1/read/summary") return json({ head: { cursor: cursorAt(9), ...lineage, seq: 9 }, sync_stamp: stampOf(9) });
    return c.path === "/v1/push" ? accepted(c) : json({});
  };
  const v = await reads.summary();
  assert.equal(calls.at(-1)!.headers["NotTennaPod-Protocol"], "2", "the read carries the protocol");
  tab.applied(v.head);
  await until(async () => (await inst(db, account)).sync_stamp?.head.seq === 9, "the stamp is stored with its head");
  // A late answer of an older head brings an older stamp: kept is the newer one.
  tab.applied({ cursor: cursorAt(7), ...lineage, seq: 7, stamp: stampOf(7) }, undefined, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await inst(db, account)).sync_stamp!.stamp, stampOf(9));
  await tab.act(note("x"));
  await until(() => pushes().length > 0, "a push");
  assert.deepEqual(pushes()[0]!.body.sync_stamp, stampOf(9), "presented unchanged");
  assert.equal(pushes()[0]!.headers["NotTennaPod-Protocol"], "2");
});

test("an outage answer is merged by itself: consumed slots retire, the rest push with merge consent through the tip, the log says so, and a fresh stamp ends it", async () => {
  await negotiate();
  const { db, account, author } = await profile(5);
  let refusedOnce = false;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if (!c.body.stale && !refusedOnce) {
      refusedOnce = true;
      // The server consumed slot 1 (its answer was lost): the watermark says so.
      return json({ error: "history_expired", message: "Away.", reason: "outage", days: 41, away_days: 3, unavailable_days: 38, install_watermark: 1 }, 410);
    }
    return accepted(c);
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "everything merged");
  const merged = pushes().slice(1);
  const last = (p: Call) => p.body.operations.at(-1).install_seq;
  assert.ok(merged.length > 0 && merged.every((p) => p.body.stale?.decision === "merge" && p.body.stale.through_install_seq === last(p)), "every push until a fresh stamp merges what it carries");
  assert.equal(merged[0]!.body.operations[0].install_seq, 2, "slot 1 was consumed: it is not sent again");
  const log = await readLog(db, account);
  assert.equal(log.length, 1);
  assert.equal(log[0]!.kind, "reconnect");
  assert.equal(log[0]!.text, "The server was unavailable for 38 of the 41 days since this browser last synchronized; its 4 changes were merged.");
  // A view brings a fresh stamp: the reconnection is over, and a new change pushes without consent.
  tab.applied({ cursor: cursorAt(12), ...lineage, seq: 12, stamp: stampOf(12) });
  await until(async () => !(await inst(db, account)).reconnecting, "the stamp ends the reconnection");
  const before = pushes().length;
  await tab.act(note("after"));
  await until(() => pushes().length > before, "the new change is pushed");
  assert.equal(pushes().at(-1)!.body.stale, undefined, "changes push normally after the fresh stamp");
  assert.deepEqual(pushes().at(-1)!.body.sync_stamp, stampOf(12));
});

test("an absence with nothing left to send is silent: no merge push, and the log says nothing was waiting", async () => {
  await negotiate();
  const { db, account, author } = await profile(2);
  answer = (c) => (c.path === "/v1/push" ? json({ error: "history_expired", message: "Away.", reason: "away", away_days: 45, unavailable_days: 0, install_watermark: 2 }, 410) : json({}));
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await readLog(db, account)).length === 1, "logged");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pushes().length, 1, "only the push that met the answer: nothing was left to merge");
  assert.equal((await entries(db, account)).length, 0, "both slots were consumed");
  assert.equal((await readLog(db, account))[0]!.text, "Reconnected after 45 days away; nothing was waiting to be sent.");
  assert.equal(tab.pending.get(), 0);
});

test("a late answer is pushed again at once with merge consent through it, logged once, and later changes push normally", async () => {
  await negotiate();
  const { db, account, author } = await profile(3);
  let lateSent = false;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    return accepted(c, (seq) => {
      if (seq !== 2 || (c.body.stale && c.body.stale.through_install_seq >= 2)) return null;
      lateSent = true;
      return { status: "late" };
    });
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => lateSent && (await unsent(db, account)).length === 0, "everything pushed");
  const withConsent = pushes().filter((p) => p.body.stale);
  assert.ok(withConsent.length > 0);
  assert.deepEqual(withConsent[0]!.body.stale, { decision: "merge", through_install_seq: 2 });
  assert.equal(withConsent[0]!.body.operations[0].install_seq, 2, "the late change itself goes again, in its slot");
  const log = await readLog(db, account);
  assert.deepEqual(log.map((l) => [l.kind, l.text]), [["late", "1 change older than 30 days was merged."]]);
  const before = pushes().length;
  await tab.act(note("later"));
  await until(() => pushes().length > before, "pushed");
  assert.equal(pushes().at(-1)!.body.stale, undefined);
});

test("a reload in the middle of a merge resumes it: the consent is in IndexedDB, and the reconnection is logged once", async () => {
  await negotiate();
  const { db, account, author } = await profile(3);
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if (!c.body.stale) return json({ error: "history_expired", message: "Away.", reason: "away", away_days: 40, unavailable_days: 0, install_watermark: 0 }, 410);
    return Promise.reject(new TypeError("Failed to fetch")); // the tab goes before its merge is answered
  };
  const first = await tabSync(db, account, author);
  first.schedule(0);
  await until(() => pushes().some((p) => p.body.stale), "the merge push is sent");
  await until(() => first.connection.get() === "unreachable", "and meets no answer");
  // The page is reloaded: another load of the profile, another author and Sync.
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  const reloaded = await tabSync(db, account, await newAuthor(db, account));
  const sent = pushes().length;
  reloaded.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "merged after the reload");
  assert.ok(pushes().slice(sent).every((p) => p.body.stale?.decision === "merge"), "the reloaded tab carries on merging");
  assert.equal((await readLog(db, account)).length, 1, "logged once");
});

test("Use the server's library discards the unsent changes with consent, lists them in the log, and later changes push normally", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  await append(db, account, author.author_id, { type: "podcast.subscribe", targets: [], payload: { url: "https://example.com/feed.xml" } });
  for (let i = 0; i < 7; i++) await append(db, account, author.author_id, { type: "favorite.set", targets: [{ entity: "episode", id: `e${i}` }], payload: { on: i !== 0 } });
  let pushing = false;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if (!pushing) return json({ error: "server_busy", message: "Busy.", retry_after: 30 }, 503); // nothing goes before the person decides
    const discard = c.body.stale?.decision === "discard" ? c.body.stale.through_install_seq : 0;
    return accepted(c, (seq) => (seq <= discard ? { status: "accepted", receipt: receipt(c.body.operations.find((o: { install_seq: number }) => o.install_seq === seq).fact.op_id, { outcome: "rejected", reason: "discarded" }) } : null));
  };
  const tab = await tabSync(db, account, author);
  pushing = true;
  const discarded = await tab.useServerLibrary();
  assert.deepEqual(discarded!.lines, ["Subscriptions: subscribed to https://example.com/feed.xml", "Favorites: 6 added, 1 removed"]);
  await until(async () => (await unsent(db, account)).length === 0, "the discard is pushed");
  assert.ok(pushes().every((p) => p.body.stale?.decision === "discard" && p.body.stale.through_install_seq === p.body.operations.at(-1).install_seq));
  const refused = (await entries(db, account)).filter((e) => e.receipt);
  assert.ok(refused.length === 8 && refused.every((e) => !refusal(e.receipt)), "a discarded change is not a refusal: nothing to tell its tab");
  const log = await readLog(db, account);
  assert.equal(log[0]!.kind, "discard");
  assert.equal(log[0]!.text, "8 changes made in this browser were discarded. After switching, 7 episodes and 1 subscription differ from what this browser showed.");
  assert.deepEqual(log[0]!.items, discarded!.lines);
  const before = pushes().length;
  await tab.act(note("after"));
  await until(() => pushes().length > before, "pushed");
  assert.equal(pushes().at(-1)!.body.stale, undefined, "a change after the confirmation pushes normally");
  assert.equal(await tab.useServerLibrary(), null, "with nothing waiting, nothing to discard");
});

/** restoredProfile is a profile whose six acknowledged changes the successor after a restore kept aside, with one change unsent. */
async function restoredProfile() {
  const { db, account, author } = await profile(0);
  const kept: { install_seq: number; receipt: Receipt }[] = [];
  const ops: string[] = [];
  for (let i = 0; i < 6; i++) {
    const e = await append(db, account, author.author_id, { type: "episode.mark_played", targets: [{ entity: "episode", id: `e${i}` }], payload: {} });
    ops.push(e.op_id);
    kept.push({ install_seq: e.install_seq, receipt: receipt(e.op_id, { seq: 10 + i }) });
  }
  await acknowledge(db, account, kept, { log_id: "old", epoch: 1 });
  const later = await append(db, account, author.author_id, note("unsent, after the backup"));
  await takeSuccessor(db, account, async () => {}, { from: (await inst(db, account)).install_id, freshNonce: false, device: { name: "B", app_version: "1", capabilities: [] }, recovery: true });
  await registered(db, account, { cursor, lineage: { ...lineage, epoch: 2 } });
  return { db, account, author, ops, later: later.op_id };
}

test("after a restore each change goes where the preview says, and what couldn't be recovered comes from the answers, logged with the status line's note", async () => {
  await negotiate();
  const { db, account, ops, later } = await restoredProfile();
  const [admitted, rejected, beforeFloor, joinable, conflict, uploadRefused] = ops as [string, string, string, string, string, string];
  const preview: Record<string, Record<string, unknown>> = {
    [admitted]: { archive: "admitted", before_floor: false },
    [rejected]: { archive: "rejected", before_floor: true },
    [beforeFloor]: { archive: "unknown", before_floor: true },
    [joinable]: { archive: "unknown", before_floor: false },
    [conflict]: { archive: "conflict", before_floor: false },
    [uploadRefused]: { archive: "unknown", before_floor: false },
  };
  const backupTime = Date.UTC(2026, 10, 27, 3);
  const sent: { path: string; body: Record<string, any> }[] = [];
  const api: RecoveryTransport = {
    snapshot: async (body) => void sent.push({ path: "snapshot", body }),
    inventory: async (body) => {
      sent.push({ path: body.preview ? "preview" : "inventory", body });
      return { results: (body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "need", ...(body.preview ? preview[e.op_id] : {}) })) };
    },
    upload: async (body) => {
      sent.push({ path: "upload", body });
      return { results: (body.entries as { fact: { op_id: string } }[]).map((e) => ({ kind: "fact", id: e.fact.op_id, status: e.fact.op_id === uploadRefused ? "before_floor" : "joined" })) };
    },
    finish: async (body) => {
      sent.push({ path: "finish", body });
      return { report: { backup_time: backupTime, proved: { time: Date.UTC(2026, 10, 27, 9, 12) } } };
    },
  };
  const out = await recover(db, account, api);
  assert.deepEqual(sent.map((s) => s.path), ["snapshot", "preview", "inventory", "upload", "finish"]);
  // The recovery opens with the browser's cursor and one item, and no snapshot page is ever asked for (PROTOCOL §17.11).
  assert.equal(sent[0]!.body.cursor, cursor);
  assert.equal(sent[0]!.body.limit, 1);
  assert.deepEqual(sent[1]!.body.entries.map((e: { op_id: string }) => e.op_id), ops, "every kept change is classified first, in receipt order");
  assert.deepEqual(sent[2]!.body.entries.map((e: { op_id: string }) => e.op_id), [joinable, uploadRefused], "only what can join its place is inventoried");
  assert.equal(out!.done, true);
  // What can't join its place goes back to the journal as the same facts, before the unsent change, with merge consent.
  const journal = await entries(db, account);
  assert.deepEqual(journal.map((e) => e.op_id), [rejected, beforeFloor, uploadRefused, later]);
  assert.deepEqual(journal.map((e) => e.install_seq), [1, 2, 3, 4]);
  assert.deepEqual(journal.map((e) => e.stale), ["merge", "merge", "merge", undefined], "the put-back changes carry merge consent, the unsent one none");
  assert.equal((await inst(db, account)).next_install_seq, 5);
  assert.deepEqual((await recoveryProblems(db, account)).map((p) => p.op_id), [conflict], "the conflict is kept as evidence");
  const restoreLine = (await readLog(db, account))[0]!;
  assert.equal(restoreLine.kind, "restore");
  // It names the backup's date from the report (PROTOCOL §17.14, "The report").
  assert.ok(restoreLine.text.startsWith(`The server was restored from a backup of ${formatAbbrev(backupTime)}. `), restoreLine.text);
  assert.match(restoreLine.text, /^The server was restored from a backup of .+\. Everything up to .+ was recovered\. 1 change recovered\. 3 changes sent again\. Some changes could not be recovered:$/);
  assert.equal(restoreLine.lost, 1);
  assert.equal(await unseenLost(db, account), 1, "the note counts the conflict");

  // The journal pushes them: the server already refused one (its push answer says so), the others are taken.
  const push = async (body: Record<string, any>): Promise<PushResponse> => ({
    head: cursor,
    install_watermark: 0,
    results: (body.operations as { install_seq: number; fact: { op_id: string } }[]).map((o) => ({
      install_seq: o.install_seq,
      status: o.fact.op_id === rejected ? "duplicate" : "accepted",
      receipt: receipt(o.fact.op_id, o.fact.op_id === rejected ? { outcome: "rejected", reason: "impossible_author_history", epoch: 2 } : { epoch: 2 }),
    })),
  });
  const bodies: Record<string, any>[] = [];
  await pushAll(db, account, async (b) => (bodies.push(b), push(b)));
  assert.deepEqual(bodies[0]!.stale, { decision: "merge", through_install_seq: 3 });
  assert.deepEqual((await recoveryProblems(db, account)).map((p) => p.op_id).sort(), [conflict, rejected].sort(), "the refused one is kept as evidence too");
  const lostLine = (await readLog(db, account))[0]!;
  assert.equal(lostLine.kind, "lost");
  assert.equal(lostLine.text, "1 earlier action couldn't be recovered, because the server had already refused it:");
  assert.match(lostLine.items![0]!, /^Mark as played \(/);
  assert.equal(await unseenLost(db, account), 2);
  assert.equal((await entries(db, account)).some((e) => e.op_id === rejected), false, "it left the journal");
  // Seeing the log takes the note away; the evidence stays.
  await markSeen(db, account);
  assert.equal(await unseenLost(db, account), 0);
  assert.equal((await retainedEntries(db, account)).length, 2);
});

test("a busy answer that came only after the server's wait halves the next push", async () => {
  await negotiate();
  const { db, account, author } = await profile(16);
  const clock = new ManualClock();
  let slow = true;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if ((c.body.operations as unknown[]).length >= 8 && slow) {
      slow = false;
      return new Promise<Response>((resolve) => clock.setTimeout(() => resolve(json({ error: "server_busy", message: "Busy.", retry_after: 10 }, 503)), 20_000));
    }
    return accepted(c);
  };
  const tab = await tabSync(db, account, author, { clock });
  tab.schedule(0);
  await run(clock, 120_000);
  const ops = pushes().map((p) => p.body.operations.length);
  const busy = ops.indexOf(8);
  assert.ok(busy >= 0 && ops[busy + 1] === 4, `the push after a slow busy answer carries half (${ops.join(", ")})`);
  assert.equal((await unsent(db, account)).length, 0);
});

test("a push of one fact left unanswered is asked again after the same short wait each time, never in a loop", async () => {
  await negotiate();
  const { db, account, author } = await profile(1);
  const clock = new ManualClock();
  answer = (c) => (c.path === "/v1/push" ? new Promise<Response>(() => {}) : json({}));
  const tab = await tabSync(db, account, author, { clock, pushDeadline: () => 60_000 });
  tab.schedule(0);
  const times: number[] = [];
  for (let i = 0; i < 4; i++) {
    const k = pushes().length;
    await run(clock, 200_000, () => pushes().length > k);
    times.push(clock.now());
  }
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  assert.ok(gaps.every((g) => g === gaps[0]), `the waits do not grow (${gaps.join(", ")})`);
  assert.ok(gaps[0]! > 60_000, "each repeat waits after its deadline");
  assert.equal(tab.late.get(), true, "the tab says the server did not answer in time");
  // The server answers again: the change goes, and nothing is left to retry.
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  const k = pushes().length;
  await run(clock, 200_000, () => pushes().length > k + 1);
  await until(async () => (await unsent(db, account)).length === 0, "the change goes");
});

test("no large body before the server has checked this run: a push of nothing checks first, and nothing large goes into its refusal", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  await append(db, account, author.author_id, note("é".repeat(50_000))); // about 100 KB
  const restoredHead = { ...lineage, epoch: 2, seq: 5 };
  let refused = false;
  answer = (c) => {
    if (c.path === "/v1/installations/successor") return json({ install_id: c.body.install_id });
    if (c.path === "/v1/read/summary") return json({ head: { cursor: cursorAt(5, restoredHead), ...restoredHead } });
    if (c.path !== "/v1/push") return json({});
    if (c.body.operations.length === 0) {
      if (refused) return json({ head: cursorAt(5, restoredHead), install_watermark: 0, results: [] });
      refused = true; // the server was restored: the first check is refused
      return json({ error: "lineage_mismatch", message: "Restored." }, 409);
    }
    return accepted(c);
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "the change goes once the server has checked the successor");
  const sizes = pushes().map((p) => p.body.operations.length);
  assert.deepEqual(sizes, [0, 0, 1], "a check, refused; the successor's check, answered; then the large change");
  assert.equal(calls.filter((c) => c.path === "/v1/installations/successor").length, 1);
});

test("the first push of a page load is small: a large first change waits for an empty push's answer", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  await append(db, account, author.author_id, note("é".repeat(50_000)));
  await append(db, account, author.author_id, note("small"));
  answer = (c) => (c.path === "/v1/push" ? (c.body.operations.length ? accepted(c) : json({ head: cursor, install_watermark: 0, results: [] })) : json({}));
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "pushed");
  assert.deepEqual(pushes().map((p) => p.body.operations.length), [0, 1, 1], "a push of nothing, then the large change alone, then the next");
});

/** acceptAll answers a push as the server does under its consent: a `discard` one archives each covered change refused as discarded. */
function underConsent(bodies: Record<string, any>[]) {
  return async (body: Record<string, any>): Promise<PushResponse> => {
    bodies.push(body);
    const through = body.stale?.decision === "discard" ? body.stale.through_install_seq : 0;
    return {
      head: cursor,
      install_watermark: 0,
      results: (body.operations as { install_seq: number; fact: { op_id: string } }[]).map((o) => ({
        install_seq: o.install_seq,
        status: "accepted",
        receipt: receipt(o.fact.op_id, o.install_seq <= through ? { outcome: "rejected", reason: "discarded" } : {}),
      })),
    };
  };
}

test("Use the server's library, then a successor: the discarded changes go with their consent, and the changes made after it are never discarded", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  // Fifty changes the server acknowledged, then two waiting: the slots the successor renumbers.
  const acked: { install_seq: number; receipt: Receipt }[] = [];
  for (let i = 0; i < 50; i++) {
    const e = await append(db, account, author.author_id, note(`sent ${i}`));
    acked.push({ install_seq: e.install_seq, receipt: receipt(e.op_id) });
  }
  await acknowledge(db, account, acked, lineage);
  await append(db, account, author.author_id, note("discard me 1"));
  await append(db, account, author.author_id, note("discard me 2"));
  const { discardUnsent } = await import("../src/journal/reconnect.ts");
  await discardUnsent(db, account); // Use the server's library, confirmed before anything was pushed
  // The server was restored: the browser continues under a successor, which renumbers what is unsent.
  await takeSuccessor(db, account, async () => {}, { from: (await inst(db, account)).install_id, freshNonce: false, device: { name: "B", app_version: "1", capabilities: [] } });
  await registered(db, account, { cursor, lineage: { ...lineage, epoch: 2 } }); // the restored lineage, as the next view gives it
  await append(db, account, author.author_id, note("made after"));
  const bodies: Record<string, any>[] = [];
  await pushAll(db, account, underConsent(bodies));
  const outcome = new Map((await entries(db, account)).map((e) => [e.fact.payload.text as string, e.receipt?.reason ?? e.receipt?.outcome]));
  assert.deepEqual(Object.fromEntries(outcome), { "discard me 1": "discarded", "discard me 2": "discarded", "made after": "applied" });
});

test("a change a restore's merge puts back while Use the server's library is under way is merged, and the discarded ones stay discarded", async () => {
  await negotiate();
  const { db, account, ops, later } = await restoredProfile();
  const { discardUnsent } = await import("../src/journal/reconnect.ts");
  await discardUnsent(db, account); // the change made after the backup is discarded
  const api: RecoveryTransport = {
    snapshot: async () => ({}),
    inventory: async (body) => ({ results: (body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "have", ...(body.preview ? { archive: e.op_id === ops[0] ? "unknown" : "admitted", before_floor: true } : {}) })) }),
    upload: async () => ({ results: [] }),
    finish: async () => ({ report: {} }),
  };
  await recover(db, account, api);
  const bodies: Record<string, any>[] = [];
  await pushAll(db, account, underConsent(bodies));
  const byOp = new Map((await entries(db, account)).map((e) => [e.op_id, e.receipt]));
  assert.equal(byOp.get(ops[0]!)?.outcome, "applied", "the put-back change is merged");
  assert.equal(byOp.get(later)?.reason, "discarded", "the change the person discarded is discarded");
  assert.ok(bodies.some((b) => b.stale?.decision === "merge") && bodies.some((b) => b.stale?.decision === "discard"));
});

test("a quiet account's fresh stamp at the same head replaces the old one and ends the reconnection; a reconnection re-reads the views", async () => {
  await negotiate();
  const { db, account, author } = await profile(1);
  const tab = await tabSync(db, account, author);
  tab.applied({ cursor: cursorAt(9), ...lineage, seq: 9, stamp: { ...stampOf(9), time: 1, mac: "day0" } }, undefined, false);
  await until(async () => (await inst(db, account)).sync_stamp?.stamp.mac === "day0", "the first stamp");
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if (!c.body.stale) return json({ error: "history_expired", message: "Away.", reason: "away", away_days: 45, unavailable_days: 0, install_watermark: 0 }, 410);
    return accepted(c);
  };
  const before = tab.revalidate.get();
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "merged");
  assert.ok(tab.revalidate.get() > before, "the displayed views read again");
  // The account is quiet: the view comes back at the same head, with a fresh stamp.
  tab.applied({ cursor: cursorAt(9), ...lineage, seq: 9, stamp: { ...stampOf(9), time: 45, mac: "day45" } }, undefined, false);
  await until(async () => (await inst(db, account)).sync_stamp?.stamp.mac === "day45", "the fresh stamp is kept");
  await until(async () => !(await inst(db, account)).reconnecting, "the reconnection ends");
  // An older stamp of the same head never replaces it.
  tab.applied({ cursor: cursorAt(9), ...lineage, seq: 9, stamp: { ...stampOf(9), time: 2, mac: "late" } }, undefined, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await inst(db, account)).sync_stamp?.stamp.mac, "day45");
});

test("a resumed recovery needing a large body never sends a push: it checks with its own small request and reaches the upload", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  const big = await append(db, account, author.author_id, note("é".repeat(40_000))); // about 80 KB
  await acknowledge(db, account, [{ install_seq: big.install_seq, receipt: receipt(big.op_id) }], { log_id: "old", epoch: 1 });
  await takeSuccessor(db, account, async () => {}, { from: (await inst(db, account)).install_id, freshNonce: false, device: { name: "B", app_version: "1", capabilities: [] }, recovery: true });
  await registered(db, account, { cursor, lineage: { ...lineage, epoch: 2 } });
  await updateInstallation(db, account, (r) => (r.recovery!.opened = true)); // opened before the reload
  answer = (c) => {
    switch (c.path) {
      case "/v1/push":
        return json({ error: "history_expired", message: "Away.", reason: "floor", install_watermark: 0 }, 410);
      case "/v1/snapshot":
        return json({ prefix: true, cursor, head: cursor, install_watermark: 0 });
      case "/v1/sync/recovery/inventory":
        return json({ results: c.body.entries.map((e: { op_id: string }) => ({ kind: "fact", id: e.op_id, status: "need", archive: "unknown", before_floor: false })) });
      case "/v1/sync/recovery/upload":
        return json({ results: c.body.entries.map((e: { fact: { op_id: string } }) => ({ kind: "fact", id: e.fact.op_id, status: "joined" })) });
      default:
        return json({});
    }
  };
  const tab = await tabSync(db, account, await newAuthor(db, account));
  tab.schedule(0);
  await until(() => calls.some((c) => c.path === "/v1/sync/recovery/upload"), "the upload is reached");
  const upload = calls.findIndex((c) => c.path === "/v1/sync/recovery/upload");
  assert.equal(calls.slice(0, upload).some((c) => c.path === "/v1/push"), false, "no push before the recovery's upload");
  assert.equal(calls.find((c) => c.path === "/v1/sync/recovery/upload")!.body.final, true, "the last upload says so");
  await until(async () => (await inst(db, account)).recovery?.finished === true, "the recovery finishes");
});

test("the check before a large push is the push's own envelope: it presents the stamp and the consent", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  await append(db, account, author.author_id, note("é".repeat(50_000)));
  await updateInstallation(db, account, (r) => (r.sync_stamp = { head: { ...lineage, seq: 5 }, stamp: stampOf(5) }));
  const tab = await tabSync(db, account, author);
  answer = (c) => (c.path === "/v1/push" ? (c.body.operations.length ? accepted(c) : json({ head: cursor, install_watermark: 0, results: [] })) : json({}));
  await tab.useServerLibrary();
  await until(async () => (await unsent(db, account)).length === 0, "pushed");
  const [check, push] = pushes();
  assert.equal(check!.body.operations.length, 0);
  assert.deepEqual(check!.body.sync_stamp, stampOf(5));
  assert.deepEqual(check!.body.stale, push!.body.stale, "the same consent as the push it checks for");
  assert.equal(push!.body.stale.decision, "discard");
});

test("a late change the server admits as not applied is not counted as one it had already refused", async () => {
  await negotiate();
  const { db, account, ops } = await restoredProfile();
  const api: RecoveryTransport = {
    snapshot: async () => ({}),
    inventory: async (body) => ({ results: (body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "have", ...(body.preview ? { archive: e.op_id === ops[0] ? "unknown" : "admitted", before_floor: true } : {}) })) }),
    upload: async () => ({ results: [] }),
    finish: async () => ({ report: {} }),
  };
  await recover(db, account, api);
  await pushAll(db, account, async (body) => ({
    head: cursor,
    install_watermark: 0,
    results: (body.operations as { install_seq: number; fact: { op_id: string } }[]).map((o) => ({
      install_seq: o.install_seq,
      status: "accepted",
      receipt: receipt(o.fact.op_id, o.fact.op_id === ops[0] ? { outcome: "not_applied", reason: "generation_closed" } : {}),
    })),
  }));
  assert.deepEqual(await recoveryProblems(db, account), []);
  assert.equal(await unseenLost(db, account), 0);
  assert.equal((await readLog(db, account)).some((l) => l.kind === "lost"), false);
});

test("an oversized list action Use the server's library discards is re-split with its consent: every part is discarded", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  const refs = Array.from({ length: 1500 }, () => ({ episode_id: crypto.randomUUID(), podcast_id: crypto.randomUUID(), generation_id: crypto.randomUUID(), occurrence: { guid: crypto.randomUUID() } }));
  await append(db, account, author.author_id, { type: "inbox.dismiss_all", targets: refs.map((r) => ({ entity: "episode", id: r.episode_id, generation: r.generation_id })), payload: { episodes: refs } });
  const { discardUnsent } = await import("../src/journal/reconnect.ts");
  await discardUnsent(db, account);
  // A server whose framed bound the whole action is over: it is re-split before it goes.
  const { defaultBounds } = await import("../src/journal/pusher.ts");
  const bodies: Record<string, any>[] = [];
  await pushAll(db, account, underConsent(bodies), { ...defaultBounds, max_framed_fact_bytes: 300_000 });
  const sent = await entries(db, account);
  assert.ok(sent.length >= 2, `re-split into ${sent.length}`);
  assert.ok(sent.every((e) => e.receipt?.reason === "discarded"), `every part discarded (${sent.map((e) => e.receipt?.reason ?? e.receipt?.outcome).join(", ")})`);
});

test("a late answer racing Use the server's library leaves the discard alone", async () => {
  await negotiate();
  const { db, account } = await profile(1);
  const { discardUnsent } = await import("../src/journal/reconnect.ts");
  const { pushOnce } = await import("../src/journal/pusher.ts");
  // A push sent before the person chose to discard is answered late after it.
  await pushOnce(db, account, async (body) => {
    await discardUnsent(db, account);
    return { head: cursor, install_watermark: 0, results: [{ install_seq: (body.operations as { install_seq: number }[])[0]!.install_seq, status: "late" }] };
  });
  assert.equal((await entries(db, account))[0]!.stale, "discard");
  assert.equal((await readLog(db, account)).some((l) => l.kind === "late"), false, "no late merge is logged");
});

test("a change the inventory says can no longer join its place is sent again, even when nothing is left to upload", async () => {
  await negotiate();
  const { db, account, ops } = await restoredProfile();
  const api: RecoveryTransport = {
    snapshot: async () => ({}),
    inventory: async (body) => ({
      results: (body.entries as { op_id: string }[]).map((e) =>
        body.preview
          ? { kind: "fact", id: e.op_id, status: "", archive: e.op_id === ops[0] ? "unknown" : "admitted", before_floor: false }
          : { kind: "fact", id: e.op_id, status: "before_floor" },
      ),
    }),
    upload: async () => ({ results: [] }),
    finish: async () => ({ report: {} }),
  };
  const out = await recover(db, account, api);
  assert.equal(out!.done, true);
  assert.equal((await entries(db, account))[0]!.op_id, ops[0], "put back in the journal, first");
  assert.equal((await entries(db, account))[0]!.stale, "merge");
});

test("a view of another library (Replace library) never sends this library's unsent changes there: they are set aside, logged, and sent again when their library comes back", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  const subscribe = await append(db, account, author.author_id, { type: "podcast.subscribe", targets: [], payload: { url: "https://example.com/earlier.xml" } });
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  const tab = await tabSync(db, account, author);
  const sentTo = (log: string) => pushes().filter((p) => p.body.operations.some((o: { fact?: { op_id: string } }) => o.fact?.op_id === subscribe.op_id) && decodeCursor(p.body.cursor).log_id === log);

  // The account's library was replaced: a view shows the new library.
  const replaced = { log_id: "7b2f0e2c-2222-4333-8444-955566667777", epoch: 1 };
  await tab.shown({ cursor: cursorAt(3, replaced), ...replaced, seq: 3 });
  await until(async () => !(await inst(db, account)).successor, "the browser continues on the new library");
  tab.schedule(0);
  await until(async () => (await unsent(db, account)).length === 0, "nothing of the earlier library is left to send here");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sentTo(replaced.log_id), [], "never sent to another library");
  assert.equal((await inst(db, account)).recovery, undefined, "no recovery: nothing acknowledged moves between libraries");
  assert.equal((await readLog(db, account))[0]!.text, "1 change made in this browser was set aside: it belongs to the library this account had before, and is sent if that library comes back.");
  const later = await tab.act(note("made on the new library"));
  await until(() => pushes().some((p) => p.body.operations.some((o: { fact?: { op_id: string } }) => o.fact?.op_id === later.op_id)), "a change made now goes to the new library");

  // Replace library is undone: the earlier library comes back (a restore, so a new epoch), and the change set aside goes to it.
  const back = { ...lineage, epoch: 2 };
  await tab.shown({ cursor: cursorAt(9, back), ...back, seq: 9 });
  await until(() => sentTo(lineage.log_id).length > 0, "sent again to its library");
  assert.deepEqual(sentTo(replaced.log_id), []);
});

/** library answers a tab's requests as a server whose library takes everything: pushes accepted, a recovery's entries needed and joined. */
function library(c: Call): Response {
  if (c.path === "/v1/push") return accepted(c);
  if (c.path === "/v1/sync/recovery/inventory") {
    return json({ results: (c.body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "need", ...(c.body.preview ? { archive: "unknown", before_floor: false } : {}) })) });
  }
  if (c.path === "/v1/sync/recovery/upload") return json({ results: (c.body.entries as { fact: { op_id: string } }[]).map((e) => ({ kind: "fact", id: e.fact.op_id, status: "joined" })) });
  if (c.path === "/v1/sync/recovery/finish") return json({ report: {} });
  return json({});
}
const replaced = { log_id: "7b2f0e2c-2222-4333-8444-955566667777", epoch: 1 };
const headAt = (l: { log_id: string; epoch: number }, seq: number) => ({ cursor: cursorAt(seq, l), ...l, seq });
const logOf = (c: Call) => (typeof c.body.cursor === "string" ? decodeCursor(c.body.cursor).log_id : null);

test("a library that comes back is a restore of it: what it had acknowledged is recovered to it, and the recovery of a library left is never sent to another", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  // On the first library: a change it acknowledged after its last backup, and a recovery of an earlier restore still open.
  const e1 = await append(db, account, author.author_id, note("acknowledged after the backup"));
  await acknowledge(db, account, [{ install_seq: e1.install_seq, receipt: receipt(e1.op_id, { seq: 6 }) }], lineage);
  await updateInstallation(db, account, (r) => (r.recovery = { recovery_id: crypto.randomUUID(), opened: true, finished: false }));
  const earlier = (await inst(db, account)).recovery!.recovery_id;
  answer = library;
  const tab = await tabSync(db, account, author);

  // Replace library: the earlier library's recovery ends with it.
  await tab.shown(headAt(replaced, 3));
  await until(async () => !(await inst(db, account)).successor, "on the new library");
  tab.schedule(0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await inst(db, account)).recovery, undefined);
  assert.deepEqual(calls.filter((c) => c.body.recovery_id === earlier).map((c) => c.path), [], "no request carries the left library's recovery");

  // A backup of the first library taken before the Replace is restored: it comes back, and the change is recovered to it.
  await tab.shown(headAt({ ...lineage, epoch: 2 }, 5));
  await until(async () => (await inst(db, account)).recovery?.finished === true, "the recovery finishes");
  const uploads = calls.filter((c) => c.path === "/v1/sync/recovery/upload");
  assert.deepEqual(uploads.flatMap((c) => c.body.entries.map((e: { fact: { op_id: string } }) => e.fact.op_id)), [e1.op_id]);
  assert.deepEqual(calls.filter((c) => c.body.recovery_id === earlier).map((c) => c.path), []);
});

test("a late lineage_unknown answer to a push of the library left never pauses the installation that replaced it", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  await append(db, account, author.author_id, note("pushed as the library is replaced"));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  answer = async (c) => {
    if (c.path === "/v1/push" && logOf(c) === lineage.log_id) {
      await held;
      return json({ error: "lineage_unknown", message: "Another library." }, 409);
    }
    return library(c);
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(() => pushes().length > 0, "the push is on its way");
  await tab.shown(headAt(replaced, 3));
  await until(async () => !(await inst(db, account)).successor, "on the new library");
  release();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await inst(db, account)).paused, null, "the answer was for the installation left");
  const later = await tab.act(note("made on the new library"));
  await until(() => pushes().some((p) => logOf(p) === replaced.log_id && p.body.operations.some((o: { fact?: { op_id: string } }) => o.fact?.op_id === later.op_id)), "it syncs");
});

test("changes set aside come back first, in order, and a change made before the successor is registered follows them", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  answer = (c) => (c.path === "/v1/push" ? json({ error: "server_busy", message: "Busy.", retry_after: 600 }, 503) : library(c));
  const first = await append(db, account, author.author_id, note("unsent on the first library"));
  const second = await append(db, account, author.author_id, note("unsent after it"));
  const tab = await tabSync(db, account, author);
  await tab.shown(headAt(replaced, 3));
  await until(async () => !(await inst(db, account)).successor, "on the new library");

  // Replace library is undone while the successor's registration waits.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  answer = async (c) => {
    if (c.path === "/v1/installations/successor") await held;
    return library(c);
  };
  const back = { ...lineage, epoch: 2 };
  const showing = tab.shown(headAt(back, 9));
  await until(async () => !!(await inst(db, account)).successor && (await entries(db, account)).length === 2, "the changes set aside are back");
  const made = await tab.act(note("made while the successor waits"));
  release();
  await showing;
  await until(async () => (await unsent(db, account)).length === 0, "both sent");
  const sent = pushes().filter((p) => logOf(p) === lineage.log_id && decodeCursor(p.body.cursor).epoch === 2).flatMap((p) => p.body.operations.map((o: { install_seq: number; fact: { op_id: string } }) => [o.install_seq, o.fact.op_id]));
  assert.deepEqual(sent, [[1, first.op_id], [2, second.op_id], [3, made.op_id]], "in their order, at unique slots");
});

test("a library learnt only from the summary, after a successor whose lineage is not known yet, never takes the earlier library's change either", async () => {
  await negotiate();
  const { db, account, author } = await profile(0);
  const earlier = await append(db, account, author.author_id, note("unsent on the first library"));
  // The first push is refused as of another lineage (a restore of the first library), and before any view shows a
  // head, the library is replaced: the summary the successor reads its lineage from names the new library.
  let refused = false;
  answer = (c) => {
    if (c.path === "/v1/push" && !refused) {
      refused = true;
      return json({ error: "lineage_mismatch", message: "Restored." }, 409);
    }
    if (c.path === "/v1/read/summary") return json({ head: headAt(replaced, 3) });
    return library(c);
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await inst(db, account)).lineage?.log_id === replaced.log_id && !(await inst(db, account)).successor, "on the new library");
  const later = await tab.act(note("made on the new library"));
  await until(() => pushes().some((p) => logOf(p) === replaced.log_id && p.body.operations.some((o: { fact?: { op_id: string } }) => o.fact?.op_id === later.op_id)), "a change made now goes to the new library");
  assert.deepEqual(pushes().filter((p) => logOf(p) === replaced.log_id && p.body.operations.some((o: { fact?: { op_id: string } }) => o.fact?.op_id === earlier.op_id)), [], "never sent to the new library");
});
