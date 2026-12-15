// The library export (PROTOCOL §11.7, §15.6) on a clock that moves only when
// the test moves it, against a fake server: the barrier sends the export's
// POST only once every slot journaled before the press is acknowledged and
// committed, whichever tab acknowledged it; it fails at once on a state that
// keeps the prefix from moving, and after two minutes without progress (plus
// the deadline of the push in flight then, never more); then the job is
// asked for (waiting for another export of the account), polled and
// downloaded, or its failure shown.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDB } from "../src/journal/db.ts";
import { acknowledge, append, entries, installation, markWaiting, newAuthor, updateInstallation } from "../src/journal/journal.ts";
import { ManualClock } from "./clock.ts";
import { t, w as webText } from "../src/i18n.ts";
import { cursor as cursorAt, lineage, registered, tabSync } from "./profile.ts";

/** FakeChannel is BroadcastChannel between the tabs of one test: a message reaches every other channel of its name. */
class FakeChannel extends EventTarget {
  static open = new Set<FakeChannel>();
  readonly name: string;
  constructor(name: string) {
    super();
    this.name = name;
    FakeChannel.open.add(this);
  }
  postMessage(data: unknown) {
    for (const c of FakeChannel.open) if (c !== this && c.name === this.name) queueMicrotask(() => c.dispatchEvent(new MessageEvent("message", { data })));
  }
  close() {
    FakeChannel.open.delete(this);
  }
}
(globalThis as Record<string, unknown>).BroadcastChannel = FakeChannel;

const { endGeneration, handlers } = await import("../src/api/http.ts");
const { ExportFailed, aborted, fileURL, quietMs, runExport } = await import("../src/app/exportJob.ts");
type ExportStatus = import("../src/app/exportJob.ts").ExportStatus;

const cursor = cursorAt();


const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const receipt = (op_id: string) => ({ op_id, content_hash: "h", outcome: "applied", normalized_time: 0, epoch: 1, seq: 2, index: 0, key_id: "k", mac: "m" });
const note = { type: "test.note", targets: [], payload: {} };

interface Op {
  install_seq: number;
  fact?: { op_id: string };
  part?: { part_index: number; part_count: number };
}
type PushHandler = (ops: Op[], signal: AbortSignal | undefined) => Response | Promise<Response>;

/** answer receipts the operations `accept` takes (every one by default) and leaves the others unanswered. */
const answer = (accept: (o: Op) => boolean = () => true): PushHandler => (ops) =>
  json(200, {
    head: cursor,
    install_watermark: 0,
    results: ops.filter((o) => o.fact && accept(o)).map((o) => ({ install_seq: o.install_seq, status: "accepted", receipt: receipt(o.fact!.op_id) })),
  });

/** never is a push whose answer never comes; only its cancellation ends it. */
const never: PushHandler = (_ops, signal) =>
  new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));

/** held is a push answered (as `then`) when released. */
function held(then: PushHandler = answer()): { handler: PushHandler; release: () => void } {
  let release = () => {};
  return {
    handler: (ops, signal) =>
      new Promise<Response>((resolve, reject) => {
        release = () => resolve(then(ops, signal) as Response);
        signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      }),
    release: () => release(),
  };
}

const job = (id: string, status: ExportStatus["status"], extra: Partial<ExportStatus> = {}): ExportStatus => ({
  export_id: id,
  kind: "android_db",
  utc_offset_minutes: 345,
  status,
  file_name: "NotTennaPodBackup-2026-11-29.db",
  created_at: 1,
  ...extra,
});

/** The fake server: what each request answers, and what was asked of it, with the time it was asked at. */
const server = {
  world: undefined as World | undefined,
  push: answer() as PushHandler,
  pushes: [] as { at: number; ops: number }[],
  /** exports are the POSTs /v1/export, with the installation's acknowledged prefix when each arrived. */
  exports: [] as { at: number; body: Record<string, unknown>; acked: number; install_id: string }[],
  postExport: ((n: number) => json(200, { export: job(`e${n}`, "building") })) as (n: number, body: Record<string, unknown>) => Response,
  status: ((id: string, _n: number) => json(200, { export: job(id, "ready", { size: 10 }) })) as (id: string, n: number) => Response,
  file: ((_id: string) => new Response("S", { status: 206 })) as (id: string) => Response,
  statuses: [] as string[],
  files: [] as { id: string; range: string | undefined }[],
  /** other answers any other request first, when it returns a response. */
  other: undefined as ((path: string) => Promise<Response> | undefined) | undefined,
};

globalThis.fetch = (async (path: string, init?: { method?: string; body?: string; signal?: AbortSignal; headers?: Record<string, string> }) => {
  const method = init?.method ?? "GET";
  const w = server.world!;
  if (path === "/v1/push") {
    const ops = (JSON.parse(init!.body!) as { operations: Op[] }).operations;
    // A push of nothing (the check before a large body, PROTOCOL §17.20) is answered as the server answers it.
    if (ops.length === 0) return json(200, { head: cursor, install_watermark: 0, results: [] });
    server.pushes.push({ at: w.clock.now(), ops: ops.length });
    return server.push(ops, init?.signal);
  }
  if (path === "/v1/export" && method === "POST") {
    const inst = await installation(w.db, w.account);
    server.exports.push({ at: w.clock.now(), body: JSON.parse(init!.body!), acked: inst.acked_install_seq, install_id: inst.install_id });
    return server.postExport(server.exports.length, JSON.parse(init!.body!));
  }
  const m = /^\/v1\/export\/([^/]+)(\/file)?$/.exec(path);
  if (m && m[2]) {
    server.files.push({ id: decodeURIComponent(m[1]!), range: init?.headers?.Range });
    return server.file(decodeURIComponent(m[1]!));
  }
  if (m) {
    server.statuses.push(decodeURIComponent(m[1]!));
    return server.status(decodeURIComponent(m[1]!), server.statuses.length);
  }
  const other = server.other?.(path);
  if (other) return other;
  // A summary for a successor without a cursor: the server cannot be reached for it.
  if (path === "/v1/read/summary") throw new TypeError("fetch failed");
  return json(404, { error: "not_found", message: "Not found." });
}) as unknown as typeof fetch;

interface World {
  account: string;
  db: IDBDatabase;
  authorId: string;
  clock: ManualClock;
  tab: Awaited<ReturnType<typeof tabSync>>;
}

/** world is a new profile with one tab, registered at the server's lineage, and a fresh fake server. */
async function world(opts: { pushDeadline?: (bytes: number) => number } = {}): Promise<World> {
  const account = crypto.randomUUID();
  const db = await openDB(indexedDB, `export-${account}`);
  await registered(db, account, { cursor, lineage });
  const author = await newAuthor(db, account);
  const clock = new ManualClock();
  const tab = await tabSync(db, account, author, { clock, pushDeadline: opts.pushDeadline });
  const w = { account, db, authorId: author.author_id, clock, tab };
  Object.assign(server, {
    world: w,
    push: answer(),
    pushes: [],
    exports: [],
    postExport: (n: number) => json(200, { export: job(`e${n}`, "building") }),
    status: (id: string) => json(200, { export: job(id, "ready", { size: 10 }) }),
    file: () => new Response("S", { status: 206 }),
    statuses: [],
    files: [],
    other: undefined,
  });
  return w;
}

/** otherTab is another tab of the same profile: its own connection, author and Sync, on the same clock. */
async function otherTab(w: World) {
  const db = await openDB(indexedDB, `export-${w.account}`);
  return tabSync(db, w.account, await newAuthor(db, w.account), { clock: w.clock });
}

/** journal appends n changes without pushing them (a push is the barrier's, or the test's). */
async function journal(w: World, n = 1): Promise<string[]> {
  const ops: string[] = [];
  for (let i = 0; i < n; i++) ops.push((await append(w.db, w.account, w.authorId, note)).op_id);
  return ops;
}

/** press starts an export as Settings does, and follows its outcome on the clock. */
function press(w: World, kind: "android_db" | "opml" = "android_db") {
  const downloads: { url: string; name: string }[] = [];
  const abort = new AbortController();
  const run = {
    downloads,
    abort,
    started: w.clock.now(),
    flushes: 0,
    done: undefined as { at: number; ok?: ExportStatus; err?: unknown } | undefined,
  };
  void runExport(kind, { sync: w.tab, flush: async () => void run.flushes++, download: (url, name) => downloads.push({ url, name }), offset: () => 345 }, abort.signal).then(
    (ok) => (run.done = { at: w.clock.now(), ok }),
    (err: unknown) => (run.done = { at: w.clock.now(), err }),
  );
  return run;
}

/** running tells whether the export has not ended (a function, so the assertion narrows nothing). */
const running = (run: ReturnType<typeof press>) => run.done === undefined;

const failedWith = (run: ReturnType<typeof press>, message: string) => {
  assert.ok(run.done, "the export ended");
  assert.ok(run.done.err instanceof ExportFailed, `an Export error, not ${String(run.done.err ?? "success")}`);
  assert.equal((run.done.err as Error).message, message);
};

/** acksChannel posts on the profile's post-commit channel, as another tab does after a commit. */
const notifyCommitted = (w: World) => {
  const c = new FakeChannel(`nottennapod-acks:${w.account}`);
  c.postMessage({ committed: true });
  c.close();
};

test("a push answered after 8 s: no POST /v1/export until the acknowledgement is committed; then the job is polled and downloaded", async () => {
  const w = await world();
  await journal(w);
  const push = held();
  server.push = push.handler;
  const run = press(w);
  await w.clock.advance(8_000);
  assert.equal(server.pushes.length, 1, "the barrier pushed at once");
  assert.equal(server.exports.length, 0, "no export before the acknowledgement");
  push.release();
  await w.clock.settle();
  assert.equal(server.exports.length, 1);
  assert.equal(server.exports[0]!.acked, 1, "the POST came after slot 1's acknowledgement was committed");
  assert.deepEqual(server.exports[0]!.body, { kind: "android_db", utc_offset_minutes: 345 });
  await w.clock.advance(1_000, () => !!run.done);
  assert.deepEqual(run.done?.ok?.status, "ready");
  assert.deepEqual(run.downloads, [{ url: fileURL("e1"), name: "NotTennaPodBackup-2026-11-29.db" }]);
  assert.deepEqual(server.files, [{ id: "e1", range: "bytes=0-0" }], "one byte read before the download, to see the file is there");
});

test("a push that fails, then is retried and acknowledged: the POST follows the acknowledgement", async () => {
  const w = await world();
  await journal(w);
  let first = true;
  server.push = (ops, signal) => {
    if (first) {
      first = false;
      throw new TypeError("fetch failed");
    }
    return answer()(ops, signal);
  };
  const run = press(w);
  await w.clock.settle();
  assert.equal(server.pushes.length, 1);
  assert.equal(server.exports.length, 0, "no export");
  await w.clock.advance(2_000); // the push loop's first backoff
  assert.equal(server.pushes.length, 2);
  assert.equal(server.exports.length, 1);
  assert.equal(server.exports[0]!.acked, 1);
  await w.clock.advance(1_000, () => !!run.done);
  assert.equal(run.downloads.length, 1);
});

test("changes journaled after the press (a playing tab saving) do not extend the wait, nor does a dependency they wait for", async () => {
  const w = await world();
  await journal(w);
  const push = held(answer((o) => o.install_seq === 1));
  server.push = push.handler;
  const run = press(w);
  await w.clock.settle();
  // After the capture: a save is journaled, and it waits for a dependency.
  await journal(w);
  await markWaiting(w.db, w.account, 2, ["x"]);
  notifyCommitted(w);
  await w.clock.settle();
  assert.equal(running(run), true, "not failed by a slot after the mark");
  push.release();
  await w.clock.advance(1_000, () => !!run.done);
  assert.equal(server.exports.length, 1);
  assert.equal(server.exports[0]!.acked, 1);
  assert.ok(run.done?.ok, "exported though slot 2 is still unsent");
  assert.equal((await entries(w.db, w.account)).find((e) => e.install_seq === 2)?.receipt, null);
});

test("another tab commits the final acknowledgement: the waiting tab, whose own push never answers, goes on at its notification", async () => {
  const w = await world();
  const [op] = await journal(w);
  server.push = never;
  const run = press(w);
  await w.clock.settle();
  const t0 = w.clock.now();
  assert.equal(server.exports.length, 0, "no export");
  // The other tab's push is answered.
  server.push = answer();
  const b = await otherTab(w);
  b.schedule(0);
  await w.clock.settle();
  assert.equal(w.clock.now(), t0, "no time passed: the notification, not the 5 s re-read, ended the wait");
  assert.equal(server.exports.length, 1);
  assert.equal(server.exports[0]!.acked, 1);
  assert.ok((await entries(w.db, w.account)).find((e) => e.op_id === op)?.receipt);
});

test("another tab's push run acknowledges the mark and goes on with a later slot: the waiting tab goes on at that commit, before the run ends", async () => {
  const w = await world();
  await journal(w);
  server.push = never;
  const run = press(w);
  await w.clock.settle();
  const t0 = w.clock.now();
  await journal(w); // slot 2, after the capture
  // The other tab's run: slot 1 acknowledged, then slot 2 sent on its own and never answered.
  server.push = (ops, signal) => (ops.some((o) => o.install_seq === 1) ? answer((o) => o.install_seq === 1)(ops, signal) : never(ops, signal));
  const b = await otherTab(w);
  b.schedule(0);
  await w.clock.settle();
  assert.equal(w.clock.now(), t0, "no time passed");
  assert.ok(b.attempt.get(), "the other tab's run is still sending slot 2");
  assert.equal(server.exports.length, 1, "the POST followed slot 1's commit");
  assert.equal(server.exports[0]!.acked, 1);
  assert.equal(running(run), true, "still polling");
});

test("a receipts broadcast before acknowledge() commits does not end the wait; the commit and its notification do", async () => {
  const w = await world();
  const [op] = await journal(w);
  server.push = never;
  const run = press(w);
  await w.clock.settle();
  const inst = await installation(w.db, w.account);
  const receipts = new FakeChannel(`nottennapod-receipts:${w.account}`);
  receipts.postMessage({ receipts: [receipt(op!)] });
  receipts.close();
  await w.clock.settle();
  assert.equal(server.exports.length, 0, "the receipt is not committed yet");
  await acknowledge(w.db, w.account, [{ install_seq: 1, receipt: receipt(op!) as never }], lineage, inst.install_id);
  notifyCommitted(w);
  await w.clock.settle();
  assert.equal(server.exports.length, 1);
  assert.equal(server.exports[0]!.acked, 1);
  assert.equal(running(run), true, "still polling");
});

test("the post-commit notification lost (the other tab closed): the 5 s re-read ends the wait", async () => {
  const w = await world();
  const [op] = await journal(w);
  server.push = never;
  press(w);
  await w.clock.settle();
  const inst = await installation(w.db, w.account);
  await acknowledge(w.db, w.account, [{ install_seq: 1, receipt: receipt(op!) as never }], lineage, inst.install_id);
  await w.clock.advance(4_999);
  assert.equal(server.exports.length, 0, "no export");
  await w.clock.advance(1);
  assert.equal(server.exports.length, 1);
});

test("no answer at all: each push is cancelled at its deadline and sent again; the barrier fails at 2 minutes plus the deadline of the push in flight then, never later, with no POST", async () => {
  const w = await world();
  await journal(w);
  server.push = never;
  const attempts: { started: number; deadline: number }[] = [];
  w.tab.attempt.subscribe(() => {
    const a = w.tab.attempt.get();
    if (a) attempts.push(a);
  });
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.advance(10 * 60_000, () => !!run.done);
  const due = t0 + quietMs;
  const inFlight = attempts.find((a) => a.started <= due && a.deadline > due);
  assert.ok(inFlight, "a push was in flight at two minutes");
  assert.ok(attempts.length >= 2, "cancelled pushes were sent again");
  assert.equal(run.done?.at, inFlight.deadline, "failed at that push's deadline exactly");
  failedWith(run, t("ntp_server_error_unreachable"));
  assert.equal(server.exports.length, 0, "no export");
});

test("retries without progress do not extend the wait: the grace is the push in flight at two minutes", async () => {
  const w = await world({ pushDeadline: () => 50_000 });
  await journal(w, 8);
  server.push = never;
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.advance(10 * 60_000, () => !!run.done);
  // One fact at a time, each unanswered one after the same short wait: pushes at 0 s, 52 s and 104 s (in flight at 120 s until 154 s).
  assert.deepEqual(server.pushes.slice(0, 3).map((p) => [p.at - t0, p.ops]), [[0, 1], [52_000, 1], [104_000, 1]]);
  assert.equal(run.done?.at, t0 + 154_000, "the push started after 154 s does not extend it");
  failedWith(run, t("ntp_server_error_unreachable"));
  assert.equal(server.exports.length, 0, "no export");
});

test("the grace is frozen at two minutes: a push begun after it, while the push in flight then is answered early, never extends it", async () => {
  const w = await world({ pushDeadline: () => 50_000 });
  await journal(w);
  const t0 = w.clock.now();
  // Pushes at 0 s and 52 s go unanswered; the one at 104 s (in flight at 120 s, its deadline 154 s) is
  // answered busy at 134 s with a retry after 1 s; the one at 135 s (its deadline 185 s) is never answered.
  server.push = (ops, signal) => {
    if (w.clock.now() - t0 !== 104_000) return never(ops, signal);
    return new Promise<Response>((resolve) => w.clock.setTimeout(() => resolve(json(503, { error: "server_busy", message: "Busy.", retry_after: 1 })), 30_000));
  };
  const run = press(w);
  await w.clock.advance(10 * 60_000, () => !!run.done);
  assert.deepEqual(server.pushes.slice(0, 4).map((p) => p.at - t0), [0, 52_000, 104_000, 135_000]);
  assert.equal(run.done?.at, t0 + 154_000, "failed at the deadline of the push in flight at two minutes");
  assert.equal(server.exports.length, 0, "no export");
});

test("a framed fact whose parts are stored over 5 minutes without a receipt, then acknowledged: no failure, the parts are progress", async () => {
  const w = await world();
  const [op] = (await Promise.all([append(w.db, w.account, w.authorId, { type: "test.note", targets: [], payload: { text: "x".repeat(1_500_000) } })])).map((e) => e.op_id);
  const got = new Set<number>();
  server.push = (ops, signal) =>
    new Promise<Response>((resolve, reject) => {
      const o = ops[0]!;
      const h = w.clock.setTimeout(() => {
        got.add(o.part!.part_index);
        const done = got.size === o.part!.part_count;
        resolve(
          json(200, {
            head: cursor,
            install_watermark: done ? o.install_seq : o.install_seq - 1,
            results: [done ? { install_seq: o.install_seq, status: "accepted", receipt: receipt(op!) } : { install_seq: o.install_seq, status: "part_stored", parts_present: [...got] }],
          }),
        );
      }, 50_000);
      signal?.addEventListener("abort", () => {
        w.clock.clearTimeout(h);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    });
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.advance(10 * 60_000, () => server.exports.length > 0 || !!run.done);
  assert.equal(got.size, 6, "six parts");
  assert.equal(run.done?.err, undefined, "no failure");
  assert.equal(server.exports.length, 1);
  // (Each part's hashing takes real time, during which the test's clock may pass a 5 s re-read.)
  assert.ok(server.exports[0]!.at - t0 > 240_000, "the wait ran past 4 minutes without failing");
  assert.equal(server.exports[0]!.at, server.pushes.at(-1)!.at + 50_000, "the POST right after the last part's answer");
  assert.equal(server.exports[0]!.acked, 1);
});

/** stuckBeforeSending makes this profile's push runs stop before their request: a restore's recovery whose finish is never answered. */
async function stuckBeforeSending(w: World): Promise<void> {
  await updateInstallation(w.db, w.account, (r) => (r.recovery = { recovery_id: crypto.randomUUID(), opened: true, finished: false }));
  server.other = (path) => (path === "/v1/sync/recovery/finish" ? new Promise<Response>(() => {}) : undefined);
}

test("a push request begun exactly at two minutes does not extend the wait: only one begun before then does", async () => {
  const w = await world();
  await journal(w);
  await stuckBeforeSending(w);
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.advance(quietMs - 1);
  assert.equal(running(run), true);
  // At two minutes exactly, a push request of this tab begins (its deadline 30 s later).
  w.clock.t = t0 + quietMs;
  w.tab.attempt.set({ started: t0 + quietMs, deadline: t0 + quietMs + 30_000 });
  await w.clock.settle();
  assert.equal(run.done?.at, t0 + quietMs, "failed at two minutes");
  failedWith(run, t("ntp_server_error_unreachable"));
  assert.equal(server.exports.length, 0, "no export");
});

test("the server busy before the press, and no push answered since: the Export error says the server cannot be reached, not that it is busy", async () => {
  const w = await world();
  await journal(w);
  server.push = () => json(503, { error: "server_busy", message: "Busy.", retry_after: 7 });
  w.tab.schedule(0);
  await w.clock.settle();
  assert.equal(w.tab.pushEnded.get()?.stop, "busy");
  // From the press on, the push runs stop before their request, unanswered.
  await stuckBeforeSending(w);
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.advance(10 * 60_000, () => !!run.done);
  assert.equal(run.done?.at, t0 + quietMs);
  assert.ok(w.tab.pushRuns > 1, "a push run began after the press");
  failedWith(run, t("ntp_server_error_unreachable"));
});

test("a push in flight at the press refused just after it, before the push asked for at once began: that push is not put off by the refusal's backoff", async () => {
  const w = await world();
  await journal(w);
  const refuse = () => json(400, { error: "invalid_request", message: "Bad fact." });
  const first = held(refuse);
  server.push = first.handler;
  w.tab.schedule(0);
  await w.clock.settle();
  assert.equal(server.pushes.length, 1, "a push in flight");
  server.push = refuse;
  // The barrier's push at once is due, but its turn has not come when the push in flight is refused.
  const schedule = w.tab.schedule.bind(w.tab);
  let barrierAsked = false;
  w.tab.schedule = (delay: number) => {
    schedule(delay);
    if (barrierAsked || delay !== 0) return;
    barrierAsked = true;
    w.clock.held = true;
    first.release();
  };
  const run = press(w);
  const t0 = w.clock.now();
  await w.clock.settle();
  assert.equal(barrierAsked, true);
  assert.equal(running(run), true, "the refusal in flight at the capture is not the export's");
  w.clock.held = false;
  await w.clock.advance(10 * 60_000, () => !!run.done);
  assert.equal(server.pushes.length, 2);
  assert.equal(run.done?.at, t0, "the push after the capture went at once, and was refused");
  failedWith(run, webText("push_refused", "Bad fact."));
  assert.equal(server.exports.length, 0, "no export");
});

test("the server busy or limiting every push: the barrier fails at 2 minutes, with no POST", async () => {
  for (const [status, error] of [[503, "server_busy"], [429, "rate_limited"]] as const) {
    const w = await world();
    await journal(w);
    server.push = () => json(status, { error, message: "Try later.", retry_after: 7 });
    const run = press(w);
    const t0 = w.clock.now();
    await w.clock.advance(10 * 60_000, () => !!run.done);
    assert.ok(server.pushes.length > 10, "pushed again after each retry_after");
    assert.equal(run.done?.at, t0 + quietMs);
    failedWith(run, t("ntp_server_error_busy"));
    assert.equal(server.exports.length, 0, "no export");
  }
});

test("offline OPML export retries with backoff, then fails at two minutes without exporting unacknowledged changes", async () => {
  const w = await world();
  await journal(w);
  server.push = () => {
    throw new TypeError("fetch failed");
  };
  const run = press(w, "opml");
  await w.clock.advance(119_000);
  assert.ok(running(run));
  assert.deepEqual(server.pushes.map(({ at }) => (at - run.started) / 1000), [0, 2, 6, 14, 30, 62]);
  assert.equal(server.exports.length, 0);
  await w.clock.advance(1_000);
  assert.deepEqual(run.downloads, []);
  failedWith(run, t("ntp_server_error_unreachable"));
  assert.equal(w.tab.connection.get(), "unreachable");
  assert.equal(server.exports.length, 0, "no export");
});

test("definite blockers fail at once with the reason, and no POST", async (s) => {
  const cases: [string, (w: World) => Promise<void> | void, string][] = [
    [
      "an entry up to the mark waits for a dependency",
      (_w) => void (server.push = (ops) => json(200, { head: cursor, install_watermark: 0, results: ops.map((o) => ({ install_seq: o.install_seq, status: "dependency_missing", missing: ["f"] })) })),
      webText("waiting_for_restore"),
    ],
    ["a push begun after the capture is too large, alone", (_w) => void (server.push = () => json(413, { error: "payload_too_large", message: "Too large." })), webText("changes_too_large")],
    ["a push begun after the capture is refused as invalid", (_w) => void (server.push = () => json(400, { error: "invalid_request", message: "Bad fact." })), webText("push_refused", "Bad fact.")],
    ["pushes are paused for a newer server", (_w) => void (server.push = (ops) => json(200, { head: cursor, install_watermark: 0, results: ops.map((o) => ({ install_seq: o.install_seq, status: "version_unsupported" })) })), webText("pushes_paused_version")],
  ];
  for (const [name, arrange, message] of cases) {
    await s.test(name, async () => {
      const w = await world();
      await journal(w);
      arrange(w);
      const run = press(w);
      const t0 = w.clock.now();
      await w.clock.settle();
      assert.equal(run.done?.at, t0, "at once");
      failedWith(run, message);
      assert.equal(server.exports.length, 0, "no export");
    });
  }
  const changes: [string, (w: World) => Promise<unknown>, string][] = [
    ["another tab takes a successor (a restore)", (w) => updateInstallation(w.db, w.account, (r) => (r.successor = { install_id: crypto.randomUUID(), instance_nonce: crypto.randomUUID() })), t("ntp_server_status_restoring_sum")],
    ["the installation is replaced", (w) => updateInstallation(w.db, w.account, (r) => (r.install_id = crypto.randomUUID())), t("ntp_server_status_restoring_sum")],
    ["another tab pauses pushes", (w) => updateInstallation(w.db, w.account, (r) => (r.paused = "lineage_unknown")), webText("lineage_unknown")],
  ];
  for (const [name, change, message] of changes) {
    await s.test(name, async () => {
      const w = await world();
      await journal(w);
      server.push = never;
      const run = press(w);
      await w.clock.settle();
      assert.equal(running(run), true);
      await change(w);
      notifyCommitted(w);
      const t1 = w.clock.now();
      await w.clock.settle();
      assert.equal(run.done?.at, t1, "at once");
      failedWith(run, message);
      assert.equal(server.exports.length, 0, "no export");
    });
  }
  await s.test("signing out, or closing the dialog, ends it at once without a word", async () => {
    for (const end of [(_run: ReturnType<typeof press>) => endGeneration(), (run: ReturnType<typeof press>) => run.abort.abort()]) {
      const w = await world();
      await journal(w);
      server.push = never;
      const run = press(w);
      await w.clock.settle();
      end(run);
      notifyCommitted(w);
      await w.clock.settle();
      assert.ok(run.done && aborted(run.done.err), `ended without an Export error: ${String(run.done?.err)}`);
      assert.equal(server.exports.length, 0, "no export");
      assert.deepEqual(run.downloads, []);
    }
  });
});

test("a refusal or an unsendable change from before the press does not fail an export whose changes then go through; pressing again after a failure works", async () => {
  const w = await world();
  await journal(w);
  // Before the press: a push refused, and one too large.
  server.push = () => json(400, { error: "invalid_request", message: "Bad fact." });
  w.tab.schedule(0);
  await w.clock.settle();
  assert.equal(w.tab.refused.get(), "Bad fact.");
  server.push = () => json(413, { error: "payload_too_large", message: "Too large." });
  w.tab.schedule(0);
  await w.clock.settle();
  assert.equal(w.tab.unsendable.get(), true);
  // The press: now the server takes it.
  server.push = answer();
  const run = press(w);
  await w.clock.advance(1_000, () => !!run.done);
  assert.ok(run.done?.ok, `exported: ${String(run.done?.err)}`);
  assert.equal(server.exports[0]!.acked, 1);

  // A failure (a refusal after the press), then the press again once the server takes it.
  await journal(w);
  server.push = () => json(400, { error: "invalid_request", message: "Bad fact." });
  const failed = press(w);
  await w.clock.settle();
  failedWith(failed, webText("push_refused", "Bad fact."));
  server.push = answer();
  const again = press(w);
  await w.clock.advance(1_000, () => !!again.done);
  assert.ok(again.done?.ok);
  assert.equal(again.flushes, 1, "the press starts over with the player's flush");
  assert.equal(server.exports.at(-1)!.acked, 2);
});

test("registration, a cursor or a recovery interrupted, then finished by another tab: the export goes on", async (s) => {
  const interruptions: [string, (r: Parameters<Parameters<typeof updateInstallation>[2]>[0]) => void, (r: Parameters<Parameters<typeof updateInstallation>[2]>[0]) => void][] = [
    ["registration", (r) => (r.registered = false), (r) => (r.registered = true)],
    ["the cursor", (r) => (r.cursor = null), (r) => (r.cursor = cursor)],
    // A recovery after a restore that this tab cannot finish (its server answers 404 to the finish).
    ["a recovery", (r) => (r.recovery = { recovery_id: crypto.randomUUID(), opened: true, finished: false }), (r) => (r.recovery = { ...r.recovery!, finished: true })],
  ];
  for (const [name, interrupt, finish] of interruptions) {
    await s.test(name, async () => {
      const w = await world();
      await journal(w);
      await updateInstallation(w.db, w.account, interrupt);
      const run = press(w);
      await w.clock.advance(30_000);
      assert.equal(running(run), true);
      assert.equal(server.exports.length, 0, "no export");
      const b = await otherTab(w);
      await updateInstallation(w.db, w.account, finish);
      b.schedule(0);
      await w.clock.settle();
      assert.equal(server.exports.length, 1);
      assert.equal(server.exports[0]!.acked, 1);
    });
  }
});

test("409 export_busy: the named export is followed until it ends, never downloaded, and the export asked for again, without a new barrier", async () => {
  const w = await world();
  await journal(w);
  const other = job("other", "building", { kind: "opml", file_name: "nottennapod-feeds-2026-11-29.opml" });
  server.postExport = (n) => (n === 1 ? json(409, { error: "export_busy", message: "Another export of this account is being made.", export: other, retry_after: 2 }) : json(200, { export: job("mine", "building") }));
  let otherPolls = 0;
  server.status = (id) => {
    if (id === "other") return json(200, { export: ++otherPolls < 3 ? other : { ...other, status: "ready" } });
    return json(200, { export: job(id, "ready") });
  };
  const run = press(w);
  await w.clock.advance(60_000, () => !!run.done);
  assert.equal(otherPolls, 3, "polled every retry_after until it was no longer building");
  assert.equal(server.exports.length, 2, "asked again");
  assert.equal(server.exports[1]!.at - server.exports[0]!.at, 6_000);
  assert.equal(run.flushes, 1, "one barrier");
  assert.equal(server.pushes.length, 1);
  assert.deepEqual(run.downloads, [{ url: fileURL("mine"), name: "NotTennaPodBackup-2026-11-29.db" }]);
  assert.ok(!server.files.some((f) => f.id === "other"), "the other export's file is never read");
});

test("the job: polled while building; a failed one, a file gone (410) and a job gone (404) are the Export error with the server's message; a busy or unreachable server is asked again", async (s) => {
  await s.test("building, then ready", async () => {
    const w = await world();
    server.status = (id, n) => json(200, { export: job(id, n < 3 ? "building" : "ready", { kind: "opml", file_name: "nottennapod-feeds-2026-11-29.opml" }) });
    const run = press(w, "opml");
    await w.clock.advance(10_000, () => !!run.done);
    assert.deepEqual(server.exports.map((x) => x.body), [{ kind: "opml", utc_offset_minutes: 345 }]);
    assert.equal(server.statuses.length, 3);
    assert.equal(run.done?.at! - server.exports[0]!.at, 3_000, "a poll a second");
    assert.deepEqual(run.downloads, [{ url: fileURL("e1"), name: "nottennapod-feeds-2026-11-29.opml" }]);
  });
  const failures: [string, () => void, string][] = [
    ["failed", () => void (server.status = (id) => json(200, { export: job(id, "failed", { reason: "insufficient_space", message: "Not enough space." }) })), "Not enough space."],
    ["expired", () => void (server.file = () => json(410, { error: "export_expired", message: "This export has expired. Export again." })), "This export has expired. Export again."],
    ["gone", () => void (server.status = () => json(404, { error: "not_found", message: "Not found." })), "Not found."],
  ];
  for (const [name, arrange, message] of failures) {
    await s.test(name, async () => {
      const w = await world();
      arrange();
      const run = press(w);
      await w.clock.advance(10_000, () => !!run.done);
      failedWith(run, message);
      assert.deepEqual(run.downloads, []);
    });
  }
  await s.test("the file check answers as every request: a limit waits its retry_after; a session ended or another account signed in does what it does everywhere", async () => {
    const w = await world();
    const checks: number[] = [];
    server.file = () => {
      checks.push(w.clock.now());
      return checks.length === 1 ? json(429, { error: "rate_limited", message: "Slow down.", retry_after: 3 }) : new Response("S", { status: 206 });
    };
    const run = press(w);
    await w.clock.advance(60_000, () => !!run.done);
    assert.ok(run.done?.ok, `exported: ${String(run.done?.err)}`);
    assert.deepEqual([checks.length, checks[1]! - checks[0]!], [2, 3_000], "checked again after retry_after");
    assert.equal(run.downloads.length, 1);
    let signedOut = 0;
    let changed = 0;
    handlers({ signedOut: () => void signedOut++, accountChanged: () => void changed++ });
    try {
      for (const [reply, expected] of [
        [json(401, { error: "unauthorized", message: "Log in again." }), [1, 0]],
        [json(409, { error: "account_changed", message: "Another account signed in." }), [1, 1]],
      ] as const) {
        const v = await world();
        server.file = () => reply.clone();
        const r = press(v);
        await v.clock.advance(60_000, () => !!r.done);
        assert.deepEqual([signedOut, changed], expected);
        assert.deepEqual(r.downloads, []);
      }
    } finally {
      handlers({ signedOut: () => {}, accountChanged: () => {} });
    }
  });
  await s.test("busy, then unreachable, then answered", async () => {
    const w = await world();
    server.postExport = (n) => (n === 1 ? json(503, { error: "server_busy", message: "Busy.", retry_after: 5 }) : json(200, { export: job("e2", "building") }));
    let polls = 0;
    const status = server.status;
    server.status = (id, n) => {
      if (++polls === 1) throw new TypeError("fetch failed");
      return status(id, n);
    };
    const run = press(w);
    await w.clock.advance(60_000, () => !!run.done);
    assert.equal(server.exports.length, 2);
    assert.equal(server.exports[1]!.at - server.exports[0]!.at, 5_000);
    assert.ok(run.done?.ok);
    assert.deepEqual(run.downloads.map((d) => d.url), [fileURL("e2")]);
  });
  await s.test("unreachable for two minutes: the final retry fits inside the timeout", async () => {
    const w = await world();
    const polls: number[] = [];
    server.status = () => {
      polls.push(w.clock.now());
      throw new TypeError("fetch failed");
    };
    const run = press(w);
    await w.clock.advance(121_000);
    failedWith(run, t("ntp_server_error_unreachable"));
    assert.deepEqual(polls.map((at) => (at - polls[0]!) / 1000), [0, 2, 6, 14, 30, 62, 120]);
    assert.equal(run.done!.at - server.exports[0]!.at, 1_000 + 120_000);
  });
});
