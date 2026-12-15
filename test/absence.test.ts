// The `absence` contract vectors (NotTennaPod-Server contract/vectors/absence.json, copied to
// test/vectors and checked against the server's by contract.test.ts): the web's part of each
// case (PROTOCOL §17.9), run through the pusher the app runs, against a fake server answering
// as the case does. From the server's answer (its reason and day counts) the browser merges
// what is unsent with consent or, with nothing left (the slots it had were consumed),
// reconnects silently; it never asks; and it writes the Synchronization log's line of the
// case's kind with the case's numbers. A request the server lets proceed is pushed as ever, and
// a `lineage_mismatch` is recovered from. The server's side (the running record, the reason and
// counts) and the phones' catch-up form (a pull, a delta or a full snapshot) are not the web's:
// it keeps no replica, so after any absence it reads the current views.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDB } from "../src/journal/db.ts";
import { append, installation, newAuthor } from "../src/journal/journal.ts";
import { pushOnce, type PushResponse } from "../src/journal/pusher.ts";
import type { Absence } from "../src/journal/reconnect.ts";
import { readLog } from "../src/journal/synclog.ts";
import { ApiError, negotiate } from "../src/api/http.ts";
import { cursor, lineage, registered } from "./profile.ts";

interface Case {
  description: string;
  unsent: number;
  expected: { reason?: Absence["reason"] | null; days?: number | null; away_days?: number | null; unavailable_days?: number | null; client?: string; log?: string | null; error?: string };
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = JSON.parse(readFileSync(join(root, "test", "vectors", "absence.json"), "utf8")) as { suite: string; cases: (Case | { running_record: unknown })[] };
const cases = file.cases.filter((c): c is Case => !("running_record" in c));

/** Observed is what the browser did with a case's answer. */
interface Observed {
  /** stopped: the pusher's stop (a lineage mismatch is recovered from by a successor). */
  stopped: string | null;
  /** merged: a push with `merge` consent followed, carrying the unsent changes. */
  merged: number;
  /** proceeded: the first push was acknowledged as ever, without consent. */
  proceeded: boolean;
  /** lines: the Synchronization log's lines. */
  lines: string[];
}

/** check compares what the browser did with what the case expects of a client, and throws when they differ. */
function check(c: Case, o: Observed): void {
  const e = c.expected;
  if (e.error) {
    assert.equal(o.stopped, e.error, `${c.description}: recovered from`);
    return;
  }
  if (e.client === "proceed") {
    assert.ok(o.proceeded && o.merged === 0 && o.lines.length === 0, `${c.description}: proceeds as ever`);
    return;
  }
  assert.equal(o.merged, e.client === "merge" ? c.unsent : 0, `${c.description}: ${e.client}`);
  assert.equal(o.lines.length, 1, `${c.description}: one line`);
  const line = o.lines[0]!;
  if (e.log === "outage") assert.ok(line.startsWith(`The server was unavailable for ${e.unavailable_days} of the ${e.days} days`), `${c.description}: ${line}`);
  else if (e.away_days != null) assert.ok(line.startsWith(`Reconnected after ${e.away_days} days away;`), `${c.description}: ${line}`);
  else assert.ok(line.startsWith("Reconnected;"), `${c.description}: ${line}`);
  if (c.unsent > 0) assert.ok(line.includes(`${c.unsent} change`), `${c.description}: ${line}`);
  else assert.ok(line.includes("nothing was waiting"), `${c.description}: ${line}`);
}

let n = 0;
/**
 * observe runs a case through the pusher: a journal holding the case's unsent
 * changes (or, for a case with none, one change whose slot the server says it
 * consumed), and a server that answers its first push as the case does and
 * takes what comes with consent.
 */
async function observe(c: Case): Promise<Observed> {
  const db = await openDB(indexedDB, `absence-${++n}`);
  const account = crypto.randomUUID();
  await registered(db, account, { cursor: cursor(), lineage });
  const author = await newAuthor(db, account);
  const journaled = Math.max(1, c.unsent);
  for (let k = 0; k < journaled; k++) await append(db, account, author.author_id, { type: "test.note", targets: [], payload: { text: String(k) } });
  const e = c.expected;
  const answer = e.reason ? { reason: e.reason, days: e.days, away_days: e.away_days, unavailable_days: e.unavailable_days, install_watermark: journaled - c.unsent } : null;
  const sent: Record<string, any>[] = [];
  const send = async (body: Record<string, any>): Promise<PushResponse> => {
    sent.push(body);
    if (e.error) throw new ApiError(409, e.error, "Lineage.");
    if (answer && !body.stale) throw new ApiError(410, "history_expired", "Away.", undefined, { error: "history_expired", ...answer });
    const ops = body.operations as { install_seq: number; fact: { op_id: string } }[];
    return { head: cursor(), install_watermark: 0, results: ops.map((o) => ({ install_seq: o.install_seq, status: "accepted", receipt: { op_id: o.fact.op_id, content_hash: "h", outcome: "applied", normalized_time: 0, epoch: 1, seq: 2, index: 0, key_id: "k", mac: "m" } })) };
  };
  let out = await pushOnce(db, account, send);
  const first = out;
  while (out.again) out = await pushOnce(db, account, send);
  const merged = sent.filter((b) => b.stale?.decision === "merge").reduce((k, b) => k + b.operations.length, 0);
  if (answer) assert.equal((await installation(db, account)).reconnecting, true, `${c.description}: until a view brings a fresh stamp`);
  return {
    stopped: first.stopped,
    merged,
    proceeded: !answer && !e.error && first.acknowledged === journaled && !sent[0]!.stale,
    lines: (await readLog(db, account)).map((l) => l.text),
  };
}

test("absence vectors: the browser's reaction and log line for every case, through the pusher", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ protocol: { min: 1, max: 2 } }), { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
  await negotiate();
  assert.equal(file.suite, "absence");
  assert.ok(cases.length >= 25, `${cases.length} cases`);
  const observed = new Map<Case, Observed>();
  for (const c of cases) {
    const o = await observe(c);
    check(c, o);
    observed.set(c, o);
  }

  // The runner fails under each wrong reading of the rule: the same observations, misread.
  const wrong: [string, (c: Case, o: Observed) => Observed][] = [
    ["nothing to send is merged anyway", (c, o) => ({ ...o, merged: c.expected.client === "silent" ? 1 : o.merged })],
    ["unsent changes wait to be asked", (_, o) => ({ ...o, merged: 0 })],
    ["an outage is logged as an absence", (c, o) => ({ ...o, lines: c.expected.log === "outage" ? o.lines.map((l) => `Reconnected after ${c.expected.days} days away; ${l}`) : o.lines })],
    ["the outage's line counts away days as down", (c, o) => ({ ...o, lines: o.lines.map((l) => l.replace(`unavailable for ${c.expected.unavailable_days} `, `unavailable for ${c.expected.away_days} `)) })],
    ["the absence's line counts every day as away", (c, o) => ({ ...o, lines: o.lines.map((l) => l.replace(`after ${c.expected.away_days} days`, `after ${c.expected.days} days`)) })],
    ["a lineage mismatch is pushed on", (_, o) => ({ ...o, stopped: o.stopped === "lineage_mismatch" ? null : o.stopped })],
  ];
  for (const [name, misread] of wrong) {
    assert.ok([...observed].some(([c, o]) => {
      try {
        check(c, misread(c, o));
        return false;
      } catch {
        return true;
      }
    }), `the runner passes the wrong reading "${name}"`);
  }
});
