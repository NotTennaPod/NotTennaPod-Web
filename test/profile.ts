// The set-up the journal, push and sync tests share: a server cursor, a
// browser profile's registered installation, a tab's Sync on it, and the
// BroadcastChannel between a test's tabs.
import type { AuthorRow, InstallationRow } from "../src/journal/db.ts";
import { installation, updateInstallation } from "../src/journal/journal.ts";
import type { Sync } from "../src/app/sync.ts";

export const LOG = "6a1f0e2c-1111-4222-8333-944455556666";

export interface Lineage {
  log_id: string;
  epoch: number;
}

/** lineage is the server's log the tests push to, at its first epoch. */
export const lineage: Lineage = { log_id: LOG, epoch: 1 };

/** cursor is a contract-v1 cursor (PROTOCOL §3.2): base64url of the canonical JSON of {digest, epoch, log_id, seq}. */
export function cursor(seq = 1, l: Lineage = lineage): string {
  return Buffer.from(JSON.stringify({ digest: "0".repeat(64), epoch: l.epoch, log_id: l.log_id, seq })).toString("base64url");
}

/**
 * registered gives the account an installation in the profile, registered,
 * at a cursor and a lineage when they are given, and returns it.
 */
export async function registered(db: IDBDatabase, account: string, at: { cursor?: string; lineage?: Lineage } = {}): Promise<InstallationRow> {
  await installation(db, account);
  return updateInstallation(db, account, (r) => {
    r.registered = true;
    if (at.cursor !== undefined) r.cursor = at.cursor;
    if (at.lineage) r.lineage = { ...at.lineage };
  });
}

/** tabSync is a tab's Sync of the account in the profile, as the page makes it after signing in. */
export async function tabSync(db: IDBDatabase, account: string, author: AuthorRow, opts?: ConstructorParameters<typeof Sync>[1]): Promise<Sync> {
  // Imported when a tab is made: a test sets the page's globals (BroadcastChannel, EventSource) first.
  const { Sync } = await import("../src/app/sync.ts");
  return new Sync({ db, account: { account_id: account, namespace: "n", username: "u", is_admin: false }, author, installation: await installation(db, account) } as never, opts);
}

/** FakeChannel is BroadcastChannel between the tabs of one test. */
export class FakeChannel extends EventTarget {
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
