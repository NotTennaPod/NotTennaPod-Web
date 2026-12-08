// A push is one request the server takes whole: its body, the secrets beside
// its facts included, stays within max_request_bytes (PROTOCOL §6.13), or the
// server refuses it (413) and the same push is refused again on every retry.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDB, type EntryRow, type Fact, type Secret } from "../src/journal/db.ts";
import { append, entries, installation, newAuthor, unacknowledged, updateInstallation, type FactBody } from "../src/journal/journal.ts";
import { defaultBounds, pushAll, pushOnce, type Bounds, type PushResponse, type PushResult } from "../src/journal/pusher.ts";
import { canonical, utf8 } from "../src/journal/jcs.ts";
import { cursor, lineage, registered, tabSync } from "./profile.ts";

(globalThis as Record<string, unknown>).BroadcastChannel = undefined;


test("a push whose last fact carries the largest feed login the app allows stays within the server's request bound", async () => {
  const db = await openDB(indexedDB, `bound-${crypto.randomUUID()}`);
  const account = crypto.randomUUID();
  await registered(db, account, { cursor: cursor(1) });
  const author = await newAuthor(db, account);
  // Sixteen unframed facts of about 256 KB (a list action's parts), then a
  // change to a private feed's login whose username and password are each as
  // long as the app accepts (feedLogin.maxCredentialBytes).
  const target = 261_900;
  let pad = target - 400;
  for (let i = 0; i < 16; i++) {
    const e = await append(db, account, author.author_id, { type: "test.note", targets: [], payload: { text: "x".repeat(pad) } });
    pad += target - utf8(canonical(e.fact)).length;
  }
  const secretId = crypto.randomUUID();
  const login: FactBody = {
    type: "podcast.set_credentials",
    targets: [],
    payload: { secret_id: secretId },
    secrets: [{ secret_id: secretId, username: "u".repeat(4096), password: "p".repeat(4096), approved_origins: ["https://feeds.example.com"] }],
  };
  await append(db, account, author.author_id, login);

  // The server takes contiguous slots, and refuses a body over its bound as its request limit does.
  let consumed = 0;
  let seq = 1;
  const sizes: number[] = [];
  const send = async (body: Record<string, unknown>): Promise<PushResponse> => {
    const size = utf8(JSON.stringify(body)).length;
    sizes.push(size);
    if (size > defaultBounds.max_request_bytes) throw new Error(`413: a request of ${size} bytes`);
    const results: PushResult[] = [];
    for (const op of body.operations as { install_seq: number; fact: Fact }[]) {
      if (op.install_seq !== consumed + 1) {
        results.push({ install_seq: op.install_seq, status: "gap" });
        break;
      }
      consumed++;
      seq++;
      results.push({ install_seq: op.install_seq, status: "accepted", receipt: { op_id: op.fact.op_id, content_hash: "h", outcome: "applied", normalized_time: 1, epoch: 1, seq, index: 0, key_id: "k", mac: "m" } });
    }
    return { head: cursor(seq), install_watermark: consumed, results };
  };
  for (let i = 0; i < 5 && consumed < 17; i++) await pushAll(db, account, send).catch(() => undefined);
  for (const size of sizes) assert.ok(size <= defaultBounds.max_request_bytes, `a request of ${size} bytes, over ${defaultBounds.max_request_bytes}`);
  assert.equal(consumed, 17, "every change reaches the server, the login too");
  assert.equal((await unacknowledged(db, account)).length, 0);
});

/** A registered profile with an author, and a server that records each request's size and operations, refuses one over `limit` and takes contiguous slots. */
async function world(limit: number) {
  const db = await openDB(indexedDB, `bound-${crypto.randomUUID()}`);
  const account = crypto.randomUUID();
  await registered(db, account, { cursor: cursor(1) });
  const author = await newAuthor(db, account);
  const server = { consumed: 0, seq: 1, requests: [] as { bytes: number; ops: number; framed: boolean }[] };
  const send = async (body: Record<string, unknown>): Promise<PushResponse> => {
    const bytes = utf8(JSON.stringify(body)).length;
    const ops = body.operations as { install_seq: number; fact?: Fact; part?: { part_index: number; part_count: number } }[];
    server.requests.push({ bytes, ops: ops.length, framed: ops.some((o) => o.part) });
    if (bytes > limit) throw new Error(`413: a request of ${bytes} bytes`);
    const results: PushResult[] = [];
    for (const op of ops) {
      if (op.install_seq !== server.consumed + 1) {
        results.push({ install_seq: op.install_seq, status: "gap" });
        break;
      }
      if (op.part && op.part.part_index < op.part.part_count - 1) {
        results.push({ install_seq: op.install_seq, status: "part_stored", parts_present: [op.part.part_index] });
        break;
      }
      server.consumed++;
      server.seq++;
      const opId = op.fact?.op_id ?? "framed";
      results.push({ install_seq: op.install_seq, status: "accepted", receipt: { op_id: opId, content_hash: "h", outcome: "applied", normalized_time: 1, epoch: 1, seq: server.seq, index: 0, key_id: "k", mac: "m" } });
    }
    return { head: cursor(server.seq), install_watermark: server.consumed, results };
  };
  const note = (text: string): FactBody => ({ type: "test.note", targets: [], payload: { text } });
  const add = (body: FactBody) => append(db, account, author.author_id, body);
  return { db, account, server, send, note, add };
}

const login = (username: string, password: string): FactBody => {
  const secretId = crypto.randomUUID();
  return {
    type: "podcast.set_credentials",
    targets: [],
    payload: { secret_id: secretId },
    secrets: [{ secret_id: secretId, username, password, approved_origins: ["https://feeds.example.com"] }],
  };
};

test("logins the app allows whose JSON is larger than their UTF-8 (escaped characters) or whose characters are several bytes each stay within the bound", async () => {
  // Each username and password is at the app's limit of 4,096 UTF-8 bytes. A
  // control character is one byte and six in JSON ("\u0001"), a quote one and two.
  const shapes: [string, string, string][] = [
    ["control characters", "\u0001".repeat(4096), "\u001f".repeat(4096)],
    ["quotes and backslashes", '"'.repeat(4096), "\\".repeat(4096)],
    ["four-byte characters", "😀".repeat(1024), "𝄞".repeat(1024)],
  ];
  for (const [shape, username, password] of shapes) {
    assert.equal(utf8(username).length, 4096, shape);
    assert.equal(utf8(password).length, 4096, shape);
    const w = await world(defaultBounds.max_request_bytes);
    const target = 261_900;
    let pad = target - 400;
    for (let i = 0; i < 16; i++) {
      const e = await w.add(w.note("x".repeat(pad)));
      pad += target - utf8(canonical(e.fact)).length;
    }
    await w.add(login(username, password));
    for (let i = 0; i < 5 && w.server.consumed < 17; i++) await pushAll(w.db, w.account, w.send).catch(() => undefined);
    for (const r of w.server.requests) assert.ok(r.bytes <= defaultBounds.max_request_bytes, `${shape}: a request of ${r.bytes} bytes, over ${defaultBounds.max_request_bytes}`);
    assert.equal(w.server.consumed, 17, `${shape}: every change reaches the server, the login too`);
  }
});

test("a push carries as many facts as its whole body fits, the envelope and the secrets beside them counted to the byte", async () => {
  const w = await world(Infinity);
  for (let i = 0; i < 2; i++) await w.add(w.note("é".repeat(20_000 + i)));
  await w.add(login("\u0001".repeat(4096), "p".repeat(4096)));
  await w.add(w.note("x".repeat(30_000)));
  const journal = await entries(w.db, w.account);
  const inst = await installation(w.db, w.account);
  // The request the server would read for the first three slots, as the protocol's push is written (PROTOCOL §6.4, §7.2).
  const firstThree = utf8(
    JSON.stringify({
      cursor: inst.cursor,
      install_id: inst.install_id,
      acked_install_seq: inst.acked_install_seq,
      operations: journal.slice(0, 3).map((e) => ({ install_seq: e.install_seq, fact: e.fact })),
      secrets: journal.slice(0, 3).flatMap((e) => e.secrets ?? []),
    }),
  ).length;
  for (const [limit, ops] of [
    [firstThree, 3],
    [firstThree - 1, 2],
  ] as const) {
    const bounds: Bounds = { ...defaultBounds, max_request_bytes: limit };
    const v = await world(limit);
    // The same journal in a fresh profile: the same facts, slots and secrets.
    await copyJournal(journal, v, inst);
    await pushOnce(v.db, v.account, v.send, bounds);
    assert.equal(v.server.requests[0]!.ops, ops, `a bound of ${limit} bytes carries ${ops} facts`);
    if (ops === 3) assert.equal(v.server.requests[0]!.bytes, limit, "the request is exactly as large as the bound");
    for (const r of v.server.requests) assert.ok(r.bytes <= limit, `a request of ${r.bytes} bytes, over ${limit}`);
  }
});

/** copyJournal puts journal into w's profile with the installation's identity, so a push of it is byte for byte the same request. */
async function copyJournal(journal: EntryRow[], w: Awaited<ReturnType<typeof world>>, inst: { install_id: string; cursor: string | null }): Promise<void> {
  const { tx, req } = await import("../src/journal/db.ts");
  await updateInstallation(w.db, w.account, (r) => {
    r.install_id = inst.install_id;
    r.cursor = inst.cursor;
    r.next_install_seq = journal.length + 1;
  });
  await tx(w.db, ["journal"], "readwrite", async (t) => {
    for (const e of journal) await req(t.objectStore("journal").put({ ...e, account_id: w.account }));
  });
}

test("a fact sent in parts whose part's request is over the bound is kept and not sent, with the changes after it, and the tab is told", async () => {
  // A part's data is base64 (a third larger): 256 KiB of fact is a request of about 350 KB.
  for (const [limit, sent] of [
    [300_000, false],
    [400_000, true],
  ] as const) {
    const w = await world(limit);
    await w.add(w.note("x".repeat(300_000)));
    await w.add(w.note("later"));
    const out = await pushOnce(w.db, w.account, w.send, { ...defaultBounds, max_request_bytes: limit });
    if (sent) {
      assert.equal(w.server.requests.length, 1, "the part goes, alone");
      assert.ok(w.server.requests[0]!.framed && w.server.requests[0]!.bytes <= limit);
      assert.equal(out.stopped, null);
    } else {
      assert.equal(w.server.requests.length, 0, "no request over the bound is sent");
      assert.equal(out.stopped, "too_large", "the tab says the changes cannot be sent");
      assert.equal(out.remaining, 2, "the fact and the change after it are kept");
    }
  }
});

test("a whole fact whose request alone is over the bound is not sent as an empty push: it is kept with the changes after it, and the tab is told", async () => {
  const w = await world(100_000);
  await w.add(w.note("x".repeat(200_000)));
  await w.add(w.note("later"));
  const out = await pushAll(w.db, w.account, w.send, { ...defaultBounds, max_request_bytes: 100_000 });
  assert.equal(w.server.requests.length, 0, "nothing is sent: not the fact, and not a push without it");
  assert.equal(out.stopped, "too_large");
  assert.equal(out.remaining, 2);
  assert.equal((await unacknowledged(w.db, w.account)).length, 2, "both stay journaled");
});

test("a server (or proxy) that takes less than the client's bound gets every change in smaller pushes; one fact alone over it is kept, the tab says so, and it is not sent again until something changes", async () => {
  // The server refuses a body over 200,000 bytes with 413, as a proxy in front of it may.
  const limit = 200_000;
  const db = await openDB(indexedDB, `bound-${crypto.randomUUID()}`);
  const account = crypto.randomUUID();
  await registered(db, account, { cursor: cursor(1), lineage });
  const author = await newAuthor(db, account);
  const server = { consumed: [] as string[], pushes: [] as { ops: number; bytes: number; refused: boolean }[] };
  globalThis.fetch = (async (path: string, init?: { body?: string }) => {
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (path !== "/v1/push") return json(200, {});
    const raw = init!.body!;
    const body = JSON.parse(raw) as { operations: { install_seq: number; fact: Fact }[]; secrets?: Secret[] };
    const push = { ops: body.operations.length, bytes: Buffer.byteLength(raw), refused: Buffer.byteLength(raw) > limit };
    server.pushes.push(push);
    if (push.refused) return json(413, { error: "payload_too_large", message: "The request is too large; frame large operations." });
    const results = body.operations.map((o) => {
      const known = server.consumed.includes(o.fact.op_id);
      if (!known) server.consumed.push(o.fact.op_id);
      return { install_seq: o.install_seq, status: known ? "duplicate" : "accepted", receipt: { op_id: o.fact.op_id, content_hash: "h", outcome: "applied", normalized_time: 0, epoch: 1, seq: 2, index: 0, key_id: "k", mac: "m" } };
    });
    return json(200, { head: cursor(2), install_watermark: Math.max(0, ...body.operations.map((o) => o.install_seq)), results });
  }) as unknown as typeof fetch;
  const until = async (check: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`never: ${what}`);
  };
  const note = (text: string): FactBody => ({ type: "test.note", targets: [], payload: { text } });
  // Ten facts of 60 KB (600 KB in all), then one of 240 KB: under the unframed bound, over the server's request bound alone.
  const small: EntryRow[] = [];
  for (let i = 0; i < 10; i++) small.push(await append(db, account, author.author_id, note("x".repeat(60_000))));
  const big = await append(db, account, author.author_id, note("y".repeat(240_000)));
  const tab = await tabSync(db, account, author);

  tab.schedule(0);
  await until(() => server.consumed.length === 10, "the ten facts before the large one reach the server");
  assert.deepEqual(server.consumed, small.map((e) => e.op_id), "each once, in order");
  const refusedAt = server.pushes.findIndex((p) => p.refused);
  assert.ok(refusedAt >= 0 && server.pushes[refusedAt]!.ops > 1, "a push of several facts was refused");
  assert.ok(server.pushes[refusedAt + 1]!.ops < server.pushes[refusedAt]!.ops, "and the next one carried fewer");
  await until(() => tab.unsendable.get(), "the tab says a change cannot be sent");
  assert.equal(tab.refused.get(), null);
  // This tab was opened on a journal it did not make: it still counts the change kept, so
  // Sign out asks first (Settings asks while the tab has changes pending).
  assert.equal(tab.pending.get(), 1, "the change kept is pending");
  // An absence: the refused push is not sent again by itself (a retry would come within 2 s).
  const refusedPushes = server.pushes.length;
  await new Promise((r) => setTimeout(r, 2_500));
  assert.equal(server.pushes.length, refusedPushes, "the fact the server refuses alone is not sent again by itself");
  assert.ok(server.pushes.every((p) => !p.refused || p.ops > 1 || p.bytes > limit));

  // A later change tries again: the large fact is still refused, and both stay journaled, in order.
  const later = await tab.act(note("later"));
  await until(() => server.pushes.length > refusedPushes, "a later change makes the tab try again");
  await until(() => server.pushes.at(-1)!.ops === 1 && server.pushes.at(-1)!.refused, "the large fact, alone, is refused again");
  assert.ok(tab.unsendable.get());
  await until(() => tab.pending.get() === 2, "both changes kept are pending");
  const left = (await entries(db, account)).filter((e) => !e.receipt).map((e) => e.op_id);
  assert.deepEqual(left, [big.op_id, later.op_id], "the large fact and the change after it are kept, in order");
  assert.ok(!server.consumed.includes(big.op_id) && !server.consumed.includes(later.op_id));
});
