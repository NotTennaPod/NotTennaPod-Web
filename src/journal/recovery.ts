// Recovery after a server restore (PROTOCOL §6.11, §12):
// the browser keeps no library replica, so it is a recovery source only for
// the entries it holds with receipts of the lost timeline, kept aside when it
// took a successor installation. It opens a recovery, asks which of them the
// restored server lacks, uploads those with their original receipts (and the
// secrets they carry), and finishes. Nothing acknowledged is pushed again as a
// new write. Every step is idempotent by ID, so a reload resumes where it
// stopped; the recovery's ID is recorded before the first request.
//
// In protocol 2 (PROTOCOL §17.14, "Merging after a restore") it first asks
// the read-only inventory preview what each entry is to the restored server:
// one it lacks that can still join its place is uploaded as above; one it
// lacks that can't (`before_floor`), and one it holds refused, are sent again
// by the journal as late changes with `merge` consent (same ID and content);
// one it holds admitted needs nothing; a conflict is kept. What became of each
// is told by the answers it gets, and the Synchronization log keeps the outcome.
import { ApiError, protocolVersion } from "../api/http.ts";
import { w, wp } from "../i18n.ts";
import { req, tx, type EntryRow, type InstallationRow, type Receipt, type Secret } from "./db.ts";
import { awaitingOutcome, keptForOutcome, refusedBefore, requeue, updateInstallation } from "./journal.ts";
import { describe } from "./changes.ts";
import { addLog } from "./synclog.ts";
import { formatAbbrev } from "../ui/format.ts";
import { base64url, canonical, contentHash, jsonBytes, utf8 } from "./jcs.ts";
import { defaultBounds, type Bounds } from "./pusher.ts";
import { uuid } from "../util/random.ts";

export interface RecoveryResult {
  kind: string;
  id: string;
  status: string;
  missing?: string[];
  parts_present?: number[];
  /** A preview's answer (PROTOCOL §17.14): what the server's archive holds under the ID, and whether an upload would be refused by the floor. */
  archive?: "unknown" | "admitted" | "rejected" | "held" | "conflict";
  before_floor?: boolean;
}

export interface RecoveryTransport {
  /** snapshot opens (or resumes) the recovery: POST /v1/snapshot in mode "recovery". */
  snapshot(body: Record<string, unknown>): Promise<unknown>;
  inventory(body: Record<string, unknown>): Promise<{ results: RecoveryResult[] }>;
  upload(body: Record<string, unknown>): Promise<{ head?: string; results: RecoveryResult[] }>;
  finish(body: Record<string, unknown>): Promise<unknown>;
}

/** RecoveryState is what this browser still holds for a recovery: entries to send, and entries the server will never take. */
export interface RecoveryState {
  done: boolean;
  recovered: number;
  pending: number;
  problems: number;
}

/**
 * tooLarge marks an entry no upload request can hold: with its signed receipt
 * (whose sort values can list the whole queue, PROTOCOL §7.6) and its
 * secrets, its own request (measured as sent), or for a framed fact every
 * legal partition into parts, is over the server's request limit. Signed
 * values are never cut, so it is a problem like the server's refusals.
 */
const tooLarge = "too_large";

/** Problems are final: the entry stays in the browser as evidence and is never sent again (PROTOCOL §6.11, §17.14). */
const problems = new Set(["conflict", "invalid_receipt", "invalid", tooLarge, refusedBefore]);
const recovered = new Set(["joined", "known", "replaced", "have"]);

/** Progress is an attempt's state as it goes: also how many changes it sent again (protocol 2). */
type Progress = RecoveryState & { sentAgain: number };

/** RecoveryEntry is a retained entry, with how its recovery went. */
type RecoveryEntry = EntryRow & {
  /** logged: a problem the Synchronization log has listed. */
  recovery?: { status: string; missing?: string[]; logged?: boolean };
  recovery_framing?: Framing;
};

function receiptOrder(a: RecoveryEntry, b: RecoveryEntry): number {
  const x = a.receipt!, y = b.receipt!;
  return x.epoch - y.epoch || x.seq - y.seq || x.index - y.index || (a.op_id < b.op_id ? -1 : a.op_id > b.op_id ? 1 : 0);
}

/** retained lists the entries recovery still holds; one kept only for its tab's refusal (awaitingOutcome) is done. */
async function retained(db: IDBDatabase, account: string): Promise<RecoveryEntry[]> {
  return tx(db, ["retained"], "readonly", async (t) => {
    const all = (await req(t.objectStore("retained").getAll())) as RecoveryEntry[];
    return all.filter((e) => e.account_id === account && e.receipt && e.recovery?.status !== awaitingOutcome);
  });
}

/**
 * recoveredRow is what a recovered entry leaves: nothing, unless it is a
 * refusal the tab that made it has not shown yet (journal retirement's rule):
 * that stays, out of the recovery's work and counts, until the tab shows it
 * (outcomeShown) or the day is over (retire).
 */
function recoveredRow(row: RecoveryEntry): RecoveryEntry | null {
  if (!keptForOutcome(row, Date.now())) return null;
  const kept: RecoveryEntry = { ...row, recovery: { status: awaitingOutcome } };
  delete kept.secrets; // nothing will be sent again
  delete kept.recovery_framing;
  return kept;
}

async function change(db: IDBDatabase, e: RecoveryEntry, fn: (row: RecoveryEntry) => RecoveryEntry | null): Promise<void> {
  await tx(db, ["retained"], "readwrite", async (t) => {
    const store = t.objectStore("retained");
    const key = [e.account_id, e.install_id, e.install_seq];
    const row = (await req(store.get(key))) as RecoveryEntry | undefined;
    if (!row) return;
    const next = fn(row);
    if (next) await req(store.put(next));
    else await req(store.delete(key)); // recovered: the entry and its secrets go
  });
}

/** recoveryState counts what the browser still holds for recovery. */
export async function recoveryState(db: IDBDatabase, account: string): Promise<RecoveryState> {
  const all = await retained(db, account);
  const bad = all.filter((e) => e.recovery && problems.has(e.recovery.status)).length;
  return { done: all.length === bad, recovered: 0, pending: all.length - bad, problems: bad };
}

/**
 * recover runs the recorded recovery as far as it can now. It returns null
 * when there is none to run. Network and busy errors are thrown, and the
 * caller retries; what was done stays done.
 *
 * A server that answers that the recovery is not open (it lost the session,
 * PROTOCOL §6.11) has it opened again, once per attempt, as the phone opens
 * it on every exchange: every step is idempotent by ID, so the attempt goes on
 * where it was instead of retrying a session that no longer exists.
 */
export async function recover(db: IDBDatabase, account: string, api: RecoveryTransport, bounds: Bounds = defaultBounds, inventoryBound = 2000): Promise<RecoveryState | null> {
  try {
    return await recoverOnce(db, account, api, bounds, inventoryBound);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 400 && e.code === "invalid_request")) throw e;
    await updateInstallation(db, account, (r) => r.recovery && (r.recovery.opened = false));
    return recoverOnce(db, account, api, bounds, inventoryBound);
  }
}

/**
 * openingOf is the request that opens (or resumes) the installation's
 * recovery. The browser reads nothing of the snapshot: its cursor (of the
 * restored lineage, which the successor took) lets the server answer the
 * prefix without a snapshot view, and one item is the least a view's page can
 * hold. It is small, so it is also the recovery's own check before a large
 * body (PROTOCOL §17.20).
 */
export function openingOf(inst: InstallationRow): Record<string, unknown> {
  const opening: Record<string, unknown> = { mode: "recovery", recovery_id: inst.recovery!.recovery_id, install_id: inst.install_id, acked_install_seq: inst.acked_install_seq, limit: 1 };
  if (inst.cursor) opening.cursor = inst.cursor;
  return opening;
}

async function recoverOnce(db: IDBDatabase, account: string, api: RecoveryTransport, bounds: Bounds, inventoryBound: number): Promise<RecoveryState | null> {
  let inst = (await tx(db, ["installations"], "readonly", (t) => req(t.objectStore("installations").get(account)))) as InstallationRow | undefined;
  // A successor handoff still under way has not moved the acknowledged entries
  // aside yet: until it finishes, there is nothing to judge (never "nothing to recover").
  if (!inst?.recovery || inst.recovery.finished || !inst.registered || inst.successor) return null;
  // The evidence this attempt answers for: what arrives later is the next attempt's.
  const attempt = { id: inst.recovery.recovery_id, evidence: inst.recovery.evidence ?? 0 };
  const state: Progress = { done: false, recovered: 0, pending: 0, problems: 0, sentAgain: 0 };
  const open = (await retained(db, account)).filter((e) => !(e.recovery && problems.has(e.recovery.status)));
  if (open.length === 0) {
    // Nothing (left) to send: a recovery with no entries needs no request.
    const counted = await recoveryState(db, account);
    if (inst.recovery.opened) {
      const answer = await api.finish({ recovery_id: inst.recovery.recovery_id, complete: counted.problems === 0 });
      if (protocolVersion() >= 2) await logOutcome(db, account, answer, { ...counted, sentAgain: 0 });
    }
    return { ...counted, done: await finished(db, account, attempt) };
  }
  if (!inst.recovery.opened) {
    try {
      await api.snapshot(openingOf(inst));
    } catch (e) {
      // A recovery opened by an earlier installation of this profile: start a new one under this one.
      if (e instanceof ApiError && e.status === 403) {
        await updateInstallation(db, account, (r) => (r.recovery = { recovery_id: uuid(), opened: false, finished: false }));
      }
      throw e;
    }
    inst = await updateInstallation(db, account, (r) => r.recovery && (r.recovery.opened = true));
  }
  const recoveryId = inst.recovery!.recovery_id;
  open.sort(receiptOrder);
  // 0. Protocol 2: what is each entry to the restored server? Only those it lacks and can join at their place are inventoried and uploaded.
  const joinable = protocolVersion() >= 2 ? await classify(db, account, api, recoveryId, open, state, inventoryBound) : open;

  // 1. Inventory: which entries does the restored server lack?
  const need: RecoveryEntry[] = [];
  const resend: RecoveryEntry[] = [];
  for (let i = 0; i < joinable.length; i += inventoryBound) {
    const batch = joinable.slice(i, i + inventoryBound);
    const res = await api.inventory({
      recovery_id: recoveryId,
      entries: batch.map(inventoryEntry),
    });
    const byId = new Map(res.results.map((r) => [r.id, r.status]));
    for (const e of batch) {
      const status = byId.get(e.op_id);
      if (status === "have") {
        await change(db, e, recoveredRow);
        state.recovered++;
      } else if (status === "conflict") {
        await change(db, e, (row) => ({ ...row, recovery: { status } }));
      } else if (status === "before_floor") resend.push(e); // it can't join its place: sent again as a late change
      else need.push(e);
    }
  }

  // 2. Upload in receipt order, so dependencies come first; entries waiting
  // for a dependency are sent again while a pass makes progress.
  let left = need;
  const final = protocolVersion() >= 2;
  for (let pass = 0; left.length > 0 && pass < 8; pass++) {
    const before = left.length;
    const waiting: RecoveryEntry[] = [];
    for (let i = 0; i < left.length; ) {
      // A request holds what fits by its encoded size: each entry with its
      // complete receipt, and the secrets the batch carries once.
      const batch: RecoveryEntry[] = [];
      const secretIds = new Set<string>();
      let bytes = envelopeBytes;
      let framed = false;
      for (; i < left.length; i++) {
        const e = left[i]!;
        if (utf8(canonical(e.fact)).length > bounds.max_unframed_fact_bytes) {
          if (batch.length === 0) {
            batch.push(e);
            framed = true;
            i++;
          }
          break; // a framed fact goes alone, one part per request (uploadPart sizes its parts)
        }
        const fresh = (e.secrets ?? []).filter((x) => !secretIds.has(x.secret_id));
        const size = jsonBytes({ fact: e.fact, receipt: e.receipt }) + 1 + fresh.reduce((n, x) => n + jsonBytes(x) + 1, 0);
        if (envelopeBytes + size > bounds.max_request_bytes) {
          // The estimate only splits batches: the entry's own request, measured
          // as it would be sent, decides whether any request can hold it.
          if (jsonBytes(factsBody(recoveryId, [e], final)) > bounds.max_request_bytes) {
            await change(db, e, (row) => ({ ...row, recovery: { status: tooLarge } }));
            continue; // never sent: not even a request of its own can hold it
          }
          if (batch.length === 0) {
            batch.push(e);
            i++;
          }
          break; // it goes alone
        }
        if (batch.length >= bounds.max_operations || bytes + size > bounds.max_request_bytes) break;
        batch.push(e);
        for (const x of fresh) secretIds.add(x.secret_id);
        bytes += size;
      }
      if (batch.length === 0) continue; // only entries too large were left
      // The request that ends the pass says this browser has nothing more to upload (protocol 2, PROTOCOL §17.14).
      const last = final && i >= left.length;
      let results: Map<string, RecoveryResult>;
      if (framed) {
        // Part after part until the fact assembles (or the server refuses a part).
        const e = batch[0]!;
        results = await uploadPart(db, api, recoveryId, e, bounds, last);
        for (let k = 0; k < bounds.max_part_count && results.get(e.op_id)?.status === "part_stored"; k++) {
          results = await uploadPart(db, api, recoveryId, e, bounds, last);
        }
      } else results = await uploadFacts(api, recoveryId, batch, last);
      for (const e of batch) {
        const r = results.get(e.op_id);
        const status = r?.status ?? "invalid";
        if (recovered.has(status)) {
          await change(db, e, recoveredRow);
          state.recovered++;
        } else if (problems.has(status)) {
          await change(db, e, (row) => ({ ...row, recovery: { status } }));
        } else if (status === "before_floor") {
          resend.push(e); // it can't join its place after all: sent again as a late change
        } else if (status === "dependency_missing") {
          await change(db, e, (row) => ({ ...row, recovery: { status, missing: r?.missing ?? [] } }));
          waiting.push(e);
        } else waiting.push(e); // part_stored, invalid_part: sent again
      }
    }
    left = waiting;
    if (left.length === before) break; // no progress this pass
  }
  // What the inventory or an upload said can't join its place goes back to the journal, in receipt order.
  if (resend.length) state.sentAgain += await requeue(db, account, resend.sort(receiptOrder), recoveryId);

  const counted = await recoveryState(db, account);
  if (counted.pending === 0) {
    const answer = await api.finish({ recovery_id: recoveryId, complete: counted.problems === 0 });
    if (protocolVersion() >= 2) await logOutcome(db, account, answer, state);
    return { ...counted, recovered: state.recovered, done: await finished(db, account, attempt) };
  }
  // Entries still waiting for a dependency another device may restore: the
  // recovery stays open and is tried again later; the server records progress.
  await api.finish({ recovery_id: recoveryId, complete: false });
  return { ...counted, recovered: state.recovered, done: false };
}

/**
 * finished records an attempt's recovery as done, unless evidence was kept
 * for it after the attempt read what to send: then a new recovery is owed
 * that evidence (the server has this one finished), and the attempt is not done.
 */
async function finished(db: IDBDatabase, account: string, attempt: { id: string; evidence: number }): Promise<boolean> {
  let done = false;
  await updateInstallation(db, account, (r) => {
    if (r.recovery?.recovery_id !== attempt.id) return;
    if ((r.recovery.evidence ?? 0) === attempt.evidence) {
      r.recovery.finished = true;
      done = true;
    } else r.recovery = { recovery_id: uuid(), opened: false, finished: false };
  });
  return done;
}

/** envelopeBytes is the allowance batching makes for a request's own members (its recovery ID, brackets): an estimate, never a verdict. */
const envelopeBytes = 512;

function secretsOf(entries: RecoveryEntry[]): Secret[] {
  const out = new Map<string, Secret>();
  for (const e of entries) for (const s of e.secrets ?? []) out.set(s.secret_id, s);
  return [...out.values()];
}

/** factsBody is the upload request for whole facts, as it is sent: each with its receipt, and their secrets once. */
function factsBody(recoveryId: string, batch: RecoveryEntry[], final = false): Record<string, unknown> {
  const body: Record<string, unknown> = { recovery_id: recoveryId, entries: batch.map((e) => ({ fact: e.fact, receipt: e.receipt as Receipt })) };
  const secrets = secretsOf(batch);
  if (secrets.length) body.secrets = secrets;
  if (final) body.final = true;
  return body;
}

async function uploadFacts(api: RecoveryTransport, recoveryId: string, batch: RecoveryEntry[], final: boolean): Promise<Map<string, RecoveryResult>> {
  const res = await api.upload(factsBody(recoveryId, batch, final));
  return new Map(res.results.filter((r) => r.kind === "fact").map((r) => [r.id, r]));
}

/**
 * Framing is a framed fact's upload in progress: its transaction, the size
 * of its parts (kept with it, so a retry sends the same partition; absent:
 * the bound's, as before it was kept) and the parts the server holds.
 */
interface Framing {
  transaction_id: string;
  present: number[];
  part_bytes?: number;
}

interface Part {
  transaction_id: string;
  part_index: number;
  part_count: number;
  content_hash: string;
  data: string;
}

/** partBody is the upload request for one part of a framed fact, as it is sent: with the fact's receipt and secrets. */
function partBody(recoveryId: string, e: RecoveryEntry, part: Part, final = false): Record<string, unknown> {
  const body: Record<string, unknown> = { recovery_id: recoveryId, entries: [{ part, receipt: e.receipt }] };
  const secrets = secretsOf([e]);
  if (secrets.length) body.secrets = secrets;
  if (final) body.final = true;
  return body;
}

/** base64Length is the length of n bytes in unpadded base64url. */
const base64Length = (n: number) => Math.ceil((n * 4) / 3);

/**
 * fits tells whether every part's request fits the bound when a fact of
 * `length` bytes goes in parts of `size` bytes: the request with empty data,
 * measured once, plus each part's index and count digits and its data.
 */
function fits(base: number, length: number, size: number, bounds: Bounds): boolean {
  const count = Math.ceil(length / size);
  if (size > bounds.max_part_bytes || count > bounds.max_part_count) return false;
  const digits = (n: number) => String(n).length - 1; // over the one digit of the measured 0 and 1
  for (let i = 0; i < count; i++) {
    const data = Math.min(size, length - i * size);
    if (base + digits(i) + digits(count) + base64Length(data) > bounds.max_request_bytes) return false;
  }
  return true;
}

/**
 * partSize is the size of a framed fact's parts: the largest legal one (the
 * fewest parts) whose every request, receipt and secrets included, fits the
 * bound; null when no legal partition fits.
 */
function partSize(recoveryId: string, e: RecoveryEntry, length: number, hash: string, transaction: string, bounds: Bounds): number | null {
  // Measured with `final`, which a request may carry.
  const base = jsonBytes(partBody(recoveryId, e, { transaction_id: transaction, part_index: 0, part_count: 1, content_hash: hash, data: "" }, true));
  for (let count = Math.ceil(length / bounds.max_part_bytes); count <= bounds.max_part_count; count++) {
    const size = Math.ceil(length / count);
    if (fits(base, length, size, bounds)) return size;
  }
  return null;
}

/**
 * uploadPart sends the next missing part of a fact above the unframed bound,
 * with its receipt, in parts small enough for the request bound. A framing
 * whose parts no longer fit is started again; a fact no legal partition can
 * carry is too large.
 */
async function uploadPart(db: IDBDatabase, api: RecoveryTransport, recoveryId: string, e: RecoveryEntry, bounds: Bounds, final: boolean): Promise<Map<string, RecoveryResult>> {
  const bytes = utf8(canonical(e.fact));
  const hash = await contentHash(e.fact);
  let framing = e.recovery_framing;
  if (framing) {
    const base = jsonBytes(partBody(recoveryId, e, { transaction_id: framing.transaction_id, part_index: 0, part_count: 1, content_hash: hash, data: "" }, true));
    if (!fits(base, bytes.length, framing.part_bytes ?? bounds.max_part_bytes, bounds)) framing = undefined;
  }
  if (!framing) {
    const transaction = uuid();
    const size = partSize(recoveryId, e, bytes.length, hash, transaction, bounds);
    if (size === null) return new Map([[e.op_id, { kind: "fact", id: e.op_id, status: tooLarge }]]);
    const f: Framing = { transaction_id: transaction, present: [], part_bytes: size };
    framing = f;
    await change(db, e, (row) => ({ ...row, recovery_framing: f }));
    e.recovery_framing = f;
  }
  const size = framing.part_bytes ?? bounds.max_part_bytes;
  const count = Math.ceil(bytes.length / size);
  let index = 0;
  while (framing.present.includes(index) && index < count - 1) index++;
  const part: Part = {
    transaction_id: framing.transaction_id,
    part_index: index,
    part_count: count,
    content_hash: hash,
    data: base64url(bytes.subarray(index * size, (index + 1) * size)),
  };
  // The part that completes the fact is the request that ends it: it may say nothing more follows.
  const completes = Array.from({ length: count }, (_, k) => k).every((k) => k === index || framing.present.includes(k));
  const res = await api.upload(partBody(recoveryId, e, part, final && completes));
  const r = res.results.find((x) => x.id === e.op_id) ?? res.results[0];
  if (r?.status === "part_stored") {
    const kept: Framing = { ...framing, present: r.parts_present ?? [...framing.present, index] };
    await change(db, e, (row) => ({ ...row, recovery_framing: kept }));
    e.recovery_framing = kept;
  } else if (r?.status === "invalid_part") {
    await change(db, e, (row) => ({ ...row, recovery_framing: undefined }));
    e.recovery_framing = undefined;
  }
  return new Map([[e.op_id, { kind: "fact", id: e.op_id, status: r?.status ?? "invalid", missing: r?.missing }]]);
}

/**
 * classify asks the inventory preview what each entry is to the restored
 * server (PROTOCOL §17.14) and does what merging after a restore does: an
 * entry the server holds admitted is done; one it holds under another content
 * is a conflict, kept; one it lacks or holds refused that can't be uploaded to
 * its place (`before_floor`, or refused already) is sent again by the journal
 * with `merge` consent, where its push answer tells what became of it. It
 * returns the entries left to inventory and upload: those the server lacks
 * and can join at their place.
 */
async function classify(db: IDBDatabase, account: string, api: RecoveryTransport, recoveryId: string, open: RecoveryEntry[], state: Progress, bound: number): Promise<RecoveryEntry[]> {
  const joinable: RecoveryEntry[] = [];
  const resend: RecoveryEntry[] = [];
  for (let i = 0; i < open.length; i += bound) {
    const batch = open.slice(i, i + bound);
    const res = await api.inventory({ preview: true, recovery_id: recoveryId, entries: batch.map(inventoryEntry) });
    const byId = new Map(res.results.map((r) => [r.id, r]));
    for (const e of batch) {
      const r = byId.get(e.op_id);
      if (r?.archive === "admitted") await change(db, e, recoveredRow);
      else if (r?.archive === "conflict") await change(db, e, (row) => ({ ...row, recovery: { status: "conflict" } }));
      else if (r?.archive === "rejected" || (r?.archive === "unknown" && r.before_floor)) resend.push(e);
      else joinable.push(e); // unknown and joinable, or not answered: the inventory decides
    }
  }
  if (resend.length) state.sentAgain += await requeue(db, account, resend, recoveryId);
  return joinable;
}

const inventoryEntry = (e: RecoveryEntry) => ({ kind: "fact", op_id: e.op_id, content_hash: e.receipt!.content_hash, position: [e.receipt!.epoch, e.receipt!.seq, e.receipt!.index] });

/** Report is `finish`'s report (PROTOCOL §17.14, "The report"): times are the server's, in milliseconds. */
interface Report {
  backup_time?: number;
  proved?: { time: number } | null;
  missing_after?: { time: number; count: number };
  unseen_after?: number;
  start_unproved?: number;
  ambiguous?: boolean;
  older_branches?: { from: number; to: number; recovered: number }[];
  rolled_back_in_backup?: { from: number; to: number };
  lost_other_devices?: number;
}

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** reportLines are the report's sentences, as PROTOCOL §17.14 words them, from the restore's own. */
function reportLines(r: Report): string[] {
  const out = [r.backup_time ? w("log_restored_from", formatAbbrev(r.backup_time)) : w("log_restored")];
  if (r.proved) out.push(w("log_proved", when(r.proved.time)));
  if (r.missing_after) out.push(w("log_missing_after", wp("changes", r.missing_after.count), when(r.missing_after.time)));
  if (r.unseen_after) out.push(w("log_unseen_after", when(r.unseen_after)));
  if (r.start_unproved) out.push(w("log_start_unproved", when(r.start_unproved)));
  if (r.ambiguous) out.push(w("log_ambiguous"));
  for (const b of r.older_branches ?? []) out.push(w("log_older_branch", formatAbbrev(b.from), formatAbbrev(b.to), wp("changes", b.recovered)));
  if (r.rolled_back_in_backup) out.push(w("log_rolled_back_in_backup", when(r.rolled_back_in_backup.from), when(r.rolled_back_in_backup.to)));
  if (r.lost_other_devices) out.push(w("log_lost_other_devices", wp("changes", r.lost_other_devices)));
  return out;
}

/**
 * logOutcome writes the restore's line in the Synchronization log once its
 * recovery finished: the server's report, what this attempt's uploads
 * recovered and sent again, and the changes the answers left that couldn't be
 * recovered and no line has listed yet (counted for the status line's note).
 * A change sent again is told by its own push answer (journal.acknowledge).
 */
async function logOutcome(db: IDBDatabase, account: string, answer: unknown, state: Progress): Promise<void> {
  const report = ((answer as { report?: Report } | null)?.report ?? {}) as Report;
  await tx(db, ["retained", "log"], "readwrite", async (t) => {
    const store = t.objectStore("retained");
    const all = (await req(store.getAll())) as RecoveryEntry[];
    const lost = all.filter((e) => e.account_id === account && e.recovery && problems.has(e.recovery.status) && !e.recovery.logged).sort(receiptOrder);
    for (const e of lost) await req(store.put({ ...e, recovery: { ...e.recovery!, logged: true } }));
    const text = reportLines(report);
    if (state.recovered) text.push(w("log_recovered", wp("changes", state.recovered)));
    if (state.sentAgain) text.push(w("log_sent_again", wp("changes", state.sentAgain)));
    if (lost.length) text.push(w("log_not_recovered"));
    await addLog(t, { account_id: account, time: Date.now(), kind: "restore", text: text.join(" "), items: lost.map((e) => describe(e.fact)), ...(lost.length ? { lost: lost.length } : {}) });
  });
}

/** RecoveryProblem is a change this browser keeps because it could not go back to the restored server: what it was and why (never its secrets). */
export interface RecoveryProblem {
  op_id: string;
  type: string;
  reason: string;
  time: number;
  /** text names the change (changes.describe). */
  text: string;
}

/** recoveryProblems lists the changes kept as recovery problems (the Settings banner's count), in the order they were made. */
export async function recoveryProblems(db: IDBDatabase, account: string): Promise<RecoveryProblem[]> {
  return (await retained(db, account))
    .filter((e) => e.recovery && problems.has(e.recovery.status))
    .sort(receiptOrder)
    .map((e) => ({ op_id: e.op_id, type: e.fact.type, reason: e.recovery!.status, time: e.fact.client_time, text: describe(e.fact) }));
}
