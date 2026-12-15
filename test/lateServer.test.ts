// Sync never stalls on a server that works but answers slowly, and never
// sends much into an answer it has not seen yet: a push of one fact left
// unanswered is asked again after a backoff (never in a loop) and the tab
// says the server did not answer in time, apart from not reaching it; the
// first push after a page load or a lost connection is one fact, growing back
// as pushes are answered; a push of several the server answers busy at once is
// sent again the same size; and a restore's recovery opens with the browser's cursor, its
// requests each under a deadline, so one left unanswered never holds the tab's
// sync, and an upload of several is sent again smaller. Whatever a request
// meets (no answer, a busy server, no connection), sync resumes by itself:
// a restore a view shows registers its successor again, and a recovery after
// a successor never opens without the restored lineage's cursor. The tab says
// the server is late only until the server answers anything.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDB, type Receipt } from "../src/journal/db.ts";
import { acknowledge, append, entries, installation, newAuthor } from "../src/journal/journal.ts";
import { takeSuccessor } from "../src/journal/successor.ts";
import { cursor as cursorAt, lineage, registered, tabSync } from "./profile.ts";

(globalThis as Record<string, unknown>).BroadcastChannel = undefined;

const cursor = cursorAt();
const note = (text = "") => ({ type: "test.note", targets: [], payload: { text } });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
const receipt = (op: string): Receipt => ({ op_id: op, content_hash: "h", outcome: "applied", normalized_time: 0, epoch: 1, seq: 2, index: 0, key_id: "k", mac: "m" });

type Push = { ops: number; signal: AbortSignal | undefined };
type Call = { path: string; body: Record<string, unknown>; signal: AbortSignal | undefined; late?: boolean; refused?: string | null };
/** Each test sets how the server answers: `answer` returns a response, or null for one that never comes (only cancelling ends it). */
let answer: (call: Call) => Response | null | Promise<Response | null> = () => json({});
const calls: Call[] = [];
/** watched is the tab whose `late` and `refused` each request records as it is sent. */
let watched: { late: { get(): boolean }; refused: { get(): string | null } } | null = null;
const pushes = () => calls.filter((c) => c.path === "/v1/push").map((c): Push => ({ ops: (c.body.operations as unknown[]).length, signal: c.signal }));

globalThis.fetch = (async (path: string, init?: { body?: string; signal?: AbortSignal }) => {
  const call: Call = { path, body: init?.body ? JSON.parse(init.body) : {}, signal: init?.signal, late: watched?.late.get(), refused: watched?.refused.get() };
  calls.push(call);
  const r = await answer(call);
  if (r) return r;
  return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
}) as unknown as typeof fetch;

/** accepted is the server's answer to a push that it takes whole. */
function accepted(call: Call, head = cursor): Response {
  const ops = call.body.operations as { install_seq: number; fact: { op_id: string } }[];
  return json({
    head,
    install_watermark: Math.max(0, ...ops.map((o) => o.install_seq)),
    results: ops.map((o) => ({ install_seq: o.install_seq, status: "accepted", receipt: receipt(o.fact.op_id) })),
  });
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
  const db = await openDB(indexedDB, `late-server-${++n}`);
  await registered(db, account, { cursor, lineage });
  const author = await newAuthor(db, account);
  for (let i = 0; i < facts; i++) await append(db, account, author.author_id, note(String(i)));
  return { db, account, author };
}

test("a push of one fact the server leaves unanswered is asked again after a backoff, not at once, and the tab says the server is late", async () => {
  const { db, account, author } = await profile(1);
  answer = (c) => (c.path === "/v1/push" ? null : json({}));
  const tab = await tabSync(db, account, author, { pushDeadline: () => 20 });
  tab.schedule(0);
  await until(() => tab.late.get(), "the tab says the server did not answer in time");
  // A second's worth of 20 ms deadlines: a loop would have sent fifty.
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(pushes().length, 1, "one push in the first second: the next waits for the backoff");
  assert.ok(pushes()[0]!.signal?.aborted, "the unanswered push was cancelled at its deadline");
  assert.equal(tab.connection.get(), "online", "a late server is not an unreachable one");

  // The server answers again: the push after the backoff goes through, and the tab no longer says it is late.
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "the fact is acknowledged after the backoff");
  assert.equal(tab.late.get(), false);
  assert.equal(pushes().length, 2);
});

test("the first push of a page load, and the first after the connection returns, is one fact; answered pushes grow it back", async () => {
  const { db, account, author } = await profile(40);
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "the load's facts are pushed");
  assert.deepEqual(pushes().map((p) => p.ops), [1, 2, 4, 8, 16, 9], "one fact first, then doubling");

  // The connection goes; changes made meanwhile wait for it.
  answer = (c) => (c.path === "/v1/push" ? Promise.reject(new TypeError("Failed to fetch")) : json({}));
  const sent = pushes().length;
  await tab.actAll(Array.from({ length: 10 }, (_, i) => note(`offline ${i}`)));
  await until(() => tab.connection.get() === "unreachable", "the tab says the server cannot be reached");
  answer = (c) => (c.path === "/v1/push" ? accepted(c) : json({}));
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "the changes go out once the server is reached again");
  const after = pushes().slice(sent + 1); // the push that met the lost connection, then those after it
  assert.deepEqual(after.map((p) => p.ops), [1, 2, 4, 3], "one fact first after the connection returns, then doubling");
});

test("a push of several facts the server answers busy at once is sent again after the wait it asks for, the same size", async () => {
  const { db, account, author } = await profile(12);
  let busy = 0;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    if ((c.body.operations as unknown[]).length >= 4 && busy++ === 0) return json({ error: "server_busy", message: "Busy.", retry_after: 0.01 }, 503);
    return accepted(c);
  };
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => busy > 0 && (await entries(db, account)).every((e) => e.receipt), "every fact is pushed");
  const ops = pushes().map((p) => p.ops);
  const refused = ops.findIndex((k) => k >= 4);
  // A busy answer that came at once (a fence, a derivation) says nothing of the push's size (PROTOCOL §17.20).
  assert.ok(refused >= 0 && ops[refused + 1] === ops[refused], `the push after the busy one is the same (${ops.join(", ")})`);
  assert.equal(tab.late.get(), false, "a busy server is at work: nothing to say");
});

test("a restore's recovery opens with the cursor; an upload left unanswered is cancelled and sent again smaller, and the tab's later changes go out", async () => {
  const account = crypto.randomUUID();
  calls.length = 0;
  const db = await openDB(indexedDB, `late-server-${++n}`);
  await registered(db, account);
  const author = await newAuthor(db, account);
  // Four changes the lost timeline acknowledged, kept aside by the successor after the restore.
  const kept: { install_seq: number; receipt: Receipt }[] = [];
  for (let i = 0; i < 4; i++) {
    const e = await append(db, account, author.author_id, note(`kept ${i}`));
    kept.push({ install_seq: e.install_seq, receipt: { ...receipt(e.op_id), seq: 10 + i } });
  }
  await acknowledge(db, account, kept, { log_id: "old", epoch: 1 });
  const device = { name: "Browser", app_version: "1", capabilities: [] };
  await takeSuccessor(db, account, async () => {}, { from: (await installation(db, account)).install_id, freshNonce: false, device, recovery: true });
  // The restored lineage's cursor, as the next view gives it.
  await registered(db, account, { cursor, lineage });

  const uploads: number[] = [];
  answer = (c) => {
    switch (c.path) {
      case "/v1/snapshot":
        return json({ prefix: true, cursor, head: cursor, install_watermark: 0 });
      case "/v1/sync/recovery/inventory":
        return json({ results: (c.body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "need" })) });
      case "/v1/sync/recovery/upload": {
        const ids = (c.body.entries as { receipt: Receipt }[]).map((e) => e.receipt.op_id);
        uploads.push(ids.length);
        if (uploads.length === 1) return null; // the first upload's answer never comes back
        return json({ head: cursor, results: ids.map((id) => ({ kind: "fact", id, status: "joined" })) });
      }
      case "/v1/push":
        return accepted(c);
      default:
        return json({});
    }
  };
  const tab = await tabSync(db, account, author, { pushDeadline: () => 50 });
  const later = await tab.act(note("after the restore"));
  await until(async () => tab.recovery.get()?.done === true, "the recovery finishes");
  await until(async () => (await entries(db, account)).find((e) => e.op_id === later.op_id)?.receipt !== undefined, "the later change is pushed");

  const opening = calls.find((c) => c.path === "/v1/snapshot")!.body;
  assert.equal(opening.cursor, cursor, "the recovery opens with the browser's cursor of the restored lineage");
  assert.equal(opening.limit, 1, "and asks for one item at most");
  const firstUpload = calls.find((c) => c.path === "/v1/sync/recovery/upload")!;
  assert.ok(firstUpload.signal?.aborted, "the unanswered upload was cancelled at its deadline");
  assert.deepEqual(uploads, [4, 2, 2], "then sent again in halves");
  assert.equal(calls.filter((c) => c.path === "/v1/sync/recovery/finish").length, 1);
});

// The server restored to another epoch of the same log: its views name it.
const restored = { log_id: lineage.log_id, epoch: 2 };
const restoredCursor = cursorAt(1, restored);
const restoredHead = { cursor: restoredCursor, ...restored, seq: 1 };
const busy = (status = 503, code = "server_busy") => json({ error: code, message: "Busy.", retry_after: 0.02 }, status);

/** acknowledgedProfile is a profile with one change the server acknowledged before it was restored, and `unsent` changes not sent yet. */
async function acknowledgedProfile(unsent = 0) {
  const p = await profile(0);
  const e = await append(p.db, p.account, p.author.author_id, note("acknowledged"));
  await acknowledge(p.db, p.account, [{ install_seq: e.install_seq, receipt: { ...receipt(e.op_id), seq: 5 } }], lineage);
  for (let i = 0; i < unsent; i++) await append(p.db, p.account, p.author.author_id, note(`unsent ${i}`));
  return p;
}

/** recoveryAnswers answers a restored server's recovery: the opening, and an inventory that has every entry. */
function recoveryAnswers(c: Call): Response | null {
  if (c.path === "/v1/snapshot") return json({ prefix: true, cursor: restoredCursor, head: restoredCursor, install_watermark: 0 });
  if (c.path === "/v1/sync/recovery/inventory") return json({ results: (c.body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "have" })) });
  return json({});
}

for (const [meets, first] of [
  ["no answer", (): Response | null => null],
  ["a busy server", (): Response | null => busy()],
  ["no connection", (): Promise<Response> => Promise.reject(new TypeError("Failed to fetch"))],
] as const) {
  test(`a restore a view shows registers its successor by itself after the registration meets ${meets}, and the recovery finishes`, async () => {
    const { db, account, author } = await acknowledgedProfile();
    let registrations = 0;
    answer = (c) => {
      if (c.path === "/v1/installations/successor") return registrations++ === 0 ? first() : json({});
      return recoveryAnswers(c);
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const tab = await tabSync(db, account, author, { pushDeadline: () => 30 });
      // A view read answers with the restored lineage's head; the tab applies it (as useView does).
      tab.applied(restoredHead);
      await until(() => registrations >= 1, "the successor is registered");
      if (meets === "no answer") await until(() => tab.late.get(), "the tab says the server did not answer in time");
      if (meets === "no connection") await until(() => tab.connection.get() === "unreachable", "the tab says the server cannot be reached");
      await until(async () => tab.recovery.get()?.done === true, "the successor is registered again by itself and the recovery finishes");
      assert.equal(registrations, 2, "registered again once");
      assert.equal((await installation(db, account)).successor, undefined, "the successor is taken");
      assert.equal(calls.find((c) => c.path === "/v1/snapshot")!.body.cursor, restoredCursor, "the recovery opens with the restored lineage's cursor");
      await until(() => !tab.late.get() && tab.connection.get() === "online", "the tab no longer says the server is late or unreachable");
      assert.deepEqual(unhandled, [], "nothing fails unhandled");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
}

/** lateThen is a profile of `facts` changes whose pushes go 1, 2 … until the one of `lateAt` facts, which is left unanswered (the tab says the server is late); `next` answers the push after it. */
async function lateThen(facts: number, lateAt: number, next: (c: Call) => Response) {
  const { db, account, author } = await profile(facts);
  let after = 0;
  answer = (c) => {
    if (c.path !== "/v1/push") return json({});
    const ops = (c.body.operations as unknown[]).length;
    if (after === 0 && ops < lateAt) return accepted(c);
    if (after++ === 0) return null;
    if (after === 2) return next(c);
    return accepted(c);
  };
  const tab = await tabSync(db, account, author, { pushDeadline: () => 30 });
  watched = tab;
  tab.schedule(0);
  await until(async () => (await entries(db, account)).every((e) => e.receipt), "every change is pushed");
  watched = null;
  const ps = calls.filter((c) => c.path === "/v1/push");
  const answeredAt = ps.findIndex((c) => c.signal?.aborted) + 1;
  return { tab, answered: ps[answeredAt]!, nextPush: ps[answeredAt + 1]! };
}

for (const [what, next] of [
  ["busy", () => busy()],
  ["rate limited", () => busy(429, "rate_limited")],
  ["a refusal", () => json({ error: "invalid_request", message: "Not taken." }, 400)],
  ["too large", () => json({ error: "too_large", message: "Too large." }, 413)],
] as const) {
  test(`the tab stops saying the server is late once the server answers, even ${what}`, async () => {
    // Pushes go 1, 2, then 4 left unanswered; the push of 2 after it meets the answer.
    const { answered, nextPush } = await lateThen(7, 4, next);
    assert.equal(answered.late, true, "the tab said the server was late when the push after it went");
    assert.equal(nextPush.late, false, `after the ${what} answer, the tab no longer says the server is late`);
    if (what === "a refusal") assert.equal(nextPush.refused, "Not taken.", "a refusal is shown as one");
  });
}

test("the tab stops saying the server is late once a recovery request is answered, and a busy recovery is a wait, not a late server", async () => {
  const p = await profile(0);
  const kept: { install_seq: number; receipt: Receipt }[] = [];
  for (let i = 0; i < 4; i++) {
    const e = await append(p.db, p.account, p.author.author_id, note(`kept ${i}`));
    kept.push({ install_seq: e.install_seq, receipt: { ...receipt(e.op_id), seq: 10 + i } });
  }
  await acknowledge(p.db, p.account, kept, lineage);
  const device = { name: "Browser", app_version: "1", capabilities: [] };
  await takeSuccessor(p.db, p.account, async () => {}, { from: (await installation(p.db, p.account)).install_id, freshNonce: false, device, recovery: true });
  await registered(p.db, p.account, { cursor: restoredCursor, lineage: restored });
  let uploads = 0;
  answer = (c) => {
    if (c.path === "/v1/sync/recovery/inventory") return json({ results: (c.body.entries as { op_id: string }[]).map((e) => ({ kind: "fact", id: e.op_id, status: "need" })) });
    if (c.path === "/v1/sync/recovery/upload") {
      uploads++;
      if (uploads === 1) return null; // four entries, unanswered: the tab says the server is late
      if (uploads === 3) return busy();
      return json({ head: restoredCursor, results: (c.body.entries as { receipt: Receipt }[]).map((e) => ({ kind: "fact", id: e.receipt.op_id, status: "joined" })) });
    }
    return recoveryAnswers(c);
  };
  const tab = await tabSync(p.db, p.account, p.author, { pushDeadline: () => 30 });
  watched = tab;
  tab.schedule(0);
  await until(async () => tab.recovery.get()?.done === true, "the recovery finishes");
  watched = null;
  const ups = calls.filter((c) => c.path === "/v1/sync/recovery/upload");
  const inventories = calls.filter((c) => c.path === "/v1/sync/recovery/inventory");
  assert.equal(inventories[1]!.late, true, "the tab said the server was late after the unanswered upload");
  assert.equal(ups[1]!.late, false, "the inventory's answer ended it");
  assert.equal(ups[3]!.late, false, "after the busy answer, the wait is not a late server");
});

test("a successor after a refused push whose summary goes unanswered opens its recovery with the restored cursor, never without", async () => {
  const { db, account, author } = await acknowledgedProfile(1);
  let summaries = 0;
  let refusedOnce = false;
  answer = (c) => {
    if (c.path === "/v1/push") {
      if (refusedOnce) return accepted(c, restoredCursor);
      refusedOnce = true;
      return json({ error: "lineage_mismatch", message: "Restored." }, 409);
    }
    if (c.path === "/v1/read/summary") return summaries++ === 0 ? null : json({ head: restoredHead });
    return recoveryAnswers(c);
  };
  const tab = await tabSync(db, account, author, { pushDeadline: () => 30 });
  tab.schedule(0);
  await until(async () => tab.recovery.get()?.done === true, "the recovery finishes");
  const opening = calls.findIndex((c) => c.path === "/v1/snapshot");
  assert.equal(calls[opening]!.body.cursor, restoredCursor, "the recovery opens with the restored lineage's cursor");
  assert.ok(calls.slice(0, opening).filter((c) => c.path === "/v1/read/summary").length === 2, "after the summary is answered");
});

test("a successor a reload finished, without its cursor, opens its recovery with the restored cursor, never without", async () => {
  const { db, account, author } = await acknowledgedProfile();
  // The registration's answer came back and the tab closed; the next load's boot finished the
  // successor (the server bound the session to it), with no view shown yet.
  const device = { name: "Browser", app_version: "1", capabilities: [] };
  await takeSuccessor(db, account, async () => {}, { from: (await installation(db, account)).install_id, freshNonce: false, device, recovery: true });
  assert.equal((await installation(db, account)).cursor, null);
  answer = (c) => (c.path === "/v1/read/summary" ? json({ head: restoredHead }) : recoveryAnswers(c));
  const tab = await tabSync(db, account, author);
  tab.schedule(0);
  await until(async () => tab.recovery.get()?.done === true, "the recovery finishes");
  const opening = calls.find((c) => c.path === "/v1/snapshot")!;
  assert.equal(opening.body.cursor, restoredCursor, "the recovery opens with the restored lineage's cursor");
});
