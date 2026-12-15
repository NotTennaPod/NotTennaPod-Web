// The Synchronization log (PROTOCOL §17.9, §17.14): what a reconnection, a
// late merge, a restore's merge and Use the server's library did, written from
// the server's answers in the transaction that records them. Lines are kept
// for 30 days; a line listing changes that couldn't be recovered stays until
// the person clears the log, and the status line's note counts them until the
// log has been seen.
import { req, tx, type LogEntry } from "./db.ts";

/** logKeepMs is how long a line is kept, unless it lists changes that couldn't be recovered. */
export const logKeepMs = 30 * 86_400_000;

/** addLog appends a line inside t, which must include the "log" store. */
export async function addLog(t: IDBTransaction, entry: Omit<LogEntry, "id">): Promise<void> {
  await req(t.objectStore("log").add(entry));
}

function range(account: string): IDBKeyRange {
  return IDBKeyRange.bound([account, -Infinity], [account, Infinity]);
}

/** readLog returns the account's lines, newest first; lines past their keep go. */
export async function readLog(db: IDBDatabase, account: string, now = Date.now()): Promise<LogEntry[]> {
  return tx(db, ["log"], "readwrite", async (t) => {
    const store = t.objectStore("log");
    const all = (await req(store.index("account").getAll(range(account)))) as LogEntry[];
    const kept: LogEntry[] = [];
    for (const e of all) {
      if (!e.lost && now - e.time > logKeepMs) await req(store.delete(e.id!));
      else kept.push(e);
    }
    return kept.reverse();
  });
}

/** unseenLost counts the changes that couldn't be recovered in lines not seen yet: the status line's note. */
export async function unseenLost(db: IDBDatabase, account: string): Promise<number> {
  return tx(db, ["log"], "readonly", async (t) => {
    const all = (await req(t.objectStore("log").index("account").getAll(range(account)))) as LogEntry[];
    return all.reduce((n, e) => n + (e.lost && !e.seen ? e.lost : 0), 0);
  });
}

/** markSeen records that the person has seen the log: the note goes. It returns how many lines it marked. */
export async function markSeen(db: IDBDatabase, account: string): Promise<number> {
  return tx(db, ["log"], "readwrite", async (t) => {
    const store = t.objectStore("log");
    let n = 0;
    for (const e of (await req(store.index("account").getAll(range(account)))) as LogEntry[]) {
      if (e.lost && !e.seen) {
        await req(store.put({ ...e, seen: true }));
        n++;
      }
    }
    return n;
  });
}

/** clearLog deletes the account's lines. */
export async function clearLog(db: IDBDatabase, account: string): Promise<void> {
  await tx(db, ["log"], "readwrite", async (t) => {
    const store = t.objectStore("log");
    for (const k of await req(store.index("account").getAllKeys(range(account)))) await req(store.delete(k));
  });
}
