// Reconnecting after an absence (PROTOCOL §17.9) and a late answer (§17.7),
// and Use the server's library, the deliberate discard (§17.9):
// the browser never asks anything. After `410 history_expired` it retires the
// slots the server consumed, pushes what is left with `merge` consent until a
// view brings a fresh stamp, and reads the current views (the web keeps no
// replica, so taking what changed is reading them). A `late` answer is pushed
// again at once with `merge` consent. Each is a line of the Synchronization
// log, from the server's answer, written in the transaction that records it.
import { w, wp } from "../i18n.ts";
import { req, tx, type EntryRow, type Fact, type InstallationRow } from "./db.ts";
import { advanceAcked } from "./journal.ts";
import { summarize, type Summary } from "./changes.ts";
import { addLog } from "./synclog.ts";

/** Absence is a `410 history_expired` answer's body (PROTOCOL §17.9). */
export interface Absence {
  reason: "away" | "outage" | "floor";
  /** days since the stamp; the answer may name it, else it is the other two together. */
  days?: number | null;
  away_days?: number | null;
  unavailable_days?: number | null;
  install_watermark?: number;
}

/** reconnectLine is the Synchronization log's line for a reconnection with `unsent` changes merged (PROTOCOL §17.9): an outage's, or an absence's. */
function reconnectLine(a: Absence, unsent: number): string {
  const merged = unsent > 0 ? wp("changes", unsent) : null;
  if (a.reason === "outage") {
    const down = a.unavailable_days ?? 0;
    const days = a.days ?? down + (a.away_days ?? 0);
    return merged ? w("log_outage_merged", down, days, merged) : w("log_outage_nothing", down, days);
  }
  if (a.away_days == null) return merged ? w("log_floor_merged", merged) : w("log_floor_nothing");
  return merged ? w("log_away_merged", a.away_days, merged) : w("log_away_nothing", a.away_days);
}

/** lateLine is the log's line for late changes merged by themselves. */
export function lateLine(n: number): string {
  return wp("late_merged", n);
}

/**
 * reconnect records a `history_expired` answer to a push sent as installId:
 * the slots up to its watermark are consumed, so their entries leave the
 * journal (their receipts were lost on the way); what waits is pushed with
 * `merge` consent, and so is what is made until a view brings a fresh stamp
 * (Sync.applied); and the log says what was merged. A reconnection already
 * under way (another tab's push met the same answer) is the same one, logged
 * once. A late answer to a predecessor's push changes nothing.
 */
export async function reconnect(db: IDBDatabase, account: string, installId: string, answer: Absence, now = Date.now()): Promise<void> {
  await tx(db, ["installations", "journal", "log"], "readwrite", async (t) => {
    const insts = t.objectStore("installations");
    const journal = t.objectStore("journal");
    const inst = (await req(insts.get(account))) as InstallationRow | undefined;
    if (!inst || inst.install_id !== installId) return;
    const watermark = Math.min(answer.install_watermark ?? 0, inst.next_install_seq - 1);
    await retireConsumed(journal, inst, (seq) => seq <= watermark);
    const waiting = await unsentIn(journal, inst);
    if (!inst.reconnecting) await addLog(t, { account_id: account, time: now, kind: "reconnect", text: reconnectLine(answer, waiting.length) });
    // What waits now is merged whenever it goes; what is made until a fresh stamp merges too (consentOf).
    for (const e of waiting) if (!e.stale) await req(journal.put({ ...e, stale: "merge" }));
    inst.reconnecting = true;
    await req(insts.put(inst));
  });
}

/**
 * retireConsumed drops the installation's entries without a receipt whose
 * slots the server says it consumed (`consumed(seq)`), and moves the
 * acknowledged prefix past them: the server holds those facts, and their
 * receipts can no longer be had. Inside t's journal store; the caller puts inst.
 */
export async function retireConsumed(journal: IDBObjectStore, inst: InstallationRow, consumed: (seq: number) => boolean): Promise<number> {
  const above = IDBKeyRange.bound([inst.account_id, inst.acked_install_seq + 1], [inst.account_id, Number.MAX_SAFE_INTEGER]);
  let n = 0;
  for (const e of (await req(journal.getAll(above))) as EntryRow[]) {
    if (e.install_id !== inst.install_id || e.receipt || !consumed(e.install_seq)) continue;
    await req(journal.delete([inst.account_id, e.install_seq]));
    n++;
  }
  await advanceAcked(journal, inst);
  return n;
}

/** unsentIn lists the installation's entries the server has not acknowledged, in slot order, in t's journal store. */
async function unsentIn(journal: IDBObjectStore, inst: InstallationRow): Promise<EntryRow[]> {
  const above = IDBKeyRange.bound([inst.account_id, inst.acked_install_seq + 1], [inst.account_id, Number.MAX_SAFE_INTEGER]);
  return ((await req(journal.getAll(above))) as EntryRow[]).filter((e) => e.install_id === inst.install_id && !e.receipt);
}

/** unsentFacts are the changes Use the server's library would discard now: its confirmation lists them. */
export async function unsentFacts(db: IDBDatabase, account: string): Promise<Fact[]> {
  return tx(db, ["installations", "journal"], "readonly", async (t) => {
    const inst = (await req(t.objectStore("installations").get(account))) as InstallationRow | undefined;
    return inst ? (await unsentIn(t.objectStore("journal"), inst)).map((e) => e.fact) : [];
  });
}

/**
 * discardUnsent is Use the server's library, confirmed (PROTOCOL §17.9): the
 * changes waiting now are pushed with `discard` consent, and the
 * log keeps the list of what is discarded and how much will differ from what
 * this browser showed. Changes made after it push normally. It returns what
 * it discards, or null when nothing is waiting to be sent.
 */
export async function discardUnsent(db: IDBDatabase, account: string, now = Date.now()): Promise<Summary | null> {
  return tx(db, ["installations", "journal", "log"], "readwrite", async (t) => {
    const insts = t.objectStore("installations");
    const inst = (await req(insts.get(account))) as InstallationRow | undefined;
    if (!inst) return null;
    const journal = t.objectStore("journal");
    const waiting = await unsentIn(journal, inst);
    if (waiting.length === 0) return null;
    const s = summarize(waiting.map((e) => e.fact));
    for (const e of waiting) await req(journal.put({ ...e, stale: "discard" }));
    const text = `${w("log_discarded", wp("changes", s.count))} ${w("log_difference", wp("episodes", s.episodes), wp("subscriptions", s.podcasts))}`;
    await addLog(t, { account_id: account, time: now, kind: "discard", text, items: s.lines });
    return s;
  });
}
