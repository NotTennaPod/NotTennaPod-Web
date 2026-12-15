// Pushing the journal (PROTOCOL §6.4 rules, as phones push): contiguous
// install_seq from the acknowledged prefix, receipts stored durably, gaps
// repaired from the server's watermark, dependency_missing waited for,
// version_unsupported pausing pushes while reads continue, and facts above
// the unframed bound sent in parts, one part per request. In protocol 2 a
// push presents the stamp and the consent the journal's state calls for, a
// `late` change is sent again with `merge` consent at once, and an absence
// (`410 history_expired`) is reconnected from (PROTOCOL §17.7, §17.9).
import { ApiError, protocolVersion } from "../api/http.ts";
import { resplit } from "../app/actions.ts";
import { req, tx, type EntryRow, type InstallationRow, type Receipt } from "./db.ts";
import { acknowledge, framingOf, markWaiting, maxFactBytes, maxUnframedFactBytes, recordParts, replaceEntry, unsent } from "./journal.ts";
import { lateLine, reconnect, retireConsumed, type Absence } from "./reconnect.ts";
import { addLog } from "./synclog.ts";
import { base64url, canonical, contentHash, jsonBytes, utf8 } from "./jcs.ts";

export interface PushResult {
  install_seq: number;
  status: string;
  receipt?: Receipt;
  missing?: string[];
  parts_present?: number[];
  /** receipt_expired: a consumed slot whose receipt the server no longer keeps (PROTOCOL §17.7). */
  receipt_expired?: boolean;
}

export interface PushResponse {
  head: string;
  install_watermark: number;
  results: PushResult[];
}

export interface Bounds {
  max_operations: number;
  max_request_bytes: number;
  max_unframed_fact_bytes: number;
  max_part_bytes: number;
  max_part_count: number;
  max_framed_fact_bytes?: number; // absent: max_part_count parts
}

export const defaultBounds: Bounds = {
  max_operations: 500,
  max_request_bytes: 4 << 20,
  max_unframed_fact_bytes: maxUnframedFactBytes,
  max_part_bytes: 256 << 10,
  max_part_count: 64,
  max_framed_fact_bytes: maxFactBytes,
};

export type Transport = (body: Record<string, unknown>) => Promise<PushResponse>;

export interface PushOutcome {
  acknowledged: number;
  remaining: number;
  waiting: string[] | null; // dependencies the server waits for
  /** too_large: an unsent entry no request can carry (an action that cannot be split, or an operation over the request bound, or one the server refused as too large, alone); it and the entries after it are kept. */
  stopped: null | "paused" | "no_cursor" | "unregistered" | "conflict" | "lineage_mismatch" | "lineage_unknown" | "too_large";
  partsStored?: boolean; // a framed fact made progress
  again?: boolean; // the server's answer calls for another push at once (a late change, an absence, an expired receipt)
  reconnected?: boolean; // the server said this browser was away (PROTOCOL §17.9): the views read what changed
}

/**
 * decodeCursor reads a cursor's lineage and position. A cursor is strict
 * base64url of exactly the canonical JSON of {log_id, epoch, seq, digest}
 * (PROTOCOL §3.2); anything else is refused, so a malformed head never
 * becomes a receipt's lineage.
 */
export function decodeCursor(cursor: string): { log_id: string; epoch: number; seq: number } {
  const refuse = (): never => {
    throw new Error("journal: the server's cursor is not a contract-v1 cursor");
  };
  if (!/^[A-Za-z0-9_-]*$/.test(cursor) || cursor.length % 4 === 1) refuse();
  const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
  if (base64url(bytes) !== cursor) refuse(); // non-zero unused trailing bits
  let json = "";
  let v: Record<string, unknown> = {};
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    v = JSON.parse(json) as Record<string, unknown>;
  } catch {
    refuse();
  }
  const ok =
    typeof v === "object" && v !== null && !Array.isArray(v) &&
    Object.keys(v).length === 4 &&
    typeof v.log_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.log_id) &&
    Number.isSafeInteger(v.epoch) && (v.epoch as number) >= 0 &&
    Number.isSafeInteger(v.seq) && (v.seq as number) >= 0 &&
    typeof v.digest === "string" && /^[0-9a-f]{64}$/.test(v.digest) &&
    canonical(v) === json; // exactly the canonical bytes: member order, no whitespace, no duplicates
  if (!ok) refuse();
  return { log_id: v.log_id as string, epoch: v.epoch as number, seq: v.seq as number };
}

/** sendable tells whether a fact of this many canonical bytes fits the server's framing bounds. */
const sendable = (size: number, bounds: Bounds) => Math.ceil(size / bounds.max_part_bytes) <= bounds.max_part_count && size <= (bounds.max_framed_fact_bytes ?? Infinity);

async function partsOf(db: IDBDatabase, e: EntryRow, bounds: Bounds): Promise<{ transaction_id: string; present: number[]; hash: string; parts: Uint8Array[] }> {
  const bytes = utf8(canonical(e.fact));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += bounds.max_part_bytes) parts.push(bytes.subarray(i, i + bounds.max_part_bytes));
  const f = await framingOf(db, e.account_id, e.install_seq);
  if (!f) throw new Error("journal: the entry is gone");
  return { transaction_id: f.transaction_id, present: f.present, hash: await contentHash(e.fact), parts };
}

/**
 * oneRequest asks journal.unsent for entries while one request could still
 * carry another: fewer than `operations`, and fewer than `bytes` of facts as
 * JSON (each character a byte at least, so never fewer bytes than counted).
 */
function oneRequest(operations: number, bytes: number): (front: EntryRow[]) => boolean {
  let read = 0;
  let size = 0;
  return (front) => {
    for (; read < front.length; read++) size += JSON.stringify(front[read]!.fact).length;
    return front.length < operations && size <= bytes;
  };
}

/**
 * consentOf is the consent an entry is pushed with (PROTOCOL §17.7, §17.9):
 * its own (`merge` for a late or reconnected change, `discard` for one Use the
 * server's library discards), else `merge` while a reconnection is under way.
 */
export function consentOf(inst: InstallationRow, e: EntryRow): "merge" | "discard" | undefined {
  return e.stale ?? (inst.reconnecting ? "merge" : undefined);
}

/**
 * pushBody is a push as it is sent: the installation's cursor and
 * acknowledged prefix, the operations, and the secrets of the entries they
 * carry beside them (PROTOCOL §7.2); in protocol 2 the stamp a view last
 * brought and the consent of the entries it carries, which all share it
 * (PROTOCOL §17.8, §17.9).
 */
function pushBody(inst: InstallationRow, operations: Record<string, unknown>[], carried: EntryRow[]): Record<string, unknown> {
  const body: Record<string, unknown> = { cursor: inst.cursor, install_id: inst.install_id, acked_install_seq: inst.acked_install_seq, operations };
  const secrets = carried.flatMap((e) => e.secrets ?? []);
  if (secrets.length) body.secrets = secrets;
  if (protocolVersion() >= 2) {
    if (inst.sync_stamp) body.sync_stamp = inst.sync_stamp.stamp;
    const decision = carried.length ? consentOf(inst, carried[0]!) : undefined;
    if (decision) body.stale = { decision, through_install_seq: carried[carried.length - 1]!.install_seq };
  }
  return body;
}

const wholeOperation = (e: EntryRow) => ({ install_seq: e.install_seq, fact: e.fact });

/**
 * wholePush is the push of the whole facts at the front of pending: as many
 * as fit `limit` bytes of body, everything in it measured (the envelope, each
 * operation and the secrets beside it), at most maxOperations, all with the
 * first's consent (a push carries one), and none from a fact sent in parts on.
 * Null when not even the first fits.
 */
function wholePush(inst: InstallationRow, pending: EntryRow[], limit: number, maxOperations: number, maxUnframed: number): Record<string, unknown> | null {
  const bodyOf = (n: number) => {
    const sent = pending.slice(0, n);
    return pushBody(inst, sent.map(wholeOperation), sent);
  };
  // The body's size as JSON writes it: the empty push, then each operation and
  // each secret with its comma (the first secret with the `,"secrets":[]` member).
  let bytes = jsonBytes(bodyOf(0));
  let secrets = 0;
  let n = 0;
  const decision = pending.length ? consentOf(inst, pending[0]!) : undefined;
  for (const e of pending) {
    if (n >= maxOperations || consentOf(inst, e) !== decision || utf8(canonical(e.fact)).length > maxUnframed) break;
    const own = e.secrets ?? [];
    const size = jsonBytes(wholeOperation(e)) + (n > 0 ? 1 : 0) + own.reduce((k, x, i) => k + jsonBytes(x) + (secrets + i > 0 ? 1 : 13), 0);
    if (bytes + size > limit) break;
    bytes += size;
    secrets += own.length;
    n++;
  }
  // The body itself is the verdict.
  while (n > 0 && jsonBytes(bodyOf(n)) > limit) n--;
  return n > 0 ? bodyOf(n) : null;
}

/**
 * Committed is told after the push's results are committed to the journal
 * (receipts and the acknowledged prefix, stored parts, a dependency waited
 * for), so waits on the durable journal read them then (Sync.acknowledgedThrough).
 */
export type Committed = () => void;

/**
 * pushOnce sends one request of the account's unacknowledged entries and
 * records the results. Call it again while it acknowledges or stores parts.
 */
export async function pushOnce(db: IDBDatabase, account: string, send: Transport, bounds: Bounds = defaultBounds, committed: Committed = () => {}): Promise<PushOutcome> {
  // The installation and the front of what it has unsent, read together: as much as one request can carry.
  const read = await tx(db, ["installations", "journal"], "readonly", async (t) => {
    const inst = (await req(t.objectStore("installations").get(account))) as InstallationRow | undefined;
    if (!inst || !inst.registered) return null;
    return { inst, ...(await unsent(t, inst, oneRequest(bounds.max_operations, bounds.max_request_bytes))) };
  });
  const out: PushOutcome = { acknowledged: 0, remaining: 0, waiting: null, stopped: null };
  if (!read) return { ...out, stopped: "unregistered" };
  const { inst, front: pending, count } = read;
  out.remaining = count;
  if (count === 0) return out;
  if (inst.paused) return { ...out, stopped: "paused" };
  if (!inst.cursor) return { ...out, stopped: "no_cursor" };

  // One request: whole facts in slot order, or one part of a framed fact.
  const first = pending[0]!;
  const size = utf8(canonical(first.fact)).length;
  let body: Record<string, unknown> | null;
  if (size > bounds.max_unframed_fact_bytes) {
    if (!sendable(size, bounds)) {
      // An action an earlier version journaled as one fact, before list actions
      // were split: it becomes the facts this version journals for it, in its
      // place, and is sent as they are. One that cannot be split is kept, and
      // so is everything after it; the tab says the changes cannot be sent.
      const parts = resplit(first.fact);
      if (!parts || !(await replaceEntry(db, account, first, parts))) return { ...out, stopped: "too_large" };
      return pushOnce(db, account, send, bounds, committed);
    }
    const { transaction_id, present, hash, parts } = await partsOf(db, first, bounds);
    const index = parts.findIndex((_, i) => !present.includes(i));
    const i = index < 0 ? parts.length - 1 : index;
    const part = { transaction_id, part_index: i, part_count: parts.length, content_hash: hash, data: base64url(parts[i]!) };
    body = pushBody(inst, [{ install_seq: first.install_seq, part }], [first]);
    if (jsonBytes(body) > bounds.max_request_bytes) body = null;
  } else body = wholePush(inst, pending, bounds.max_request_bytes, bounds.max_operations, bounds.max_unframed_fact_bytes);
  // Not even the first operation fits a request: it is kept, and so is
  // everything after it (slots are sent in order); the tab says so.
  if (!body) return { ...out, stopped: "too_large" };
  let res: PushResponse;
  try {
    res = await send(body);
  } catch (e) {
    if (e instanceof ApiError) {
      // One operation (a fact or a part) the server refuses as too large, alone: no
      // request can carry it to this server. It is kept, and so is everything after it.
      if (e.status === 413 && (body.operations as unknown[]).length === 1) return { ...out, stopped: "too_large" };
      switch (e.code) {
        case "lineage_mismatch":
          return { ...out, stopped: "lineage_mismatch" };
        case "lineage_unknown":
          await answerFor(db, account, inst.install_id, (r) => void (r.paused = "lineage_unknown"));
          return { ...out, stopped: "lineage_unknown" };
        case "installation_superseded":
          return { ...out, stopped: "conflict" };
        case "history_expired":
          // Away, an outage or a cursor below the log floor (PROTOCOL §17.9): merged by itself, never asked.
          if (protocolVersion() < 2) break;
          await reconnect(db, account, inst.install_id, e.body as unknown as Absence);
          committed();
          return { ...out, again: true, reconnected: true };
      }
    }
    throw e;
  }
  const lineage = decodeCursor(res.head);
  let partsStored = false;
  const receipts: { install_seq: number; receipt: Receipt }[] = [];
  const expired: number[] = [];
  for (const r of res.results) {
    switch (r.status) {
      case "accepted":
      case "duplicate":
        if (r.receipt) receipts.push({ install_seq: r.install_seq, receipt: r.receipt });
        else if (r.receipt_expired) expired.push(r.install_seq);
        break;
      case "late":
        // A change older than the server's window (PROTOCOL §17.7): sent again at once with `merge` consent, logged once.
        if (covers(body.stale, r.install_seq)) {
          out.waiting = []; // late although the push carried consent for it: a fault, kept for diagnosis
          break;
        }
        await late(db, account, inst.install_id, r.install_seq);
        committed();
        out.again = true;
        break;
      case "part_stored":
        await recordParts(db, account, inst.install_id, r.install_seq, r.parts_present ?? []);
        committed();
        partsStored = true;
        break;
      case "dependency_missing":
        out.waiting = r.missing ?? [];
        await markWaiting(db, account, r.install_seq, out.waiting);
        committed();
        break;
      case "version_unsupported":
        await answerFor(db, account, inst.install_id, (row) => void (row.paused = "version_unsupported"));
        out.stopped = "paused";
        break;
      case "gap":
        // The server consumed less than we believe: push again from its watermark.
        await answerFor(db, account, inst.install_id, (row) => {
          row.acked_install_seq = Math.min(row.acked_install_seq, res.install_watermark);
        });
        break;
      case "installation_conflict":
        out.stopped = "conflict";
        break;
      case "invalid_part":
        break;
      default: // op_id_conflict: another fact holds this ID; a bug, kept for diagnosis
        out.waiting = [];
    }
  }
  if (receipts.length) {
    await acknowledge(db, account, receipts, lineage, inst.install_id);
    committed();
    out.acknowledged = receipts.length;
  }
  if (expired.length) {
    // An accepted change whose receipt the server no longer keeps (PROTOCOL §17.7): the server holds it; it is retired.
    await answerFor(db, account, inst.install_id, (row, t) => retireConsumed(t.objectStore("journal"), row, (seq) => expired.includes(seq)), ["journal"]);
    committed();
    out.again = true;
  }
  out.remaining -= receipts.length + expired.length;
  out.partsStored = partsStored;
  return out;
}

/**
 * answerFor applies a push's answer to the installation row (and `stores`
 * beside it, in the same transaction) only while the row is still the
 * installation the push was sent as: a late answer to an earlier one (the
 * profile took a successor, or moved to another library, meanwhile) changes
 * nothing.
 */
async function answerFor(
  db: IDBDatabase,
  account: string,
  installId: string,
  change: (row: InstallationRow, t: IDBTransaction) => unknown,
  stores: string[] = [],
): Promise<void> {
  await tx(db, ["installations", ...stores], "readwrite", async (t) => {
    const insts = t.objectStore("installations");
    const row = (await req(insts.get(account))) as InstallationRow | undefined;
    if (!row || row.install_id !== installId) return;
    await change(row, t);
    await req(insts.put(row));
  });
}

/**
 * late records a `late` answer to slot installSeq of installId: the change is
 * pushed again with `merge` consent, and the log says a change older than 30
 * days was merged, once (another tab may have recorded it). An entry that
 * already has a consent keeps it.
 */
async function late(db: IDBDatabase, account: string, installId: string, installSeq: number): Promise<void> {
  await tx(db, ["journal", "log"], "readwrite", async (t) => {
    const journal = t.objectStore("journal");
    const e = (await req(journal.get([account, installSeq]))) as EntryRow | undefined;
    // A consent the entry already has stands: Use the server's library's discard is never turned into a merge.
    if (!e || e.install_id !== installId || e.receipt || e.stale) return;
    await req(journal.put({ ...e, stale: "merge" }));
    await addLog(t, { account_id: account, time: Date.now(), kind: "late", text: lateLine(1) });
  });
}

/** covers tells whether a consent merges the slot. */
function covers(stale: unknown, installSeq: number): boolean {
  const c = stale as { decision?: string; through_install_seq?: number } | null | undefined;
  return c?.decision === "merge" && (c.through_install_seq ?? 0) >= installSeq;
}

/** keepaliveBytes is the most a push sent as the page goes may carry: browsers allow a page's keepalive requests 64 KiB of body in all. */
export const keepaliveBytes = 60 << 10;

/**
 * leavingPush is the push a page going away sends with keepalive: the
 * journal's unsent facts as any push sends them (the same slots, op IDs and
 * author chain), whole, as many from the front as fit `limit` bytes of body,
 * in order. Null when there is nothing to send, or a push could not be sent
 * now (paused, no cursor, or a handoff or a restore's recovery goes first).
 * The facts stay journaled until a push's answer acknowledges them.
 */
export function leavingPush(db: IDBDatabase, account: string, limit = keepaliveBytes): Promise<Record<string, unknown> | null> {
  return tx(db, leavingStores, "readonly", (t) => leavingPushIn(t, account, limit));
}

/** The stores leavingPushIn reads. */
export const leavingStores = ["installations", "journal"];

/**
 * leavingPushIn is leavingPush read in t (which must include leavingStores): in
 * the transaction that journals a checkpoint, it is the departure's push with
 * that checkpoint, ready when its commit is (Player's `prepared`).
 */
export async function leavingPushIn(t: IDBTransaction, account: string, limit = keepaliveBytes): Promise<Record<string, unknown> | null> {
  const inst = (await req(t.objectStore("installations").get(account))) as InstallationRow | undefined;
  if (!inst || !inst.registered || inst.paused || !inst.cursor || inst.successor || (inst.recovery && !inst.recovery.finished)) return null;
  const { front } = await unsent(t, inst, oneRequest(defaultBounds.max_operations, limit));
  return wholePush(inst, front, limit, defaultBounds.max_operations, defaultBounds.max_unframed_fact_bytes);
}

/** pushAll pushes until nothing more can be pushed now; `reconnected` tells whether any of its pushes met an absence. */
export async function pushAll(db: IDBDatabase, account: string, send: Transport, bounds: Bounds = defaultBounds, committed?: Committed): Promise<PushOutcome> {
  let last: PushOutcome = { acknowledged: 0, remaining: 0, waiting: null, stopped: null };
  let reconnected = false;
  for (let i = 0; i < 200; i++) {
    last = await pushOnce(db, account, send, bounds, committed);
    reconnected ||= !!last.reconnected;
    const progressed = last.acknowledged > 0 || last.partsStored || last.again || last.remaining === 0;
    if (last.stopped || last.waiting || last.remaining === 0 || !progressed) break;
  }
  return { ...last, reconnected };
}
